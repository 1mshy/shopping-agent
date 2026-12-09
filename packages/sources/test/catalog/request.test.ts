import {
  validProfileUrl as fetchValidProfileUrl,
  GLOBAL_CATALOG_ENDPOINT,
  GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH,
  globalCatalogBody,
  validGlobalCatalogSearch,
} from '@agentic-dasher/fetch';
import { describe, expect, it } from 'vitest';
import {
  AGENT_PROFILE_URL,
  CATALOG_ENDPOINT,
  CATALOG_MAX_PROFILE_URL_LENGTH,
  createCatalogSource,
  validProfileUrl,
} from '../../src/index.ts';
import { catalog, clock, product, scripted, searchReply, searchRequest } from './fixtures.ts';

const ok = () => ({ body: searchReply([product('a', 'Sock', [{}])]) });

describe('the request (lab/catalog/SOURCES.md §1-§2)', () => {
  it('asks packages/fetch for one Global Catalog search with the market always explicit', async () => {
    const c = clock();
    const { door, sent } = scripted(ok());
    const { source, ticket } = catalog(door, c);
    const request = searchRequest(c.now(), { query: '  merino   wool socks ' });
    await source.search(request, ticket());
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(CATALOG_ENDPOINT).toBe(GLOBAL_CATALOG_ENDPOINT);
    if (call === undefined) throw new Error('no request');
    // A value, never a URL, a method, a header or a body: packages/fetch builds those.
    expect(Object.keys(call).sort()).toEqual(['deadline', 'search', 'signal']);
    expect(call).toMatchObject({ deadline: request.deadline });
    expect(call.search).toEqual({
      query: 'merino wool socks',
      country: 'CA',
      currency: 'CAD',
      language: 'en-CA',
      limit: 20,
      profileUrl: AGENT_PROFILE_URL,
    });
    expect(validGlobalCatalogSearch(call.search)).toBe(true);
    // The body packages/fetch builds from it is the documented one ([GC]).
    expect(JSON.parse(globalCatalogBody(GLOBAL_CATALOG_ENDPOINT, call.search))).toEqual({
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
    const { door, sent } = scripted(ok());
    const { source, ticket } = catalog(door, c, { profileUrl: own });
    await source.search(
      searchRequest(c.now(), {
        market: { country: 'DE', currency: 'EUR', language: 'de' },
        limit: 5,
      }),
      ticket(),
    );
    expect(sent[0]?.search).toMatchObject({
      country: 'DE',
      currency: 'EUR',
      language: 'de',
      limit: 5,
      profileUrl: own,
    });
  });

  it('keeps the same profile-URL rule as packages/fetch', () => {
    expect(CATALOG_MAX_PROFILE_URL_LENGTH).toBe(GLOBAL_CATALOG_MAX_PROFILE_URL_LENGTH);
    const long = (n: number) => `https://cdn.example.org/${'x'.repeat(n - 24)}`;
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
      long(2048),
      long(2049),
      'https://cdn.exa\nmple.org/p.json',
      '  https://cdn.example.org/p.json  ',
      'https://cdn.example.org/p\t.json',
      'https://cdn.example.org/p\u0000.json',
      'https://cdn.example.org/p .json',
    ]) {
      expect(validProfileUrl(raw), JSON.stringify(raw.slice(0, 60))).toBe(
        fetchValidProfileUrl(raw),
      );
    }
    expect(validProfileUrl(long(2048))).toBe(true);
    expect(validProfileUrl(long(2049))).toBe(false);
  });

  it('refuses a profile URL with whitespace or a control character', () => {
    const { door } = scripted();
    for (const bad of [
      'https://cdn.exa\nmple.org/p.json',
      '  https://cdn.example.org/p.json  ',
      'https://cdn.example.org/p\t.json',
      'https://cdn.example.org/p\u0000.json',
    ]) {
      expect(validProfileUrl(bad), JSON.stringify(bad)).toBe(false);
      expect(() => createCatalogSource({ door, profileUrl: bad })).toThrow(RangeError);
    }
  });

  it.each<[string, Record<string, unknown>]>([
    ['no signal', { signal: undefined }],
    ['a signal that is not an AbortSignal', { signal: { aborted: false } }],
    ['no deadline', { deadline: undefined }],
    ['a deadline that is not a number', { deadline: '9999999999999' }],
    ['an infinite deadline', { deadline: Number.POSITIVE_INFINITY }],
  ])('sends nothing and spends no call for %s', async (_, extra) => {
    const c = clock();
    const { door, sent } = scripted(ok());
    const { source, ticket } = catalog(door, c);
    const t = ticket();
    const outcome = await source.search(searchRequest(c.now(), extra) as never, t);
    await new Promise((r) => setTimeout(r, 5));
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'invalid_request',
      coverage: { attempted: false },
    });
    expect(sent).toHaveLength(0);
    // The run still has all its calls.
    for (let i = 0; i < 3; i++) {
      expect(await source.search(searchRequest(c.now(), { query: `q${i}` }), t)).toMatchObject({
        kind: 'leads',
      });
    }
  });

  it('refuses a profile URL Shopify could not fetch when the source is made', () => {
    const { door } = scripted();
    for (const bad of [
      'http://cdn.jsdelivr.net/agent-profile.json',
      'https://user:pw@cdn.jsdelivr.net/p.json',
      'https://127.0.0.1/p.json',
      'https://localhost/p.json',
      'not a url',
    ]) {
      expect(validProfileUrl(bad)).toBe(false);
      expect(() => createCatalogSource({ door, profileUrl: bad })).toThrow(RangeError);
    }
    expect(validProfileUrl(AGENT_PROFILE_URL)).toBe(true);
  });

  it.each([
    ['an empty query', { query: '   ' }],
    ['a lower-case country', { market: { country: 'ca', currency: 'CAD', language: 'en-CA' } }],
    ['no currency', { market: { country: 'CA', language: 'en-CA' } }],
    ['the unknown currency', { market: { country: 'CA', currency: 'unknown', language: 'en' } }],
    ['a lower-case currency', { market: { country: 'CA', currency: 'cad', language: 'en' } }],
    ['no language', { market: { country: 'CA', currency: 'CAD' } }],
    ['a limit over 50', { limit: 51 }],
    ['a limit of 0', { limit: 0 }],
  ])('makes no request for %s and says why', async (_, extra) => {
    const c = clock();
    const { door, sent } = scripted(ok());
    const { source, ticket } = catalog(door, c);
    const outcome = await source.search(searchRequest(c.now(), extra) as never, ticket());
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'invalid_request',
      coverage: { attempted: false, completed: false },
    });
    expect(sent).toHaveLength(0);
  });

  it('hands the door a signal that fires when the caller cancels', async () => {
    const c = clock();
    const { door, sent } = scripted({ hang: true });
    const controller = new AbortController();
    const { source, ticket } = catalog(door, c);
    const pending = source.search(searchRequest(c.now(), { signal: controller.signal }), ticket());
    await new Promise((r) => setTimeout(r, 5));
    expect(sent[0]?.signal.aborted).toBe(false);
    controller.abort();
    expect(await pending).toMatchObject({ kind: 'timed_out', cause: 'cancelled' });
    expect(sent[0]?.signal.aborted).toBe(true);
  });
});
