// The Tavily and Exa providers against scripted servers shaped like their documented APIs. Neither
// has been run against the real service (search/tavily.ts, search/exa.ts).
import { inspect } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createExaProvider,
  createTavilyProvider,
  EXA_ENDPOINT,
  type ProviderRequest,
  type SearchProvider,
  secretKey,
  TAVILY_ENDPOINT,
  tavilyCountry,
} from '../../src/index.ts';
import { FakeClock, type ScriptedServer, scriptedServer } from './helpers.ts';

const TAVILY_KEY = 'tvly-dev-SECRET0123456789';
const EXA_KEY = 'exa-SECRET-abcdef0123456789';

let server: ScriptedServer;
beforeEach(async () => {
  server = await scriptedServer(() => ({ body: { results: [] } }));
});
afterEach(async () => {
  await server.close();
});

const clock = new FakeClock();
function request(over: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    query: 'sony wh-1000xm5',
    market: { country: 'CA', language: 'fr-CA' },
    engines: [],
    deadline: clock.now() + 8_000,
    signal: new AbortController().signal,
    now: clock.now,
    ...over,
  };
}

function key(text: string) {
  const k = secretKey(text);
  if (k === null) throw new Error('not a key');
  return k;
}

describe('secretKey', () => {
  it('never shows its value when printed, serialised or inspected', () => {
    const k = key(TAVILY_KEY);
    expect(String(k)).not.toContain('SECRET');
    expect(JSON.stringify({ k })).not.toContain('SECRET');
    expect(inspect(k)).not.toContain('SECRET');
    expect(`${k}`).toBe('[redacted]');
  });

  it('refuses a value that could not go into a header', () => {
    expect(secretKey('')).toBeNull();
    expect(secretKey('a b')).toBeNull();
    expect(secretKey('abc\r\nX-Evil: 1')).toBeNull();
    expect(secretKey('é')).toBeNull();
    expect(secretKey('x'.repeat(513))).toBeNull();
  });
});

describe('tavilyCountry', () => {
  it('names the country as Tavily’s enumeration does, or not at all', () => {
    expect(tavilyCountry('CA')).toBe('canada');
    expect(tavilyCountry('GB')).toBe('united kingdom');
    expect(tavilyCountry('US')).toBe('united states');
    expect(tavilyCountry('CZ')).toBe('czech republic');
    expect(tavilyCountry('TR')).toBe('turkey');
    expect(tavilyCountry('RU')).toBe('russia');
    expect(tavilyCountry('HK')).toBeNull();
  });
});

describe('createTavilyProvider', () => {
  const provider = () =>
    createTavilyProvider({ key: key(TAVILY_KEY), endpoint: `${server.origin}/search` });

  it('defaults to the documented endpoint and refuses a plain-http one off loopback', () => {
    expect(TAVILY_ENDPOINT).toBe('https://api.tavily.com/search');
    expect(createTavilyProvider({ key: key(TAVILY_KEY) }).engines).toEqual(['tavily']);
    expect(() =>
      createTavilyProvider({ key: key(TAVILY_KEY), endpoint: 'http://api.tavily.example/search' }),
    ).toThrow(RangeError);
  });

  it('posts the query with the market’s country and language and the key as a bearer token', async () => {
    server.script(() => ({
      body: {
        query: 'sony wh-1000xm5',
        results: [
          { url: 'https://www.sony.ca/fr/p', title: 'WH-1000XM5', content: 'Casque…', score: 0.8 },
          {
            url: 'https://bestbuy.ca/p',
            title: 'Sony',
            content: '',
            score: 0.5,
            raw_content: null,
          },
        ],
        response_time: 1.2,
        request_id: 'r1',
      },
    }));
    const answer = await provider().query(request());
    const seen = server.seen[0];
    expect(seen?.method).toBe('POST');
    expect(seen?.headers.authorization).toBe(`Bearer ${TAVILY_KEY}`);
    expect(seen?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(seen?.body ?? '')).toEqual({
      query: 'sony wh-1000xm5',
      topic: 'general',
      search_depth: 'basic',
      max_results: 10,
      country: 'canada',
      language: 'fr',
      auto_parameters: false,
      include_answer: false,
      include_raw_content: false,
      include_images: false,
    });
    expect(answer).toEqual({
      ok: true,
      hits: [
        {
          url: 'https://www.sony.ca/fr/p',
          title: 'WH-1000XM5',
          snippet: 'Casque…',
          engine: 'tavily',
        },
        { url: 'https://bestbuy.ca/p', title: 'Sony', snippet: '', engine: 'tavily' },
      ],
      engines: [{ engine: 'tavily', status: 'answered', hits: 2 }],
    });
  });

  it('sends no country Tavily cannot name', async () => {
    await provider().query(request({ market: { country: 'HK', language: 'zh-Hant-HK' } }));
    const body = JSON.parse(server.seen[0]?.body ?? '');
    expect(body.country).toBeUndefined();
    expect(body.language).toBe('zh');
  });

  it('maps the documented error statuses', async () => {
    const cases: Array<[number, Record<string, string>, string, string, number | undefined]> = [
      [401, {}, 'errored', 'unauthorized', undefined],
      [403, {}, 'errored', 'unauthorized', undefined],
      [429, { 'retry-after': '60' }, 'throttled', 'too_many_requests', 60_000],
      [402, {}, 'errored', 'quota', undefined],
      [432, {}, 'errored', 'quota', undefined],
      [433, {}, 'errored', 'quota', undefined],
      [400, {}, 'errored', 'http_error', undefined],
      [500, {}, 'errored', 'http_error', undefined],
    ];
    for (const [status, headers, engineStatus, reason, retryAfterMs] of cases) {
      server.script((req) => ({
        status,
        headers,
        // A hostile or careless server echoing the key back must not get it into the report.
        body: { detail: { error: `bad key ${req.headers.authorization}` } },
      }));
      const answer = await provider().query(request());
      expect(answer.ok).toBe(false);
      expect(answer.httpStatus).toBe(status);
      expect(answer.engines).toEqual([
        {
          engine: 'tavily',
          status: engineStatus,
          reason,
          hits: 0,
          ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
        },
      ]);
      expect(JSON.stringify(answer)).not.toContain('SECRET');
    }
  });
});

describe('createExaProvider', () => {
  const provider = () =>
    createExaProvider({ key: key(EXA_KEY), endpoint: `${server.origin}/search` });

  it('defaults to the documented endpoint', () => {
    expect(EXA_ENDPOINT).toBe('https://api.exa.ai/search');
    expect(createExaProvider({ key: key(EXA_KEY) }).engines).toEqual(['exa']);
  });

  it('posts the query with the user’s country and the key in x-api-key', async () => {
    server.script(() => ({
      body: {
        requestId: 'r1',
        results: [
          {
            id: 'a',
            url: 'https://www.sony.ca/p',
            title: 'WH-1000XM5',
            highlights: ['Noise cancelling'],
          },
          { id: 'b', url: 'https://bestbuy.ca/p', title: null },
        ],
      },
    }));
    const answer = await provider().query(request());
    const seen = server.seen[0];
    expect(seen?.headers['x-api-key']).toBe(EXA_KEY);
    expect(seen?.headers.authorization).toBeUndefined();
    expect(JSON.parse(seen?.body ?? '')).toEqual({
      query: 'sony wh-1000xm5',
      type: 'auto',
      numResults: 10,
      userLocation: 'CA',
    });
    expect(answer).toEqual({
      ok: true,
      hits: [
        {
          url: 'https://www.sony.ca/p',
          title: 'WH-1000XM5',
          snippet: 'Noise cancelling',
          engine: 'exa',
        },
        { url: 'https://bestbuy.ca/p', title: '', snippet: '', engine: 'exa' },
      ],
      engines: [{ engine: 'exa', status: 'answered', hits: 2 }],
    });
  });

  it('maps the documented error statuses and keeps the key out of the report', async () => {
    const cases: Array<[number, string, string]> = [
      [401, 'errored', 'unauthorized'],
      [403, 'errored', 'unauthorized'],
      [402, 'errored', 'quota'],
      [429, 'throttled', 'too_many_requests'],
      [503, 'errored', 'http_error'],
    ];
    for (const [status, engineStatus, reason] of cases) {
      server.script((req) => ({
        status,
        body: { requestId: 'r', error: `key ${req.headers['x-api-key']}`, tag: 'X' },
      }));
      const answer = await provider().query(request());
      expect(answer.engines).toEqual([{ engine: 'exa', status: engineStatus, reason, hits: 0 }]);
      expect(JSON.stringify(answer)).not.toContain('SECRET');
    }
  });

  it('answers empty when Exa finds nothing', async () => {
    server.script(() => ({ body: { requestId: 'r', results: [] } }));
    expect((await provider().query(request())).engines).toEqual([
      { engine: 'exa', status: 'empty', hits: 0 },
    ]);
  });
});

describe('the endpoint a key is sent to', () => {
  const make = [
    (endpoint: string) => createTavilyProvider({ key: key(TAVILY_KEY), endpoint }),
    (endpoint: string) => createExaProvider({ key: key(EXA_KEY), endpoint }),
  ];

  it('is the provider’s documented https origin, or a literal loopback address', () => {
    for (const create of make) {
      expect(() => create('https://evil.example/search')).toThrow(RangeError);
      expect(() => create('https://api.tavily.com.evil.example/search')).toThrow(RangeError);
      expect(() => create('http://localhost:1/search')).toThrow(RangeError);
      expect(() => create('http://localhost./search')).toThrow(RangeError);
      expect(() => create('http://127.0.0.2/search')).toThrow(RangeError);
      expect(() => create('http://127.0.0.1:1/search')).not.toThrow();
      expect(() => create('http://[::1]:1/search')).not.toThrow();
    }
    expect(() => make[0]?.('https://api.tavily.com/search')).not.toThrow();
    expect(() => make[1]?.('https://api.exa.ai/search')).not.toThrow();
    expect(() => make[0]?.('https://api.exa.ai/search')).toThrow(RangeError);
  });

  it('refuses a path with an empty segment or a backslash, and never sends elsewhere', async () => {
    const otherHost = new URL(server.origin).host;
    for (const create of make) {
      for (const endpoint of [
        `http://127.0.0.1:9//${otherHost}/search`,
        `http://127.0.0.1:9/\\${otherHost}/search`,
      ]) {
        expect(() => create(endpoint), endpoint).toThrow(RangeError);
      }
    }
    expect(server.seen).toHaveLength(0);
  });
});

describe('every keyed provider', () => {
  it('keeps the key out of its own printed form', () => {
    const providers: SearchProvider[] = [
      createTavilyProvider({ key: key(TAVILY_KEY) }),
      createExaProvider({ key: key(EXA_KEY) }),
    ];
    for (const p of providers) {
      expect(inspect(p, { depth: 10, showHidden: true })).not.toContain('SECRET');
      expect(JSON.stringify(p)).not.toContain('SECRET');
    }
  });
});
