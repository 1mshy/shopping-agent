// The arm for an ask with no must-have (P2-J2): the dev products asked for by name, brand and model
// alone, as most live searches were. Title rules then call many more rows `exact`, and a search now
// sends those to the judge to be confirmed. Each product's rows go through the search's own selection
// (selection.ts): at most 15 of them, in its order. What it leaves out is counted here and never
// judged, and stands as the rules have it, as in the product.
//
// The gold label of a row is about the product with its must-haves. Where the ask no longer holds
// them, a gold `variant` may be what a person who typed no more would accept: those rows are counted
// apart, and what `exact` means for them is the owner's question, not this arm's.
import type { MatchRelation } from '@agentic-dasher/shared';
import type { GoldSide } from '../../gold/lib/side.ts';
import { mayAskAgain, standing } from './attempts.ts';
import { devAsk, devListing } from './candidates.ts';
import type { Open } from './files.ts';
import { type Proportion, proportion } from './limits.ts';
import { asSent, type Batch, grouped, inTrials, TRIALS } from './plan.ts';
import { promptText } from './report.ts';
import { type Ask, decide, isOpened, isRulesOnlyExact, type Listing } from './rows.ts';
import { type Verdicts, verdictsOf } from './score.ts';
import type { Select } from './selection.ts';
import type { BatchRecord } from './step.ts';

export interface NoMustRow {
  readonly id: string;
  readonly askId: string;
  readonly ask: Ask;
  readonly listing: Listing;
  readonly gold: MatchRelation;
  /** `identifier`: exact by a code, never sent. `rejected`: another relation by rule, never sent. */
  readonly part: 'identifier' | 'rules_exact' | 'opened' | 'unknown' | 'rejected';
}

/** Every dev row under its product's ask without must-haves, by what the search's rules make of it. */
export function buildNoMustHaves(dev: GoldSide): NoMustRow[] {
  return dev.rows.map((r) => {
    const ask = { ...devAsk(r), mustHave: [] };
    const listing = devListing(r);
    const d = decide(ask, listing, r.snapshot.capture.url);
    const part = isRulesOnlyExact(d)
      ? 'rules_exact'
      : d.relation === 'exact'
        ? 'identifier'
        : d.relation !== 'unknown'
          ? 'rejected'
          : isOpened(d)
            ? 'opened'
            : 'unknown';
    return { id: r.snapshot.id, askId: r.product.id, ask, listing, gold: r.gold, part };
  });
}

const isDue = (r: NoMustRow) => r.part !== 'identifier' && r.part !== 'rejected';

export interface NoMustPlan {
  readonly planned: readonly Batch[];
  /** Due rows the search gives no place, since more than it judges are due for their product. */
  readonly left: readonly string[];
}

export async function planNoMustHaves(
  rows: readonly NoMustRow[],
  select: Select,
): Promise<NoMustPlan> {
  const groups = [];
  const left: string[] = [];
  for (const g of grouped('no_must_haves', rows.filter(isDue))) {
    const sent = await asSent(g, select);
    groups.push(sent.group);
    left.push(...sent.left);
  }
  return { planned: inTrials(groups), left };
}

/** What is asked and what is left out, for a dry run. */
export function noMustText(rows: readonly NoMustRow[], { planned, left }: NoMustPlan): string {
  const first = planned.filter((p) => p.trial === 1);
  const sent = new Set(first.flatMap((p) => p.rows.map((r) => r.id)));
  const of = (part: NoMustRow['part']) => {
    const some = rows.filter((r) => r.part === part);
    const right = some.filter((r) => r.gold === 'exact').length;
    return `${some.length} (${right} gold exact), ${some.filter((r) => sent.has(r.id)).length} sent`;
  };
  return [
    'dev rows asked for with no must-have:',
    `  exact by title rules: ${of('rules_exact')}`,
    `  unknown: ${of('unknown')}; opened: ${of('opened')}`,
    `  never sent: exact by an identifier ${of('identifier')}; rejected ${of('rejected')}`,
    `  due and given no place (more than a search judges): ${left.length}${left.length === 0 ? '' : ` (${left.join(', ')})`}`,
    `  largest batch: ${Math.max(0, ...first.map((p) => p.rows.length))} rows`,
  ].join('\n');
}

export interface NoMustScore {
  /** What the board shows as exact: right by the gold label, of all of them. */
  readonly precision: Proportion;
  readonly recall: Proportion;
  /** The rows shown as exact whose gold label is `variant`: right for this ask, or not (see above). */
  readonly variants: number;
  readonly wrongRemoved: Proportion;
  readonly variantsRemoved: Proportion;
  readonly rightLost: Proportion;
  /** `unknown` and opened rows the judge called exact, and how many of them are gold exact. */
  readonly gained: Proportion;
  /** Rules-only `exact` rows with no verdict, not sent or not answered: they stand. */
  readonly stand: number;
}

/** The board's exact rows as the search decides them; with no verdicts at all, today's rules alone. */
export function scoreNoMust(rows: readonly NoMustRow[], verdicts: Verdicts): NoMustScore {
  const said = (r: NoMustRow) => verdicts.get(r.id) ?? null;
  const rules = rows.filter((r) => r.part === 'rules_exact');
  const kept = rules.filter((r) => said(r) === null || said(r) === 'exact');
  const gained = rows.filter(
    (r) => (r.part === 'unknown' || r.part === 'opened') && said(r) === 'exact',
  );
  const shown = [...rows.filter((r) => r.part === 'identifier'), ...kept, ...gained];
  const n = (some: readonly NoMustRow[], is: (gold: MatchRelation) => boolean) =>
    some.filter((r) => is(r.gold)).length;
  const right = (g: MatchRelation) => g === 'exact';
  const variant = (g: MatchRelation) => g === 'variant';
  const wrong = (g: MatchRelation) => !right(g) && !variant(g);
  const gone = (is: (gold: MatchRelation) => boolean) =>
    proportion(n(rules, is) - n(kept, is), n(rules, is));
  return {
    precision: proportion(n(shown, right), shown.length),
    recall: proportion(n(shown, right), n(rows, right)),
    variants: n(shown, variant),
    wrongRemoved: gone(wrong),
    variantsRemoved: gone(variant),
    rightLost: gone(right),
    gained: proportion(n(gained, right), gained.length),
    stand: rules.filter((r) => said(r) === null).length,
  };
}

const f = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const share = (p: Proportion) => `${p.k}/${p.n} = ${f(p.rate)} [${f(p.low)}, ${f(p.high)}]`;

/** The report of a run of this arm. No figure is read from a trial that is not whole. */
export function noMustReport(
  rows: readonly NoMustRow[],
  plan: NoMustPlan,
  records: readonly BatchRecord[],
  open: Open,
): string {
  const known = new Set(plan.planned.map((p) => p.key));
  const stray = records.find((r) => !known.has(r.key));
  if (stray !== undefined) throw new Error(`${stray.key} is not a batch of these rows`);
  const last = standing(records);
  const done = new Set(last.map((r) => r.key));
  const again = last.filter(mayAskAgain).length;
  const spent = records.reduce((s, r) => s + (r.costNanos ?? 0), 0);
  const text = (name: string, s: NoMustScore) => [
    `${name}: exact rows right ${share(s.precision)}, recall ${share(s.recall)}`,
    `  of the wrong ones shown, gold variant: ${s.variants}`,
  ];
  const trials = Array.from({ length: TRIALS.no_must_haves }, (_, i) => i + 1).flatMap((trial) => {
    const whole = plan.planned.filter((p) => p.trial === trial).every((p) => done.has(p.key));
    if (!whole) return [`trial ${trial}: not whole, no figure is read`];
    const s = scoreNoMust(rows, verdictsOf(last, 'no_must_haves', trial));
    return [
      ...text(`trial ${trial}`, s),
      `  rules-only exact rows: gold exact lost ${share(s.rightLost)}; gold variant removed ${share(s.variantsRemoved)}; other wrong removed ${share(s.wrongRemoved)}; stand with no verdict ${s.stand}`,
      `  unknown and opened rows judged exact: ${s.gained.n}, ${s.gained.k} of them gold exact`,
    ];
  });
  return `${[
    `P2-J2, asked with no must-have: ${last.length} of ${plan.planned.length} batches recorded, ${last.filter((r) => r.status === 'failed').length} failed, ${last.filter((r) => r.status === 'partial').length} partial`,
    promptText(records),
    ...(again === 0
      ? []
      : [`Not final: ${again} batches got no reply, and are asked once more on a restart.`]),
    'Dev rows, model labels, the split the rules were tuned on: not a gate figure. Limits are exact two-sided 95%, as if rows were independent. Trial 1 is the figure.',
    '',
    ...text('the rules alone', scoreNoMust(rows, new Map())),
    ...trials,
    '',
    `Spend: USD ${(spent / 1e9).toFixed(6)} known, ${records.filter((r) => r.costNanos === null).length} batches of unknown cost, ${open.batches + open.probes} calls started and never recorded (booked at their worst case)`,
  ].join('\n')}\n`;
}
