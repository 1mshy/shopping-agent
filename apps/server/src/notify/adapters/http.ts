// The one place a channel makes an HTTP request.
//
// Channels use the platform fetch with a deadline and no redirects followed, NOT the shop-fetch
// guard of packages/fetch. A notification target (an ntfy server, a webhook URL) is set by the
// owner through a human-only door (S§5.15: REST and UI with a session, no tool), and it is very
// often on the LAN (a self-hosted ntfy at 192.168.x.x), which the SSRF guard exists to refuse for
// page-derived URLs. No text read from the web can choose or change a target (S§2.7): the URL
// comes only from the channel's config_json, which only the channel service writes, and only from
// a request of the owner's session. A message's own URL (the listing link) travels in the body,
// never as a request target. Redirects are not followed, so a target cannot bounce a request (and
// its token) to another host.
import type { ChannelOutcome, ErrorClass, SendContext } from './types.ts';

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME', 'EAI_FAIL', 'EAI_NODATA']);
/** No connection within its limit: nothing was sent. The platform's own connect limit is 10 s. */
const CONNECT_TIMEOUT_CODES = new Set(['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT']);
const CONNECT_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  // This machine has no address to send from (between two networks, say).
  'EADDRNOTAVAIL',
  'UND_ERR_CLOSED',
]);
/** A connection that ended before an answer. Whether the request had been read cannot be told. */
const CUT_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const MAX_DETAIL = 200;

/** How much of an answer's body is read. The status and the headers say what became of the message. */
export const MAX_ANSWER_BYTES = 64 * 1024;

function withoutSecrets(text: string, secrets: readonly (string | null)[]): string {
  let out = text;
  for (const s of secrets) {
    if (s) out = out.split(s).join('[redacted]');
  }
  return out;
}

/** Replaces every occurrence of a secret in text, and drops control characters. */
export function redact(text: string, secrets: readonly (string | null)[]): string {
  const out = withoutSecrets(text, secrets);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
  return out.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function errorCode(error: unknown): string | undefined {
  for (let e: unknown = error, depth = 0; e && depth < 4; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    const errors = (e as { errors?: unknown }).errors;
    if (Array.isArray(errors) && errors.length > 0) {
      const inner = (errors[0] as { code?: unknown }).code;
      if (typeof inner === 'string') return inner;
    }
    e = (e as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Classifies a thrown fetch error: nothing was sent (retried), sent without an answer (`unanswered`:
 * the channel may have taken it), or something else (failed). A request that reaches this app's own
 * limit counts as sent, since a connection has its own, shorter limit (CONNECT_TIMEOUT_CODES).
 */
export function classifyFetchError(error: unknown, timedOut: boolean): ChannelOutcome {
  const name = (error as { name?: unknown }).name;
  if (timedOut || name === 'TimeoutError' || name === 'AbortError') {
    return unanswered('no answer came before the deadline');
  }
  const code = errorCode(error);
  if (code !== undefined) {
    if (DNS_CODES.has(code)) return transport('dns', `name resolution failed (${code})`);
    if (CONNECT_TIMEOUT_CODES.has(code)) {
      return transport('timeout', `no connection in time (${code})`);
    }
    if (CONNECT_CODES.has(code)) return transport('connect', `connection failed (${code})`);
    if (CUT_CODES.has(code)) return unanswered(`the connection ended before an answer (${code})`);
  }
  // TLS certificate problems, an invalid URL, a refused header: retrying cannot help.
  return {
    attempt: { kind: 'unclassified_error' },
    errorClass: 'unclassified',
    detail: code ? `request failed (${code})` : 'request failed',
  };
}

function transport(cause: 'dns' | 'connect' | 'timeout', detail: string): ChannelOutcome {
  return { attempt: { kind: 'transport_error', cause }, errorClass: 'transport', detail };
}

function unanswered(detail: string): ChannelOutcome {
  return { attempt: { kind: 'unanswered' }, errorClass: 'unanswered', detail };
}

/**
 * This app ended the request before an answer came: the run reached its deadline (a sleep of the
 * machine or a clock put forward does that too), the server is stopping, or the person who pressed
 * Test has left. It says nothing of the channel, so it is tried again like a transport error and is
 * not counted as `unanswered`, though the channel may have taken the message.
 */
const STOPPED_BY_US: ChannelOutcome = {
  attempt: { kind: 'transport_error', cause: 'timeout' },
  errorClass: 'stopped',
  detail: 'stopped by this app before the channel answered',
};

function classOfStatus(status: number): ErrorClass {
  if (status >= 300 && status < 400) return 'redirect';
  if (status === 401 || status === 403) return 'auth';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 425 || status >= 500) return 'server';
  return 'payload';
}

export interface PostRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  /** Values to scrub from any detail text (the channel's token). */
  readonly secrets: readonly (string | null)[];
}

/**
 * Text that ends where reading stopped, without its secrets and without an end that is the beginning
 * of one. Whole ones go first: the end of a secret can look like its beginning.
 */
function endedBeforeSecret(text: string, secrets: readonly (string | null)[]): string {
  const out = withoutSecrets(text, secrets);
  let cut = 0;
  for (const s of secrets) {
    for (let n = (s?.length ?? 0) - 1; s && n > cut; n--) if (out.endsWith(s.slice(0, n))) cut = n;
  }
  return out.slice(0, out.length - cut);
}

/**
 * The first MAX_ANSWER_BYTES of the body as text; the connection of a longer one is closed. Empty
 * where it breaks off or is not there in time: the status is the answer, a body changes nothing.
 */
async function startOfBody(response: Response, secrets: PostRequest['secrets']): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (let left = MAX_ANSWER_BYTES; left > 0; ) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const part = value.subarray(0, left);
      left -= part.length;
      text += decoder.decode(part, { stream: true });
    }
  } catch {
    return '';
  }
  reader.cancel().catch(() => {});
  return endedBeforeSecret(text, secrets);
}

/**
 * POSTs once and classifies the answer: 2xx is accepted (the channel confirmed acceptance); a
 * redirect is not followed and counts as a status; any other status carries its Retry-After.
 */
export async function postOnce(
  request: PostRequest,
  context: SendContext,
): Promise<ChannelOutcome> {
  const deadline = AbortSignal.timeout(context.timeoutMs);
  const signal = AbortSignal.any([context.signal, deadline]);
  let response: Response;
  try {
    response = await context.fetch(request.url, {
      method: 'POST',
      headers: request.headers,
      body: request.body,
      redirect: 'manual',
      signal,
    });
  } catch (error) {
    // By the error and not by the signal alone: a refusal that came just before the stop stays one.
    if (context.signal.aborted && error === context.signal.reason) return STOPPED_BY_US;
    return classifyFetchError(error, deadline.aborted);
  }
  const text = await startOfBody(response, request.secrets);
  if (response.status >= 200 && response.status < 300) {
    return { attempt: { kind: 'accepted' }, errorClass: null, detail: null };
  }
  // The secret is taken out before the text is cut: a part of one would not be found.
  const detail = redact(`HTTP ${response.status}${text ? `: ${text}` : ''}`, request.secrets).slice(
    0,
    MAX_DETAIL,
  );
  return {
    attempt: {
      kind: 'http_status',
      status: response.status,
      retryAfter: response.headers.get('retry-after'),
    },
    errorClass: classOfStatus(response.status),
    detail,
  };
}
