// The SearXNG provider against a scripted server shaped like SearXNG's JSON API (searx/webapp.py
// `search`, searx/webutils.py `get_json_response`).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createSearxngProvider,
  type ProviderRequest,
  SEARXNG_ADDON_URL,
  SEARXNG_DEFAULT_ENGINES,
  searxngLanguage,
  searxngQueryText,
} from '../../src/index.ts';
import { FakeClock, type ScriptedServer, scriptedServer, searxngBody } from './helpers.ts';

let server: ScriptedServer;
beforeEach(async () => {
  server = await scriptedServer(() => ({ body: searxngBody([]) }));
});
afterEach(async () => {
  await server.close();
});

const clock = new FakeClock();
function request(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    query: 'raspberry pi 5 8gb',
    market: { country: 'CA', language: 'en' },
    engines: ['duckduckgo', 'brave'],
    deadline: clock.now() + 8_000,
    signal: new AbortController().signal,
    now: clock.now,
    ...over,
  };
}

describe('the add-on defaults', () => {
  it('reaches the add-on by its compose service name and asks DuckDuckGo and Brave', () => {
    expect(SEARXNG_ADDON_URL).toBe('http://searxng:8080');
    expect(SEARXNG_DEFAULT_ENGINES).toEqual(['duckduckgo', 'brave']);
    const addon = createSearxngProvider({ id: 'searxng', baseUrl: SEARXNG_ADDON_URL });
    expect(addon.engines).toEqual(['duckduckgo', 'brave']);
  });

  it('refuses a base URL it cannot use, without repeating it', () => {
    expect(() =>
      createSearxngProvider({ id: 'searxng', baseUrl: 'https://me:hunter2@search.example' }),
    ).toThrow(/^(?!.*hunter2)/);
    expect(() => createSearxngProvider({ id: 'searxng', baseUrl: 'ftp://x.example' })).toThrow(
      RangeError,
    );
    expect(() => createSearxngProvider({ id: 'Bad Id', baseUrl: 'http://searxng:8080' })).toThrow(
      RangeError,
    );
    expect(() =>
      createSearxngProvider({ id: 'searxng', baseUrl: 'http://searxng:8080', engines: [] }),
    ).toThrow(RangeError);
  });

  it('refuses a base path that could change the host (`//`, a backslash), so nothing is sent elsewhere', async () => {
    const otherHost = new URL(server.origin).host;
    for (const baseUrl of [
      `http://127.0.0.1:9//${otherHost}/`,
      'http://searxng:8080//169.254.169.254/',
      'http://searxng:8080/searx//x/',
      `http://127.0.0.1:9/\\\\${otherHost}/`,
      'http://searxng:8080/a\\b/',
    ]) {
      expect(() => createSearxngProvider({ id: 'searxng', baseUrl }), baseUrl).toThrow(RangeError);
    }
    expect(server.seen).toHaveLength(0);
  });
});

describe('searxngLanguage', () => {
  it('puts the user’s language and country together as SearXNG validates it', () => {
    expect(searxngLanguage({ country: 'CA', language: 'en' })).toBe('en-CA');
    expect(searxngLanguage({ country: 'CA', language: 'fr-CA' })).toBe('fr-CA');
    expect(searxngLanguage({ country: 'CA', language: 'en-US' })).toBe('en-CA');
    expect(searxngLanguage({ country: 'TW', language: 'zh-Hant-TW' })).toBe('zh-TW');
    expect(searxngLanguage({ country: 'DE', language: 'gsw' })).toBe('gsw-DE');
  });
});

describe('searxngQueryText', () => {
  it('takes the meaning out of SearXNG’s query syntax, so the query cannot pick engines', () => {
    // `!bang` picks an engine or category, `!!` redirects, `:xx` sets the language, `<n` a timeout.
    expect(searxngQueryText('!go pi 5 :fr <3 !! case')).toBe('go pi 5 fr 3 case');
    expect(searxngQueryText('usb-c hub')).toBe('usb-c hub');
  });

  it('strips `?` too, which older SearXNG versions parsed as an engine mark', () => {
    expect(searxngQueryText('?brave tv')).toBe('brave tv');
    expect(searxngQueryText('??x')).toBe('x');
    expect(searxngQueryText('!?x')).toBe('x');
    expect(searxngQueryText('?:<!x tv')).toBe('x tv');
    // A word that is only marks goes; a mark inside or at the end of a word stays.
    expect(searxngQueryText('tv !?:< ?! case')).toBe('tv case');
    expect(searxngQueryText('what? 4k:hdr a<b')).toBe('what? 4k:hdr a<b');
  });
});

describe('createSearxngProvider', () => {
  const provider = () =>
    createSearxngProvider({ id: 'searxng', baseUrl: `${server.origin}/searx/` });

  it('asks for JSON with the market’s language, the engines with a token and an English locale', async () => {
    clock.set(Date.UTC(2026, 11, 7, 9));
    await provider().query(request({ engines: ['brave'] }));
    expect(server.seen).toHaveLength(1);
    const seen = server.seen[0];
    expect(seen?.method).toBe('GET');
    expect(seen?.url.pathname).toBe('/searx/search');
    expect(Object.fromEntries(seen?.url.searchParams ?? [])).toEqual({
      q: 'raspberry pi 5 8gb',
      format: 'json',
      language: 'en-CA',
      engines: 'brave',
      locale: 'en',
      pageno: '1',
      timeout_limit: '7.0',
    });
    expect(seen?.headers.accept).toBe('application/json');
    expect(seen?.headers.cookie).toBeUndefined();
  });

  it('appends /search to the base path, with or without its final slash', async () => {
    for (const base of [server.origin, `${server.origin}/`, `${server.origin}/searx`]) {
      await createSearxngProvider({ id: 'searxng', baseUrl: base }).query(request());
    }
    expect(server.seen.map((s) => s.url.pathname)).toEqual(['/search', '/search', '/searx/search']);
  });

  it('reads the hits and which engines answered, were empty or did not answer', async () => {
    server.script(() => ({
      body: searxngBody(
        [
          {
            url: 'https://pishop.ca/p/pi5',
            title: 'Pi 5',
            content: 'CA$ 119.95',
            engine: 'duckduckgo',
          },
          {
            url: 'https://abra.example/pi5',
            engine: 'duckduckgo',
            engines: ['duckduckgo', 'brave'],
          },
        ],
        [['wikipedia', 'timeout']],
      ),
    }));
    const answer = await provider().query(
      request({ engines: ['duckduckgo', 'brave', 'wikipedia', 'mojeek'] }),
    );
    expect(answer.ok).toBe(true);
    expect(answer.hits).toEqual([
      {
        url: 'https://pishop.ca/p/pi5',
        title: 'Pi 5',
        snippet: 'CA$ 119.95',
        engine: 'duckduckgo',
      },
      {
        url: 'https://abra.example/pi5',
        title: 'A title',
        snippet: 'A snippet',
        engine: 'duckduckgo',
      },
    ]);
    expect(answer.engines).toEqual([
      { engine: 'duckduckgo', status: 'answered', hits: 2 },
      { engine: 'brave', status: 'answered', hits: 1 },
      { engine: 'wikipedia', status: 'timed_out', reason: 'engine_timeout', hits: 0 },
      { engine: 'mojeek', status: 'empty', hits: 0 },
    ]);
  });

  it('classifies the unresponsive engines by SearXNG’s error text', async () => {
    server.script(() => ({
      body: searxngBody(
        [],
        [
          ['bing', 'HTTP error'],
          ['brave', 'Suspended: too many requests'],
          ['duckduckgo', 'CAPTCHA'],
          ['qwant', 'access denied'],
          ['yahoo', 'parsing error'],
        ],
      ),
    }));
    const answer = await provider().query(
      request({ engines: ['duckduckgo', 'brave', 'qwant', 'yahoo', 'bing'] }),
    );
    expect(answer.ok).toBe(true);
    expect(answer.engines).toEqual([
      { engine: 'duckduckgo', status: 'throttled', reason: 'captcha', hits: 0 },
      { engine: 'brave', status: 'throttled', reason: 'too_many_requests', hits: 0 },
      { engine: 'qwant', status: 'throttled', reason: 'access_denied', hits: 0 },
      { engine: 'yahoo', status: 'errored', reason: 'engine_error', hits: 0 },
      { engine: 'bing', status: 'errored', reason: 'engine_error', hits: 0 },
    ]);
  });

  it('reports an engine the response names but that was not asked', async () => {
    server.script(() => ({
      body: searxngBody([{ url: 'https://x.example/p', engine: 'bing' }]),
    }));
    const answer = await provider().query(request({ engines: ['brave'] }));
    expect(answer.engines).toEqual([
      { engine: 'brave', status: 'empty', hits: 0 },
      { engine: 'bing', status: 'answered', hits: 1 },
    ]);
  });

  it('gives a merged hit to the first asked engine that found it, and drops one only engines not asked found', async () => {
    server.script(() => ({
      body: searxngBody([
        { url: 'https://s1.example/p', engine: 'brave', engines: ['brave', 'duckduckgo'] },
        { url: 'https://s2.example/p', engine: 'duckduckgo', engines: ['duckduckgo', 'brave'] },
        { url: 'https://s3.example/p', engine: 'brave' },
        // Not asked and not this provider's (an external instance's own engine): kept.
        { url: 'https://s4.example/p', engine: 'bing' },
        // Found by no asked engine, but by one of this provider's engines that was not asked.
        { url: 'https://s5.example/p', engine: 'bing', engines: ['bing', 'brave'] },
      ]),
    }));
    const answer = await provider().query(request({ engines: ['duckduckgo'] }));
    expect(answer.hits.map((h) => [h.url, h.engine])).toEqual([
      ['https://s1.example/p', 'duckduckgo'],
      ['https://s2.example/p', 'duckduckgo'],
      ['https://s4.example/p', 'bing'],
    ]);
    expect(answer.engines).toEqual([
      { engine: 'duckduckgo', status: 'answered', hits: 2 },
      { engine: 'bing', status: 'answered', hits: 1 },
    ]);
  });

  it('sends nothing when the query is only SearXNG syntax marks', async () => {
    const answer = await provider().query(request({ query: '!! ? : < !?' }));
    expect(server.seen).toHaveLength(0);
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe('internal');
    expect(answer.engines.map((e) => [e.engine, e.status, e.reason])).toEqual([
      ['duckduckgo', 'errored', 'internal'],
      ['brave', 'errored', 'internal'],
    ]);
  });

  it('fails the request on a refusal, a redirect, a non-JSON body or the wrong shape', async () => {
    const cases: Array<[() => object, string, number | undefined]> = [
      [() => ({ status: 403, body: 'Forbidden' }), 'http_error', 403],
      [() => ({ status: 500, body: { error: 'search error' } }), 'http_error', 500],
      [
        () => ({ status: 302, headers: { location: 'https://elsewhere.example/' } }),
        'redirect',
        302,
      ],
      [() => ({ body: '<html>not json</html>' }), 'bad_response', undefined],
      [() => ({ body: { results: 'nope' } }), 'bad_response', undefined],
    ];
    for (const [reply, reason, httpStatus] of cases) {
      server.script(reply);
      const answer = await provider().query(request());
      expect(answer.ok, reason).toBe(false);
      expect(answer.reason).toBe(reason);
      expect(answer.httpStatus).toBe(httpStatus);
      expect(answer.hits).toEqual([]);
      expect(answer.engines.map((e) => [e.engine, e.status, e.reason])).toEqual([
        ['duckduckgo', 'errored', reason],
        ['brave', 'errored', reason],
      ]);
    }
  });

  it('takes an instance limiter’s 429 as every asked engine throttled', async () => {
    server.script(() => ({
      status: 429,
      headers: { 'retry-after': '900' },
      body: 'Too Many Requests',
    }));
    const answer = await provider().query(request());
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe('throttled');
    expect(answer.engines).toEqual([
      {
        engine: 'duckduckgo',
        status: 'throttled',
        reason: 'too_many_requests',
        hits: 0,
        retryAfterMs: 900_000,
      },
      {
        engine: 'brave',
        status: 'throttled',
        reason: 'too_many_requests',
        hits: 0,
        retryAfterMs: 900_000,
      },
    ]);
  });

  it('times out at the deadline and stops on abort, with every asked engine marked', async () => {
    server.script(() => 'hang');
    const timedOut = await provider().query(request({ deadline: clock.now() + 150 }));
    expect(timedOut.reason).toBe('timed_out');
    expect(timedOut.engines.map((e) => [e.status, e.reason])).toEqual([
      ['timed_out', 'deadline'],
      ['timed_out', 'deadline'],
    ]);

    const controller = new AbortController();
    const pending = provider().query(request({ signal: controller.signal }));
    setTimeout(() => controller.abort(), 50);
    const cancelled = await pending;
    expect(cancelled.reason).toBe('cancelled');
    // A cancel cuts the engine short as the deadline does (S§2.8 `timedOut`), with its own reason.
    expect(cancelled.engines.map((e) => [e.status, e.reason])).toEqual([
      ['timed_out', 'cancelled'],
      ['timed_out', 'cancelled'],
    ]);
  });
});
