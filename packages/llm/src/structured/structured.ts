// The structured-output ladder (S§5.7): given a zod schema, an endpoint's capabilities and its wire,
// it picks the rung, asks through the injected call, reads the answer out of the reply, validates it
// with zod and makes at most one repair retry. It never calls an adapter itself: every call, the
// repair included, goes through the caller's function, so the run's budgets gate it (S§2.6), and it
// does no money arithmetic. Whatever the rung, a value returned has passed the zod schema.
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
  type BatchCheck,
  type BatchIssue,
  type BatchSpec,
  checkBatch,
  describeBatch,
  salvageArray,
} from './batch.ts';
import { clip, describeIssues } from './describe.ts';
import { depthWithin, EXTRACT_LIMITS, extractJson } from './extract.ts';
import { chooseRung, type LadderRung } from './rung.ts';
import { exportSchema, type RelaxedKeyword, type SentSchema } from './schema.ts';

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
 * Why there is no value. Only `invalid` follows a repair (or comes from it); the others are never
 * repaired. Descriptions are bounded and never echo the model's output beyond a capped slice.
 */
export type StructuredMiss<E> =
  /** The schema cannot be sent on the chosen rung; no call was made. */
  | { readonly kind: 'schema_unsupported'; readonly description: string }
  /** A call produced no reply (a budget stop, a failure, a cancel, an open breaker). */
  | { readonly kind: 'no_reply'; readonly reason: E }
  | {
      readonly kind: 'refusal';
      readonly category: string | null;
      /** The model's explanation, at most 300 characters. */
      readonly description: string | null;
    }
  | { readonly kind: 'truncated'; readonly limit: 'max_output_tokens' | 'context_window' }
  | {
      readonly kind: 'invalid';
      readonly problem: 'no_value' | 'not_json' | 'schema' | 'batch';
      readonly description: string;
    };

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

export interface StructuredBatchResult<T, E> extends LadderTrace {
  /** The items that stand, in the order the ids were asked; each passed the item schema. */
  readonly items: readonly T[];
  /** Every id asked has an item. Otherwise the result is partial. */
  readonly complete: boolean;
  /** Ids to ask again for, in a new call of the caller's. */
  readonly missingIds: readonly string[];
  /** What was wrong with the last answer read, per id. */
  readonly issues: readonly BatchIssue[];
  /** Why the result is partial; null when complete. */
  readonly miss: StructuredMiss<E> | null;
}

// ---- The ladder ----

type Problem = 'no_value' | 'not_json' | 'schema' | 'batch';
type Judged<V> =
  | { readonly ok: true; readonly v: V }
  | {
      readonly ok: false;
      readonly problem: Problem;
      readonly description: string;
      readonly v: V | null;
    };
type Read = { ok: true; value: unknown } | { ok: false; problem: Problem; description: string };

interface Ran<V, E> {
  readonly trace: LadderTrace;
  readonly miss: StructuredMiss<E> | null;
  /** What each reply's value came to, when it came to anything, in order. */
  readonly judged: readonly V[];
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const AUTO: ToolChoice = { type: 'auto' };
const MAX_EXPLANATION = 300;
const EXTRACT_PROBLEM = {
  empty: ['no_value', 'the reply holds no answer'],
  not_found: ['not_json', 'the reply holds no JSON object or array'],
  too_large: ['not_json', `the reply is longer than ${EXTRACT_LIMITS.maxChars} characters`],
  too_deep: ['not_json', `the reply nests deeper than ${EXTRACT_LIMITS.maxDepth} levels`],
} as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The caller's value out of what the reply held. Where the rung wrapped a non-object root, the
 * wrapper's property is taken, and a bare value accepted too; on the text rung, an array asked for
 * and answered as an object of one array-valued property is that array.
 */
function unwrap(value: unknown, sent: SentSchema): unknown {
  if (sent.wrapKey !== null) {
    return isRecord(value) && Object.hasOwn(value, sent.wrapKey) ? value[sent.wrapKey] : value;
  }
  if (sent.rootIsArray && isRecord(value)) {
    const keys = Object.keys(value);
    const only = keys.length === 1 && keys[0] !== undefined ? value[keys[0]] : undefined;
    if (Array.isArray(only)) return only;
  }
  return value;
}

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
  const args = calls.map((c) => (c.argumentsParsed ? JSON.stringify(c.arguments) : null));
  if (!first.argumentsParsed || args.includes(null)) {
    return { ok: false, problem: 'not_json', description: 'the arguments are not a JSON object' };
  }
  if (new Set(args).size > 1) {
    const description = `the tool ${name} was called ${calls.length} times with different arguments`;
    return { ok: false, problem: 'no_value', description };
  }
  if (
    first.rawArguments.length > EXTRACT_LIMITS.maxChars ||
    !depthWithin(first.arguments, EXTRACT_LIMITS.maxDepth)
  ) {
    return { ok: false, problem: 'not_json', description: 'the arguments are too large or deep' };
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
 * require one), and a user message unless the tool rung's own call carries the word.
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
      : 'Reply again with the complete corrected JSON value only.';
  const text = `Your previous answer could not be used: ${what}. ${again}`;
  return [...results, { role: 'user', content: [{ type: 'text', text }] }];
}

async function climb<V, E>(
  ask: Ask<E>,
  schema: z.ZodType,
  judge: (value: unknown, sent: SentSchema) => Judged<V>,
  salvage: ((text: string) => V) | null,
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
      if (salvage !== null) judged.push(salvage(cutText(reply, rung, ask.name)));
      return end({ kind: 'truncated', limit: stop.limit });
    }
    const read = readValue(reply, rung, ask.name, sent);
    const j: Judged<V> = read.ok ? judge(read.value, sent) : { ...read, v: null };
    if (j.v !== null) judged.push(j.v);
    if (j.ok) return end(null);
    if (attempt > 0)
      return end({ kind: 'invalid', problem: j.problem, description: j.description });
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
  const ran = await climb<{ value: z.output<S> }, E>(
    request,
    schema,
    (value, sent) => {
      const parsed = schema.safeParse(value);
      if (parsed.success) return { ok: true, v: { value: parsed.data } };
      const description = describeIssues(parsed.error, sent.wrapKey ?? '');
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
 * complete items. Items the repair lacks are taken from the first answer, the repair's standing
 * over the first's for the same id. The ladder does not loop: missing ids are the caller's to ask.
 */
export async function askStructuredBatch<S extends z.ZodType, E>(
  request: StructuredBatchRequest<S, E>,
): Promise<StructuredBatchResult<z.output<S>, E>> {
  const { batch } = request;
  assertDistinctIds(batch.ids);
  const ran = await climb<BatchCheck<z.output<S>>, E>(
    request,
    z.array(batch.item),
    (value, sent) => {
      if (!Array.isArray(value)) {
        const where = sent.wrapKey === null ? '' : ` under "${sent.wrapKey}"`;
        return { ok: false, problem: 'schema', description: `expected an array${where}`, v: null };
      }
      const check = checkBatch(batch, value);
      if (check.missing.length === 0) return { ok: true, v: check };
      const description = describeBatch(check, batch.ids.length);
      return { ok: false, problem: 'batch', description, v: check };
    },
    (text) => checkBatch(batch, salvageArray(text)),
  );
  const items: z.output<S>[] = [];
  const missingIds: string[] = [];
  for (const id of batch.ids) {
    const from = ran.judged.findLast((c) => c.items.has(id));
    if (from === undefined) missingIds.push(id);
    else items.push(from.items.get(id) as z.output<S>);
  }
  const complete = missingIds.length === 0;
  const last = ran.judged.at(-1);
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
    issues: last?.issues ?? [],
    miss: complete ? null : (ran.miss ?? fallback),
  };
}
