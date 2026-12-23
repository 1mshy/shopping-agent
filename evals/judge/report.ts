// Grades a recorded run again, from its records and the frozen rows. Contacts nothing.
// Usage: node evals/judge/report.ts <run-id>
import { join } from 'node:path';
import { GoldId } from '../gold/lib/formats.ts';
import { loadPlan, OUT_DIR, readRecords, writeText } from './lib/files.ts';
import { buildReport, reportText } from './lib/report.ts';

const run = GoldId.safeParse(process.argv[2]);
if (!run.success) {
  console.error('usage: node evals/judge/report.ts <run-id>');
  process.exit(2);
}
const dir = join(OUT_DIR, run.data);
const { frozen, b, planned } = await loadPlan();
const { records, open } = readRecords(dir);
const report = buildReport(frozen, b, planned, records, open);
writeText(join(dir, 'report.json'), `${JSON.stringify(report, null, 1)}\n`);
writeText(join(dir, 'report.txt'), reportText(report));
console.info(reportText(report));
