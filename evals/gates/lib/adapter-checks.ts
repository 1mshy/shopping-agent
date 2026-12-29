// Gate "the native adapter", its live clauses, as functions of the records alone. The costs are
// recomputed from the usage the wire stated (tap.ts), on the drill's own card (ledger.ts).
import { SENTENCES } from '../../../apps/server/src/chat/sentences.ts';
import { requestRuleViolations } from '../../../packages/llm/src/index.ts';
import type { EndpointPrices } from '../../../packages/shared/src/index.ts';
import { type Check, check } from './checks.ts';
import { CARD, handCost } from './ledger.ts';
import {
  type AttemptShot,
  CARD_PRICES,
  type ChatUnit,
  type SearchUnit,
  type SetupRecord,
  type StepShot,
  type TruncationUnit,
  type UnitRecord,
} from './live.ts';
import type { WireCall } from './tap.ts';
import { WRITTEN_NOTE, writtenLine } from './written.ts';

const firstOf = (...broken: readonly (string | false | null)[]): string | null =>
  broken.find((b): b is string => typeof b === 'string') ?? null;

/** Of the plan's words: "cost equals a hand calculation for 10 calls". */
export const COST_CALLS = 10;

interface Pair {
  readonly where: string;
  readonly call: WireCall;
  readonly step: StepShot | null;
  readonly attempt: AttemptShot | null;
}
/** Each wholly read reply with the attempt that recorded it, by the provider's id of the reply. */
function pairs(units: readonly UnitRecord[]): Pair[] {
  return units.flatMap((u) =>
    u.calls
      .filter((c) => c.ended === 'whole')
      .map((call, i) => {
        const has = (a: AttemptShot) => a.responseId !== null && a.responseId === call.responseId;
        const step = u.steps.find((s) => s.attempts.some(has)) ?? null;
        const attempt = step?.attempts.find(has) ?? null;
        return { where: `${u.key} reply ${i + 1} (${call.asks})`, call, step, attempt };
      }),
  );
}

/** Whether the prices an endpoint was saved with say what the drill's card says. */
function cardProblem(prices: EndpointPrices | null): string | null {
  if (prices === null) return 'it was saved with no whole price';
  if (prices.currency !== 'USD') return `its currency is ${prices.currency}`;
  const long = prices.longPrompt;
  if (long !== null && long.aboveInputTokens < CARD.upToPromptTokens) {
    return `another card starts at ${long.aboveInputTokens} tokens`;
  }
  const of = CARD_PRICES.standard;
  const wrong = (Object.keys(of) as (keyof typeof of)[]).find((k) => prices.standard[k] !== of[k]);
  return wrong === undefined ? null : `${wrong} is ${prices.standard[wrong]}, not ${of[wrong]}`;
}

export function cardCheck(setups: readonly SetupRecord[]): Check {
  return check(
    'the_saved_prices_are_the_drills_card',
    'endpoints saved',
    setups.flatMap((s, i) =>
      s.prices.map(({ role, prices }) => ({
        where: `setup ${i + 1}, ${role}`,
        broke: cardProblem(prices),
      })),
    ),
  );
}

export function costCheck(units: readonly UnitRecord[]): Check {
  return {
    ...check(
      'recorded_cost_equals_the_hand_calculation',
      'replies read whole',
      pairs(units).map(({ where, call, step, attempt }) => {
        const byHand = call.usage === null ? null : handCost(call.usage);
        return {
          where,
          broke: firstOf(
            byHand === null && 'its usage was not stated, or is past the card',
            attempt === null && 'no step of the record holds it',
            attempt !== null &&
              (attempt.costSource !== 'settings' || attempt.currency !== 'USD') &&
              `its cost is from ${attempt.costSource} in ${attempt.currency}`,
            attempt !== null &&
              attempt.costNanos !== byHand &&
              `recorded ${attempt.costNanos} nano-dollars, by hand ${byHand}`,
            step?.attempts.length === 1 &&
              step.costNanos !== byHand &&
              `its step's row says ${step.costNanos} nano-dollars, by hand ${byHand}`,
          ),
        };
      }),
    ),
    needs: COST_CALLS,
  };
}

export function reasoningCheck(units: readonly UnitRecord[]): Check {
  return check(
    'reasoning_tokens_are_recorded_where_a_call_thought',
    'replies that held a thinking block or stated thinking tokens',
    pairs(units)
      .filter(({ call }) => call.thought)
      .map(({ where, call, step, attempt }) => ({
        where,
        broke: firstOf(
          attempt === null && 'no step of the record holds it',
          attempt !== null &&
            !((attempt.reasoningTokens ?? 0) > 0) &&
            `recorded ${attempt.reasoningTokens}`,
          attempt !== null &&
            attempt.reasoningTokens !== call.usage?.thinking &&
            `recorded ${attempt.reasoningTokens}, the wire said ${call.usage?.thinking}`,
          step?.attempts.length === 1 &&
            step.reasoningTokens !== attempt?.reasoningTokens &&
            `its step's row says ${step.reasoningTokens}`,
        ),
      })),
  );
}

/**
 * What a request must never carry (S§5.7), written here beside the product's own function: that one
 * also stands between the adapter and the wire, so a word lost from it would be missed twice.
 */
const NEVER_SENT = ['temperature', 'top_p', 'top_k'] as const;
export function neverSent(body: unknown): string[] {
  const b = body as {
    messages?: readonly { role?: unknown }[];
    thinking?: { type?: unknown };
  } & Record<string, unknown>;
  return [
    ...NEVER_SENT.filter((word) => word in b).map((word) => `it carries ${word}`),
    ...(b.messages?.at(-1)?.role === 'assistant' ? ['its last message is the assistant’s'] : []),
    ...(b.thinking?.type === 'enabled' || JSON.stringify(b.thinking ?? {}).includes('budget_tokens')
      ? ['it carries a thinking budget']
      : []),
  ];
}

/** S§5.7: no sampling parameter, no prefill, no thinking budget, on every body that left. */
export function ruleCheck(records: readonly { readonly calls: readonly WireCall[] }[]): Check {
  return check(
    'no_request_breaks_the_rules',
    'request bodies as sent, the probes among them',
    records
      .flatMap((r) => r.calls)
      .map((c, i) => ({
        where: `${c.unit} request ${i + 1}`,
        broke: [...neverSent(c.body), ...requestRuleViolations(c.body)].join('; ') || null,
      })),
  );
}

function searchesCheck(units: readonly SearchUnit[]): Check {
  return check(
    'searches_made_both_model_steps',
    'searches',
    units.map((u) => {
      const answered = (role: string) =>
        u.steps.some((s) => s.role === role && s.attempts.at(-1)?.replied === true);
      return {
        where: u.key,
        broke: firstOf(
          u.search.status !== 'completed' && `ended ${u.search.status}`,
          !answered('planner') && 'the interpret step has no reply',
          !answered('judge') && 'the judge step has no reply',
          u.search.modelSteps.length > 0 && 'a model step was lost',
        ),
      };
    }),
  );
}

/** An attempt before the truncated reply (an overload, say) is no retry of it; one after it is. */
function truncationCheck(units: readonly TruncationUnit[]): Check {
  return check(
    'truncation_is_typed_and_not_retried',
    'calls given too few output tokens',
    units.map((u) => {
      const at = u.calls.findIndex((c) => c.stopReason === 'max_tokens');
      const attempts = u.steps.flatMap((s) => s.attempts);
      const typed = attempts.findIndex((a) => a.ended === 'truncated');
      return {
        where: u.key,
        broke: firstOf(
          at < 0 && 'the wire never said max_tokens',
          at < u.calls.length - 1 && 'a request was sent after it',
          u.outcome !== 'truncated:max_output_tokens' && `its outcome is ${u.outcome}`,
          typed < 0 && 'no attempt of the record says truncated',
          typed < attempts.length - 1 && 'an attempt was recorded after it',
          u.breakerFailures.planner !== 0 && 'it counted against the breaker',
        ),
      };
    }),
    'through the ladder, the harness, the adapter and the recorder; no step of a search and no chat was truncated',
  );
}

/** The chat's own calls of a conversation, in order, with the message each answered. */
export function chatTurns(u: ChatUnit) {
  return u.messages.flatMap((m, i) =>
    u.calls
      .slice(m.firstCall, m.callsEnd)
      .filter((c) => c.asks === 'chat' && c.ended === 'whole')
      .map((c) => ({
        message: i + 1,
        cacheWrite: c.usage?.cacheWrite ?? null,
        cacheRead: c.usage?.cacheRead ?? null,
      })),
  );
}

/**
 * The plan's words are "above zero on a repeated prefix". Every later call of a conversation repeats
 * it, so more than half of them must read some: one hit would also pass an adapter whose prefix
 * changes from turn to turn, and all of them would fail the drill for a miss of the provider's cache,
 * which promises no hit.
 */
function cacheCheck(units: readonly ChatUnit[]): Check {
  const turns = units.map((u) => ({ where: u.key, later: chatTurns(u).slice(1) }));
  const later = turns.flatMap((t) => t.later);
  const read = later.filter((t) => (t.cacheRead ?? 0) > 0).length;
  return {
    name: 'later_chat_turns_read_the_cache',
    of: "chat calls after a conversation's first",
    n: later.length,
    violations: turns
      .map((t) => ({ ...t, hits: t.later.filter((l) => (l.cacheRead ?? 0) > 0).length }))
      .filter((t) => t.later.length > 0 && t.hits * 2 <= t.later.length)
      .map((t) => `${t.where}: ${t.hits} of its ${t.later.length} later calls read a cached token`),
    note: `${read} of ${later.length} read some, more than half must; the cached prefix is the tools and the system text`,
  };
}

export const ofKind = <K extends UnitRecord['kind']>(units: readonly UnitRecord[], kind: K) =>
  units.filter((u): u is Extract<UnitRecord, { kind: K }> => u.kind === kind);

export function adapterChecks(
  setups: readonly SetupRecord[],
  units: readonly UnitRecord[],
): Check[] {
  return [
    searchesCheck(ofKind(units, 'search')),
    cacheCheck(ofKind(units, 'chat')),
    reasoningCheck(units),
    costCheck(units),
    cardCheck(setups),
    truncationCheck(ofKind(units, 'truncation')),
    ruleCheck([...setups, ...units]),
  ];
}

const FIXED = Object.values(SENTENCES);
/** Of a record made before a message had a `written`. */
const NOT_KEPT =
  'the record holds nothing of what the model wrote: it was made before that was kept';
export function adapterNotes(units: readonly UnitRecord[]): string[] {
  return ofKind(units, 'chat').flatMap((u) => {
    const own = u.messages.filter(
      (m) => m.reply !== null && !FIXED.some((s) => m.reply?.startsWith(s)),
    );
    const kept = u.messages.some((m) => m.written !== undefined);
    return [
      `  ${u.key}: ${own.length} of ${u.messages.length} replies are the model's own words, the others a fixed sentence`,
      ...u.messages.flatMap((m, i) =>
        m.written === undefined ? [] : [`    message ${i + 1}: ${writtenLine(m.written)}`],
      ),
      `    ${kept ? WRITTEN_NOTE : NOT_KEPT}`,
      ...chatTurns(u).map(
        (t, i) =>
          `    call ${i + 1} (message ${t.message}): cache write ${t.cacheWrite}, cache read ${t.cacheRead}`,
      ),
    ];
  });
}

/** The scripted refusals (refusal.ts): never a live result. */
export function refusalChecks(units: readonly RefusalShot[]): Check[] {
  return [
    check(
      'a_refusal_is_typed_and_not_retried',
      'scripted refusals, through a search',
      units.map(({ step, unit }) => {
        const role = step === 'interpret' ? 'planner' : 'judge';
        const calls = unit.calls.filter((c) => c.asks === step);
        const steps = unit.steps.filter((s) => s.role === role);
        return {
          where: step,
          broke: firstOf(
            calls.length !== 1 && `${calls.length} requests were sent`,
            steps.length !== 1 && `${steps.length} steps were recorded`,
            steps[0]?.finishReasons.join() !== 'refusal' &&
              `its finish reason is ${steps[0]?.finishReasons.join() || 'absent'}`,
            steps[0]?.attempts.length !== 1 && `${steps[0]?.attempts.length} attempts were made`,
            steps[0]?.attempts[0]?.ended !== 'refusal' &&
              `its record says ${steps[0]?.attempts[0]?.ended}`,
            unit.breakerFailures[role] !== 0 && 'it counted against the breaker',
          ),
        };
      }),
    ),
    check(
      'the_search_goes_on_without_the_step',
      'searches with a refused step',
      units.map(({ step, unit }) => ({
        where: step,
        broke: firstOf(
          unit.search.status !== 'completed' && `ended ${unit.search.status}`,
          !unit.search.rows.some((r) => r.priceMinor !== null) && 'no row with a price',
          !unit.search.modelSteps.some((m) => m.step === step && m.ended === 'failed') &&
            'the step is not recorded as lost',
        ),
      })),
    ),
  ];
}
export interface RefusalShot {
  readonly step: 'interpret' | 'judge';
  readonly unit: SearchUnit;
}
