// The structured-output ladder (S§5.7): given a zod schema, an endpoint's capabilities and its wire,
// it picks the rung, asks through the injected call, reads the answer out of the reply, validates it
// with zod and makes at most one repair retry. It never calls an adapter itself: every call, the
// repair included, goes through the caller's function, so the run's budgets gate it (S§2.6), and it
// does no money arithmetic. What it returns is what the model answered, or nothing: a value that
// passed the zod schema and is the one answer the reply held by the extractor's rules (extract.ts),
// never a part of a broken one, one of several, or a batch item two answers disagree on. On a tool
// rung the reply holds one answer only when it calls no other tool and its text reads as no other
// JSON value. It never throws on what a model wrote: every bound on model-written structure (size,
// depth) is checked before anything recursive (zod, a deep comparison) touches it, and what does
// touch it is a loop or bounded by that check (extract.ts, batch.ts).
import { isDeepStrictEqual } from 'node:util';
import type { EndpointCapabilities, LlmWire } from '@agentic-dasher/shared';
import { z } from 'zod';
import {
  type Message,
  type StructuredOutput,
  type SystemBlock,
  type ToolChoice,
  type ToolDefinition,
  textOf,
  toolCallsOf,
  type Usage,
  type WireReply,
} from '../seam/seam.ts';
import {
  assertBatchIds,
  type BatchAnswer,
  type BatchCheck,
  type BatchIssue,
  type BatchSpec,
  checkBatch,
  describeBatch,
  salvageArray,
} from './batch.ts';
import { clip, describeIssues, idList, schemaNames } from './describe.ts';
import {
  canonical,
  depthWithin,
  EXTRACT_LIMITS,
  type ExtractFailure,
  extractJson,
  literalProblem,
  textDepthWithin,
} from './extract.ts';
import { chooseRung, type LadderRung } from './rung.ts';
import { exportSchema, type RelaxedKeyword, type SentSchema, unwrap } from './schema.ts';

// ---- The injected call ----

/** The request pieces the ladder chose; the caller adds the rest (endpoint, effort, output cap). */
export interface StructuredCallRequest {
  /** The caller's system blocks, then the ladder's instruction where the rung needs one. */
  readonly system: readonly SystemBlock[];
  /** The caller's messages, then (on the repair) the reply and the repair message, appended. */
  readonly messages: readonly Message[];
  readonly tools: readonly ToolDefinition[];
  readonly toolChoice: ToolChoice;
  readonly output: StructuredOutput | null;
}

/** A reply with any stop outcome, or no reply, with the caller's reason passed back unchanged. */
export type StructuredCallResult<E> =
  | { readonly ok: true; readonly reply: WireReply }
  | { readonly ok: false; readonly reason: E };

/** Performs one model call under the caller's budgets. It must not reject. */
export type StructuredCall<E> = (
  request: StructuredCallRequest,
) => Promise<StructuredCallResult<E>>;

// ---- Requests and results ----

interface Ask<E> {
  /** The schema's name: the json_schema name or the tool name. 1-64 of `A-Za-z0-9_-`. */
  readonly name: string;
  /** The tool's description on the tool rung. */
  readonly description?: string;
  readonly wire: LlmWire;
  readonly capabilities: EndpointCapabilities;
  readonly system: readonly SystemBlock[];
  readonly messages: readonly Message[];
  readonly call: StructuredCall<E>;
}

export interface StructuredRequest<S extends z.ZodType, E> extends Ask<E> {
  readonly schema: S;
}

export interface StructuredBatchRequest<S extends z.ZodType, E> extends Ask<E> {
  readonly batch: BatchSpec<S>;
}

/**
 * What made a reply unusable (`invalid`): no answer, no JSON value (or a number past 15
 * significant digits or 2^53), not one JSON value alone (or a key given twice, tool calls that
 * differ, a call to another tool, or text giving another value beside the call), a zod failure, or
 * a batch short of ids.
 */
export type InvalidProblem = 'no_value' | 'not_json' | 'ambiguous' | 'schema' | 'batch';

/**
 * Why there is no value. Only `invalid` follows a repair (or comes from it); the others are never
 * repaired. Descriptions are bounded, and only a refusal's carries model text (its own words).
 */
export type StructuredMiss<E> =
  /** The schema cannot be sent on the chosen rung; no call was made. */
  | { readonly kind: 'schema_unsupported'; readonly description: string }
  /** A call produced no reply (a budget stop, a failure, a cancel, an open breaker). */
  | { readonly kind: 'no_reply'; readonly reason: E }
  | {
      readonly kind: 'refusal';
      readonly category: string | null;
      /** The model's explanation, at most 300 characters, cut on a code-point boundary. */
      readonly description: string | null;
    }
  | { readonly kind: 'truncated'; readonly limit: 'max_output_tokens' | 'context_window' }
  | { readonly kind: 'invalid'; readonly problem: InvalidProblem; readonly description: string };

export interface LadderTrace {
  readonly rung: LadderRung;
  readonly repaired: boolean;
  /** Each reply's usage, untouched, in order: the caller sums cost. */
  readonly usage: readonly Usage[];
  /** Keywords a strict schema left out (zod still checked them). */
  readonly relaxed: readonly RelaxedKeyword[];
}

export type StructuredResult<T, E> = LadderTrace &
  (
    | { readonly ok: true; readonly value: T }
    | { readonly ok: false; readonly miss: StructuredMiss<E> }
  );

/**
 * A batch result. `items`, `missingIds`, `complete` and `issues` never contradict one another:
 * every id asked is in exactly one of `items` and `missingIds`; `complete` is "no id missing", and
 * `miss` is null exactly then; no item stands for an id that an issue of the answer it came from
 * says was invalid or given twice differently, or that the two answers disagree on.
 */
export interface StructuredBatchResult<T, E> extends LadderTrace {
  /** The items that stand, in the order the ids were asked; each passed the item schema. */
  readonly items: readonly T[];
  /** Every id asked has an item. Otherwise the result is partial. */
  readonly complete: boolean;
  /** Ids to ask again for, in a new call of the caller's. */
  readonly missingIds: readonly string[];
  /** What was wrong, per id, in both answers, each issue naming the answer it is about. */
  readonly issues: readonly BatchIssue[];
  /** Why the result is partial; null when complete. */
  readonly miss: StructuredMiss<E> | null;
}

// ---- The ladder ----

type Judged<V> =
  | { readonly ok: true; readonly v: V }
  | {
      readonly ok: false;
      readonly problem: InvalidProblem;
      readonly description: string;
      /** What the repair asks for, in fixed words and asked ids; the whole answer by default. */
      readonly scope?: string;
      readonly v: V | null;
    };
type Read =
  | { ok: true; value: unknown }
  | { ok: false; problem: InvalidProblem; description: string };

interface Ran<V, E> {
  readonly trace: LadderTrace;
  readonly miss: StructuredMiss<E> | null;
  /** What each reply's value came to, when it came to anything, in order. */
  readonly judged: readonly V[];
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const AUTO: ToolChoice = { type: 'auto' };
const MAX_EXPLANATION = 300;
const PROBLEM: { readonly [K in ExtractFailure]: readonly [InvalidProblem, string] } = {
  empty: ['no_value', 'the reply holds no answer'],
  not_json: ['not_json', 'the reply holds no JSON value'],
  too_large: ['not_json', `the reply is longer than ${EXTRACT_LIMITS.maxChars} characters`],
  too_deep: ['not_json', `the reply nests deeper than ${EXTRACT_LIMITS.maxDepth} levels`],
  ambiguous: ['ambiguous', 'the reply is not one JSON value alone'],
  inexact_number: [
    'not_json',
    'it holds a number with more than 15 significant digits, or an integer beyond 2^53; write such numbers (ids, amounts) as strings',
  ],
  duplicate_key: ['ambiguous', 'an object in it gives the same key twice'],
};

const missOf = (reason: ExtractFailure): Read => {
  const [problem, description] = PROBLEM[reason];
  return { ok: false, problem, description };
};

/** What a text part beside a tool call can be: it reads as a JSON value, or as none. */
const UNREADABLE_VALUE: ReadonlySet<ExtractFailure> = new Set([
  'too_large',
  'too_deep',
  'inexact_number',
  'duplicate_key',
]);

/**
 * Whether the reply's text, beside a tool call whose arguments are `args` (canonical), gives another
 * answer: a text part, or the parts joined, from which the extractor's three rules read a JSON value
 * that is not alike to the arguments, or one that parses but that the number, key or depth rule
 * refuses (or too long to read), so that likeness cannot be told. Plain prose reads as no value.
 */
function textConflicts(reply: WireReply, args: string): boolean {
  const texts = reply.content.flatMap((p) => (p.type === 'text' ? [p.text] : []));
  const candidates = texts.length > 1 ? [...texts, texts.join('')] : texts;
  return candidates.some((t) => {
    const found = extractJson(t, { preamble: true });
    return found.ok ? canonical(found.value) !== args : UNREADABLE_VALUE.has(found.reason);
  });
}

function readValue(reply: WireReply, rung: LadderRung, name: string, sent: SentSchema): Read {
  if (rung.rung !== 'tool') {
    const found = extractJson(textOf(reply.content), { preamble: sent.preamble });
    return found.ok ? { ok: true, value: found.value } : missOf(found.reason);
  }
  const all = toolCallsOf(reply.content);
  const calls = all.filter((c) => c.name === name);
  const [first] = calls;
  if (first === undefined) {
    return { ok: false, problem: 'no_value', description: `no call to the tool ${name} was made` };
  }
  // The bounds first, on the raw text and then iteratively on the parsed value, before anything
  // recursive (zod, a deep comparison) touches what the model wrote.
  if (
    calls.some(
      (c) =>
        c.rawArguments.length > EXTRACT_LIMITS.maxChars ||
        !textDepthWithin(c.rawArguments, EXTRACT_LIMITS.maxDepth) ||
        (c.argumentsParsed && !depthWithin(c.arguments, EXTRACT_LIMITS.maxDepth)),
    )
  ) {
    return { ok: false, problem: 'not_json', description: 'the arguments are too large or deep' };
  }
  const args = calls.map((c) => (c.argumentsParsed ? canonical(c.arguments) : null));
  if (!first.argumentsParsed || args.includes(null)) {
    return { ok: false, problem: 'not_json', description: 'the arguments are not a JSON object' };
  }
  if (new Set(args).size > 1) {
    const description = `the tool ${name} was called ${calls.length} times with different arguments`;
    return { ok: false, problem: 'ambiguous', description };
  }
  for (const c of calls) {
    const problem = literalProblem(c.rawArguments);
    if (problem !== null) return missOf(problem);
  }
  if (all.length > calls.length) {
    const description = `the reply also calls a tool other than ${name}`;
    return { ok: false, problem: 'ambiguous', description };
  }
  if (textConflicts(reply, args[0] as string)) {
    const description = `the reply's text gives a JSON value other than the arguments of ${name}`;
    return { ok: false, problem: 'ambiguous', description };
  }
  return { ok: true, value: first.arguments };
}

/** The text a truncated reply carries, for the salvage of a batch: on the tool rung, one call only. */
function cutText(reply: WireReply, rung: LadderRung, name: string): string {
  if (rung.rung !== 'tool') return textOf(reply.content);
  const calls = toolCallsOf(reply.content).filter((c) => c.name === name);
  return calls.length === 1 ? (calls[0]?.rawArguments ?? '') : '';
}

const jsonInstruction = (schema: string) =>
  `Answer with one JSON value that matches this JSON Schema, and nothing else (no prose, no code fence):\n${schema}`;

function piecesFor(rung: LadderRung, sent: SentSchema, ask: Ask<unknown>) {
  const { name, system } = ask;
  const base = { system, tools: [] as ToolDefinition[], toolChoice: AUTO, output: null };
  switch (rung.rung) {
    case 'json_schema':
      return { ...base, output: { rung: 'json_schema', name, schema: sent.schema } as const };
    case 'json_object':
      return {
        ...base,
        system: [...system, { text: jsonInstruction(JSON.stringify(sent.schema)) }],
        output: { rung: 'json_object', name, schema: sent.schema } as const,
      };
    case 'tool': {
      const description = ask.description ?? 'Give the answer as the arguments of this tool.';
      return {
        ...base,
        system: [...system, { text: `Answer by calling the tool ${name} exactly once.` }],
        tools: [{ name, description, inputSchema: sent.schema, strict: rung.strict }],
        toolChoice: rung.forced ? ({ type: 'tool', name } as const) : AUTO,
      };
    }
    case 'text':
      return {
        ...base,
        system: [...system, { text: jsonInstruction(JSON.stringify(sent.schema)) }],
      };
  }
}

/**
 * What goes after the reply on the repair: an error result for each tool call it made (both wires
 * require one), and a user message unless the tool rung's own call carries the word. The words are
 * fixed, the schema's names and asked ids (`problem`, `scope`), and the tool's name. Each result
 * goes back under its call's id and name as the reply gave them: those are the protocol's (the
 * wire pairs a result with its call by them), so they are neither rewritten nor capped.
 */
function repairMessages(
  reply: WireReply,
  rung: LadderRung,
  name: string,
  problem: string,
  scope: string,
): Message[] {
  const what = problem.replace(/\.$/, '');
  const calls = toolCallsOf(reply.content);
  const results: Message[] = calls.map((c) => ({
    role: 'tool_result',
    callId: c.id,
    name: c.name,
    content: `Not accepted: ${what}. Call ${name} once, with ${scope} as its arguments.`,
    isError: true,
  }));
  if (rung.rung === 'tool' && calls.length > 0) return results;
  const again =
    rung.rung === 'tool'
      ? `Call the tool ${name} exactly once, with ${scope} as its arguments.`
      : `Reply with ${scope}. Write the JSON value alone, nothing before or after it.`;
  const text = `Your previous answer could not be used: ${what}. ${again}`;
  return [...results, { role: 'user', content: [{ type: 'text', text }] }];
}

async function climb<V, E>(
  ask: Ask<E>,
  schema: z.ZodType,
  judge: (raw: unknown, sent: SentSchema, answer: BatchAnswer, rung: LadderRung) => Judged<V>,
  salvage: ((text: string, answer: BatchAnswer) => V) | null,
): Promise<Ran<V, E>> {
  if (!NAME.test(ask.name)) {
    throw new RangeError(`a structured-output name is 1-64 of A-Za-z0-9_- (${clip(ask.name, 80)})`);
  }
  const rung = chooseRung(ask.wire, ask.capabilities);
  const exported = exportSchema(schema, { strict: rung.strict, wrap: true });
  const usage: Usage[] = [];
  const trace = { rung, repaired: false, usage, relaxed: exported.ok ? exported.sent.relaxed : [] };
  const judged: V[] = [];
  const end = (miss: StructuredMiss<E> | null): Ran<V, E> => ({
    trace: { ...trace },
    miss,
    judged,
  });
  if (!exported.ok) return end({ kind: 'schema_unsupported', description: exported.reason });
  const sent = exported.sent;
  const pieces = piecesFor(rung, sent, ask);
  let messages = ask.messages;
  for (let attempt = 0; ; attempt++) {
    const answer: BatchAnswer = attempt === 0 ? 'first' : 'repair';
    const result = await ask.call({ ...pieces, messages });
    if (!result.ok) return end({ kind: 'no_reply', reason: result.reason });
    const reply = result.reply;
    usage.push(reply.usage);
    const stop = reply.stop;
    if (stop.kind === 'refusal') {
      const description =
        stop.explanation === null ? null : clip(stop.explanation, MAX_EXPLANATION);
      return end({ kind: 'refusal', category: stop.category, description });
    }
    if (stop.kind === 'truncated') {
      if (salvage !== null) judged.push(salvage(cutText(reply, rung, ask.name), answer));
      return end({ kind: 'truncated', limit: stop.limit });
    }
    const read = readValue(reply, rung, ask.name, sent);
    const j: Judged<V> = read.ok ? judge(read.value, sent, answer, rung) : { ...read, v: null };
    if (j.v !== null) judged.push(j.v);
    if (j.ok) return end(null);
    if (attempt > 0) {
      return end({ kind: 'invalid', problem: j.problem, description: j.description });
    }
    const scope = j.scope ?? 'the corrected answer';
    messages = [
      ...messages,
      { role: 'assistant', content: reply.content },
      ...repairMessages(reply, rung, ask.name, j.description, scope),
    ];
    trace.repaired = true;
  }
}

/** Asks for one value of `schema`. */
export async function askStructured<S extends z.ZodType, E>(
  request: StructuredRequest<S, E>,
): Promise<StructuredResult<z.output<S>, E>> {
  const { schema } = request;
  const names = schemaNames(schema);
  const ran = await climb<{ value: z.output<S> }, E>(
    request,
    schema,
    (raw, sent, _answer, rung) => {
      const value = unwrap(raw, sent);
      const parsed = schema.safeParse(value);
      // A root that can itself be the wrapper-shaped object: where no strict mode enforced the
      // wrapper, the reply is read both ways. One valid, or both valid and equal, is the answer;
      // both valid and different is no single answer.
      if (value !== raw && !rung.strict) {
        const asIs = schema.safeParse(raw);
        if (asIs.success && parsed.success && !isDeepStrictEqual(asIs.data, parsed.data)) {
          const description = 'the reply reads two ways: as the wrapper, and as the value itself';
          return { ok: false, problem: 'ambiguous', description, v: null };
        }
        if (asIs.success) return { ok: true, v: { value: asIs.data } };
      }
      if (parsed.success) return { ok: true, v: { value: parsed.data } };
      const description = describeIssues(parsed.error, sent.wrapKey ?? '', names);
      return { ok: false, problem: 'schema', description, v: null };
    },
    null,
  );
  const done = ran.judged.at(-1);
  if (ran.miss === null && done !== undefined) return { ...ran.trace, ok: true, value: done.value };
  const miss = ran.miss ?? { kind: 'invalid', problem: 'schema', description: 'no value' };
  return { ...ran.trace, ok: false, miss };
}

interface Merged<T> {
  readonly items: readonly T[];
  readonly missingIds: readonly string[];
  readonly conflicts: readonly BatchIssue[];
}

/**
 * The items that stand after the first answer and the repair, per id: an id that stood after the
 * first answer keeps its item unless the repair gives it differently or invalidly (then neither
 * stands: `conflicting_answers`); any other id takes the repair's valid item, or is missing.
 */
function merge<T>(
  ids: readonly string[],
  first: BatchCheck<T> | undefined,
  repair: BatchCheck<T> | undefined,
): Merged<T> {
  const items: T[] = [];
  const missingIds: string[] = [];
  const conflicts: BatchIssue[] = [];
  for (const id of ids) {
    const before = first?.sent.get(id);
    let from = before !== undefined ? first : repair;
    if (before !== undefined && repair?.mentioned.has(id) && repair.sent.get(id) !== before) {
      from = undefined;
      const description = `id ${JSON.stringify(clip(id, 64))} was answered differently in the first answer and the repair`;
      conflicts.push({
        kind: 'conflicting_answers',
        answer: 'repair',
        id,
        index: null,
        description,
      });
    }
    if (from?.items.has(id)) items.push(from.items.get(id) as T);
    else missingIds.push(id);
  }
  return { items, missingIds, conflicts };
}

/** A batch of no ids: complete and empty, with no call made (the name is checked as for any ask). */
function emptyBatch<S extends z.ZodType, E>(
  request: StructuredBatchRequest<S, E>,
): StructuredBatchResult<z.output<S>, E> {
  if (!NAME.test(request.name)) {
    throw new RangeError(
      `a structured-output name is 1-64 of A-Za-z0-9_- (${clip(request.name, 80)})`,
    );
  }
  const rung = chooseRung(request.wire, request.capabilities);
  const exported = exportSchema(z.array(request.batch.item), { strict: rung.strict, wrap: true });
  return {
    rung,
    repaired: false,
    usage: [],
    relaxed: exported.ok ? exported.sent.relaxed : [],
    items: [],
    complete: true,
    missingIds: [],
    issues: [],
    miss: null,
  };
}

/**
 * Asks for one item of `batch.item` per id in `batch.ids` (asked for as `{"items": […]}`, the bare
 * array taken too). The repair is spent on a wrong count, and asks only for the ids still needed
 * (missing, invalid, or given twice differently): a resend of the whole batch risked losing good
 * answers, since a borderline verdict that flips in the resend withdraws both. In the repair's
 * answer an item for an id asked for again is judged as in the first; an item for an id that
 * already stands is ignored when alike and withdraws both when it differs; an unknown id is dropped
 * and reported. A cut answer gives its complete items (`salvageArray`). The ladder does not loop:
 * missing ids are the caller's to ask again. A batch of no ids is complete at once, with no call.
 */
export async function askStructuredBatch<S extends z.ZodType, E>(
  request: StructuredBatchRequest<S, E>,
): Promise<StructuredBatchResult<z.output<S>, E>> {
  const { batch } = request;
  const n = batch.ids.length;
  assertBatchIds(batch.ids);
  if (n === 0) return emptyBatch(request);
  const names = schemaNames(batch.item);
  let first: BatchCheck<z.output<S>> | undefined;
  const ran = await climb<BatchCheck<z.output<S>>, E>(
    request,
    z.array(batch.item),
    (raw, sent, answer) => {
      const value = unwrap(raw, sent);
      if (!Array.isArray(value)) {
        const description = 'expected an array, alone or as {"items": [...]}';
        return { ok: false, problem: 'schema', description, v: null };
      }
      const check = checkBatch(batch, value, answer, names);
      if (answer === 'first') first = check;
      const m =
        answer === 'first' ? merge(batch.ids, check, undefined) : merge(batch.ids, first, check);
      if (m.missingIds.length === 0) return { ok: true, v: check };
      const description = describeBatch(check, m.items.length, n);
      const scope = `items for these ids only: ${idList(m.missingIds)}`;
      return { ok: false, problem: 'batch', description, scope, v: check };
    },
    (text, answer) => checkBatch(batch, salvageArray(text), answer, names),
  );
  const firstCheck = ran.judged.find((c) => c.answer === 'first');
  const repair = ran.judged.find((c) => c.answer === 'repair');
  const m = merge(batch.ids, firstCheck, repair);
  const complete = m.missingIds.length === 0;
  const short = {
    kind: 'invalid',
    problem: 'batch',
    description: `valid items for ${m.items.length} of the ${n} ids asked; missing: ${idList(m.missingIds)}`,
  } as const;
  const keep = ran.miss !== null && !(ran.miss.kind === 'invalid' && ran.miss.problem === 'batch');
  return {
    ...ran.trace,
    items: m.items,
    complete,
    missingIds: m.missingIds,
    issues: [...(firstCheck?.issues ?? []), ...(repair?.issues ?? []), ...m.conflicts],
    miss: complete ? null : keep ? ran.miss : short,
  };
}
