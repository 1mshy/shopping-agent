// The neutral request (seam.ts) as a Messages request body (S§5.7 "The native Anthropic adapter").
// Every field is one the recordings in evals/wire sent and the SDK 1.12.0 types describe
// (resources/messages/messages.ts: MessageCreateParamsBase, OutputConfig, ThinkingConfigParam,
// ToolChoice, Tool, ToolResultBlockParam, CacheControlEphemeral).
//
// - Thinking is adaptive only, never a token budget; `off` uses the switch the capabilities name
//   (`disabled`, or `between_tools`). No sampling parameter and no prefill exist in the neutral
//   request, and `requestRuleViolations` checks the built body anyway before it is sent.
// - `output_config.effort` is always sent when the endpoint has levels (`effectiveEffort`).
// - Cache breakpoints (`cache_control: {type: "ephemeral"}`, the 5-minute TTL) go on the last tool
//   and the last system block when `cachePrefix` is set. Anthropic: "Tool definitions can be cached
//   by placing `cache_control` on the last tool in your `tools` array"; prefixes are built in the
//   order tools, system, messages
//   (https://platform.claude.com/docs/en/build-with-claude/prompt-caching, read 2026-12-07).
// - A single text block (system, or a user turn) is sent as a plain string, the shape the
//   recordings used; the SDK types document the two forms as equivalent.
import type { EffortLevel, EndpointCapabilities, ReasoningEffort } from '@agentic-dasher/shared';
import { type WireFailure, wireFailure } from '../seam/failure.ts';
import {
  effectiveEffort,
  type JsonObject,
  type JsonValue,
  type Message,
  opaqueData,
  type ToolChoice,
  type ToolDefinition,
  type WireEndpoint,
  type WireRequest,
} from '../seam/seam.ts';

/** A Messages request body as the adapter sends it: plain JSON, never holding the key. */
export type MessagesRequestBody = JsonObject;

/** The effort levels of `output_config.effort` (SDK `OutputConfig.effort`; the model record). */
export type MessagesEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/**
 * Neutral level to wire level. The wire has no `minimal`: it becomes `low`, the lowest level the
 * wire has (SDK `OutputConfig.effort`: "Valid values are low, medium, high, xhigh, or max";
 * Haiku 5.5's model record lists the same five).
 */
export const MESSAGES_EFFORT: { readonly [K in EffortLevel]: MessagesEffort } = {
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'max',
};

const EPHEMERAL = { type: 'ephemeral' } as const;

type Built<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: WireFailure };
const refuse = (message: string): Built<never> => ({
  ok: false,
  failure: wireFailure('unsupported', { message }),
});

/**
 * The `thinking` and `output_config.effort` for a requested effort. `off` sends the switch the
 * capabilities name (`between_tools`, else `disabled`, also while unprobed) with the effort at the
 * floor; an endpoint that cannot switch reasoning off gets adaptive thinking at its floor
 * (`effectiveEffort`). The effort is null only where the endpoint lists no levels at all.
 */
export function messagesThinkingAndEffort(
  requested: ReasoningEffort,
  capabilities: EndpointCapabilities,
): { readonly thinking: JsonObject; readonly effort: MessagesEffort | null } {
  const effort = effectiveEffort(requested, capabilities);
  if (effort === null) return { thinking: { type: 'adaptive' }, effort: null };
  if (effort !== 'off') return { thinking: { type: 'adaptive' }, effort: MESSAGES_EFFORT[effort] };
  const levels = capabilities.effortLevels;
  const floor =
    levels === null ? 'low' : levels[0] === undefined ? null : MESSAGES_EFFORT[levels[0]];
  const type = capabilities.reasoningOffSwitch === 'between_tools' ? 'between_tools' : 'disabled';
  return { thinking: { type }, effort: floor };
}

function toolChoice(choice: ToolChoice): JsonObject {
  switch (choice.type) {
    case 'auto':
      return { type: 'auto' };
    case 'required':
      return { type: 'any' };
    case 'none':
      return { type: 'none' };
    case 'tool':
      return { type: 'tool', name: choice.name };
  }
}

function tools(defs: readonly ToolDefinition[], cache: boolean): JsonObject[] {
  return defs.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
    ...(t.strict ? { strict: true } : {}),
    ...(cache && i === defs.length - 1 ? { cache_control: EPHEMERAL } : {}),
  }));
}

function system(blocks: WireRequest['system'], cache: boolean): JsonValue | undefined {
  if (blocks.length === 0) return undefined;
  const only = blocks[0];
  if (!cache && blocks.length === 1 && only !== undefined) return only.text;
  return blocks.map((b, i) => ({
    type: 'text',
    text: b.text,
    ...(cache && i === blocks.length - 1 ? { cache_control: EPHEMERAL } : {}),
  }));
}

/**
 * The transcript as Messages turns. Consecutive tool results become one user turn of
 * `tool_result` blocks. An assistant turn goes back as the reply gave it: text, tool calls (with
 * `{}` for arguments that did not parse: the wire takes an object only) and the opaque blocks of
 * this wire and model, unchanged; opaque parts of another wire or model, and empty text blocks
 * (the API refuses empty text), are left out, and a turn left with nothing is not sent.
 */
function messages(transcript: readonly Message[], model: string): JsonObject[] {
  const out: JsonObject[] = [];
  let results: JsonObject[] | null = null;
  for (const m of transcript) {
    if (m.role === 'tool_result') {
      const block: JsonObject = {
        type: 'tool_result',
        tool_use_id: m.callId,
        content: m.content,
        ...(m.isError ? { is_error: true } : {}),
      };
      if (results === null) {
        results = [block];
        out.push({ role: 'user', content: results });
      } else {
        results.push(block);
      }
      continue;
    }
    results = null;
    if (m.role === 'user') {
      const only = m.content[0];
      const content =
        m.content.length === 1 && only !== undefined
          ? only.text
          : m.content.map((p) => ({ type: 'text', text: p.text }));
      out.push({ role: 'user', content });
      continue;
    }
    const blocks: JsonValue[] = [];
    for (const p of m.content) {
      if (p.type === 'text') {
        if (p.text !== '') blocks.push({ type: 'text', text: p.text });
      } else if (p.type === 'tool_call') {
        const input = p.argumentsParsed ? p.arguments : {};
        blocks.push({ type: 'tool_use', id: p.id, name: p.name, input });
      } else if (p.wire === 'anthropic_messages' && p.model === model) {
        blocks.push(opaqueData(p));
      }
    }
    if (blocks.length > 0) out.push({ role: 'assistant', content: blocks });
  }
  return out;
}

/** The prompt part of a body (system, messages, tools, tool choice), shared with token counting. */
export function buildPrompt(
  endpoint: WireEndpoint,
  request: Pick<WireRequest, 'system' | 'messages' | 'tools' | 'toolChoice' | 'cachePrefix'>,
): Built<JsonObject> {
  const choice = request.toolChoice;
  if (request.tools.length === 0 && (choice.type === 'required' || choice.type === 'tool')) {
    return refuse(`tool choice ${choice.type} with no tools`);
  }
  if (choice.type === 'tool' && !request.tools.some((t) => t.name === choice.name)) {
    return refuse('tool choice names a tool that is not in the request');
  }
  const sys = system(request.system, request.cachePrefix);
  return {
    ok: true,
    value: {
      ...(sys === undefined ? {} : { system: sys }),
      messages: messages(request.messages, endpoint.model),
      ...(request.tools.length === 0
        ? {}
        : { tools: tools(request.tools, request.cachePrefix), tool_choice: toolChoice(choice) }),
    },
  };
}

/**
 * The body of `POST /v1/messages` for a request, or `unsupported` (nothing to send): the
 * `json_object` rung, which this wire does not have; a forced tool choice without the tool; a body
 * that breaks the request rules (a transcript ending in an assistant turn is a prefill).
 */
export function buildMessagesBody(
  endpoint: WireEndpoint,
  request: WireRequest,
): Built<MessagesRequestBody> {
  if (request.output?.rung === 'json_object') {
    return refuse('the Messages wire has no json_object mode; use json_schema');
  }
  const prompt = buildPrompt(endpoint, request);
  if (!prompt.ok) return prompt;
  const { thinking, effort } = messagesThinkingAndEffort(request.effort, endpoint.capabilities);
  const outputConfig: JsonObject = {
    ...(effort === null ? {} : { effort }),
    ...(request.output === null
      ? {}
      : { format: { type: 'json_schema', schema: request.output.schema } }),
  };
  const body: MessagesRequestBody = {
    model: endpoint.model,
    max_tokens: request.maxOutputTokens,
    ...prompt.value,
    stream: true,
    thinking,
    ...(Object.keys(outputConfig).length === 0 ? {} : { output_config: outputConfig }),
  };
  const violations = requestRuleViolations(body);
  if (violations.length > 0) return refuse(violations.join('; '));
  return { ok: true, value: body };
}

/** Sampling parameters of the Messages API (SDK 1.12.0 has none; API 2026-10-21 refuses them). */
const SAMPLING = ['temperature', 'top_p', 'top_k'] as const;

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * What a Messages request body does that S§5.7 forbids, in words; empty when nothing. Pure, so the
 * adapter, its tests and the eval's recorded requests use the same check: a sampling parameter, a
 * prefill (the last message an assistant turn), a thinking token budget.
 */
export function requestRuleViolations(body: unknown): string[] {
  if (!isObject(body)) return ['the body is not an object'];
  const out: string[] = [];
  for (const name of SAMPLING) {
    if (Object.hasOwn(body, name)) out.push(`sampling parameter ${name} is sent`);
  }
  const transcript = body.messages;
  if (Array.isArray(transcript)) {
    const last: unknown = transcript.at(-1);
    if (isObject(last) && last.role === 'assistant') {
      out.push('the last message is an assistant turn (a prefill)');
    }
  }
  const thinking = body.thinking;
  if (isObject(thinking)) {
    if (thinking.type === 'enabled') out.push('thinking has a token budget (type enabled)');
    if (Object.hasOwn(thinking, 'budget_tokens')) {
      out.push('thinking has a token budget (budget_tokens)');
    }
  }
  return out;
}

/** Throws when `requestRuleViolations` finds anything. */
export function assertRequestRules(body: unknown): void {
  const violations = requestRuleViolations(body);
  if (violations.length > 0) {
    throw new Error(`the Messages request breaks the request rules: ${violations.join('; ')}`);
  }
}
