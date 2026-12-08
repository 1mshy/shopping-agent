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
  it('POSTs one tools/call of search_catalog with the market always explicit', async () => {
    const c = clock();
    const { transport, sent } = scripted(ok());
    const source = createCatalogSource({ transport, now: c.now });
    const request = searchRequest(c.now(), { query: '  merino   wool socks ' });
    await source.search(request, ticket(c.now()));
    expect(sent).toHaveLength(1);
    const [call] = sent;
    expect(call?.url).toBe('https://catalog.shopify.com/api/ucp/mcp');
    expect(call?.url).toBe(CATALOG_ENDPOINT);
    expect(call?.method).toBe('POST');
    expect(call?.headers).toEqual([
      ['accept', 'application/json, text/event-stream'],
      ['content-type', 'application/json'],
    ]);
    expect(JSON.parse(call?.body ?? '')).toEqual({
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
    expect(call?.deadline).toBe(request.deadline);
    expect(call?.headers.some(([name]) => name === 'authorization')).toBe(false);
  });

  it('sends the published profile by default and the configured one when set', async () => {
    expect(AGENT_PROFILE_URL).toBe(
      'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json',
    );
    const c = clock();
    const own = 'https://profiles.agentic-dasher.test/agent-profile.json';
    const { transport, sent } = scripted(ok());
    await createCatalogSource({ transport, now: c.now, profileUrl: own }).search(
      searchRequest(c.now(), {
        market: { country: 'DE', currency: 'EUR', language: 'de' },
        limit: 5,
      }),
      ticket(c.now()),
    );
    const args = JSON.parse(sent[0]?.body ?? '').params.arguments;
    expect(args.meta['ucp-agent'].profile).toBe(own);
    expect(args.catalog.context).toEqual({
      address_country: 'DE',
      currency: 'EUR',
      language: 'de',
    });
    expect(args.catalog.pagination).toEqual({ limit: 5 });
  });

  it('refuses a profile URL Shopify could not fetch when the source is made', () => {
    const { transport } = scripted();
    for (const bad of [
      'http://cdn.jsdelivr.net/agent-profile.json',
      'https://user:pw@cdn.jsdelivr.net/p.json',
      'https://127.0.0.1/p.json',
      'https://localhost/p.json',
      'not a url',
    ]) {
      expect(validProfileUrl(bad)).toBe(false);
      expect(() => createCatalogSource({ transport, profileUrl: bad })).toThrow(RangeError);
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
    const { transport, sent } = scripted(ok());
    const outcome = await createCatalogSource({ transport, now: c.now }).search(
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
    const { transport, sent } = scripted({ hang: true });
    const controller = new AbortController();
    const pending = createCatalogSource({ transport, now: c.now }).search(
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
