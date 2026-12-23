// Where things live, and reading them: the frozen rows (committed), the dev rows, and a run's folder
// under evals/out/judge/ (gitignored). Only the dev side of the gold set can be loaded from here.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { loadSide } from '../../gold/lib/side.ts';
import { UsageError } from '../../search/lib/options.ts';
import { appendChecked, writeChecked } from '../../search/lib/secret.ts';
import { type BRow, buildB } from './candidates.ts';
import { type Frozen, openFrozen } from './freeze.ts';
import { type Batch, planBatches } from './plan.ts';
import { openSelection } from './selection.ts';
import { BatchRecord } from './step.ts';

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

export const Manifest = z.strictObject({
  formatVersion: z.literal(1),
  runId: z.string(),
  createdAt: z.string(),
  commit: z.string(),
  rowsSha256: z.string(),
  model: z.string(),
  matcherVersion: z.string(),
  promptVersion: z.string(),
  effort: z.string(),
  capNanos: z.int(),
});
export type Manifest = z.infer<typeof Manifest>;

/** The run's manifest: written once, and a later invocation must be of the same run in every field. */
export function checkManifest(dir: string, manifest: Manifest, key: string | null): void {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true });
    writeChecked(file, `${JSON.stringify(manifest, null, 1)}\n`, key);
    return;
  }
  const { createdAt: _, ...stored } = Manifest.parse(JSON.parse(readFileSync(file, 'utf8')));
  const { createdAt: __, ...now } = manifest;
  const other = Object.keys(now).filter(
    (k) => now[k as keyof typeof now] !== stored[k as keyof typeof stored],
  );
  if (other.length > 0) {
    throw new UsageError(`run ${manifest.runId} was started with another ${other.join(', ')}`);
  }
}

const Probe = z.strictObject({ kind: z.literal('probe'), costNanos: z.int().nullable() });
export type Probe = z.infer<typeof Probe>;
const Line = z.union([BatchRecord, Probe]);

/** Each line written before the next batch starts. A half-written last line stops the reading. */
export function readRecords(dir: string): { records: BatchRecord[]; probes: Probe[] } {
  const file = join(dir, 'batches.jsonl');
  const lines = existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => Line.parse(JSON.parse(l)))
    : [];
  return {
    records: lines.filter((l): l is BatchRecord => l.kind === 'batch'),
    probes: lines.filter((l): l is Probe => l.kind === 'probe'),
  };
}

export const appendLine = (dir: string, entry: BatchRecord | Probe, key: string | null) =>
  appendChecked(join(dir, 'batches.jsonl'), `${JSON.stringify(entry)}\n`, key);

export const writeText = (file: string, text: string) => writeFileSync(file, text);
