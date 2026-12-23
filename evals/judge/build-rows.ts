// Set A's rows, in two steps with the labelling between them. Contacts nothing.
//   node evals/judge/build-rows.ts candidates --live <searches.jsonl> [--live ...] --out <dir>
//     every candidate the search's matcher opens today, to <dir>/candidates.json, with the counts
//   node evals/judge/build-rows.ts freeze --from <candidates.json> --labels <l1.json> --labels <l2.json> --labels <l3.json>
//     [--dry-run]: the counts alone, nothing written
//     the frozen rows, to sets/j1/rows.json with its sha256, and the label files beside them
// The two sheets are written by label-sheet.ts from the candidates.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { buildCandidates } from './lib/candidates.ts';
import { loadDev, SET_DIR, writeText } from './lib/files.ts';
import { freeze, sha256, textOf } from './lib/freeze.ts';
import { Candidates, LABELLERS, LabelFile, type Row } from './lib/rows.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    live: { type: 'string', multiple: true, default: [] },
    out: { type: 'string' },
    from: { type: 'string' },
    labels: { type: 'string', multiple: true, default: [] },
    'dry-run': { type: 'boolean', default: false },
  },
});
const BIOME = join(import.meta.dirname, '..', '..', 'node_modules', '.bin', 'biome');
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
} else if (positionals[0] === 'freeze' && values.from && values.labels.length === LABELLERS) {
  const dry = values['dry-run'];
  if (!dry && existsSync(join(SET_DIR, 'rows.json'))) {
    throw new Error('the rows are frozen already');
  }
  const files = values.labels.map((f) => LabelFile.parse(json(f)));
  const frozen = freeze(Candidates.parse(json(values.from)), files);
  if (!dry) {
    mkdirSync(join(SET_DIR, 'labels'), { recursive: true });
    for (const f of files) {
      const file = join(SET_DIR, 'labels', `${f.labellerId}.json`);
      writeText(file, `${JSON.stringify(f, null, 1)}\n`);
    }
    const file = join(SET_DIR, 'rows.json');
    writeText(file, textOf(frozen));
    // In the repository's own format before the hash is taken, so that no later format changes the bytes.
    execFileSync(BIOME, ['format', '--write', SET_DIR], { stdio: 'inherit' });
    const sha = sha256(readFileSync(file, 'utf8'));
    writeText(join(SET_DIR, 'rows.sha256'), `${sha}\n`);
    console.info(`sha256 ${sha}`);
  }
  const decidable = frozen.rows.filter((r) => r.decidable);
  console.info(
    `${counts(frozen.rows)}\nof them decidable:\n${counts(decidable)}\nstood of offered: ${JSON.stringify(frozen.thinned)}${dry ? '\nnothing written' : ''}`,
  );
} else {
  console.error(
    'usage: build-rows.ts candidates --out <dir> [--live <file>] | freeze --from <file> --labels <a> --labels <b> --labels <c> [--dry-run]',
  );
  process.exitCode = 2;
}
