// Converts a predecessor review file and the run it reviews into this project's review format.
// Reads only the two files named; writes only --out (or compares with --check). No network.
//
// Usage:
//   node evals/review/convert.ts --predecessor <dir> --review scripts/eval/<x>-review.json \
//     --run reports/<x>.json --commit <sha> --branch <name> (--out <file> | --check <file>)
//
// --check compares a fresh conversion with an existing file (as parsed JSON, so formatting does
// not matter) and exits 1 when they differ. Exit 1 on a refusal, 2 on a usage error.
//
// The repository is written with `~`. A file that would name the home folder anywhere else, in a text
// it carries over, is refused.
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { ConversionRefused, convertPredecessor } from './lib/convert.ts';
import { tildePath, withoutHome } from './lib/home.ts';

const { values } = parseArgs({
  options: {
    predecessor: { type: 'string' },
    review: { type: 'string' },
    run: { type: 'string' },
    commit: { type: 'string' },
    branch: { type: 'string' },
    out: { type: 'string' },
    check: { type: 'string' },
  },
});
const usage = () => {
  console.error(
    'usage: node evals/review/convert.ts --predecessor <dir> --review <rel> --run <rel> ' +
      '--commit <sha> --branch <name> (--out <file> | --check <file>)',
  );
  process.exit(2);
};
const { predecessor, review, run, commit, branch, out, check } = values;
if (!predecessor || !review || !run || !commit || !branch || (!out && !check) || (out && check)) {
  usage();
}
const root = resolve(predecessor as string);
const home = homedir();

try {
  const file = convertPredecessor({
    reviewText: readFileSync(join(root, review as string), 'utf8'),
    runText: readFileSync(join(root, run as string), 'utf8'),
    source: {
      repository: tildePath(root, home),
      branch: branch as string,
      commit: commit as string,
      reviewFile: review as string,
      runFile: run as string,
    },
  });
  const text = `${JSON.stringify(file, null, 2)}\n`;
  if (withoutHome(text, home) !== text) {
    throw new ConversionRefused(
      'the path of your home folder stands in a text of the review or of the run, and the file is ' +
        'public. Take it out there first',
    );
  }
  const listings = file.products.reduce((t, p) => t + p.listings.length, 0);
  const verdicts = file.products.reduce((t, p) => t + p.verdicts.length, 0);
  const summary =
    `${file.id}: ${file.products.length} products, ${listings} listings, ${verdicts} verdicts, ` +
    `${file.conversion?.lossy.length ?? 0} lossy notes`;
  if (out) {
    writeFileSync(out, text);
    console.info(`${summary}; wrote ${out}`);
  } else if (check) {
    const existing = JSON.parse(readFileSync(check, 'utf8'));
    const same = isDeepStrictEqual(existing, JSON.parse(JSON.stringify(file)));
    console.info(`${summary}; ${check} ${same ? 'is identical' : 'DIFFERS'}`);
    process.exit(same ? 0 : 1);
  }
} catch (e) {
  if (e instanceof ConversionRefused) {
    console.error(`refused: ${e.message}`);
    process.exit(1);
  }
  throw e;
}
