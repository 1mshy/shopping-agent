// Scores the matcher's code tiers (S§5.4 tiers 1-2, packages/core) on one side of a gold set's
// split: identity precision and recall of `exact`, the confusion table, the `unknown` count.
// Usage: node evals/gold/score-matcher.ts <set-dir> <dev|held_out> [--rows]
//        node evals/gold/score-matcher.ts <set-dir> dev --planner-shaped [--category-words] [--rows]
//
// --planner-shaped scores the same rows a second time as a search asks for them, without the MPN
// and GTIN and with the search's option (rejections opened for the judge, counted by gold label),
// and --category-words a third time with a category word behind the name as well
// (lib/planner-shaped.ts). Both are refused on the held-out side.
//
// Only the products on the named side are read: their snapshot files, and the labels of their
// snapshots. Nothing of the other side's snapshots or labels is loaded or printed. The held-out
// side is run once, by the orchestrator, at the phase gate; development runs use `dev`.
// --rows prints each scored snapshot (id, gold, matcher, rule) after its report.
import { parseArgs } from 'node:util';
import { decideMatch, MATCHER_VERSION } from '@agentic-dasher/core';
import { z } from 'zod';
import { SPLIT_SIDES } from './lib/formats.ts';
import { plannerShapedRefusal, reportsFor } from './lib/planner-shaped.ts';
import { askedFor, formatOpened, formatScore, listingFor, scoreRows } from './lib/score-matcher.ts';
import { loadSide } from './lib/side.ts';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    rows: { type: 'boolean', default: false },
    'planner-shaped': { type: 'boolean', default: false },
    'category-words': { type: 'boolean', default: false },
  },
});
const [dir, side] = positionals;
const sideParsed = z.enum(SPLIT_SIDES).safeParse(side);
if (!dir || !sideParsed.success) {
  console.error(
    'usage: node evals/gold/score-matcher.ts <set-dir> <dev|held_out> [--rows] ' +
      '[--planner-shaped [--category-words]] (the last two on dev only)',
  );
  process.exit(2);
}
const reports = reportsFor({
  plannerShaped: values['planner-shaped'],
  categoryWords: values['category-words'],
});
const refusal = reports.length > 1 ? plannerShapedRefusal(sideParsed.data) : null;
if (refusal !== null) {
  console.error(refusal);
  process.exit(2);
}

const { products, rows: listed, unlabelled } = loadSide(dir, sideParsed.data);
reports.forEach(({ note, ask, options }, i) => {
  const rows = listed.map(({ product, snapshot, gold }) => {
    const input = { asked: ask(askedFor(product), product.id), listing: listingFor(snapshot) };
    const d = decideMatch(input, options);
    return { snapshotId: snapshot.id, gold, predicted: d.relation, rule: d.rule };
  });
  if (i > 0) console.info('');
  const heading = `matcher ${MATCHER_VERSION} on ${dir}, split ${side}: ${products.length} products${note}`;
  console.info(formatScore(scoreRows(rows), heading));
  if (options.openRejections) console.info(formatOpened(rows));
  if (unlabelled > 0) console.info(`snapshots without a gold label (not scored): ${unlabelled}`);
  if (values.rows) {
    for (const r of rows) console.info(`${r.snapshotId}\t${r.gold}\t${r.predicted}\t${r.rule}`);
  }
});
