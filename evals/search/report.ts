// Grades a recorded run again, offline: no network, no model. With a labelled review file it also
// computes the three gates that need labels. Exit 1 when the labels are of an earlier state of the
// run, 2 on a usage error.
// Usage: node evals/search/report.ts <run id> [--labels <review.json>]
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { OUT_DIR, writeReport } from './lib/files.ts';
import { UsageError } from './lib/options.ts';
import { keyFrom } from './lib/secret.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { labels: { type: 'string' } },
});
const [runId] = positionals;
if (runId === undefined || positionals.length !== 1) {
  console.error('usage: node evals/search/report.ts <run id> [--labels <review.json>]');
  process.exit(2);
}
try {
  const { text, outdated } = writeReport(join(OUT_DIR, runId), {
    labels: values.labels ?? null,
    key: keyFrom(process.env),
  });
  console.info(text);
  if (outdated) process.exitCode = 1;
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}
