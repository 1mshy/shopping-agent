// Tools of a run (S§5.7): the definition with its zod schema, the checks a call passes before it
// runs (`beforeToolCall`: the allow-list, the arguments, the caller's own rule), the structured
// refusal the model gets instead, and the canonical form the repeat detector compares.
import type { JsonValue, ToolCallPart, ToolDefinition } from '@agentic-dasher/llm';
import { Refusal } from '@agentic-dasher/shared';
import type { z } from 'zod';
import { cutText } from './text.ts';

export interface ToolContext {
  /**
   * Aborts when the run is cancelled or reaches the deadline tools work to: the run's, less the
   * slice the loop keeps for its final call.
   */
  readonly signal: AbortSignal;
  /** Milliseconds left before the deadline tools work to when the tool started. */
  readonly timeLeftMs: number;
  readonly callId: string;
}

/** A tool's result as the model sees it. A string is a result that is not an error. */
export type ToolOutput = string | { readonly content: string; readonly isError: boolean };

export interface Tool<A = unknown> {
  /** Sent to the model. The name is a run-step tool name: `[a-z][a-z0-9_]{0,63}`. */
  readonly definition: ToolDefinition;
  /** Arguments are parsed with it before the tool runs; a call that fails it is refused. */
  readonly schema: z.ZodType<A>;
  /** Runs alone, never beside another tool of the same reply. */
  readonly sequential?: boolean;
  /** May throw: the throw becomes an error result, not a crashed run. */
  execute(args: A, context: ToolContext): ToolOutput | Promise<ToolOutput>;
}

/** A tool with its argument type checked against its schema, for a run's tool list. */
export function defineTool<A>(tool: Tool<A>): Tool {
  return tool as unknown as Tool;
}

/** What a run-step can record as a tool name (S§4.4). */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * A refusal for the model (S§5.7): a code, what the engine saw (cut to 500 characters) and a hint
 * that carries no figure. Throws if the hint has a digit: that is a bug in the caller.
 */
export function refusal(code: string, whatTheEngineSaw: string, hint: string): Refusal {
  const saw =
    whatTheEngineSaw.length > 500
      ? `${cutText(whatTheEngineSaw, 499)}…`
      : cutText(whatTheEngineSaw, 500);
  return Refusal.parse({ code, whatTheEngineSaw: saw || 'nothing', hint });
}

/** The tool result a refusal becomes, in the spec's field names. */
export function refusalContent(r: Refusal): string {
  return JSON.stringify({ code: r.code, what_the_engine_saw: r.whatTheEngineSaw, hint: r.hint });
}

/** JSON with object keys sorted at every depth, so equal arguments compare equal as text. */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const object = value as { readonly [key: string]: JsonValue };
  const keys = Object.keys(object).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(object[k] ?? null)}`).join(',')}}`;
}

/** What the repeat detector compares: the tool name and the canonical arguments. */
export function repeatKey(call: ToolCallPart): string {
  const args = call.argumentsParsed ? canonicalJson(call.arguments) : `raw:${call.rawArguments}`;
  return `${call.name}\u0000${args}`;
}

/** The caller's own check of a call that passed the schema: a refusal, or null to run it. */
export type BeforeToolCall = (call: ToolCallPart, args: unknown) => Refusal | null;

export type CallVerdict =
  | { readonly ok: true; readonly tool: Tool; readonly args: unknown }
  | { readonly ok: false; readonly refusal: Refusal };

const quoted = (text: string) =>
  JSON.stringify(text.length > 80 ? `${cutText(text, 80)}…` : cutText(text, 80));

/**
 * The checks before a tool runs, in order: the tool is on the run's allow-list, its arguments
 * parsed as a JSON object, they pass the tool's schema, and the caller's `beforeToolCall` has no
 * refusal. Any refusal counts as an invalid call.
 */
export function checkCall(
  call: ToolCallPart,
  tools: ReadonlyMap<string, Tool>,
  beforeToolCall: BeforeToolCall | undefined,
): CallVerdict {
  const tool = tools.get(call.name);
  if (tool === undefined) {
    const saw = `a call to the tool ${quoted(call.name)}, which this run does not offer`;
    const hint = 'Call one of the tools this run offers, by its exact name.';
    return { ok: false, refusal: refusal('unknown_tool', saw, hint) };
  }
  if (!call.argumentsParsed) {
    const saw = `arguments for ${call.name} that are not a JSON object: ${quoted(call.rawArguments)}`;
    const hint = 'Send the arguments as one JSON object.';
    return { ok: false, refusal: refusal('arguments_not_json', saw, hint) };
  }
  const parsed = tool.schema.safeParse(call.arguments);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    const saw = `arguments for ${call.name} that do not match its schema (${issues})`;
    const hint = 'Send arguments that match the tool schema.';
    return { ok: false, refusal: refusal('invalid_arguments', saw, hint) };
  }
  const own = beforeToolCall?.(call, parsed.data) ?? null;
  if (own !== null) return { ok: false, refusal: Refusal.parse(own) };
  return { ok: true, tool, args: parsed.data };
}
