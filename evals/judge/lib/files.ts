// Where things live, and reading them: the frozen rows (committed), the dev rows, and a run's folder
// under evals/out/judge/ (gitignored). Only the dev side of the gold set can be loaded from here.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { EndpointCapabilities, EndpointPrices } from '@agentic-dasher/shared';
import { z } from 'zod';
import { loadSide } from '../../gold/lib/side.ts';
import { UsageError } from '../../search/lib/options.ts';
import { appendChecked, writeChecked } from '../../search/lib/secret.ts';
import type { Arm } from './args.ts';
import { type BRow, buildB } from './candidates.ts';
import { type Frozen, openFrozen } from './freeze.ts';
import { buildNoMustHaves, planNoMustHaves } from './no-must-haves.ts';
import { type Batch, planBatches } from './plan.ts';
import { openSelection } from './selection.ts';
import { BatchRecord, type Endpoint } from './step.ts';

const root = join(import.meta.dirname, '..');
export const SET_DIR = join(root, 'sets', 'j1');
export const OUT_DIR = join(root, '..', 'out', 'judge');
const GOLD = join(root, '..', 'gold', 'sets', 'matcher-v1');

export const loadDev = () => loadSide(GOLD, 'dev');

export function loadFrozen(dir = SET_DIR): { readonly frozen: Frozen; readonly sha: string } {
  const file = join(dir, 'rows.json');
  if (!existsSync(file)) throw new UsageError('the rows are not frozen yet');
  const sha = readFileSync(join(dir, 'rows.sha256'), 'utf8').trim();
  return { frozen: openFrozen(readFileSync(file, 'utf8'), sha), sha };
}

/** The batches of these rows, each as the server's own search would send it. */
export async function planFor(frozen: Frozen, b: readonly BRow[]): Promise<Batch[]> {
  const search = openSelection();
  try {
    return await planBatches(frozen, b, search.select);
  } finally {
    await search.close();
  }
}

export async function loadPlan(dir = SET_DIR) {
  const { frozen, sha } = loadFrozen(dir);
  const b = buildB(loadDev());
  return { frozen, sha, b, planned: await planFor(frozen, b) };
}

/** The arm's rows and batches. Its rows are read from the dev split each time: the hash names them. */
export async function loadNoMustHaves() {
  const rows = buildNoMustHaves(loadDev());
  const sha = createHash('sha256').update(JSON.stringify(rows)).digest('hex');
  const search = openSelection();
  try {
    return { rows, sha, ...(await planNoMustHaves(rows, search.select)) };
  } finally {
    await search.close();
  }
}

export const Manifest = z.strictObject({
  formatVersion: z.literal(1),
  /** Absent for P2-J1's own sets, as in the run recorded before there was another arm. */
  arm: z.literal('no-must-haves').optional(),
  runId: z.string(),
  createdAt: z.string(),
  commit: z.string(),
  rowsSha256: z.string(),
  model: z.string(),
  matcherVersion: z.string(),
  promptVersion: z.string(),
  effort: z.string(),
  capNanos: z.int(),
  /** What the endpoint's first probe settled and what its calls were priced by; null before it. */
  endpoint: z
    .strictObject({ prices: EndpointPrices.nullable(), capabilities: EndpointCapabilities })
    .nullable(),
});
export type Manifest = z.infer<typeof Manifest>;

const readManifest = (dir: string): Manifest =>
  Manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
/** Which arm a recorded run is of. */
export const armOf = (dir: string): Arm => readManifest(dir).arm ?? 'j1';
const writeManifest = (dir: string, manifest: Manifest, key: string | null) =>
  writeChecked(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`, key);

/**
 * The run's manifest: written once, and a later invocation must be of the same run in every field.
 * A folder that holds lines and no manifest is refused: nothing says what they were made under.
 */
export function checkManifest(
  dir: string,
  manifest: Omit<Manifest, 'endpoint'>,
  key: string | null,
): void {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) {
    if (existsSync(join(dir, 'batches.jsonl'))) {
      throw new UsageError(
        `run ${manifest.runId} has records and no manifest.json: take a new run id`,
      );
    }
    mkdirSync(dir, { recursive: true });
    writeManifest(dir, { ...manifest, endpoint: null }, key);
    return;
  }
  const { createdAt: _, ...stored } = readManifest(dir);
  const { createdAt: __, ...now } = manifest;
  const other = Object.keys(now).filter(
    (k) => now[k as keyof typeof now] !== stored[k as keyof typeof stored],
  );
  if (other.length > 0) {
    throw new UsageError(`run ${manifest.runId} was started with another ${other.join(', ')}`);
  }
}

/**
 * Notes the endpoint of the run's first probe in the manifest, and refuses a later one with other
 * prices or capabilities: they decide what is sent and what it costs. The measured speed is noted and
 * not compared, since it differs at every probe and decides neither.
 */
export function checkEndpoint(dir: string, endpoint: Endpoint, key: string | null): void {
  const manifest = readManifest(dir);
  if (manifest.endpoint === null) {
    writeManifest(dir, { ...manifest, endpoint }, key);
    return;
  }
  const sent = ({ outputTokensPerSecond: _, ...rest }: Endpoint['capabilities']) => rest;
  const { prices, capabilities } = manifest.endpoint;
  const other = [
    ...(isDeepStrictEqual(prices, endpoint.prices) ? [] : ['prices']),
    ...(isDeepStrictEqual(sent(capabilities), sent(endpoint.capabilities)) ? [] : ['capabilities']),
  ];
  if (other.length > 0) {
    throw new UsageError(
      `this probe found other ${other.join(' and ')} than run ${manifest.runId} began with: start it again if a probe step failed in passing, else take a new run`,
    );
  }
}

const Probe = z.strictObject({
  kind: z.literal('probe'),
  key: z.string(),
  costNanos: z.int().nullable(),
});
export type Probe = z.infer<typeof Probe>;
/** Written before a probe or a batch is sent; the record under the same key settles it. */
const Started = z.strictObject({ kind: z.literal('started'), key: z.string() });
export type Started = z.infer<typeof Started>;
const Line = z.union([BatchRecord, Probe, Started]);

/** Probes and batches that were started and never recorded. */
export interface Open {
  readonly batches: number;
  readonly probes: number;
}

/** Each line written before the next batch starts. A half-written last line stops the reading. */
export function readRecords(dir: string): {
  records: BatchRecord[];
  probes: Probe[];
  open: Open;
  probesStarted: number;
} {
  const file = join(dir, 'batches.jsonl');
  const lines = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => Line.parse(JSON.parse(l)))
    : [];
  const records = lines.filter((l): l is BatchRecord => l.kind === 'batch');
  const probes = lines.filter((l): l is Probe => l.kind === 'probe');
  const started = lines.filter((l): l is Started => l.kind === 'started');
  const probesStarted = started.filter((l) => l.key.startsWith('probe#')).length;
  return {
    records,
    probes,
    open: {
      batches: started.length - probesStarted - records.length,
      probes: probesStarted - probes.length,
    },
    probesStarted,
  };
}

export const appendLine = (dir: string, entry: BatchRecord | Probe | Started, key: string | null) =>
  appendChecked(join(dir, 'batches.jsonl'), `${JSON.stringify(entry)}\n`, key);

export const writeText = (file: string, text: string) => writeFileSync(file, text);
