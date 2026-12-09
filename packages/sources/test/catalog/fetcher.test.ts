// The adapter bound to the project's real fetcher (guard, pacing, playbook, wall classifier), on a
// scripted network at the `HttpNetwork` seam: no DNS, no socket. What the engine then sends (the
// POST and its body) is pinned in packages/fetch/test/fetcher/global-catalog.test.ts.
import {
  CookieJars,
  claimGlobalCatalogDoor,
  classifyResponse,
  createFetcher,
  type ExchangeContext,
  type HeaderList,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
  type TransportResponse,
} from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import { AGENT_PROFILE_URL } from '../../src/index.ts';
import { catalog, clock, LINK_A, product, searchReply } from './fixtures.ts';

const ENDPOINT = 'https://catalog.shopify.com/api/ucp/mcp';

interface Reply {
  readonly status: number;
  readonly headers?: HeaderList;
  readonly body?: string;
}

function scriptedNetwork(reply: Reply) {
  const contexts: ExchangeContext[] = [];
  const lookups: string[] = [];
  const hops: { url: string; headers: HeaderList }[] = [];
  const network: HttpNetwork = {
    open(context) {
      contexts.push(context);
      return {
        async lookup(host) {
          lookups.push(host);
          return ['23.227.38.33'];
        },
        async exchange(_address, _port, url): Promise<TransportResponse> {
          hops.push({ url, headers: context.headersFor(url) });
          const headers = reply.headers ?? [['content-type', 'application/json']];
          const text = reply.body ?? '';
          return {
            status: reply.status,
            headers,
            location: headers.find(([n]) => n === 'location')?.[1],
            contentLength: null,
            body: (async function* () {
              yield new TextEncoder().encode(text);
            })(),
          };
        },
      };
    },
  };
  return { network, contexts, lookups, hops };
}

function bound(reply: Reply) {
  const c = clock();
  const net = scriptedNetwork(reply);
  const fetcher = createFetcher({
    network: net.network,
    jars: new CookieJars(),
    pacing: memoryPacingStore(),
    playbook: memoryPlaybookStore(),
    classify: classifyResponse,
    robotsMode: () => 'ignore',
    now: c.now,
    sleep: async (ms) => c.set(c.now() + ms),
    random: () => 0.5,
  });
  // What the composition root does at start-up: claim the door once, hand it to the source.
  const { source, once } = catalog(claimGlobalCatalogDoor(fetcher), c);
  return { ...net, search: () => once(), source, fetcher };
}

describe('bound to the real fetcher', () => {
  it('reaches the Catalog only through the door: the fetcher itself refuses it', async () => {
    const b = bound({ status: 200, body: searchReply([]) });
    // The door is claimed: nothing else can claim it again.
    expect(() => claimGlobalCatalogDoor(b.fetcher)).toThrow(/already claimed/);
    // Code that holds only the fetcher cannot POST to the Catalog with it.
    await expect(
      b.fetcher.get({
        url: ENDPOINT,
        rung: 'api',
        pageKind: 'api',
        deadline: clock().now() + 1000,
        signal: new AbortController().signal,
        globalCatalogSearch: {},
      } as never),
    ).rejects.toThrow(/only through its door/);
    expect(b.hops).toEqual([]);
  });

  it('goes through the guard to the one endpoint with the value, anonymously', async () => {
    const b = bound({
      status: 200,
      body: searchReply([product('a', 'Crew Sock', [{ url: LINK_A, amount: 1899 }])]),
    });
    const outcome = await b.search();
    expect(outcome).toMatchObject({ kind: 'leads', servedFrom: 'network', coverage: { leads: 1 } });
    expect(b.lookups).toEqual(['catalog.shopify.com']);
    expect(b.hops.map((h) => h.url)).toEqual([ENDPOINT]);
    expect(b.hops[0]?.headers).toEqual([
      ['accept', 'application/json, text/event-stream'],
      ['content-type', 'application/json'],
    ]);
    expect(b.contexts[0]?.catalogSearch).toBeUndefined();
    expect(b.contexts[0]?.globalCatalogSearch).toEqual({
      query: 'merino wool socks',
      country: 'CA',
      currency: 'CAD',
      language: 'en-CA',
      limit: 20,
      profileUrl: AGENT_PROFILE_URL,
    });
    if (outcome.kind !== 'leads') throw new Error('expected leads');
    expect(b.source.outboundLink(outcome.leads[0]?.id ?? '')).toBe(LINK_A);
  });

  it("reads a 429's Retry-After through the fetcher", async () => {
    const b = bound({
      status: 429,
      headers: [
        ['content-type', 'application/json'],
        ['retry-after', '30'],
      ],
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'x' } }),
    });
    expect(await b.search()).toMatchObject({ kind: 'rate_limited', retryAfterMs: 30_000 });
  });

  it('a profile rejection answered with 422 reaches the adapter with its body', async () => {
    const b = bound({
      status: 422,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32001, message: 'x', data: { code: 'profile_malformed' } },
      }),
    });
    expect(await b.search()).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: 'profile_malformed' },
    });
  });

  it('never follows a redirect', async () => {
    const b = bound({ status: 307, headers: [['location', 'https://elsewhere.example/x']] });
    expect(await b.search()).toMatchObject({ kind: 'failed', reason: 'http' });
    expect(b.hops.map((h) => h.url)).toEqual([ENDPOINT]);
  });

  it('a body over the cap is refused by the fetcher, not read', async () => {
    const b = bound({ status: 200, body: 'x'.repeat(1024 * 1024 + 1) });
    expect(await b.search()).toMatchObject({ kind: 'failed', reason: 'refused_by_policy' });
  });

  it('a wall is a wall', async () => {
    const b = bound({ status: 403, headers: [['content-type', 'text/html']], body: '<html>' });
    expect(await b.search()).toMatchObject({
      kind: 'failed',
      reason: 'walled',
      coverage: { walled: true },
    });
  });
});
