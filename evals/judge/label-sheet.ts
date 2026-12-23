// The two blind labelling sheets of a candidates file, each in its own order.
// Usage: node evals/judge/label-sheet.ts <candidates.json> <out-dir>
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeText } from './lib/files.ts';
import { Candidates } from './lib/rows.ts';
import { sheet } from './lib/sheet.ts';

const [from, out] = process.argv.slice(2);
if (from === undefined || out === undefined) {
  console.error('usage: node evals/judge/label-sheet.ts <candidates.json> <out-dir>');
  process.exit(2);
}
const candidates = Candidates.parse(JSON.parse(readFileSync(from, 'utf8')));
mkdirSync(out, { recursive: true });
for (const labeller of ['l1', 'l2']) {
  writeText(join(out, `sheet-${labeller}.md`), sheet(candidates, labeller));
}
