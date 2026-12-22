// Grades a recorded run again, offline: no network, no model. With a labelled review file it also
// computes the three gates that need labels.
// Usage: node evals/search/report.ts <run id> [--labels <review.json>]
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { OUT_DIR, writeReport } from './lib/files.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { labels: { type: 'string' } },
});
const [runId] = positionals;
if (runId === undefined || positionals.length !== 1) {
  console.error('usage: node evals/search/report.ts <run id> [--labels <review.json>]');
  process.exit(2);
}
console.info(writeReport(join(OUT_DIR, runId), values.labels ?? null));
