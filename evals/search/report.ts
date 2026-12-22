// Grades a recorded run again, offline: no network, no model. With a labelled review file it also
// computes the three gates that need labels. Exit 1 when the review file cannot be used or is of
// an earlier state of the run, 2 on a usage error. A sample size makes a new review file to label.
// Usage: node evals/search/report.ts <run id> [--labels <review.json>]
//   [--identity-sample <n|all>] [--price-sample <n|all>]
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { commitOf } from './lib/commit.ts';
import { OUT_DIR, writeReport } from './lib/files.ts';
import { parseSamples, UsageError } from './lib/options.ts';
import { keyFrom } from './lib/secret.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    labels: { type: 'string' },
    'identity-sample': { type: 'string' },
    'price-sample': { type: 'string' },
  },
});
const [runId] = positionals;
if (runId === undefined || positionals.length !== 1) {
  console.error(
    'usage: node evals/search/report.ts <run id> [--labels <review.json>] [--identity-sample <n|all>] [--price-sample <n|all>]',
  );
  process.exit(2);
}
try {
  const { text, refused } = writeReport(join(OUT_DIR, runId), {
    labels: values.labels ?? null,
    key: keyFrom(process.env),
    commit: commitOf(),
    samples: parseSamples(values['identity-sample'], values['price-sample']),
  });
  console.info(text);
  if (refused) process.exitCode = 1;
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(error.message);
  process.exitCode = 2;
}
