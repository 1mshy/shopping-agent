// What a step may store (S§4.4, S§5.15): its payload bounded in size, and every string scrubbed of
// the endpoint keys the caller names.
import type { EndpointKey, JsonValue } from '@agentic-dasher/llm';
import { cutText } from '../run/text.ts';
import { TOOL_NAME } from '../run/tools.ts';
import type { NewStep } from './store.ts';

/**
 * The most a step payload may take, in UTF-8 bytes of its JSON text: 1 MiB. A model-call payload
 * holds the whole request (system text, transcript, tools) and every attempt's reply, so it grows
 * with the run. The largest input budget of S§5.7 is a store run's 150K tokens, and the harness's
 * own input bound (`inputTokenBound`) over-counts typical English about fourfold, so such a request
 * is roughly 600 KB of text: the limit keeps it whole with room for its replies. A payload over the
 * limit is stored truncated with a marker (`TruncatedPayload`), never dropped and never unbounded.
 */
export const PAYLOAD_LIMIT_BYTES = 1024 * 1024;

/** A payload that was over the limit: its size, the limit, and the start of its JSON text. */
export interface TruncatedPayload {
  readonly truncated: true;
  /** The UTF-8 size of the payload's JSON text. */
  readonly bytes: number;
  readonly limit: number;
  /** The payload's JSON text, cut on a character boundary. */
  readonly head: string;
}

/** Whether a stored payload is a truncation marker (neither payload shape has `truncated`). */
export function isTruncatedPayload(payload: unknown): payload is TruncatedPayload {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    !Array.isArray(payload) &&
    (payload as { truncated?: unknown }).truncated === true
  );
}

const utf8 = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * The payload as a step may store it: unchanged when its JSON text is within `limit` bytes, else a
 * `TruncatedPayload` whose own JSON text is within it. Idempotent: a marker is within the limit.
 */
export function boundPayload(
  payload: JsonValue | null,
  limit: number = PAYLOAD_LIMIT_BYTES,
): JsonValue | null {
  if (!(Number.isSafeInteger(limit) && limit >= 1024)) {
    throw new RangeError(`a payload limit is a whole number of bytes, at least 1024: ${limit}`);
  }
  if (payload === null) return null;
  const json = JSON.stringify(payload);
  const bytes = utf8(json);
  if (bytes <= limit) return payload;
  // The head is escaped again inside the marker (quotes, backslashes, control characters), so it
  // is cut until the marker fits.
  let keep = limit - 256;
  for (;;) {
    const marker: TruncatedPayload = {
      truncated: true,
      bytes,
      limit,
      head: cutText(json, Math.max(0, keep)),
    };
    if (utf8(JSON.stringify(marker)) <= limit || keep <= 0) return { ...marker };
    keep = Math.floor(keep * 0.8);
  }
}

function scrubText(text: string, keys: readonly EndpointKey[]): string {
  let out = text;
  for (const key of keys) out = key.scrub(out);
  return out;
}

/**
 * Every string of a JSON value, object keys included, scrubbed of the keys. Each key of the copy
 * is defined as an own data property, so a key named `__proto__` stays data (as JSON.parse made
 * it), never a prototype.
 */
export function scrubJson(value: JsonValue, keys: readonly EndpointKey[]): JsonValue {
  if (keys.length === 0) return value;
  if (typeof value === 'string') return scrubText(value, keys);
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrubJson(v, keys));
  const out: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(value as Record<string, JsonValue>)) {
    Object.defineProperty(out, scrubText(k, keys), {
      value: scrubJson(v, keys),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/** A provider string scrubbed, then cut back to its column's length. */
function column(text: string | null, max: number, keys: readonly EndpointKey[]): string | null {
  if (text === null) return null;
  const clean = scrubText(text, keys);
  return clean === text ? text : cutText(clean, max) || null;
}

/**
 * The step with every string it holds scrubbed of the keys: the payload, the provider's response
 * id, model and finish reasons, the tool call id and name, and the refusal. The harness already
 * scrubs failures and tool results of its endpoint's key; this catches the rest (a reply that
 * echoes a key) before anything is stored. A scrubbed column is cut back to its length; a tool
 * name the scrub changed is stored as `invalid_tool_name`, its scrubbed form kept in the payload.
 */
export function scrubStep(step: NewStep, keys: readonly EndpointKey[]): NewStep {
  if (keys.length === 0) return step;
  const payload = (
    step.payload === null ? null : scrubJson(step.payload as JsonValue, keys)
  ) as NewStep['payload'];
  if (step['gen_ai.operation.name'] === 'chat') {
    return {
      ...step,
      payload,
      'gen_ai.response.model': column(step['gen_ai.response.model'], 200, keys),
      'gen_ai.response.id': column(step['gen_ai.response.id'], 200, keys),
      'gen_ai.response.finish_reasons': step['gen_ai.response.finish_reasons']
        .map((r) => column(r, 64, keys))
        .filter((r): r is string => r !== null),
    };
  }
  const name = scrubText(step['gen_ai.tool.name'], keys);
  const refusal = step.refusal;
  return {
    ...step,
    payload,
    'gen_ai.tool.name':
      name === step['gen_ai.tool.name'] && TOOL_NAME.test(name) ? name : 'invalid_tool_name',
    'gen_ai.tool.call.id': column(step['gen_ai.tool.call.id'], 200, keys),
    refusal:
      refusal === null
        ? null
        : {
            code: refusal.code,
            whatTheEngineSaw: column(refusal.whatTheEngineSaw, 500, keys) ?? 'nothing',
            hint: column(refusal.hint, 300, keys) ?? '',
          },
  };
}
