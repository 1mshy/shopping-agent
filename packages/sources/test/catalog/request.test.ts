import {
  validProfileUrl as fetchValidProfileUrl,
  GLOBAL_CATALOG_ENDPOINT,
  globalCatalogBody,
  validGlobalCatalogSearch,
} from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import {
  AGENT_PROFILE_URL,
  CATALOG_ENDPOINT,
  createCatalogSource,
  validProfileUrl,
} from '../../src/index.ts';
import { clock, product, scripted, searchReply, searchRequest, ticket } from './fixtures.ts';

const ok = () => ({ body: searchReply([product('a', 'Sock', [{}])]) });

describe('the request (lab/catalog/SOURCES.md §1-§2)', () => {
  it('asks packages/fetch for one Global Catalog search with the market always explicit', async () => {
    const c = clock();
    const { fetcher, sent } = scripted(ok());
    const source = createCatalogSource({ fetcher, now: c.now });
    const request = searchRequest(c.now(), { query: '  merino   wool socks ' });
    await source.search(request, ticket(c.now()));
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(call?.url).toBe('https://catalog.shopify.com/api/ucp/mcp');
    expect(CATALOG_ENDPOINT).toBe(GLOBAL_CATALOG_ENDPOINT);
    if (call === undefined) throw new Error('no request');
    // A value, never a method, a header or a body: packages/fetch builds those.
    expect(Object.keys(call ?? {}).sort()).toEqual([
      'deadline',
      'globalCatalogSearch',
      'pageKind',
      'rung',
      'signal',
      'url',
    ]);
    expect(call).toMatchObject({ rung: 'api', pageKind: 'api', deadline: request.deadline });
    expect(call?.globalCatalogSearch).toEqual({
      query: 'merino wool socks',
      country: 'CA',
      currency: 'CAD',
      language: 'en-CA',
      limit: 20,
      profileUrl: AGENT_PROFILE_URL,
    });
    expect(validGlobalCatalogSearch(call?.globalCatalogSearch)).toBe(true);
    // The body packages/fetch builds from it is the documented one ([GC]).
    expect(
      JSON.parse(globalCatalogBody(GLOBAL_CATALOG_ENDPOINT, call.globalCatalogSearch)),
    ).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'search_catalog',
        arguments: {
          meta: { 'ucp-agent': { profile: AGENT_PROFILE_URL } },
          catalog: {
            query: 'merino wool socks',
            context: { address_country: 'CA', currency: 'CAD', language: 'en-CA' },
            pagination: { limit: 20 },
          },
        },
      },
    });
  });

  it('sends the published profile by default and the configured one when set', async () => {
    expect(AGENT_PROFILE_URL).toBe(
      'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json',
    );
    const c = clock();
    const own = 'https://profiles.agentic-dasher.test/agent-profile.json';
    const { fetcher, sent } = scripted(ok());
    await createCatalogSource({ fetcher, now: c.now, profileUrl: own }).search(
      searchRequest(c.now(), {
        market: { country: 'DE', currency: 'EUR', language: 'de' },
        limit: 5,
      }),
      ticket(c.now()),
    );
    expect(sent[0]?.globalCatalogSearch).toMatchObject({
      country: 'DE',
      currency: 'EUR',
      language: 'de',
      limit: 5,
      profileUrl: own,
    });
  });

  it('keeps the same profile-URL rule as packages/fetch', () => {
    for (const raw of [
      AGENT_PROFILE_URL,
      'https://profiles.agentic-dasher.test/agent-profile.json',
      'http://cdn.jsdelivr.net/agent-profile.json',
      'https://user:pw@cdn.jsdelivr.net/p.json',
      'https://user@cdn.jsdelivr.net/p.json',
      'https://127.0.0.1/p.json',
      'https://[::1]/p.json',
      'https://localhost/p.json',
      'https://cdn.jsdelivr.net/p.json#frag',
      'https://cdn.jsdelivr.net:8443/p.json',
      'ftp://cdn.jsdelivr.net/p.json',
      '/relative/p.json',
      'not a url',
      '',
    ]) {
      expect(validProfileUrl(raw), raw).toBe(fetchValidProfileUrl(raw));
    }
  });

  it('refuses a profile URL Shopify could not fetch when the source is made', () => {
    const { fetcher } = scripted();
    for (const bad of [
      'http://cdn.jsdelivr.net/agent-profile.json',
      'https://user:pw@cdn.jsdelivr.net/p.json',
      'https://127.0.0.1/p.json',
      'https://localhost/p.json',
      'not a url',
    ]) {
      expect(validProfileUrl(bad)).toBe(false);
      expect(() => createCatalogSource({ fetcher, profileUrl: bad })).toThrow(RangeError);
    }
    expect(validProfileUrl(AGENT_PROFILE_URL)).toBe(true);
  });

  it.each([
    ['an empty query', { query: '   ' }],
    ['a lower-case country', { market: { country: 'ca', currency: 'CAD', language: 'en-CA' } }],
    ['no currency', { market: { country: 'CA', language: 'en-CA' } }],
    ['the unknown currency', { market: { country: 'CA', currency: 'unknown', language: 'en' } }],
    ['no language', { market: { country: 'CA', currency: 'CAD' } }],
    ['a limit over 50', { limit: 51 }],
    ['a limit of 0', { limit: 0 }],
  ])('makes no request for %s and says why', async (_, extra) => {
    const c = clock();
    const { fetcher, sent } = scripted(ok());
    const outcome = await createCatalogSource({ fetcher, now: c.now }).search(
      searchRequest(c.now(), extra) as never,
      ticket(c.now()),
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'invalid_request',
      coverage: { attempted: false, completed: false },
    });
    expect(sent).toHaveLength(0);
  });

  it('hands the transport a signal that fires when the caller cancels', async () => {
    const c = clock();
    const { fetcher, sent } = scripted({ hang: true });
    const controller = new AbortController();
    const pending = createCatalogSource({ fetcher, now: c.now }).search(
      searchRequest(c.now(), { signal: controller.signal }),
      ticket(c.now()),
    );
    await new Promise((r) => setTimeout(r, 5));
    expect(sent[0]?.signal.aborted).toBe(false);
    controller.abort();
    expect(await pending).toMatchObject({ kind: 'timed_out', cause: 'cancelled' });
    expect(sent[0]?.signal.aborted).toBe(true);
  });
});
