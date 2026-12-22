// A run's folder, evals/out/search/<run id>/ (gitignored): manifest.json, searches.jsonl, and what
// is derived from them, report.json, report.txt and review.json.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { type Grades, grade } from './graders.ts';
import { parseRecords, type SearchRecord } from './record.ts';
import { formatReport } from './report.ts';
import { buildReview, hasLabels, rescoreReview, SearchReviewFile } from './review.ts';
import { loadSearchSet } from './set.ts';

export const OUT_DIR = join(import.meta.dirname, '../../out/search');

/** What must not change inside one run id: records of two setups are not one sample. */
export const Manifest = z.strictObject({
  formatVersion: z.literal(1),
  runId: z.string(),
  createdAt: z.string(),
  /** The commit it runs on, `-dirty` with local changes; null when unknown. */
  commit: z.string().nullable(),
  setSha256: z.string(),
  split: z.enum(['dev', 'held_out']),
  model: z.string().nullable(),
  matcherVersion: z.string(),
  webSearch: z.boolean(),
  engineWait: z.boolean(),
  keepQueryCache: z.boolean(),
  cancelAfterMs: z.number().nullable(),
  trials: z.int().min(1),
});
export type Manifest = z.infer<typeof Manifest>;

export function readRecords(dir: string): SearchRecord[] {
  const file = join(dir, 'searches.jsonl');
  return existsSync(file) ? parseRecords(readFileSync(file, 'utf8')) : [];
}

export const readReview = (file: string): SearchReviewFile =>
  SearchReviewFile.parse(JSON.parse(readFileSync(file, 'utf8')));

/**
 * Grades a run's folder and writes report.json, report.txt and, unless a reviewer has written into
 * it, review.json. `labels`: another labelled review file of this run to rescore. Returns the text.
 */
export function writeReport(dir: string, labels: string | null = null): string {
  const manifest = Manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  const records = readRecords(dir);
  const grades: Grades = grade(records, manifest.trials);
  const own = join(dir, 'review.json');
  if (!existsSync(own) || !hasLabels(readReview(own))) {
    const built = buildReview(records, loadSearchSet().queries);
    if (built !== null) writeFileSync(own, `${JSON.stringify(built, null, 2)}\n`);
  }
  const file = labels ?? (existsSync(own) ? own : null);
  const review = file === null ? null : readReview(file);
  if (review !== null && review.id !== manifest.runId) {
    throw new Error(`the review file is of run ${review.id}, not ${manifest.runId}`);
  }
  const labelled = rescoreReview(
    review ?? ({ products: [], population: {} } as unknown as SearchReviewFile),
  );
  const text = formatReport(manifest, grades, labelled);
  writeFileSync(
    join(dir, 'report.json'),
    `${JSON.stringify({ manifest, ...grades, labelled }, null, 2)}\n`,
  );
  writeFileSync(join(dir, 'report.txt'), `${text}\n`);
  return text;
}
