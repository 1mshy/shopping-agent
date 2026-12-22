// Set A's rows, in two steps with the labelling between them. Contacts nothing.
//   node evals/judge/build-rows.ts candidates --live <searches.jsonl> [--live ...] --out <dir>
//     every candidate the search's matcher opens today, to <dir>/candidates.json, with the counts
//   node evals/judge/build-rows.ts freeze --from <candidates.json> --labels <l1.json> --labels <l2.json>
//     the frozen rows, to sets/j1/rows.json with its sha256, and the label files beside them
// The two sheets are written by label-sheet.ts from the candidates.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildCandidates } from './lib/candidates.ts';
import { loadDev, SET_DIR, writeText } from './lib/files.ts';
import { freeze, sha256, textOf } from './lib/freeze.ts';
import { Candidates, LabelFile, type Row } from './lib/rows.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    live: { type: 'string', multiple: true, default: [] },
    out: { type: 'string' },
    from: { type: 'string' },
    labels: { type: 'string', multiple: true, default: [] },
  },
});
const json = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

function counts(rows: readonly Row[]): string {
  const kinds = [...new Set(rows.map((r) => r.kind))].sort();
  return kinds
    .map((kind) => {
      const some = rows.filter((r) => r.kind === kind);
      return `${kind}: ${some.length} rows of ${new Set(some.map((r) => r.ask.name)).size} asked products`;
    })
    .join('\n');
}

if (positionals[0] === 'candidates' && values.out !== undefined) {
  const live = values.live.flatMap((file) =>
    readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as unknown),
  );
  const { candidates, notOpened } = buildCandidates(loadDev(), live);
  mkdirSync(values.out, { recursive: true });
  writeText(join(values.out, 'candidates.json'), `${JSON.stringify(candidates, null, 1)}\n`);
  console.info(counts(candidates.rows));
  console.info(`authored but not opened by the matcher, left out: ${notOpened.join(', ')}`);
} else if (positionals[0] === 'freeze' && values.from && values.labels.length === 2) {
  if (existsSync(join(SET_DIR, 'rows.json'))) throw new Error('the rows are frozen already');
  const [a, b] = values.labels.map((f) => LabelFile.parse(json(f))) as [LabelFile, LabelFile];
  const frozen = freeze(Candidates.parse(json(values.from)), [a, b]);
  const text = textOf(frozen);
  mkdirSync(join(SET_DIR, 'labels'), { recursive: true });
  for (const f of [a, b]) {
    writeText(join(SET_DIR, 'labels', `${f.labellerId}.json`), `${JSON.stringify(f, null, 1)}\n`);
  }
  writeText(join(SET_DIR, 'rows.json'), text);
  writeText(join(SET_DIR, 'rows.sha256'), `${sha256(text)}\n`);
  console.info(`${counts(frozen.rows)}\nstood of offered: ${JSON.stringify(frozen.thinned)}`);
} else {
  console.error(
    'usage: build-rows.ts candidates --out <dir> [--live <file>] | freeze --from <file> --labels <a> --labels <b>',
  );
  process.exitCode = 2;
}
