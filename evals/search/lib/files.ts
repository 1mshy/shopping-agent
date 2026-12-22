// A run's folder, evals/out/search/<run id>/ (gitignored): manifest.json, searches.jsonl, and what
// is derived from them, report.json, report.txt and review.json. Every write is checked for the
// model key first (secret.ts).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { grade } from './graders.ts';
import { type HeldOutMarker, plan, UsageError } from './options.ts';
import { type Entries, type Entry, parseEntries, RECORD_VERSION, Unrecordable } from './record.ts';
import { formatReport } from './report.ts';
import { buildReview, hasLabels, rescoreReview, SearchReviewFile, sampleOf } from './review.ts';
import { appendChecked, holdsKey, writeChecked } from './secret.ts';
import { loadSearchSet } from './set.ts';

export const OUT_DIR = join(import.meta.dirname, '../../out/search');
/** Bumped when the shape changes; the graders refuse any other. */
export const MANIFEST_VERSION = 2;

/** What must not change inside one run id: records of two setups are not one sample. */
export const Manifest = z.strictObject({
  formatVersion: z.literal(MANIFEST_VERSION),
  runId: z.string(),
  createdAt: z.string(),
  /** The commit it runs on, `-dirty` with local changes; null when unknown. */
  commit: z.string().nullable(),
  setSha256: z.string(),
  split: z.enum(['dev', 'held_out']),
  /** Null: every product of the split. */
  products: z.array(z.string()).nullable(),
  markets: z.array(z.string()),
  trials: z.int().min(1),
  model: z.string().nullable(),
  matcherVersion: z.string(),
  webSearch: z.boolean(),
  engineWait: z.boolean(),
  keepQueryCache: z.boolean(),
  cancelAfterMs: z.number().nullable(),
  allowDirty: z.boolean(),
  allowUnknownCost: z.boolean(),
});
export type Manifest = z.infer<typeof Manifest>;

const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));
const pretty = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A run's manifest; null when it has none. Throws for a version the graders do not know. */
export function readManifest(dir: string): Manifest | null {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) return null;
  const raw = json(file);
  const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
  if (version !== MANIFEST_VERSION) {
    throw new UsageError(
      `manifest version ${version} is not one these graders know (${MANIFEST_VERSION}): use a new --run id`,
    );
  }
  return Manifest.parse(raw);
}

/** The settings two invocations of one run id differ in. */
export const changedSetup = (was: Manifest, now: Manifest): string[] =>
  (Object.keys(now) as (keyof Manifest)[]).filter(
    (k) => k !== 'createdAt' && !isDeepStrictEqual(was[k], now[k]),
  );

const searchesOf = (dir: string) => {
  const file = join(dir, 'searches.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};
/** The text up to its last newline, and a last line without one that is not whole JSON. */
function splitPartial(text: string): { readonly whole: string; readonly partial: string } {
  const end = text.lastIndexOf('\n') + 1;
  const last = text.slice(end);
  if (last === '') return { whole: text, partial: '' };
  try {
    JSON.parse(last);
    return { whole: `${text}\n`, partial: '' };
  } catch {
    return { whole: text.slice(0, end), partial: last };
  }
}

/** A run's recorded searches. Changes nothing: a half-written last line is an error here. */
export function readEntries(dir: string): Entries {
  const { whole, partial } = splitPartial(searchesOf(dir));
  if (partial !== '') {
    throw new Error('the last line is half-written: resume the run, which moves it aside');
  }
  return parseEntries(whole);
}

/**
 * The recorded searches of a run about to go on. A half-written last line, what a kill in the
 * middle of a write leaves, is moved to searches.jsonl.partial; any other bad line still throws.
 */
export function resumeEntries(
  dir: string,
  key: string | null = null,
): { readonly entries: Entries; readonly partial: boolean } {
  const text = searchesOf(dir);
  const { whole, partial } = splitPartial(text);
  const entries = parseEntries(whole);
  if (partial !== '') appendChecked(join(dir, 'searches.jsonl.partial'), `${partial}\n`, key);
  if (whole !== text) writeChecked(join(dir, 'searches.jsonl'), whole, key);
  return { entries, partial: partial !== '' };
}

/** Appends one search. One that holds the key leaves a line that says so, without its data. */
export function appendEntry(dir: string, entry: Entry, key: string | null): void {
  let line = JSON.stringify(entry);
  if (holdsKey(line, key)) {
    const { runId, queryId, trial, wallMs } = entry;
    const at = entry.kind === 'search' ? entry.endedAt : entry.at;
    line = JSON.stringify(
      Unrecordable.parse({
        formatVersion: RECORD_VERSION,
        kind: 'unrecordable',
        ...{ runId, key: entry.key, queryId, trial, at, wallMs },
        error: 'the record held the model key, so its data was not written',
        raw: null,
      }),
    );
  }
  appendChecked(join(dir, 'searches.jsonl'), `${line}\n`, key);
}

const HELD_OUT_FILE = 'heldout-spent.json';
export function readHeldOut(dir = OUT_DIR): HeldOutMarker | null {
  const file = join(dir, HELD_OUT_FILE);
  return existsSync(file) ? (json(file) as HeldOutMarker) : null;
}
/** Notes that a held-out run started; a run id already noted keeps its first time. */
export function markHeldOut(runId: string, at: string, dir = OUT_DIR): void {
  const runs = readHeldOut(dir)?.runs ?? [];
  if (runs.some((r) => r.id === runId)) return;
  writeChecked(join(dir, HELD_OUT_FILE), pretty({ runs: [...runs, { id: runId, at }] }), null);
}

export const readReview = (file: string): SearchReviewFile => SearchReviewFile.parse(json(file));

/**
 * Grades a run's folder and writes report.json, report.txt and the review file of the run as it
 * stands: review.json, or review-current.json when review.json holds labels of an earlier state.
 * No file with a label in it is overwritten. `labels`: another labelled file of this run.
 */
export function writeReport(
  dir: string,
  options: { readonly labels?: string | null; readonly key?: string | null } = {},
): { readonly text: string; readonly outdated: boolean } {
  const key = options.key ?? null;
  const manifest = readManifest(dir);
  if (manifest === null) throw new UsageError(`no run in ${dir}`);
  const set = loadSearchSet();
  const entries = readEntries(dir);
  const grades = grade(entries, manifest);
  const sample = sampleOf(entries, set.queries);
  const own = join(dir, 'review.json');
  if (sample !== null) {
    const free = (file: string) => !existsSync(file) || !hasLabels(readReview(file));
    const target = [own, join(dir, 'review-current.json')].find(
      (file) => free(file) || readReview(file).fingerprint === sample.fingerprint,
    );
    if (target !== undefined && free(target)) {
      writeChecked(target, pretty(buildReview(sample)), key);
    }
  }
  const file = options.labels ?? (existsSync(own) ? own : null);
  const review = file === null ? null : readReview(file);
  if (review !== null && review.id !== manifest.runId) {
    throw new UsageError(`the review file is of run ${review.id}, not ${manifest.runId}`);
  }
  const labelled = rescoreReview(review, sample);
  const text = formatReport(manifest, plan(set, manifest).length, grades, labelled);
  writeChecked(join(dir, 'report.json'), pretty({ manifest, ...grades, labelled }), key);
  writeChecked(join(dir, 'report.txt'), `${text}\n`, key);
  return { text, outdated: review !== null && review.fingerprint !== sample?.fingerprint };
}
