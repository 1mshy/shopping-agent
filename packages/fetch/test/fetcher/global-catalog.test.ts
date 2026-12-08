// The Global Catalog door (S§5.3): the caller hands a small validated value, and packages/fetch
// builds the one POST it allows, to the one endpoint, through the guard, pacing and the wall
// classifier like every other request. The per-store door's own tests are store-catalog.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CookieJars } from '../../src/cookies/index.ts';
import {
  classifyResponse,
  createFetcher,
  createHttpNetwork,
  createRequestBudget,
  fetchPage,
  GLOBAL_CATALOG_ENDPOINT,
  GLOBAL_CATALOG_MAX_BYTES,
  type GlobalCatalogSearch,
  globalCatalogBody,
  isGlobalCatalogEndpoint,
  isStoreCatalogEndpoint,
  memoryPacingStore,
  memoryPlaybookStore,
  type RobotsMode,
  validGlobalCatalogSearch,
  validProfileUrl,
} from '../../src/index.ts';
import { PinningProxy } from '../../src/transport/socks-proxy.ts';

const wire = vi.hoisted(() => vi.fn<(url: string, init: RequestInit) => Promise<Response>>());
vi.mock('impit', () => ({
  Impit: class {
    fetch = wire;
  },
}));

const endpoint = 'https://catalog.shopify.com/api/ucp/mcp';
const robots = 'https://catalog.shopify.com/robots.txt';
const PROFILE =
  'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json';
const search: GlobalCatalogSearch = {
  query: 'merino wool socks',
  country: 'CA',
  currency: 'CAD',
  language: 'en-CA',
  limit: 20,
  profileUrl: PROFILE,
};

beforeEach(() => {
  wire.mockReset();
});

function setup(reply: Response, robotsMode: RobotsMode = 'ignore', robotsText = '') {
  let instant = 0;
  const now = () => instant;
  const proxy = new PinningProxy();
  vi.spyOn(proxy, 'allow').mockResolvedValue({
    state: 'connected',
    failure: undefined,
    proxyUrl: 'socks5h://in-process',
    close() {},
  });
  const lookup = vi.fn(async () => ['23.227.38.33']);
  const network = createHttpNetwork({ proxy, resolver: { lookup }, now });
  wire.mockImplementation(async (url) => {
    if (url === robots) {
      return new Response(robotsText, { headers: { 'content-type': 'text/plain' } });
    }
    if (url !== endpoint) throw new Error('unscripted URL');
    return reply;
  });
  const jars = new CookieJars();
  jars.jar('catalog.shopify.com').store(['saved=old; Path=/'], endpoint, now());
  const fetcher = createFetcher({
    network,
    jars,
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    classify: classifyResponse,
    robotsMode: () => robotsMode,
    now,
    sleep: async (ms) => {
      instant += ms;
    },
    random: () => 0.5,
  });
  const base = {
    url: endpoint,
    rung: 'api' as const,
    pageKind: 'api' as const,
    deadline: 30_000,
    signal: new AbortController().signal,
    globalCatalogSearch: search,
  };
  return { fetcher, base, lookup, jars };
}

const ok = () =>
  new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
    headers: { 'content-type': 'application/json', 'set-cookie': 'learned=new; Path=/' },
  });

describe('the request the door builds', () => {
  it('sends one anonymous POST whose body packages/fetch builds from the value', async () => {
    const s = setup(ok());
    expect((await s.fetcher.get(s.base)).outcome.kind).toBe('ok');
    expect(wire.mock.calls.map(([u, o]) => [u, o.method])).toEqual([[endpoint, 'POST']]);
    const init = wire.mock.calls[0]?.[1];
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json, text/event-stream');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(init?.redirect).toBe('manual');
    expect(JSON.parse(String(init?.body))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'search_catalog',
        arguments: {
          meta: { 'ucp-agent': { profile: PROFILE } },
          catalog: {
            query: 'merino wool socks',
            context: { address_country: 'CA', currency: 'CAD', language: 'en-CA' },
            pagination: { limit: 20 },
          },
        },
      },
    });
    expect(String(init?.body)).toBe(globalCatalogBody(endpoint, search));
    // Anonymous: nothing sent, nothing learned.
    expect(s.jars.jar('catalog.shopify.com').header(endpoint, 1)).toBe('saved=old');
    expect(s.lookup).toHaveBeenCalledWith('catalog.shopify.com');
  });

  it('asks robots.txt first under `respect`, anonymously, and honours a refusal', async () => {
    const s = setup(ok(), 'respect', 'User-agent: *\nDisallow: /api/');
    expect((await s.fetcher.get(s.base)).outcome).toMatchObject({
      kind: 'refused_by_policy',
      reason: 'robots',
    });
    expect(wire.mock.calls.map(([u, o]) => [u, o.method])).toEqual([[robots, 'GET']]);
    expect(new Headers(wire.mock.calls[0]?.[1].headers).get('cookie')).toBeNull();
  });

  it('never follows a redirect and keeps the wall classifier', async () => {
    const s = setup(
      new Response(null, {
        status: 307,
        headers: { location: 'https://elsewhere.example/api/ucp/mcp' },
      }),
    );
    expect((await s.fetcher.get(s.base)).outcome).toMatchObject({
      kind: 'network_error',
      code: 'HTTP_307',
    });
    const walled = setup(new Response('<html>', { status: 403 }));
    expect((await walled.fetcher.get(walled.base)).outcome).toMatchObject({ kind: 'wall' });
    expect(wire.mock.calls.map(([u]) => u)).toEqual([endpoint, endpoint]);
  });

  it('caps the body at its own limit even when the caller asks for more', async () => {
    const s = setup(new Response('a'.repeat(GLOBAL_CATALOG_MAX_BYTES + 1)));
    expect(
      (await s.fetcher.get({ ...s.base, maxBodyBytes: 16 * 1024 * 1024 })).outcome,
    ).toMatchObject({ kind: 'refused_by_policy', reason: 'body_size' });
  });

  it('counts against the wire budget like every request', async () => {
    const s = setup(ok());
    const result = await s.fetcher.get({ ...s.base, wireBudget: createRequestBudget(0) });
    expect(result.outcome).toMatchObject({ kind: 'refused_by_policy', reason: 'budget' });
    expect(wire).not.toHaveBeenCalled();
  });
});

describe('what the door refuses, before robots, DNS or the transport', () => {
  const refusals: [string, Record<string, unknown>][] = [
    ['another host', { url: 'https://shop.example/api/ucp/mcp' }],
    ['a look-alike host', { url: 'https://catalog.shopify.com.evil.example/api/ucp/mcp' }],
    ['the host with a trailing dot', { url: 'https://catalog.shopify.com./api/ucp/mcp' }],
    ['http', { url: 'http://catalog.shopify.com/api/ucp/mcp' }],
    ['another port', { url: 'https://catalog.shopify.com:8443/api/ucp/mcp' }],
    ['a trailing slash', { url: 'https://catalog.shopify.com/api/ucp/mcp/' }],
    ['a query string', { url: 'https://catalog.shopify.com/api/ucp/mcp?session=1' }],
    ['another path', { url: 'https://catalog.shopify.com/api/ucp' }],
    ['user-info', { url: 'https://u:p@catalog.shopify.com/api/ucp/mcp' }],
    ['the http rung', { rung: 'http' }],
    ['a limit over 50', { globalCatalogSearch: { ...search, limit: 51 } }],
    ['a limit of 0', { globalCatalogSearch: { ...search, limit: 0 } }],
    ['a fractional limit', { globalCatalogSearch: { ...search, limit: 2.5 } }],
    ['an empty query', { globalCatalogSearch: { ...search, query: '  ' } }],
    ['a query over 512', { globalCatalogSearch: { ...search, query: 'a'.repeat(513) } }],
    ['a bad country', { globalCatalogSearch: { ...search, country: 'ca' } }],
    ['the unknown currency', { globalCatalogSearch: { ...search, currency: 'unknown' } }],
    ['a bad language', { globalCatalogSearch: { ...search, language: 'und' } }],
    [
      'an http profile',
      { globalCatalogSearch: { ...search, profileUrl: 'http://cdn.example.org/p.json' } },
    ],
    [
      'a profile with user-info',
      { globalCatalogSearch: { ...search, profileUrl: 'https://u:p@cdn.example.org/p.json' } },
    ],
    [
      'a profile on an address',
      { globalCatalogSearch: { ...search, profileUrl: 'https://93.184.216.34/p.json' } },
    ],
    [
      'a profile on localhost',
      { globalCatalogSearch: { ...search, profileUrl: 'https://localhost/p.json' } },
    ],
    [
      'a profile with a fragment',
      { globalCatalogSearch: { ...search, profileUrl: `${PROFILE}#x` } },
    ],
    ['a smuggled body', { globalCatalogSearch: { ...search, body: '{"method":"tools/call"}' } }],
    ['a smuggled method', { globalCatalogSearch: { ...search, method: 'DELETE' } }],
    [
      'smuggled headers',
      { globalCatalogSearch: { ...search, headers: { authorization: 'Bearer x' } } },
    ],
    ['a smuggled tool', { globalCatalogSearch: { ...search, name: 'get_product' } }],
    [
      'both doors at once',
      { catalogSearch: { query: 'q', country: 'CA', currency: 'CAD', language: 'en' } },
    ],
  ];

  it.each(refusals)('refuses %s', async (_, change) => {
    const s = setup(ok());
    await expect(s.fetcher.get({ ...s.base, ...change } as never)).rejects.toThrow(RangeError);
    expect(wire).not.toHaveBeenCalled();
    expect(s.lookup).not.toHaveBeenCalled();
  });

  it('refuses the same values at fetchPage, for a caller that skips the fetcher', async () => {
    const s = setup(ok());
    const network = { open: () => ({ lookup: s.lookup, exchange: () => Promise.reject() }) };
    for (const [, change] of refusals) {
      await expect(
        fetchPage({ ...s.base, ...change } as never, {
          network: network as never,
          jars: new CookieJars(),
        }),
      ).rejects.toThrow(RangeError);
    }
    expect(s.lookup).not.toHaveBeenCalled();
  });

  it('keeps the two doors apart: neither endpoint is valid for the other', async () => {
    expect(isGlobalCatalogEndpoint(GLOBAL_CATALOG_ENDPOINT)).toBe(true);
    expect(GLOBAL_CATALOG_ENDPOINT).toBe(endpoint);
    expect(isStoreCatalogEndpoint(GLOBAL_CATALOG_ENDPOINT)).toBe(false);
    expect(isGlobalCatalogEndpoint('https://shop.example/api/ucp/mcp')).toBe(false);
    const s = setup(ok());
    await expect(
      s.fetcher.get({
        ...s.base,
        globalCatalogSearch: undefined,
        catalogSearch: { query: 'q', country: 'CA', currency: 'CAD', language: 'en' },
      } as never),
    ).rejects.toThrow(RangeError);
    expect(wire).not.toHaveBeenCalled();
  });

  it('builds no body from an invalid value', () => {
    expect(validGlobalCatalogSearch(search)).toBe(true);
    expect(validGlobalCatalogSearch({ ...search, extra: 1 })).toBe(false);
    expect(validGlobalCatalogSearch(null)).toBe(false);
    expect(() => globalCatalogBody(endpoint, { ...search, limit: 51 })).toThrow(RangeError);
    expect(() => globalCatalogBody('https://shop.example/api/ucp/mcp', search)).toThrow(RangeError);
    expect(validProfileUrl(PROFILE)).toBe(true);
  });
});
