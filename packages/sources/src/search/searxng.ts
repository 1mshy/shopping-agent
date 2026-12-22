// The SearXNG provider (S§5.3): the bundled add-on (compose profile `searxng`, addons/searxng) and an
// external SearXNG URL, both through SearXNG's JSON search API.
//
// Built from SearXNG's documentation and source, read on 2026-12-07 (docs at version
// 2026.12.6+410179429):
// - https://docs.searxng.org/dev/search_api.html: `GET /search` with `q`, `categories`, `language`,
//   `pageno`, `time_range`, `format` (json, csv, rss; a format not enabled in settings.yml answers
//   403 Forbidden) and `safesearch`.
// - searx/webadapter.py (github.com/searxng/searxng, master): an explicit `engines` parameter (comma
//   separated, unknown names dropped) selects the engines instead of the categories; `language` must
//   match `^[a-z]{2,3}(-[a-zA-Z]{2})?$` (searx/webutils.py VALID_LANGUAGE_CODE) or the request is
//   refused with 400; `timeout_limit` (seconds) bounds the engines' time.
// - searx/webutils.py `get_json_response`: the answer is `{query, results, answers, corrections,
//   infoboxes, suggestions, unresponsive_engines}`; a result carries `url`, `title`, `content`,
//   `engine` and `engines` (every engine that found it, after merging); `unresponsive_engines` is a
//   list of `[engine, message]` pairs, the message a translated text from
//   `exception_classname_to_text` ("too many requests", "CAPTCHA", "access denied", "timeout",
//   "HTTP error", "parsing error", …), prefixed "Suspended: " while SearXNG itself suspends the
//   engine. The UI locale picks the translation, so the request sets `locale=en`.
// - searx/webapp.py `pre_request`: request parameters are also read as preferences (`locale`).
// - searx/query.py RawTextQuery (master, read 2026-12-08): inside `q`, a word starting with `!`
//   selects engines or categories (BangParser checks `raw_value[0] == '!'`), `!!name` is an external
//   bang that redirects and a bare `!!` redirects to the first result ("feeling lucky"), `:xx` sets
//   the language and `<n` the timeout. Older SearXNG versions also parsed a word starting with `?`
//   as an engine or category mark, and an external SearXNG URL may run any version. So
//   searxngQueryText strips `!`, `?`, `:` and `<` from the start of every word: the query text
//   cannot pick engines past the token buckets, redirect, or change the language or timeout.
import { primaryLanguage } from './normalise.ts';
import {
  parseJson,
  parseServiceUrl,
  retryAfterMs,
  serviceEndpoint,
  serviceRequest,
} from './service.ts';
import {
  type EngineAnswer,
  PROVIDER_ID,
  type ProviderAnswer,
  type ProviderHit,
  type ProviderReason,
  type SearchMarket,
  type SearchProvider,
} from './types.ts';

/** The add-on on the compose network (docker/compose.yaml, profile `searxng`). */
export const SEARXNG_ADDON_URL = 'http://searxng:8080';
/**
 * The engines the add-on loads (addons/searxng/settings.yml, held to this list by a test) and the
 * default for an external instance. Google is off, and so is Brave: on 2026-12-22 its web results
 * carried no usable link (S§5.3).
 */
export const SEARXNG_DEFAULT_ENGINES: readonly string[] = ['duckduckgo', 'yahoo', 'bing'];
/** The largest answer read. A page of SearXNG results is a few tens of kilobytes. */
export const SEARXNG_MAX_BYTES = 2_000_000;

/** A SearXNG engine name as settings.yml names engines (`duckduckgo`, `google news`, `brave.images`). */
const ENGINE_NAME = /^[a-z0-9][a-z0-9 ._-]{0,62}$/;

export interface SearxngConfig {
  /** `searxng` for the add-on, `searxng-external` for an operator's own instance. */
  readonly id: string;
  /** The instance's base URL; `/search` is appended to its path. */
  readonly baseUrl: string;
  /** The engines to ask, in order. Default: SEARXNG_DEFAULT_ENGINES. */
  readonly engines?: readonly string[];
}

/** SearXNG's `language`: the user's language with the user's country (`fr-CA`, `en-GB`). */
export function searxngLanguage(market: SearchMarket): string {
  const language = primaryLanguage(market.language);
  return /^[a-z]{2,3}$/.test(language) ? `${language}-${market.country}` : 'auto';
}

/**
 * The query as sent to SearXNG: the normalised query with SearXNG's query-syntax marks taken off
 * the start of each word. `!` (a bang; `!!` an external bang or "feeling lucky"), `:` (language)
 * and `<` (timeout) are parsed by SearXNG today; `?` is not, but older versions parsed it as an
 * engine mark, so it goes too. A word that is only marks is dropped.
 */
export function searxngQueryText(query: string): string {
  return query
    .split(' ')
    .map((word) => word.replace(/^[!?:<]+/, ''))
    .filter((word) => word !== '')
    .join(' ');
}

/** SearXNG's error text as an engine outcome. */
function unresponsive(message: string): Pick<EngineAnswer, 'status' | 'reason'> {
  const text = message.toLowerCase();
  if (text.includes('too many requests'))
    return { status: 'throttled', reason: 'too_many_requests' };
  if (text.includes('captcha')) return { status: 'throttled', reason: 'captcha' };
  if (text.includes('access denied')) return { status: 'throttled', reason: 'access_denied' };
  if (text.includes('timeout')) return { status: 'timed_out', reason: 'engine_timeout' };
  return { status: 'errored', reason: 'engine_error' };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function failed(
  engines: readonly string[],
  reason: ProviderReason,
  engine: Omit<EngineAnswer, 'engine' | 'hits'>,
  httpStatus?: number,
): ProviderAnswer {
  return {
    ok: false,
    reason,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    hits: [],
    engines: engines.map((name) => ({ engine: name, ...engine, hits: 0 })),
  };
}

/**
 * Reads a JSON answer; null when it is not the shape get_json_response builds. `asked` are the
 * engines asked (they hold a token); `own` every engine of this provider.
 *
 * A merged hit names every engine that found it (`engines`), and an instance that ignores
 * `engines=` may answer from engines that were not asked. So each hit goes to the first asked
 * engine that found it (its primary engine first). A hit no asked engine found is dropped when one
 * of this provider's engines that was not asked found it (that engine held no token), and kept
 * under its primary engine when only engines this provider does not list found it. An engine's
 * count is the hits kept that it found, so the report and the hits returned agree.
 */
function readAnswer(
  body: unknown,
  asked: readonly string[],
  own: readonly string[],
): ProviderAnswer | null {
  if (typeof body !== 'object' || body === null) return null;
  const { results, unresponsive_engines: dead } = body as Record<string, unknown>;
  if (!Array.isArray(results)) return null;
  if (dead !== undefined && dead !== null && !Array.isArray(dead)) return null;

  const hits: ProviderHit[] = [];
  const found = new Map<string, number>();
  for (const result of results) {
    if (typeof result !== 'object' || result === null) continue;
    const r = result as Record<string, unknown>;
    const primary = text(r.engine).toLowerCase();
    if (typeof r.url !== 'string' || !ENGINE_NAME.test(primary)) continue;
    const all = Array.isArray(r.engines) ? r.engines : [];
    const names = [...new Set([primary, ...all.map((e) => text(e).toLowerCase())])].filter((name) =>
      ENGINE_NAME.test(name),
    );
    const engine = names.find((name) => asked.includes(name));
    if (engine === undefined && names.some((name) => own.includes(name))) continue;
    hits.push({
      url: r.url,
      title: text(r.title),
      snippet: text(r.content),
      engine: engine ?? primary,
    });
    for (const name of names) {
      // An engine of this provider that was not asked is reported as skipped by the caller.
      if (asked.includes(name) || !own.includes(name)) found.set(name, (found.get(name) ?? 0) + 1);
    }
  }

  const failures = new Map<string, Pick<EngineAnswer, 'status' | 'reason'>>();
  for (const entry of dead ?? []) {
    if (!Array.isArray(entry)) continue;
    const engine = text(entry[0]).toLowerCase();
    if (ENGINE_NAME.test(engine)) failures.set(engine, unresponsive(text(entry[1])));
  }

  const engines: EngineAnswer[] = asked.map((engine) => {
    const failure = failures.get(engine);
    const count = found.get(engine) ?? 0;
    if (failure !== undefined && count === 0) return { engine, ...failure, hits: 0 };
    return { engine, status: count > 0 ? 'answered' : 'empty', hits: count };
  });
  // An engine the answer names that was not asked (an external instance may ignore `engines`):
  // reported when it returned hits, so they are accounted for. It holds no token here.
  for (const [engine, count] of found) {
    if (!asked.includes(engine)) engines.push({ engine, status: 'answered', hits: count });
  }
  return { ok: true, hits, engines };
}

/** A SearXNG instance as a provider. Throws a RangeError for a configuration it cannot use. */
export function createSearxngProvider(config: SearxngConfig): SearchProvider {
  if (!PROVIDER_ID.test(config.id)) throw new RangeError('a provider id is [a-z0-9][a-z0-9_-]*');
  const base = parseServiceUrl(config.baseUrl);
  if (base === null) {
    throw new RangeError(
      'the SearXNG URL must be http or https, without user-info, query, fragment, `//` or `\\`',
    );
  }
  const engines = [...(config.engines ?? SEARXNG_DEFAULT_ENGINES)];
  if (
    engines.length === 0 ||
    engines.some((e) => !ENGINE_NAME.test(e)) ||
    new Set(engines).size !== engines.length
  ) {
    throw new RangeError('SearXNG engines: one or more distinct lower-case engine names');
  }
  // Set on a copy of the base, never resolved against it, and checked to keep the base's origin.
  const endpoint = serviceEndpoint(base, 'search');

  return {
    id: config.id,
    engines,
    async query(request) {
      const asked = request.engines;
      const q = searxngQueryText(request.query);
      if (q === '') {
        // Only syntax marks: nothing is left to search for, so nothing is sent. `internal` is the
        // closest reason (no request failed); the search falls through with the text as it was.
        return failed(asked, 'internal', { status: 'errored', reason: 'internal' });
      }
      const url = new URL(endpoint);
      // SearXNG's own engine timeout, inside ours: a second short of the deadline, 1 to 10 s.
      const seconds = Math.min(10, Math.max(1, (request.deadline - request.now() - 1_000) / 1_000));
      url.search = new URLSearchParams({
        q,
        format: 'json',
        language: searxngLanguage(request.market),
        engines: request.engines.join(','),
        locale: 'en',
        pageno: '1',
        timeout_limit: (Math.floor(seconds * 10) / 10).toFixed(1),
      }).toString();
      const response = await serviceRequest({
        url,
        method: 'GET',
        headers: { accept: 'application/json' },
        deadline: request.deadline,
        signal: request.signal,
        now: request.now,
        maxBytes: SEARXNG_MAX_BYTES,
      });
      if (response.kind === 'failed') {
        switch (response.reason) {
          case 'timed_out':
            return failed(asked, 'timed_out', { status: 'timed_out', reason: 'deadline' });
          case 'cancelled':
            return failed(asked, 'cancelled', { status: 'timed_out', reason: 'cancelled' });
          default:
            return failed(
              asked,
              response.reason,
              { status: 'errored', reason: response.reason },
              response.status,
            );
        }
      }
      if (response.status === 429) {
        // The instance's own limiter (an external instance may run one).
        const wait = retryAfterMs(response.headers);
        return failed(
          asked,
          'throttled',
          {
            status: 'throttled',
            reason: 'too_many_requests',
            ...(wait === null ? {} : { retryAfterMs: wait }),
          },
          429,
        );
      }
      if (response.status !== 200) {
        // 403: JSON is not in the instance's search.formats; 400: a parameter it refused.
        return failed(
          asked,
          'http_error',
          { status: 'errored', reason: 'http_error' },
          response.status,
        );
      }
      const answer = readAnswer(parseJson(response.body), asked, engines);
      return answer ?? failed(asked, 'bad_response', { status: 'errored', reason: 'bad_response' });
    },
  };
}
