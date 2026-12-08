import { CoverageSource } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  CATALOG_PROFILE_UNREACHABLE_PAUSE_MS,
  CATALOG_RATE_LIMIT_PAUSE_MS,
  type CatalogOutcome,
  catalogCoverageSource,
  createCatalogSource,
} from '../../src/index.ts';
import {
  CAPABILITIES_INCOMPATIBLE_BODY,
  clock,
  PROFILE_MALFORMED_BODY,
  product,
  RATE_LIMIT_BODY,
  type Script,
  scripted,
  searchReply,
  searchRequest,
  ticket,
} from './fixtures.ts';

describe('profile_unreachable is temporary (S§5.3)', () => {
  const unreachableBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: -32001,
      message: 'UCP discovery failed',
      data: { code: 'profile_unreachable', content: 'Unable to fetch agent profile: timeout' },
    },
  });

  it('fails with that reason, rests 10 minutes without a request, then asks again', async () => {
    const c = clock();
    const { fetcher, sent } = scripted(
      { status: 424, body: unreachableBody },
      { body: searchReply([product('a', 'Sock', [{}])]) },
    );
    const source = createCatalogSource({ fetcher, now: c.now });
    const first = await source.search(searchRequest(c.now()), ticket(c.now(), 'r1'));
    expect(first).toMatchObject({
      kind: 'failed',
      reason: 'profile_unreachable',
      coverage: { attempted: true, completed: false },
    });
    coverageOf(first);
    const start = c.now();
    c.set(start + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS - 1);
    expect(await source.search(searchRequest(c.now()), ticket(c.now(), 'r2'))).toMatchObject({
      kind: 'failed',
      reason: 'profile_unreachable',
    });
    expect(sent).toHaveLength(1);
    c.set(start + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS);
    expect(await source.search(searchRequest(c.now()), ticket(c.now(), 'r3'))).toMatchObject({
      kind: 'leads',
      servedFrom: 'network',
    });
    expect(sent).toHaveLength(2);
  });

  it('is not a profile rejection, in a result either', async () => {
    const inResult = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        structuredContent: {
          ucp: { version: '2026-08-25', status: 'error' },
          messages: [{ type: 'error', code: 'profile_unreachable', content: 'x' }],
        },
      },
    });
    expect((await once({ body: inResult })).outcome).toMatchObject({
      kind: 'failed',
      reason: 'profile_unreachable',
    });
  });
});

async function once(...scripts: Script[]) {
  const c = clock();
  const { fetcher, sent } = scripted(...scripts);
  const source = createCatalogSource({ fetcher, now: c.now });
  const outcome = await source.search(searchRequest(c.now()), ticket(c.now()));
  return { outcome, sent, source, c };
}

/** The coverage entry must be one packages/shared accepts. */
function coverageOf(outcome: CatalogOutcome) {
  return CoverageSource.parse(catalogCoverageSource(outcome));
}

describe('outcomes, each with what the coverage record needs (S§2.8)', () => {
  it('completed with leads', async () => {
    const { outcome } = await once({
      body: searchReply([
        product('a', 'Crew Sock', [{ amount: 1899 }]),
        product('b', 'Hiker Sock', [{ amount: 2400, currency: 'AUD' }]),
      ]),
    });
    expect(outcome).toMatchObject({
      kind: 'leads',
      servedFrom: 'network',
      coverage: { attempted: true, completed: true, timedOut: false, leads: 1 },
    });
    expect(outcome.coverage.dropped.other_currency).toBe(1);
    expect(coverageOf(outcome)).toEqual({
      kind: 'catalog',
      enabled: true,
      attempted: true,
      completed: true,
      walled: false,
      timedOut: false,
      foundUnverified: 1,
      verified: 0,
    });
  });

  it('completed with none: an empty answer, or every offer dropped', async () => {
    for (const body of [
      searchReply([]),
      searchReply([product('b', 'Hiker Sock', [{ currency: 'USD' }])]),
    ]) {
      const { outcome } = await once({ body });
      expect(outcome).toMatchObject({
        kind: 'no_leads',
        coverage: { attempted: true, completed: true, leads: 0 },
      });
      expect(coverageOf(outcome)).toMatchObject({ completed: true, foundUnverified: 0 });
    }
  });

  it('reads a single JSON-RPC reply out of an SSE body and a text content block', async () => {
    const event = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              products: [{ title: 'Sock', url: 'https://s.example/products/sock' }],
            }),
          },
        ],
      },
    };
    const body = `event: message\ndata: ${JSON.stringify(event)}\n\n`;
    const { outcome } = await once({ body, contentType: 'text/event-stream' });
    expect(outcome).toMatchObject({ kind: 'leads', coverage: { leads: 1 } });
  });

  it('timed out: the deadline came while the transport was still working', async () => {
    const c = clock(Date.now());
    const { fetcher, sent } = scripted({ hang: true });
    const source = createCatalogSource({ fetcher, now: Date.now });
    const outcome = await source.search(
      searchRequest(c.now(), { deadline: Date.now() + 30 }),
      ticket(c.now()),
    );
    expect(outcome).toMatchObject({
      kind: 'timed_out',
      cause: 'deadline',
      coverage: { attempted: true, completed: false, timedOut: true },
    });
    expect(sent[0]?.signal.aborted).toBe(true);
    expect(coverageOf(outcome)).toMatchObject({
      attempted: true,
      completed: false,
      timedOut: true,
    });
  });

  it('timed out: the transport reports its own timeout, or the deadline is already past', async () => {
    expect(
      (await once({ outcome: { kind: 'network_error', rung: 'api', code: 'ETIMEDOUT' } })).outcome,
    ).toMatchObject({ kind: 'timed_out', cause: 'deadline' });
    const c = clock();
    const { fetcher, sent } = scripted({});
    const source = createCatalogSource({ fetcher, now: c.now });
    const late = await source.search(
      searchRequest(c.now(), { deadline: c.now() }),
      ticket(c.now()),
    );
    expect(late).toMatchObject({ kind: 'timed_out', cause: 'deadline' });
    const controller = new AbortController();
    controller.abort();
    const cancelled = await source.search(
      searchRequest(c.now(), { signal: controller.signal }),
      ticket(c.now()),
    );
    expect(cancelled).toMatchObject({ kind: 'timed_out', cause: 'cancelled' });
    expect(sent).toHaveLength(0);
  });

  it('rate limited: a 429 names its wait, and the source rests until then without a request', async () => {
    const c = clock();
    const { fetcher, sent } = scripted(
      { status: 429, body: RATE_LIMIT_BODY, retryAfterMs: 30_000 },
      { body: searchReply([product('a', 'Sock', [{}])]) },
    );
    const source = createCatalogSource({ fetcher, now: c.now });
    const first = await source.search(searchRequest(c.now()), ticket(c.now(), 'r1'));
    expect(first).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 30_000,
      pausedUntil: c.now() + 30_000,
      sent: true,
      coverage: { attempted: true, completed: false, timedOut: false },
    });
    coverageOf(first);
    c.set(c.now() + 29_999);
    const resting = await source.search(
      searchRequest(c.now(), { query: 'other' }),
      ticket(c.now(), 'r2'),
    );
    expect(resting).toMatchObject({ kind: 'rate_limited', sent: false });
    expect(sent).toHaveLength(1);
    c.set(c.now() + 1);
    expect(
      await source.search(searchRequest(c.now(), { query: 'other' }), ticket(c.now(), 'r3')),
    ).toMatchObject({ kind: 'leads' });
    expect(sent).toHaveLength(2);
  });

  it('rate limited: a 429 with no Retry-After rests the default pause', async () => {
    const { outcome, c } = await once({
      status: 429,
      body: 'Too Many Requests',
      contentType: 'text/plain',
    });
    expect(outcome).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: null,
      pausedUntil: c.now() + CATALOG_RATE_LIMIT_PAUSE_MS,
    });
  });

  it('profile rejection: -32001 with a profile_* code, as seen live on 2026-11-23', async () => {
    const { outcome, sent, source, c } = await once({ status: 422, body: PROFILE_MALFORMED_BODY });
    expect(outcome).toMatchObject({
      kind: 'profile_rejected',
      sent: true,
      settingsError: {
        source: 'shopify_global_catalog',
        code: 'profile_malformed',
        profileUrl:
          'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json',
        serverMessage: 'Unable to fetch agent profile: Invalid content type',
      },
      coverage: { attempted: true, completed: false },
    });
    if (outcome.kind !== 'profile_rejected') throw new Error('unreachable');
    expect(outcome.settingsError.message).toContain('profile_malformed');
    coverageOf(outcome);
    // Every request is refused alike: the source does not send another one.
    const again = await source.search(
      searchRequest(c.now(), { query: 'other' }),
      ticket(c.now(), 'r2'),
    );
    expect(again).toMatchObject({ kind: 'profile_rejected', sent: false });
    expect(sent).toHaveLength(1);
  });

  it('profile rejection: -32001 without a UCP code, a profile_* code alone, and capabilities_incompatible', async () => {
    const bare = JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32001, message: 'x' } });
    expect((await once({ status: 424, body: bare })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: '-32001' },
    });
    const tooLarge = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32602, message: 'x', data: { code: 'profile_too_large' } },
    });
    expect((await once({ status: 400, body: tooLarge })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: 'profile_too_large' },
    });
    expect((await once({ body: CAPABILITIES_INCOMPATIBLE_BODY })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: 'capabilities_incompatible' },
    });
  });

  it.each<[string, Script, string, boolean]>([
    ['a server error', { status: 503, body: 'down', contentType: 'text/html' }, 'http', false],
    ['a wall', { status: 403, body: '<html>', contentType: 'text/html' }, 'walled', true],
    ['a body that is not JSON', { body: '<html>' }, 'invalid_response', false],
    [
      'a reply to another id',
      { body: '{"jsonrpc":"2.0","id":2,"result":{}}' },
      'invalid_response',
      false,
    ],
    [
      'a result with no products',
      { body: '{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{}}}' },
      'invalid_response',
      false,
    ],
    [
      'another JSON-RPC error',
      { status: 400, body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad"}}' },
      'catalog_error',
      false,
    ],
    [
      'a network failure',
      { outcome: { kind: 'network_error', rung: 'api', code: 'ECONNRESET' } },
      'network',
      false,
    ],
    [
      'a policy refusal',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'budget' } },
      'refused_by_policy',
      false,
    ],
    ['a transport that throws', { throws: true }, 'network', false],
  ])('any other failure: %s', async (_, script, reason, walled) => {
    const { outcome } = await once(script);
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason,
      coverage: { attempted: true, completed: false, walled, timedOut: false, leads: 0 },
    });
    expect(coverageOf(outcome)).toMatchObject({ attempted: true, completed: false, walled });
  });

  it('a switched-off source is enabled: false in the coverage record', () => {
    expect(CoverageSource.parse(catalogCoverageSource(null))).toMatchObject({
      enabled: false,
      attempted: false,
    });
  });
});
