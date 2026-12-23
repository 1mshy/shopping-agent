// Grades a recorded run again, from its records and the frozen rows. Contacts nothing.
// Usage: node evals/judge/report.ts <run-id>
import { join } from 'node:path';
import { GoldId } from '../gold/lib/formats.ts';
import { armOf, loadNoMustHaves, loadPlan, OUT_DIR, readRecords, writeText } from './lib/files.ts';
import { noMustReport } from './lib/no-must-haves.ts';
import { buildReport, reportText } from './lib/report.ts';

const run = GoldId.safeParse(process.argv[2]);
if (!run.success) {
  console.error('usage: node evals/judge/report.ts <run-id>');
  process.exit(2);
}
const dir = join(OUT_DIR, run.data);
const { records, open } = readRecords(dir);
let text: string;
if (armOf(dir) === 'no-must-haves') {
  const { rows, sha: _, ...plan } = await loadNoMustHaves();
  text = noMustReport(rows, plan, records, open);
} else {
  const { frozen, b, planned } = await loadPlan();
  const report = buildReport(frozen, b, planned, records, open);
  writeText(join(dir, 'report.json'), `${JSON.stringify(report, null, 1)}\n`);
  text = reportText(report);
}
writeText(join(dir, 'report.txt'), text);
console.info(text);
