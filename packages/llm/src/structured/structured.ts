// The structured-output ladder (S§5.7): given a zod schema, an endpoint's capabilities and its wire,
// it picks the rung, asks through the injected call, reads the answer out of the reply, validates it
// with zod and makes at most one repair retry. It never calls an adapter itself: every call, the
// repair included, goes through the caller's function, so the run's budgets gate it (S§2.6), and it
// does no money arithmetic. What it returns is what the model answered, or nothing: a value that
// passed the zod schema and is the one answer the reply held, never a part of a broken one, one of
// two that differ, or a batch item two answers disagree on.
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
  assertDistinctIds,
  type BatchAnswer,
  type BatchCheck,
  type BatchIssue,
  type BatchSpec,
  checkBatch,
  describeBatch,
  salvageArray,
} from './batch.ts';
import { clip, describeIssues, schemaNames } from './describe.ts';
import { canonical, depthWithin, EXTRACT_LIMITS, extractJson, numbersExact } from './extract.ts';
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
 * What made a reply unusable (`invalid`): no answer, no JSON (or an integer it cannot read
 * exactly), several differing JSON values, a zod failure, or a batch short of ids.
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
const INEXACT =
  'it holds an integer too large to be read exactly; write such numbers (ids, amounts) as strings';
const EXTRACT_PROBLEM = {
  empty: ['no_value', 'the reply holds no answer'],
  not_found: ['not_json', 'the reply holds no complete JSON object or array'],
  too_large: ['not_json', `the reply is longer than ${EXTRACT_LIMITS.maxChars} characters`],
  too_deep: ['not_json', `the reply nests deeper than ${EXTRACT_LIMITS.maxDepth} levels`],
  ambiguous: ['ambiguous', 'the reply holds more than one JSON value, and they differ'],
  inexact_number: ['not_json', INEXACT],
} as const;

function readValue(reply: WireReply, rung: LadderRung, name: string, sent: SentSchema): Read {
  if (rung.rung !== 'tool') {
    const found = extractJson(textOf(reply.content));
    if (found.ok) return { ok: true, value: unwrap(found.value, sent) };
    const [problem, description] = EXTRACT_PROBLEM[found.reason];
    return { ok: false, problem, description };
  }
  const calls = toolCallsOf(reply.content).filter((c) => c.name === name);
  const [first] = calls;
  if (first === undefined) {
    return { ok: false, problem: 'no_value', description: `no call to the tool ${name} was made` };
  }
  const args = calls.map((c) => (c.argumentsParsed ? canonical(c.arguments) : null));
  if (!first.argumentsParsed || args.includes(null)) {
    return { ok: false, problem: 'not_json', description: 'the arguments are not a JSON object' };
  }
  if (new Set(args).size > 1) {
    const description = `the tool ${name} was called ${calls.length} times with different arguments`;
    return { ok: false, problem: 'ambiguous', description };
  }
  if (
    calls.some((c) => c.rawArguments.length > EXTRACT_LIMITS.maxChars) ||
    !depthWithin(first.arguments, EXTRACT_LIMITS.maxDepth)
  ) {
    return { ok: false, problem: 'not_json', description: 'the arguments are too large or deep' };
  }
  if (!calls.every((c) => numbersExact(c.rawArguments))) {
    return { ok: false, problem: 'not_json', description: INEXACT };
  }
  return { ok: true, value: unwrap(first.arguments, sent) };
}

/** The text a truncated reply carries, for the salvage of a batch. */
function cutText(reply: WireReply, rung: LadderRung, name: string): string {
  if (rung.rung !== 'tool') return textOf(reply.content);
  return toolCallsOf(reply.content).find((c) => c.name === name)?.rawArguments ?? '';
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
 * require one), and a user message unless the tool rung's own call carries the word. Built only
 * from `problem` (fixed words and the schema's names) and the tool's name.
 */
function repairMessages(
  reply: WireReply,
  rung: LadderRung,
  name: string,
  problem: string,
): Message[] {
  const what = problem.replace(/\.$/, '');
  const calls = toolCallsOf(reply.content);
  const results: Message[] = calls.map((c) => ({
    role: 'tool_result',
    callId: c.id,
    name: c.name,
    content: `Not accepted: ${what}. Call ${name} once, with the complete corrected arguments.`,
    isError: true,
  }));
  if (rung.rung === 'tool' && calls.length > 0) return results;
  const again =
    rung.rung === 'tool'
      ? `Call the tool ${name} exactly once; its arguments are the answer.`
      : 'Reply again with the corrected answer alone: one JSON value, nothing else.';
  const text = `Your previous answer could not be used: ${what}. ${again}`;
  return [...results, { role: 'user', content: [{ type: 'text', text }] }];
}

async function climb<V, E>(
  ask: Ask<E>,
  schema: z.ZodType,
  judge: (value: unknown, sent: SentSchema, answer: BatchAnswer) => Judged<V>,
  salvage: ((text: string, sent: SentSchema, answer: BatchAnswer) => V) | null,
): Promise<Ran<V, E>> {
  if (!NAME.test(ask.name)) {
    throw new RangeError(`a structured-output name is 1-64 of A-Za-z0-9_- (${clip(ask.name, 80)})`);
  }
  const rung = chooseRung(ask.wire, ask.capabilities);
  const exported = exportSchema(schema, { strict: rung.strict, wrap: rung.rung !== 'text' });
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
      if (salvage !== null) judged.push(salvage(cutText(reply, rung, ask.name), sent, answer));
      return end({ kind: 'truncated', limit: stop.limit });
    }
    const read = readValue(reply, rung, ask.name, sent);
    const j: Judged<V> = read.ok ? judge(read.value, sent, answer) : { ...read, v: null };
    if (j.v !== null) judged.push(j.v);
    if (j.ok) return end(null);
    if (attempt > 0) {
      return end({ kind: 'invalid', problem: j.problem, description: j.description });
    }
    messages = [
      ...messages,
      { role: 'assistant', content: reply.content },
      ...repairMessages(reply, rung, ask.name, j.description),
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
    (value, sent) => {
      const parsed = schema.safeParse(value);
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

/**
 * Asks for one item of `batch.item` per id in `batch.ids` (an array; wrapped as `{"items": […]}`
 * where the rung needs an object). The repair is spent on a wrong count; a cut answer gives its
 * complete items. After a repair, per id:
 * - the repair does not mention it: the first answer's valid item stands;
 * - the repair answered it invalidly or twice differently: nothing stands (never refilled);
 * - both answered it validly and differently (`conflicting_answers`): nothing stands;
 * - otherwise the repair's item stands.
 * The ladder does not loop: missing ids are the caller's to ask again.
 */
export async function askStructuredBatch<S extends z.ZodType, E>(
  request: StructuredBatchRequest<S, E>,
): Promise<StructuredBatchResult<z.output<S>, E>> {
  const { batch } = request;
  assertDistinctIds(batch.ids);
  const names = schemaNames(batch.item);
  const ran = await climb<BatchCheck<z.output<S>>, E>(
    request,
    z.array(batch.item),
    (value, sent, answer) => {
      if (!Array.isArray(value)) {
        const where = sent.wrapKey === null ? '' : ` under "${sent.wrapKey}"`;
        return { ok: false, problem: 'schema', description: `expected an array${where}`, v: null };
      }
      const check = checkBatch(batch, value, answer, names);
      if (check.missing.length === 0) return { ok: true, v: check };
      const description = describeBatch(check, batch.ids.length);
      return { ok: false, problem: 'batch', description, v: check };
    },
    (text, sent, answer) =>
      checkBatch(
        batch,
        salvageArray(text, sent.wrapKey === 'items' ? 'items' : null),
        answer,
        names,
      ),
  );
  const first = ran.judged.find((c) => c.answer === 'first');
  const repair = ran.judged.find((c) => c.answer === 'repair');
  const items: z.output<S>[] = [];
  const missingIds: string[] = [];
  const conflicts: BatchIssue[] = [];
  for (const id of batch.ids) {
    let from: BatchCheck<z.output<S>> | undefined = first;
    if (repair?.mentioned.has(id)) {
      from = repair;
      const before = first?.sent.get(id);
      const after = repair.sent.get(id);
      if (before !== undefined && after !== undefined && before !== after) {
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
    }
    if (from?.items.has(id)) items.push(from.items.get(id) as z.output<S>);
    else missingIds.push(id);
  }
  const complete = missingIds.length === 0;
  const fallback = {
    kind: 'invalid',
    problem: 'batch',
    description: `valid items for ${items.length} of the ${batch.ids.length} ids asked`,
  } as const;
  return {
    ...ran.trace,
    items,
    complete,
    missingIds,
    issues: [...(first?.issues ?? []), ...(repair?.issues ?? []), ...conflicts],
    miss: complete ? null : (ran.miss ?? fallback),
  };
}
