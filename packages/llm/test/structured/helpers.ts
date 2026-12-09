// Shared pieces for the structured-output tests: capability records per rung, and the injected
// call function made from the scripted fake adapter, as the harness's `Run.call` would be.
import {
  type EndpointCapabilities,
  type LlmWire,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import {
  type StructuredCall,
  toolCall,
  type WireEndpoint,
  type WireFailure,
  type WireReply,
  type WireRequest,
} from '../../src/index.ts';
import { FakeAdapter, type FakeStep, fakeReply } from '../../src/testing.ts';

export function caps(patch: Partial<EndpointCapabilities> = {}): EndpointCapabilities {
  return { ...UNKNOWN_CAPABILITIES, ...patch };
}

/** Chat Completions endpoints, one per rung. */
export const CC_JSON_SCHEMA = caps({
  supportsJsonSchema: 'yes',
  supportsStrictMode: 'yes',
  supportsJsonObject: 'yes',
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
});
export const CC_JSON_OBJECT = caps({
  supportsJsonObject: 'yes',
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
});
export const CC_TOOL = caps({
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
  supportsStrictMode: 'yes',
});
export const TEXT_ONLY = caps();

/** Anthropic Messages endpoints. */
export const MSG_FORMAT = caps({
  supportsJsonSchema: 'yes',
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
  supportsStrictMode: 'yes',
});
export const MSG_TOOL_FORCED = caps({
  supportsTools: 'yes',
  supportsForcedToolChoice: 'yes',
  supportsStrictMode: 'yes',
});
export const MSG_TOOL_AUTO = caps({
  supportsTools: 'yes',
  supportsForcedToolChoice: 'no',
  supportsStrictMode: 'yes',
});

/** One endpoint per rung, for tests that run every rung. */
export const EVERY_RUNG: readonly {
  readonly label: string;
  readonly wire: LlmWire;
  readonly capabilities: EndpointCapabilities;
  readonly rung: 'json_schema' | 'json_object' | 'tool' | 'text';
}[] = [
  {
    label: 'cc json_schema',
    wire: 'chat_completions',
    capabilities: CC_JSON_SCHEMA,
    rung: 'json_schema',
  },
  {
    label: 'cc json_object',
    wire: 'chat_completions',
    capabilities: CC_JSON_OBJECT,
    rung: 'json_object',
  },
  { label: 'cc forced tool', wire: 'chat_completions', capabilities: CC_TOOL, rung: 'tool' },
  { label: 'cc text', wire: 'chat_completions', capabilities: TEXT_ONLY, rung: 'text' },
  {
    label: 'msg format',
    wire: 'anthropic_messages',
    capabilities: MSG_FORMAT,
    rung: 'json_schema',
  },
  {
    label: 'msg forced tool',
    wire: 'anthropic_messages',
    capabilities: MSG_TOOL_FORCED,
    rung: 'tool',
  },
  { label: 'msg auto tool', wire: 'anthropic_messages', capabilities: MSG_TOOL_AUTO, rung: 'tool' },
  { label: 'msg text', wire: 'anthropic_messages', capabilities: TEXT_ONLY, rung: 'text' },
];

export interface Harness {
  readonly fake: FakeAdapter;
  readonly call: StructuredCall<WireFailure>;
  /** The requests the fake received, in order. */
  requests(): WireRequest[];
}

/**
 * The injected call over the fake adapter: the ladder's pieces plus what the harness adds (effort,
 * output cap, deadline, signal), and a failure passed back as the opaque reason.
 */
export function harness(
  steps: readonly FakeStep[],
  capabilities: EndpointCapabilities,
  wire: LlmWire = 'chat_completions',
): Harness {
  const fake = new FakeAdapter(steps, wire);
  const endpoint: WireEndpoint = {
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: 'fake-model',
    key: null,
    capabilities,
  };
  const call: StructuredCall<WireFailure> = async (pieces) => {
    const result = await fake.call(endpoint, {
      ...pieces,
      effort: 'low',
      maxOutputTokens: 512,
      cachePrefix: false,
      signal: new AbortController().signal,
      deadlineAt: Date.now() + 60_000,
    });
    return result.ok ? { ok: true, reply: result.reply } : { ok: false, reason: result.failure };
  };
  return { fake, call, requests: () => fake.calls.map((c) => c.request) };
}

/** A reply carrying `json` the way a rung's reply carries it: text, or one tool call. */
export function replyFor(
  rung: 'json_schema' | 'json_object' | 'tool' | 'text',
  json: string,
  toolName: string,
  overrides: Partial<WireReply> = {},
): WireReply {
  return rung === 'tool'
    ? fakeReply([toolCall('call_1', toolName, json)], overrides)
    : fakeReply(json, overrides);
}

export const step = (reply: WireReply): FakeStep => ({ reply });
