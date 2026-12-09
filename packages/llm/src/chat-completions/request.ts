// The neutral request as a Chat Completions body (S§5.7). Every difference between servers is a
// capability flag, read and never guessed from the model's name or the host; an unknown flag takes
// the most widely accepted shape: `max_tokens`, the `system` role, no `tool_choice` for auto, no
// `parallel_tool_calls`. What the endpoint was probed not to do is refused before anything is
// sent (`unsupported`), never worked around: there is no prompt-injected tool-calling fallback.
// No sampling parameter exists in the neutral request, so none is ever sent.
import type { EndpointCapabilities } from '@agentic-dasher/shared';
import { type WireFailure, wireFailure } from '../seam/failure.ts';
import {
  effectiveEffort,
  type Message,
  type ToolCallPart,
  toolCallsOf,
  type WireEndpoint,
  type WireRequest,
} from '../seam/seam.ts';

type Body = Record<string, unknown>;

export type BuiltRequest =
  | { readonly ok: true; readonly url: string; readonly body: Body; readonly stream: boolean }
  | { readonly ok: false; readonly failure: WireFailure };

const REFUSED_DOMAIN = 'anthropic.com';

/**
 * Why a base URL cannot be used on this wire, or null. Anthropic's OpenAI-compatibility endpoint
 * (any host that is `anthropic.com` or under it, trailing dots ignored) is refused with a pointer
 * to the Messages wire (S§5.7). A `?` or `#` anywhere is refused, even with nothing after it, and
 * so is any whitespace, control character or backslash, which a URL parser would silently drop,
 * encode or turn into a slash. The adapter calls this before every call; the endpoint service
 * (unit P2-1e) must call it when an endpoint is saved, so the refusal S§5.7 describes is shown
 * then, with the same text.
 */
export function chatCompletionsBaseUrlProblem(baseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return 'the base URL is not a URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'the base URL is not http(s)';
  if (url.username !== '' || url.password !== '') return 'the base URL carries user-info';
  if (baseUrl.includes('?') || baseUrl.includes('#')) {
    return 'the base URL carries a query or fragment';
  }
  if (/[\s\p{Cc}\\]/u.test(baseUrl)) {
    return 'the base URL holds whitespace, a control character or a backslash';
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === REFUSED_DOMAIN || host.endsWith(`.${REFUSED_DOMAIN}`)) {
    return (
      "Anthropic's OpenAI-compatibility endpoint is not a supported route for Claude: " +
      'use the Anthropic Messages wire (anthropic_messages) for this endpoint'
    );
  }
  return null;
}

/**
 * `{baseUrl}/chat/completions`, joined onto the parsed URL's origin and path (trailing slashes
 * removed), never onto the raw text, so what is fetched is what the check parsed.
 */
function completionsUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}/chat/completions`;
}

const unsupported = (message: string): BuiltRequest => ({
  ok: false,
  failure: wireFailure('unsupported', { message }),
});

/** The arguments as sent back: the raw text, `{}` for none (some templates parse it as JSON). */
const argumentsText = (call: ToolCallPart) =>
  call.rawArguments.trim() === '' ? '{}' : call.rawArguments;

function messagesOf(request: WireRequest, caps: EndpointCapabilities): Body[] {
  const out: Body[] = [];
  const system = request.system.map((b) => b.text).join('\n\n');
  if (system !== '') {
    out.push({
      role: caps.supportsDeveloperRole === 'yes' ? 'developer' : 'system',
      content: system,
    });
  }
  for (const m of request.messages) out.push(...messageOf(m, caps));
  return out;
}

function messageOf(m: Message, caps: EndpointCapabilities): Body[] {
  switch (m.role) {
    case 'user': {
      const only = m.content.length === 1 ? m.content[0] : undefined;
      const content =
        only !== undefined ? only.text : m.content.map((p) => ({ type: 'text', text: p.text }));
      return [{ role: 'user', content }];
    }
    case 'assistant': {
      // Opaque parts are dropped: another wire's or model's by the seam's rule, and this wire's
      // own (the reasoning record) too, since no flag says whether a server takes it back and
      // some reject it in an input message.
      const text = m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
      const calls = toolCallsOf(m.content);
      if (text === '' && calls.length === 0) return [];
      const turn: Body = { role: 'assistant', content: text === '' ? null : text };
      if (calls.length > 0) {
        turn.tool_calls = calls.map((c) => ({
          id: c.id,
          type: 'function',
          function: { name: c.name, arguments: argumentsText(c) },
        }));
      }
      return [turn];
    }
    case 'tool_result': {
      const result: Body = { role: 'tool', tool_call_id: m.callId, content: m.content };
      if (caps.requiresToolResultName === 'yes') result.name = m.name;
      return [result];
    }
  }
}

/** Tools, tool choice and parallel calls; a string says why the request cannot be sent. */
function addTools(body: Body, request: WireRequest, caps: EndpointCapabilities): string | null {
  const { tools, toolChoice } = request;
  if (tools.length > 0) {
    if (caps.supportsTools === 'no') return 'the endpoint takes no tools';
    if (tools.some((t) => t.strict) && caps.supportsStrictMode === 'no') {
      return 'the endpoint has no strict mode for tools';
    }
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        ...(t.strict ? { strict: true } : {}),
      },
    }));
    if (caps.supportsParallelToolCalls === 'yes') body.parallel_tool_calls = true;
  }
  switch (toolChoice.type) {
    case 'auto':
      return null;
    case 'none':
      if (tools.length === 0) return null;
      if (caps.supportsToolChoiceNone === 'no') return 'the endpoint refuses tool_choice none';
      body.tool_choice = 'none';
      return null;
    case 'required':
    case 'tool': {
      if (tools.length === 0) return 'a forced tool choice needs tools';
      if (caps.supportsForcedToolChoice === 'no')
        return 'the endpoint refuses a forced tool choice';
      if (toolChoice.type === 'required') {
        body.tool_choice = 'required';
        return null;
      }
      const name = toolChoice.name;
      if (!tools.some((t) => t.name === name)) return `no tool named ${name} is sent`;
      body.tool_choice = { type: 'function', function: { name } };
      return null;
    }
  }
}

/** The body, the URL and whether the reply streams; or why nothing can be sent. */
export function buildRequest(endpoint: WireEndpoint, request: WireRequest): BuiltRequest {
  const caps = endpoint.capabilities;
  const stream = caps.supportsUsageInStreaming !== 'no';
  const body: Body = { model: endpoint.model, messages: messagesOf(request, caps) };
  const capField =
    caps.maxTokensField === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens';
  body[capField] = request.maxOutputTokens;
  // Where usage does not stream, the reply is asked for whole, since that one always carries it.
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  const toolProblem = addTools(body, request, caps);
  if (toolProblem !== null) return unsupported(toolProblem);
  const output = request.output;
  if (output?.rung === 'json_schema') {
    if (caps.supportsJsonSchema === 'no')
      return unsupported('the endpoint has no json_schema mode');
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: output.name,
        schema: output.schema,
        ...(caps.supportsStrictMode === 'no' ? {} : { strict: true }),
      },
    };
  } else if (output?.rung === 'json_object') {
    if (caps.supportsJsonObject === 'no')
      return unsupported('the endpoint has no json_object mode');
    body.response_format = { type: 'json_object' };
  }
  const effort = effectiveEffort(request.effort, caps);
  if (effort !== null) body.reasoning_effort = effort === 'off' ? 'none' : effort;
  return { ok: true, url: completionsUrl(endpoint.baseUrl), body, stream };
}
