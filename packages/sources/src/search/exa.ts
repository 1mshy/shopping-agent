// The Exa provider (S§5.3: a user-supplied free key). UNTESTED AGAINST THE REAL SERVICE: it is built
// from Exa's documentation and tested only against a scripted server; no request has been sent to
// api.exa.ai from this code. A live check needs the owner's go-ahead and a key.
//
// Built from https://docs.exa.ai/reference/search, read on 2026-12-07 (OpenAPI 3.1.0, "Exa Public
// API" version 2.0.0; the page carries no date):
// - `POST https://api.exa.ai/search` with a JSON body, the key in `x-api-key` (or a bearer token);
//   only `query` is required.
// - `type` auto (default) | lite | deep-lite | deep; `numResults` 1-100 (default 10);
//   `userLocation`: "The two-letter ISO 3166-1 country code of the user, e.g. US"; no language
//   parameter. `contents` (text, highlights, summary) is off unless asked, and costs extra, so it is
//   not asked: a hit's snippet is its highlight or summary when Exa sends one, else empty.
// - 200: `{requestId, results: [{title, url, id, publishedDate, author, text, highlights, summary,
//   …}], costDollars, …}`; `title` may be null.
// - Errors `{requestId, error, tag}`: 400, 401, 402 (out of credits or over a spending budget), 403,
//   429, 500, 503.
import {
  BAD_RESPONSE,
  HTTP_ERROR,
  KEYED_MAX_BYTES,
  KEYED_MAX_RESULTS,
  type KeyedConfig,
  keyedEndpoint,
  keyedFailure,
  QUOTA,
  throttled,
  transportFailure,
  UNAUTHORIZED,
} from './keyed.ts';
import { revealSecret } from './secret.ts';
import { parseJson, serviceRequest } from './service.ts';
import type { ProviderHit, SearchProvider } from './types.ts';

export const EXA_ENDPOINT = 'https://api.exa.ai/search';
const ENGINE = 'exa';

function snippetOf(result: Record<string, unknown>): string {
  const { highlights, summary } = result;
  if (Array.isArray(highlights)) {
    const first = highlights.find((h): h is string => typeof h === 'string');
    if (first !== undefined) return first;
  }
  return typeof summary === 'string' ? summary : '';
}

/** Exa as a provider (`exa`, one engine). Throws a RangeError for an endpoint it cannot use. */
export function createExaProvider(config: KeyedConfig): SearchProvider {
  const endpoint = keyedEndpoint(config.endpoint ?? EXA_ENDPOINT, 'Exa', EXA_ENDPOINT);
  const { key } = config;
  return {
    id: ENGINE,
    engines: [ENGINE],
    async query(request) {
      const response = await serviceRequest({
        url: endpoint,
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-api-key': revealSecret(key),
        },
        body: JSON.stringify({
          query: request.query,
          type: 'auto',
          numResults: KEYED_MAX_RESULTS,
          userLocation: request.market.country,
        }),
        deadline: request.deadline,
        signal: request.signal,
        now: request.now,
        maxBytes: KEYED_MAX_BYTES,
      });
      if (response.kind === 'failed') {
        return keyedFailure(ENGINE, transportFailure(response), response.status);
      }
      const status = response.status;
      // 401 and 403: the key; 402: credits or budget spent. Each rests the engine an hour.
      if (status === 401 || status === 403) return keyedFailure(ENGINE, UNAUTHORIZED, status);
      if (status === 402) return keyedFailure(ENGINE, QUOTA, status);
      if (status === 429) return keyedFailure(ENGINE, throttled(response.headers), status);
      if (status !== 200) return keyedFailure(ENGINE, HTTP_ERROR, status);
      const parsed = parseJson(response.body);
      const results =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>).results
          : undefined;
      if (!Array.isArray(results)) return keyedFailure(ENGINE, BAD_RESPONSE);
      const hits: ProviderHit[] = [];
      for (const r of results) {
        if (typeof r !== 'object' || r === null) continue;
        const result = r as Record<string, unknown>;
        if (typeof result.url !== 'string') continue;
        hits.push({
          url: result.url,
          title: typeof result.title === 'string' ? result.title : '',
          snippet: snippetOf(result),
          engine: ENGINE,
        });
      }
      return {
        ok: true,
        hits,
        engines: [
          { engine: ENGINE, status: hits.length > 0 ? 'answered' : 'empty', hits: hits.length },
        ],
      };
    },
  };
}
