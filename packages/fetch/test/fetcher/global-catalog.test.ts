// The Global Catalog door (S§5.3): the caller hands a small value, packages/fetch reads it once into
// a validated snapshot and builds the one POST it allows, to the one endpoint, through the guard,
// pacing and the wall classifier like every other request. The door is claimed once per fetcher;
// the fetcher's ordinary `get` refuses the Catalog. The per-store door's own tests are
// store-catalog.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CookieJars } from '../../src/cookies/index.ts';
import {
  globalCatalogSnapshotBody,
  isGlobalCatalogSnapshot,
  snapshotGlobalCatalogSearch,
} from '../../src/global-catalog.ts';
import * as fetchPackage from '../../src/index.ts';
import {
  claimGlobalCatalogDoor,
  classifyResponse,
  createFetcher,
  createHttpNetwork,
  createRequestBudget,
  fetchPage,
  GLOBAL_CATALOG_ENDPOINT,
  GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH,
  type GlobalCatalogDoorRequest,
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

function setup(
  reply: Response,
  robotsMode: RobotsMode = 'ignore',
  robotsText = '',
  addresses = ['23.227.38.33'],
) {
  let instant = 0;
  const now = () => instant;
  const proxy = new PinningProxy();
  const allow = vi.spyOn(proxy, 'allow').mockResolvedValue({
    state: 'connected',
    failure: undefined,
    proxyUrl: 'socks5h://in-process',
    close() {},
  });
  const lookup = vi.fn(async () => addresses);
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
  const door = claimGlobalCatalogDoor(fetcher);
  const request: GlobalCatalogDoorRequest = {
    search,
    deadline: 30_000,
    signal: new AbortController().signal,
  };
  return { fetcher, door, request, lookup, jars, allow };
}

const ok = () =>
  new Response('{"jsonrpc":"2.0","id":1,"result":{}}', {
    headers: { 'content-type': 'application/json', 'set-cookie': 'learned=new; Path=/' },
  });

const sentBody = () => JSON.parse(String(wire.mock.calls[0]?.[1].body));

describe('the request the door builds', () => {
  it('sends one anonymous POST whose body packages/fetch builds from the value', async () => {
    const s = setup(ok());
    expect((await s.door.search(s.request)).outcome.kind).toBe('ok');
    expect(wire.mock.calls.map(([u, o]) => [u, o.method])).toEqual([[endpoint, 'POST']]);
    const init = wire.mock.calls[0]?.[1];
    const headers = new Headers(init?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('accept')).toBe('application/json, text/event-stream');
    expect(headers.get('cookie')).toBeNull();
    expect(headers.get('authorization')).toBeNull();
    expect(init?.redirect).toBe('manual');
    expect(sentBody()).toEqual({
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
    expect((await s.door.search(s.request)).outcome).toMatchObject({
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
    expect((await s.door.search(s.request)).outcome).toMatchObject({
      kind: 'network_error',
      code: 'HTTP_307',
    });
    const walled = setup(new Response('<html>', { status: 403 }));
    expect((await walled.door.search(walled.request)).outcome).toMatchObject({ kind: 'wall' });
    expect(wire.mock.calls.map(([u]) => u)).toEqual([endpoint, endpoint]);
  });

  it('caps the body at 1 MiB', async () => {
    const s = setup(new Response('a'.repeat(1024 * 1024 + 1)));
    expect((await s.door.search(s.request)).outcome).toMatchObject({
      kind: 'refused_by_policy',
      reason: 'body_size',
    });
  });

  it('counts against the request and wire budgets like every request', async () => {
    const s = setup(ok());
    const wireOnly = await s.door.search({ ...s.request, wireBudget: createRequestBudget(0) });
    expect(wireOnly.outcome).toMatchObject({ kind: 'refused_by_policy', reason: 'budget' });
    const run = await s.door.search({ ...s.request, budget: createRequestBudget(0) });
    expect(run.outcome).toMatchObject({ kind: 'refused_by_policy', reason: 'budget' });
    expect(wire).not.toHaveBeenCalled();
  });

  it('refuses an endpoint that resolves to a loopback, private or link-local address', async () => {
    for (const address of ['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', '::ffff:127.0.0.1']) {
      wire.mockClear();
      const s = setup(ok(), 'ignore', '', [address]);
      expect((await s.door.search(s.request)).outcome, address).toMatchObject({
        kind: 'refused_by_policy',
      });
      expect(s.allow).not.toHaveBeenCalled();
      expect(wire).not.toHaveBeenCalled();
    }
  });
});

describe('the door is claimed once, and only through it is the Catalog reached', () => {
  it("refuses the Catalog on the fetcher's ordinary get, before robots, DNS or the transport", async () => {
    const s = setup(ok(), 'respect');
    for (const value of [search, undefined]) {
      await expect(
        s.fetcher.get({
          url: endpoint,
          rung: 'api',
          pageKind: 'api',
          deadline: 30_000,
          signal: new AbortController().signal,
          globalCatalogSearch: value,
        } as never),
      ).rejects.toThrow(/only through its door/);
    }
    expect(wire).not.toHaveBeenCalled();
    expect(s.lookup).not.toHaveBeenCalled();
  });

  it('can be claimed once per fetcher: a second claim throws', () => {
    const s = setup(ok());
    expect(() => claimGlobalCatalogDoor(s.fetcher)).toThrow(/already claimed/);
    expect(() => claimGlobalCatalogDoor({ get: s.fetcher.get })).toThrow(/not a fetcher/);
    expect(Object.isFrozen(s.door)).toBe(true);
  });

  it('exports nothing from the package that mints a snapshot or posts without the door', () => {
    for (const name of [
      'snapshotGlobalCatalogSearch',
      'isGlobalCatalogSnapshot',
      'globalCatalogSnapshotBody',
    ]) {
      expect(fetchPackage, name).not.toHaveProperty(name);
    }
  });

  // Even with a real snapshot in hand, the ordinary get never reads a Catalog field from its
  // request: the search reaches the request builder only as the door's own argument.
  const getRequest = () => ({
    url: endpoint,
    pageKind: 'api',
    deadline: 30_000,
    signal: new AbortController().signal,
  });

  it('makes no POST when a getter adds the field after the check', async () => {
    const s = setup(ok());
    const snapshot = snapshotGlobalCatalogSearch(search);
    const request: Record<string, unknown> = getRequest();
    Object.defineProperty(request, 'rung', {
      enumerable: true,
      get() {
        request.globalCatalogSearch = snapshot;
        return 'api';
      },
    });
    await s.fetcher.get(request as never).catch(() => null);
    expect(wire.mock.calls.map(([, o]) => o.method ?? 'GET')).not.toContain('POST');
    expect(wire.mock.calls.every(([, o]) => o.body === undefined)).toBe(true);
  });

  it('makes no POST when a proxy hides the field from `in`', async () => {
    const s = setup(ok());
    const target = {
      ...getRequest(),
      rung: 'api',
      globalCatalogSearch: snapshotGlobalCatalogSearch(search),
    };
    const proxy = new Proxy(target, { has: (t, k) => k !== 'globalCatalogSearch' && k in t });
    await s.fetcher.get(proxy as never).catch(() => null);
    expect(wire.mock.calls.map(([, o]) => o.method ?? 'GET')).not.toContain('POST');
  });
});

describe('the value is read once into a frozen snapshot (S§5.3)', () => {
  it('refuses a getter that would answer validly to the check and otherwise to the body', async () => {
    const s = setup(ok());
    let reads = 0;
    const evil = {
      ...search,
      get profileUrl(): string {
        reads += 1;
        return (reads <= 3 ? PROFILE : { injected: { method: 'tools/call' } }) as never;
      },
    };
    await expect(s.door.search({ ...s.request, search: evil })).rejects.toThrow(RangeError);
    expect(reads).toBe(0);
    expect(wire).not.toHaveBeenCalled();
  });

  it('reads each field of a proxy once and builds the body from what it read', async () => {
    const s = setup(ok());
    const traps: string[] = [];
    const answered = new Set<string | symbol>();
    const evil = new Proxy(
      { ...search },
      {
        getOwnPropertyDescriptor(target, key) {
          traps.push(String(key));
          const first = !answered.has(key);
          answered.add(key);
          const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
          return first || descriptor === undefined
            ? descriptor
            : { ...descriptor, value: { injected: true } };
        },
        get: () => ({ injected: true }),
      },
    );
    expect((await s.door.search({ ...s.request, search: evil })).outcome.kind).toBe('ok');
    expect(traps.sort()).toEqual([
      'country',
      'currency',
      'language',
      'limit',
      'profileUrl',
      'query',
    ]);
    expect(sentBody().params.arguments.meta['ucp-agent'].profile).toBe(PROFILE);
    expect(sentBody().params.arguments.catalog.pagination.limit).toBe(20);
  });

  it('makes a frozen snapshot of primitives, and the engine builds a body only from one', () => {
    const snapshot = snapshotGlobalCatalogSearch(search);
    expect(snapshot).toEqual(search);
    expect(snapshot).not.toBe(search);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(isGlobalCatalogSnapshot(snapshot)).toBe(true);
    expect(isGlobalCatalogSnapshot({ ...search })).toBe(false);
    expect(globalCatalogSnapshotBody(endpoint, snapshot)).toBe(globalCatalogBody(endpoint, search));
    expect(() => globalCatalogSnapshotBody(endpoint, { ...search })).toThrow(RangeError);
  });

  it('refuses extra keys for real: non-enumerable, symbol and inherited-looking ones included', () => {
    const hidden = { ...search };
    Object.defineProperty(hidden, 'method', { value: 'DELETE', enumerable: false });
    expect(validGlobalCatalogSearch(hidden)).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, [Symbol('body')]: '{}' })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, extra: 1 })).toBe(false);
    const { limit: _limit, ...missing } = search;
    expect(validGlobalCatalogSearch(Object.assign(Object.create({ limit: 20 }), missing))).toBe(
      false,
    );
  });

  it('bounds every string: the profile URL at 2,048 characters', () => {
    const at = (n: number) => `https://cdn.example.org/${'x'.repeat(n - 24)}`;
    expect(at(GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH)).toHaveLength(2048);
    expect(validProfileUrl(at(2048))).toBe(true);
    expect(validProfileUrl(at(2049))).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, profileUrl: at(2048) })).toBe(true);
    expect(validGlobalCatalogSearch({ ...search, profileUrl: at(10_000_000) })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, language: `en-${'a'.repeat(40)}` })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, country: 'CAN' })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, query: 'a'.repeat(513) })).toBe(false);
  });

  it('refuses a profile URL with whitespace or a control character (the URL parser would strip them, the body would not)', () => {
    for (const profileUrl of [
      'https://cdn.exa\nmple.org/p.json',
      '  https://cdn.example.org/p.json  ',
      'https://cdn.example.org/p\t.json',
      'https://cdn.example.org/p.json\r',
      'https://cdn.example.org/p\u0000.json',
      'https://cdn.example.org/p .json',
      '﻿https://cdn.example.org/p.json',
    ]) {
      expect(validProfileUrl(profileUrl), JSON.stringify(profileUrl)).toBe(false);
      expect(validGlobalCatalogSearch({ ...search, profileUrl })).toBe(false);
      expect(() => globalCatalogBody(endpoint, { ...search, profileUrl })).toThrow(RangeError);
    }
  });

  it('checks each field with typeof: an object with a trim() is not a query', () => {
    const query = { trim: () => 'socks', length: 5 };
    expect(validGlobalCatalogSearch({ ...search, query })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, limit: '20' })).toBe(false);
    expect(validGlobalCatalogSearch({ ...search, profileUrl: new String(PROFILE) })).toBe(false);
  });
});

describe('what the door refuses, before robots, DNS or the transport', () => {
  const refusals: [string, Record<string, unknown>][] = [
    ['a limit over 50', { limit: 51 }],
    ['a limit of 0', { limit: 0 }],
    ['a fractional limit', { limit: 2.5 }],
    ['an empty query', { query: '  ' }],
    ['a query over 512', { query: 'a'.repeat(513) }],
    ['a bad country', { country: 'ca' }],
    ['the unknown currency', { currency: 'unknown' }],
    ['a bad language', { language: 'und' }],
    ['an http profile', { profileUrl: 'http://cdn.example.org/p.json' }],
    ['a profile with user-info', { profileUrl: 'https://u:p@cdn.example.org/p.json' }],
    ['a profile on an address', { profileUrl: 'https://93.184.216.34/p.json' }],
    ['a profile on localhost', { profileUrl: 'https://localhost/p.json' }],
    ['a profile with a fragment', { profileUrl: `${PROFILE}#x` }],
    ['a smuggled body', { body: '{"method":"tools/call"}' }],
    ['a smuggled method', { method: 'DELETE' }],
    ['smuggled headers', { headers: { authorization: 'Bearer x' } }],
    ['a smuggled tool', { name: 'get_product' }],
  ];

  it.each(refusals)('refuses %s', async (_, change) => {
    const s = setup(ok());
    await expect(
      s.door.search({ ...s.request, search: { ...search, ...change } as never }),
    ).rejects.toThrow(RangeError);
    expect(wire).not.toHaveBeenCalled();
    expect(s.lookup).not.toHaveBeenCalled();
  });

  it('refuses at fetchPage, for a caller that skips the fetcher, any value but a snapshot on the one endpoint and rung', async () => {
    const s = setup(ok());
    const network = { open: () => ({ lookup: s.lookup, exchange: () => Promise.reject() }) };
    const snapshot = snapshotGlobalCatalogSearch(search);
    const base = { url: endpoint, rung: 'api', deadline: 30_000, signal: s.request.signal };
    const cases: Record<string, unknown>[] = [
      { globalCatalogSearch: { ...search } },
      ...refusals.map(([, change]) => ({ globalCatalogSearch: { ...search, ...change } })),
      ...[
        'https://shop.example/api/ucp/mcp',
        'https://catalog.shopify.com.evil.example/api/ucp/mcp',
        'https://catalog.shopify.com./api/ucp/mcp',
        'http://catalog.shopify.com/api/ucp/mcp',
        'https://catalog.shopify.com:8443/api/ucp/mcp',
        'https://catalog.shopify.com/api/ucp/mcp/',
        'https://catalog.shopify.com/api/ucp/mcp?session=1',
        'https://u:p@catalog.shopify.com/api/ucp/mcp',
      ].map((url) => ({ url, globalCatalogSearch: snapshot })),
      { rung: 'http', globalCatalogSearch: snapshot },
      {
        globalCatalogSearch: snapshot,
        catalogSearch: { query: 'q', country: 'CA', currency: 'CAD', language: 'en' },
      },
    ];
    for (const change of cases) {
      await expect(
        fetchPage({ ...base, ...change } as never, {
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
        url: endpoint,
        rung: 'api',
        pageKind: 'api',
        deadline: 30_000,
        signal: s.request.signal,
        catalogSearch: { query: 'q', country: 'CA', currency: 'CAD', language: 'en' },
      }),
    ).rejects.toThrow(RangeError);
    expect(wire).not.toHaveBeenCalled();
  });

  it('builds no body from an invalid value', () => {
    expect(validGlobalCatalogSearch(search)).toBe(true);
    expect(validGlobalCatalogSearch(null)).toBe(false);
    expect(() => globalCatalogBody(endpoint, { ...search, limit: 51 })).toThrow(RangeError);
    expect(() => globalCatalogBody('https://shop.example/api/ucp/mcp', search)).toThrow(RangeError);
    expect(validProfileUrl(PROFILE)).toBe(true);
  });
});
