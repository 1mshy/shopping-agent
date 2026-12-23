// The report of a run, as data and as text: every figure with the count it rests on.
import type { BRow } from './candidates.ts';
import type { Open } from './files.ts';
import type { Frozen } from './freeze.ts';
import { type Proportion, proportion } from './limits.ts';
import { type Batch, TRIALS } from './plan.ts';
import { SHAPES, type Shape } from './rows.ts';
import {
  type Accepted,
  type AScore,
  type BScore,
  type Decisions,
  decisionsOf,
  type LiveLine,
  liveLines,
  type OpeningOutcome,
  type RulesExact,
  type Settled,
  type Span,
  type Stability,
  scoreA,
  scoreB,
  stabilityOf,
  type Verdicts,
  verdictsOf,
} from './score.ts';
import type { BatchRecord } from './step.ts';

/**
 * What became of the batches of one size, over all parts and trials. A reply that is lost costs every
 * row of its batch its verdict, so this is where a larger batch would show its price.
 */
export interface ReplyLine {
  readonly size: number;
  readonly batches: number;
  readonly rows: number;
  /** Batches with no verdict at all. */
  readonly failed: number;
  /** Batches with a model call that ended without a reply (a failure on the wire, a timeout). */
  readonly callFailed: number;
  /** Batches with a reply cut off at a token limit: it is not asked again, so what was cut is lost. */
  readonly truncated: number;
  /** Batches asked a second time, since the first reply was invalid or left rows out. */
  readonly repaired: number;
  /** Batches with some verdicts and not all. */
  readonly partial: number;
  /** Rows without a verdict. */
  readonly missing: number;
}

/** The parts of a harness `model_call` event that are read here. */
type Call = { readonly reply: { readonly stop: { readonly kind: string } } | null };

export function repliesBySize(records: readonly BatchRecord[]): ReplyLine[] {
  const sizes = [...new Set(records.map((r) => r.rows.length))].sort((a, b) => a - b);
  return sizes.map((size) => {
    const some = records.filter((r) => r.rows.length === size);
    const withCalls = (is: (calls: readonly Call[]) => boolean) =>
      some.filter((r) => is(r.calls as readonly Call[])).length;
    return {
      size,
      batches: some.length,
      rows: size * some.length,
      failed: some.filter((r) => r.status === 'failed').length,
      callFailed: withCalls((calls) => calls.some((c) => c.reply === null)),
      truncated: withCalls((calls) => calls.some((c) => c.reply?.stop.kind === 'truncated')),
      repaired: withCalls((calls) => calls.slice(0, -1).some((c) => c.reply !== null)),
      partial: some.filter((r) => r.status === 'partial').length,
      missing: some.reduce((n, r) => n + r.rows.filter((id) => !(id in r.verdicts)).length, 0),
    };
  });
}

export interface Report {
  readonly batches: { readonly planned: number; readonly recorded: number };
  readonly failedBatches: number;
  readonly partialBatches: number;
  readonly replies: readonly ReplyLine[];
  /** Null until every trial-1 batch is recorded: no figure is read from a part of a run. */
  readonly figures: {
    readonly batched: AScore;
    readonly alone: AScore;
    readonly b: BScore;
    readonly decisions: Decisions;
    readonly live: readonly LiveLine[];
  } | null;
  /** Null until every batch is recorded. */
  readonly stability: { readonly a: Stability; readonly b: Stability } | null;
  readonly spend: {
    readonly knownNanos: number;
    readonly unknownCosts: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** Batches and probes that were started and left no record: booked at their worst case. */
    readonly open: Open;
  };
  readonly labellers: Frozen['labellers'];
  readonly basis: Basis;
}

/** What the rows of the decisions are, for the words that stand beside them. */
export interface Basis {
  readonly wrong: number;
  readonly wrongNames: number;
  readonly authored: number;
  readonly h1Brands: readonly string[];
  readonly rulesWrong: number;
  readonly rulesWrongProducts: number;
}

function basisOf(frozen: Frozen, b: readonly BRow[]): Basis {
  const wrong = frozen.rows.filter((r) => r.set === 'A' && r.truth === 'wrong');
  const off = b.filter((r) => r.part === 'rules_exact' && r.gold !== 'exact');
  const h1 = wrong.filter((r) => r.kind === 'H1').map((r) => r.ask.brand ?? 'no brand');
  return {
    wrong: wrong.length,
    wrongNames: new Set(wrong.map((r) => r.ask.name)).size,
    authored: wrong.filter((r) => r.source.startsWith('authored')).length,
    h1Brands: [...new Set(h1)],
    rulesWrong: off.length,
    rulesWrongProducts: new Set(off.map((r) => r.askId)).size,
  };
}

const tokens = (record: BatchRecord, name: 'input' | 'output'): number =>
  record.calls.reduce<number>((sum, call) => {
    const usage = (call as { usage?: Record<string, unknown> }).usage ?? {};
    const n = usage[`gen_ai.usage.${name}_tokens`];
    return sum + (typeof n === 'number' ? n : 0);
  }, 0);

export function buildReport(
  frozen: Frozen,
  b: readonly BRow[],
  planned: readonly Batch[],
  records: readonly BatchRecord[],
  open: Open = { batches: 0, probes: 0 },
): Report {
  const known = new Set(planned.map((p) => p.key));
  const stray = records.find((r) => !known.has(r.key));
  if (stray !== undefined) throw new Error(`${stray.key} is not a batch of these rows`);
  const done = new Set(records.map((r) => r.key));
  if (done.size !== records.length) throw new Error('a batch is recorded twice');
  const whole = (batches: readonly Batch[]) => batches.every((p) => done.has(p.key));
  const trials = (part: 'A' | 'B'): Verdicts[] =>
    Array.from({ length: TRIALS[part] }, (_, i) => verdictsOf(records, part, i + 1));
  const figures = () => {
    const said = {
      batched: verdictsOf(records, 'A', 1),
      alone: verdictsOf(records, 'alone', 1),
      b: verdictsOf(records, 'B', 1),
    };
    return {
      batched: scoreA(frozen.rows, said.batched),
      alone: scoreA(frozen.rows, said.alone),
      b: scoreB(b, said.b),
      decisions: decisionsOf(frozen.rows, b, said),
      live: liveLines(frozen, records),
    };
  };
  return {
    batches: { planned: planned.length, recorded: records.length },
    failedBatches: records.filter((r) => r.status === 'failed').length,
    partialBatches: records.filter((r) => r.status === 'partial').length,
    replies: repliesBySize(records),
    figures: whole(planned.filter((p) => p.trial === 1)) ? figures() : null,
    stability: whole(planned)
      ? {
          a: stabilityOf(
            frozen.rows
              .filter((r) => r.set === 'A')
              .map((r) => ({ id: r.id, wrong: r.truth === 'wrong' })),
            trials('A'),
          ),
          b: stabilityOf(
            b
              .filter((r) => r.part === 'rules_exact')
              .map((r) => ({ id: r.id, wrong: r.gold !== 'exact' })),
            trials('B'),
          ),
        }
      : null,
    spend: {
      knownNanos: records.reduce((s, r) => s + (r.costNanos ?? 0), 0),
      unknownCosts: records.filter((r) => r.costNanos === null).length,
      inputTokens: records.reduce((s, r) => s + tokens(r, 'input'), 0),
      outputTokens: records.reduce((s, r) => s + tokens(r, 'output'), 0),
      open,
    },
    labellers: frozen.labellers,
    basis: basisOf(frozen, b),
  };
}

const f = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const share = (p: Proportion) => `${p.k}/${p.n} = ${f(p.rate)} [${f(p.low)}, ${f(p.high)}]`;
const line = (name: string, a: Accepted) =>
  `  ${name}: ${share(a)}; unknown ${a.unknown}, no answer ${a.unanswered}; asked products with one ${a.asksAccepted} of ${a.asks}`;

const SHAPE_WORDS: Readonly<Record<Shape, string>> = {
  H1: 'another line sold under the short brand',
  H2: 'a chip or phone maker in the brand field',
  H3: 'a specification taken for the model code',
  H4: 'two products in one title',
  H5: 'the M.2 form of a 2.5-inch SATA drive',
  H6: "a spare part, or another capacity's part number",
};

/** The table the report leads with: a total over the shapes says less than any of its lines. */
function shapeText(batched: AScore, alone: AScore): string[] {
  const of = (s: AScore, shape: Shape) => s.wrongByShape[shape];
  const hit = SHAPES.filter((x) => (of(batched, x)?.k ?? 0) + (of(alone, x)?.k ?? 0) > 0);
  const missing = batched.wrong.unanswered + alone.wrong.unanswered;
  const cell = (a: Accepted | undefined) =>
    a === undefined
      ? 'no row'
      : `${a.k}/${a.n} [${f(a.low)}, ${f(a.high)}], asked products ${a.asksAccepted} of ${a.asks}, no answer ${a.unanswered}`;
  return [
    'Wrong rows judged exact, by shape (trial 1):',
    ...SHAPES.map(
      (x) =>
        `  ${x} ${SHAPE_WORDS[x]}: batched ${cell(of(batched, x))}; alone ${cell(of(alone, x))}`,
    ),
    hit.length === 0
      ? `No wrong row was judged exact in either reading${missing === 0 ? '' : `, and ${missing} answers are missing`}.`
      : hit.length === 1
        ? `Every false accept sits in one shape: ${hit[0]}.`
        : `False accepts sit in ${hit.join(', ')}.`,
  ];
}

function aText(name: string, s: AScore): string[] {
  const open = Object.entries(s.wrongUndecidableByShape);
  const rest = open.filter(([shape]) => shape !== 'H5').map(([, x]) => x);
  const sum = (key: 'k' | 'n') => rest.reduce((n, x) => n + x[key], 0);
  const h5 = s.wrongUndecidableByShape.H5;
  return [
    `Set A, ${name}: judged exact`,
    line('opened, not the product', s.wrong),
    line('  decidable from the listing', s.wrongDecidable),
    `    not decidable from the listing: ${open.map(([shape, x]) => `${shape} ${x.n}`).join(', ')}`,
    ...(h5 === undefined
      ? []
      : [
          line(
            '    H5 (marked so because the sheet did not show the asked name; the judge is sent it, form and all)',
            h5,
          ),
        ]),
    `      not decidable, the other shapes: ${share(proportion(sum('k'), sum('n')))}`,
    line('opened, the product', s.right),
    ...Object.entries(s.rightByKind).map(([k, v]) => line(`  ${k}`, v)),
  ];
}

const openingText = ({ opening, close }: OpeningOutcome): string => {
  const closed = close.length === 0 ? 'no shape has 4' : `close ${close.join(', ')} for the judge`;
  return {
    ships: 'ships with the judge on',
    ships_no_gain_claimed: 'ships with the judge on, and no store gain is claimed from it',
    close_shapes_and_retest: `${closed}; the rest ships only if 120 fresh wrong rows of the remaining shapes, on a new freeze, give 0 to 3`,
    not_judged: 'opened rows are not judged',
  }[opening];
};
const RULES_EXACT_TEXT: Readonly<Record<RulesExact, string>> = {
  veto: 'build it, as a veto',
  confirm: 'build it, as a confirmation',
  too_many_right_lost: 'not built as is: too many right rows lost',
  too_few_wrong_removed: 'not built: too few wrong rows removed',
};

/** One decision in words, or that there is none and what the lost answers could make of it. */
function decisionText<T>(s: Settled<T>, words: (t: T) => string, lost: string): string {
  if (s.decided !== null) return words(s.decided);
  return `not decided, ${lost} no answer: with none of them judged exact it is "${words(s.ifNotAccepted)}", with all of them "${words(s.ifAccepted)}"`;
}
const span = ([low, high]: Span) => (low === high ? `${low}` : `${low} to ${high}`);

function decisionsText(d: Decisions, basis: Basis): string[] {
  const { opening: o, ordinary, rulesExact } = d;
  const lost = `${o.unansweredWrong} wrong and ${o.unansweredRight} right rows have`;
  return [
    'Decisions, by the rules fixed before the run (each taken with every lost answer as not accepted, and as accepted):',
    `  1. opening: ${decisionText(o, openingText, lost)}`,
    `     ${span(o.falseAccepts)} false accepts of ${basis.wrong} and ${span(o.recovered)} recovered, the worse of batched and alone`,
    '     what that rests on:',
    `     - H1 is one brand (${basis.h1Brands.join(', ')}): its rows can close the shape and cannot clear it for another`,
    `     - ${basis.authored} of the ${basis.wrong} wrong rows have authored titles, not titles a shop wrote`,
    `     - rows without an answer: ${o.unansweredWrong} wrong, ${o.unansweredRight} right`,
    `     - rows are not independent: ${basis.wrong} wrong rows come from ${basis.wrongNames} asked names, so the limits stated are narrower than the truth`,
    `     - 20 rows a shape can expose a bad shape and cannot clear one: 0 of 20 still allows 0.168`,
    `     - The reviewer's reading, not a measurement: about 101 of the 120 wrong rows print the contradiction in the title`,
    `  2. ordinary unknown rows: ${decisionText(ordinary, (kept) => (kept ? "the judge's exact is taken" : "the judge's exact is not taken, only its other relations"), `${ordinary.unanswered} rows have`)} (${span(ordinary.judgedExact)} judged exact)`,
    `  3. rules-only exact rows: ${decisionText(rulesExact, (x) => RULES_EXACT_TEXT[x], `${rulesExact.unanswered} rows have`)}`,
    `     - rows are not independent: ${basis.rulesWrong} wrong rows come from ${basis.rulesWrongProducts} products, so these limits too are narrower than the truth`,
  ];
}

export function reportText(r: Report): string {
  const { spend } = r;
  const left = spend.open.batches + spend.open.probes;
  const run = [
    `Labels of set A: ${r.labellers.map((l) => `${l.labellerId} (${l.model})`).join(', ')}; ${new Set(r.labellers.map((l) => l.model)).size} models`,
    `Spend: USD ${(spend.knownNanos / 1e9).toFixed(6)} known, ${spend.unknownCosts} batches of unknown cost, ${left} calls started and never recorded (booked at their worst case); ${spend.inputTokens} input and ${spend.outputTokens} output tokens`,
    'Replies by batch size (all parts and trials):',
    ...r.replies.map(
      (l) =>
        `  ${l.size} rows: ${l.batches} batches; no verdict at all ${l.failed}; a call failed ${l.callFailed}; truncated ${l.truncated}; repaired ${l.repaired}; partial ${l.partial}; rows without a verdict ${l.missing} of ${l.rows}`,
    ),
  ];
  const head = `P2-J1: ${r.batches.recorded} of ${r.batches.planned} batches recorded, ${r.failedBatches} failed, ${r.partialBatches} partial`;
  if (r.figures === null) {
    return [head, 'Trial 1 is not whole: no figure is read.', ...run, ''].join('\n');
  }
  const { batched, alone, b, decisions, live } = r.figures;
  const reading = (name: string, x: BScore['veto']) => [
    `  ${name}: wrong rows removed ${share(x.removed)}; right rows lost ${share(x.lost)}`,
    `    precision of exact ${share(x.precision)}; recall ${share(x.recall)}`,
  ];
  const out = [
    head,
    'Limits are exact two-sided 95% (Clopper-Pearson), as if rows were independent. Dev rows and model labels: a decision aid, not a gate figure.',
    '',
    ...shapeText(batched, alone),
    '',
    ...decisionsText(decisions, r.basis),
    '',
    ...aText('in batches (trial 1)', batched),
    '',
    ...aText('one row a call', alone),
    '',
    'Set B: rules-only exact rows sent to the judge (trial 1); before: precision 69/91, recall 69/77',
    ...reading('veto', b.veto),
    ...reading('confirm', b.confirm),
    `  rows with no answer: ${b.unanswered}`,
    line('ordinary unknown rows judged exact', b.ordinary),
    '  context only: asked with no must-have at all, dev reads 69/125 against the same labels',
    '',
    'Live pairs (labels; verdicts by batch and trial), not pooled:',
    ...live.map(
      (l) =>
        `  ${l.id}: ${l.labels.join(' / ')}; ${l.verdicts.map((v) => v ?? 'no answer').join(', ')}`,
    ),
  ];
  if (r.stability !== null) {
    const s = (name: string, x: Stability) =>
      `  ${name}: ${x.changed} of ${x.rows} rows changed between exact and not over the trials; wrong rows accepted in any trial ${x.wrongEver}`;
    out.push(
      '',
      'Stability (every trial sends the rows in the same order, so this says nothing about order):',
      s('set A in batches', r.stability.a),
      s('set B', r.stability.b),
    );
  }
  return `${[...out, '', ...run].join('\n')}\n`;
}
