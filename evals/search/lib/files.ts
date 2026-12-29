// A run's folder, evals/out/search/<run id>/ (gitignored): manifest.json, searches.jsonl, and what
// is derived from them, report.json, report.txt and the review files. Every write is checked for
// the model key first (secret.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { type Figure, grade } from './graders.ts';
import { type HeldOutMarker, plan, UsageError } from './options.ts';
import { PAGE_KEY_VERSION } from './page.ts';
import { evidenceOf, priceReads } from './pages.ts';
import { type Entries, type Entry, parseEntries, RECORD_VERSION, Unrecordable } from './record.ts';
import { formatReport } from './report.ts';
import {
  buildReview,
  countsOf,
  DEFAULT_SAMPLES,
  hasLabels,
  type LabellingCounts,
  labelCount,
  REVIEW_VERSION,
  refusal,
  rescoreReview,
  type Sample,
  type SampleSizes,
  SearchReviewFile,
  sampleOf,
  sizesOf,
  UNREAD_VERSION,
  UnreadReviewFile,
  withoutReads,
} from './review.ts';
import { appendChecked, holdsKey, writeChecked } from './secret.ts';
import { loadSearchSet } from './set.ts';

export const OUT_DIR = join(import.meta.dirname, '../../out/search');
/** Bumped when the shape changes; the graders refuse any other. */
export const MANIFEST_VERSION = 4;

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
  /** One for each invocation that ran: it may change from one to the next. */
  paceMs: z.array(z.int().nonnegative()).min(1),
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
    (k) => k !== 'createdAt' && k !== 'paceMs' && !isDeepStrictEqual(was[k], now[k]),
  );

/**
 * The manifest to write when an invocation starts: `now`, or the one that is there with the new pace
 * added. Throws when the run id was started with another setup.
 */
export function checkSetup(dir: string, now: Manifest): Manifest {
  const was = readManifest(dir);
  if (was === null) return now;
  const changed = changedSetup(was, now);
  if (changed.length === 0) return { ...was, paceMs: [...was.paceMs, ...now.paceMs] };
  throw new UsageError(
    `run ${now.runId} was started with another ${changed.join(', ')}: use a new --run id`,
  );
}
/** Binds the run id to its setup: written only when nothing can refuse the start any more. */
export const writeManifest = (dir: string, manifest: Manifest, key: string | null): void =>
  writeChecked(join(dir, 'manifest.json'), pretty(manifest), key);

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
export function markHeldOut(
  runId: string,
  at: string,
  key: string | null,
  dir: string = OUT_DIR,
): void {
  const runs = readHeldOut(dir)?.runs ?? [];
  if (runs.some((r) => r.id === runId)) return;
  writeChecked(join(dir, HELD_OUT_FILE), pretty({ runs: [...runs, { id: runId, at }] }), key);
}

/** A review file. One that is not valid, as with labels and no reviewer, is refused in words. */
export function readReview(file: string): SearchReviewFile {
  if (!existsSync(file)) throw new UsageError('the review file does not exist');
  let raw: unknown;
  try {
    raw = json(file);
  } catch {
    throw new UsageError('the review file cannot be read as JSON');
  }
  const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
  if (version !== undefined && version !== REVIEW_VERSION && version !== UNREAD_VERSION) {
    throw new UsageError(
      `the review file is of format version ${version}, not ${REVIEW_VERSION}: its labels are of other units`,
    );
  }
  // A version 5 file is checked as one before it is given the fields it lacks.
  const old = version === UNREAD_VERSION ? UnreadReviewFile.safeParse(raw) : null;
  if (old?.success) return withoutReads(old.data);
  const parsed = old ?? SearchReviewFile.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  throw new UsageError(`the review file is not valid: ${issue?.path.join('.')}: ${issue?.message}`);
}

/** Where a run's sample may be written: review.json, then as many more as hold older labels. */
function* reviewFiles(dir: string): Generator<string, never> {
  yield join(dir, 'review.json');
  yield join(dir, 'review-current.json');
  for (let n = 2; ; n++) yield join(dir, `review-current-${n}.json`);
}

/** A review file of the run, or why it cannot be used. */
function tryReview(
  file: string,
  runId: string,
): { readonly review: SearchReviewFile | null; readonly problem: string | null } {
  try {
    const review = readReview(file);
    if (review.id === runId) return { review, problem: null };
    return { review: null, problem: `the review file is of run ${review.id}, not ${runId}` };
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return { review: null, problem: error.message };
  }
}

/**
 * The review file of the sample as it stands: the one labelled for it, else the first that is
 * missing or holds no label, written anew. No file with a label in it, and none that cannot be
 * read, is overwritten.
 */
function currentReview(
  dir: string,
  sample: Sample,
  key: string | null,
): { readonly file: string; readonly labelled: boolean } {
  let free: string | null = null;
  for (const file of reviewFiles(dir)) {
    const there = existsSync(file);
    const review = there ? tryReview(file, sample.runId).review : null;
    if (review !== null && hasLabels(review)) {
      if (review.fingerprint === sample.fingerprint) return { file, labelled: true };
    } else if (!there || review !== null) {
      free ??= file;
    }
    if (!there) break;
  }
  if (free === null) throw new Error('no free review file');
  // Its excerpts are cut from the kept answers, which only their owner can read (pages.ts).
  const text = pretty(buildReview(sample, priceReads(dir)));
  writeChecked(free, text, key, { ownerOnly: true });
  return { file: free, labelled: false };
}

/** What a file holds of labels and sizes, whether or not it can be graded; null for what it lacks. */
function heldIn(file: string): Pick<ReviewFileLine, 'version' | 'labels' | 'samples'> {
  try {
    const raw = json(file);
    const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
    return {
      version: typeof version === 'number' ? version : null,
      labels: labelCount(raw),
      samples: sizesOf(raw),
    };
  } catch {
    return { version: null, labels: null, samples: null };
  }
}

/** The largest import the app's review queue takes (apps/server/src/app.ts). */
export const QUEUE_LIMIT_BYTES = 4 * 1024 * 1024;
/** The size of a file's import: its JSON without the spaces it is written with, and who labels. */
export const importBytes = (file: unknown): number =>
  Buffer.byteLength(JSON.stringify({ reviewerId: 'x'.repeat(100), file }));

/** What the report says of one review file of the run. */
export interface ReviewFileLine {
  readonly file: string;
  readonly graded: boolean;
  /** Each is null when the file does not hold it. `version` is that of its format. */
  readonly version: number | null;
  readonly labels: number | null;
  readonly samples: SampleSizes | null;
  /** What the review queue counted while it was labelled; null for a file that is not valid. */
  readonly counted: LabellingCounts | null;
  readonly figures: readonly Figure[];
  readonly problem: string | null;
}

/** What graded a run: figures under two page keys are not of the same units. */
export interface Grader {
  readonly pageKeyVersion: number;
  readonly reviewVersion: number;
  /** Of the checkout the report was made from; null when unknown. */
  readonly commit: string | null;
}

/** Every JSON file of the run's folder but its manifest and report: any may hold labels. */
const jsonFiles = (dir: string): string[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith('.json') && name !== 'manifest.json' && name !== 'report.json')
    .map((name) => join(dir, name));

/**
 * Grades a run's folder and writes report.json, report.txt and the review file of the run as it
 * stands (`currentReview`). `labels`: a labelled file of this run other than review.json. `samples`:
 * the sizes of a new sample; a labelled file is always graded by the sizes it was drawn with. A
 * review file that cannot be used withholds the figures that need labels and nothing else. Every
 * review file is listed with what it gives, so a second sample cannot hide the first.
 */
export function writeReport(
  folder: string,
  options: {
    readonly labels?: string | null;
    readonly key?: string | null;
    readonly samples?: Partial<SampleSizes>;
    /** Of the checkout this code runs from (`commitOf`). */
    readonly commit?: string | null;
  } = {},
): { readonly text: string; readonly refused: boolean } {
  const dir = resolve(folder);
  const key = options.key ?? null;
  const manifest = readManifest(dir);
  if (manifest === null) throw new UsageError(`no run in ${dir}`);
  const { runId } = manifest;
  const set = loadSearchSet();
  const entries = readEntries(dir);
  const grades = grade(entries, manifest, set.queries);
  const own = join(dir, 'review.json');
  const file = options.labels ? resolve(options.labels) : own;
  const before = existsSync(file) ? tryReview(file, runId).review : null;
  const sizes = { ...DEFAULT_SAMPLES, ...before?.samples, ...options.samples };
  const sample = sampleOf(entries, set.queries, sizes);
  const current = sample === null ? null : currentReview(dir, sample, key);
  /** One file as it stands now: an unlabelled one may just have been made again. */
  const graded = (path: string): ReviewFileLine => {
    const { review, problem } = tryReview(path, runId);
    const its = review === null ? null : sampleOf(entries, set.queries, review.samples);
    return {
      file: path,
      graded: path === file,
      ...heldIn(path),
      counted: review === null ? null : countsOf(review),
      figures: rescoreReview(review, its, problem),
      problem: problem ?? (review === null || its === null ? null : refusal(review, its)),
    };
  };
  const others = jsonFiles(dir).filter((path) => path !== file);
  const missing = options.labels == null && !existsSync(own);
  const mine = missing ? null : graded(file);
  const files = [...others.map(graded), ...(mine === null ? [] : [mine])].sort((a, b) =>
    a.file < b.file ? -1 : 1,
  );
  const labelled = mine?.figures ?? rescoreReview(null, null);
  const evidence = evidenceOf(dir, entries.searches, {
    sampledPrices: sample?.price.chosen ?? [],
    headlines: sample?.pairs.flatMap((p) => p.shown ?? []) ?? [],
  });
  const bytes = current === null || current.labelled ? 0 : importBytes(json(current.file));
  const remarks = [
    ...(bytes > QUEUE_LIMIT_BYTES
      ? [
          `${current?.file} is ${bytes} bytes as it is sent to the app's review queue, which takes ${QUEUE_LIMIT_BYTES}: draw smaller samples, or label the file itself`,
        ]
      : []),
    ...(mine?.problem != null ? [`${file} could not be graded: ${mine.problem}.`] : []),
    ...(current !== null && current.file !== file
      ? [
          `The current sample is in ${current.file}${current.labelled ? ', which already holds labels' : ': label it'}. Grade it with node evals/search/report.ts ${runId} --labels ${current.file}`,
        ]
      : []),
    ...(key === null
      ? ['This report was not checked for the model key: CLAUDE_API_KEY is not in the environment']
      : []),
  ];
  const listed = files.map((f) => ({
    ...f,
    file: dirname(f.file) === dir ? basename(f.file) : f.file,
  }));
  const grader: Grader = {
    pageKeyVersion: PAGE_KEY_VERSION,
    reviewVersion: REVIEW_VERSION,
    commit: options.commit ?? null,
  };
  const text = formatReport(
    manifest,
    grader,
    plan(set, manifest).length,
    grades,
    labelled,
    listed,
    evidence,
    remarks,
  );
  const all = { manifest, grader, ...grades, labelled, evidence, reviewFiles: listed };
  writeChecked(join(dir, 'report.json'), pretty(all), key);
  writeChecked(join(dir, 'report.txt'), `${text}\n`, key);
  return { text, refused: mine?.problem != null };
}
