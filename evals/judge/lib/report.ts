// The report of a run, as data and as text: every figure with the count it rests on.
import type { BRow } from './candidates.ts';
import type { Frozen } from './freeze.ts';
import type { Proportion } from './limits.ts';
import { type Batch, TRIALS } from './plan.ts';
import {
  type Accepted,
  type AScore,
  type BScore,
  type Decisions,
  decisionsOf,
  type LiveLine,
  liveLines,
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
  };
  readonly labellers: Frozen['labellers'];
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
    const batched = scoreA(frozen.rows, verdictsOf(records, 'A', 1));
    const alone = scoreA(frozen.rows, verdictsOf(records, 'alone', 1));
    const scored = scoreB(b, verdictsOf(records, 'B', 1));
    return {
      batched,
      alone,
      b: scored,
      decisions: decisionsOf(batched, alone, scored),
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
    },
    labellers: frozen.labellers,
  };
}

const f = (x: number | null) => (x === null ? 'n/a' : x.toFixed(3));
const share = (p: Proportion) => `${p.k}/${p.n} = ${f(p.rate)} [${f(p.low)}, ${f(p.high)}]`;
const line = (name: string, a: Accepted) =>
  `  ${name}: ${share(a)}; unknown ${a.unknown}, no answer ${a.unanswered}; asked products with one ${a.asksAccepted} of ${a.asks}`;

function aText(name: string, s: AScore): string[] {
  return [
    `Set A, ${name}: judged exact`,
    line('opened, not the product', s.wrong),
    ...Object.entries(s.wrongByShape).map(([k, v]) => line(`  shape ${k}`, v)),
    line('  decidable from the listing', s.wrongDecidable),
    line('  not decidable from it', s.wrongUndecidable),
    line('opened, the product', s.right),
    ...Object.entries(s.rightByKind).map(([k, v]) => line(`  ${k}`, v)),
  ];
}

export function reportText(r: Report): string {
  const out = [
    `P2-J1: ${r.batches.recorded} of ${r.batches.planned} batches recorded, ${r.failedBatches} failed, ${r.partialBatches} partial`,
    'Limits are exact two-sided 95% (Clopper-Pearson), as if rows were independent. Dev rows and model labels: a decision aid, not a gate figure.',
    `Labels of set A: ${r.labellers.map((l) => `${l.labellerId} (${l.model})`).join(', ')}; ${new Set(r.labellers.map((l) => l.model)).size} models`,
    `Spend: USD ${(r.spend.knownNanos / 1e9).toFixed(6)} known, ${r.spend.unknownCosts} batches of unknown cost; ${r.spend.inputTokens} input and ${r.spend.outputTokens} output tokens`,
  ];
  out.push(
    'Replies by batch size (all parts and trials):',
    ...r.replies.map(
      (l) =>
        `  ${l.size} rows: ${l.batches} batches; no verdict at all ${l.failed}; a call failed ${l.callFailed}; truncated ${l.truncated}; repaired ${l.repaired}; partial ${l.partial}; rows without a verdict ${l.missing} of ${l.rows}`,
    ),
  );
  if (r.figures === null)
    return [...out, 'Trial 1 is not whole: no figure is read.', ''].join('\n');
  const { batched, alone, b, decisions: d, live } = r.figures;
  const reading = (name: string, x: BScore['veto']) => [
    `  ${name}: wrong rows removed ${share(x.removed)}; right rows lost ${share(x.lost)}`,
    `    precision of exact ${share(x.precision)}; recall ${share(x.recall)}`,
  ];
  out.push(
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
    '',
    'Decisions, by the rules fixed before the run:',
    `  1. opening: ${d.opening} (${d.falseAccepts} false accepts, ${d.recovered} recovered; the worse of batched and alone)${d.shapesToClose.length > 0 ? `; shapes to close: ${d.shapesToClose.join(', ')}` : ''}`,
    `  2. ordinary unknown rows: the judge's exact is ${d.ordinaryRowsKeepExact ? 'kept' : 'not taken'}`,
    `  3. rules-only exact rows: ${d.rulesExact}`,
  );
  if (r.stability !== null) {
    const s = (name: string, x: Stability) =>
      `  ${name}: ${x.changed} of ${x.rows} rows changed between exact and not over the trials; wrong rows accepted in any trial ${x.wrongEver}`;
    out.push('', 'Stability:', s('set A in batches', r.stability.a), s('set B', r.stability.b));
  }
  return `${out.join('\n')}\n`;
}
