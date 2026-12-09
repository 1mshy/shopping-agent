import { CoverageSource } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { serverText } from '../../src/catalog/wire.ts';
import {
  CATALOG_MAX_RETRY_AFTER_MS,
  CATALOG_PROFILE_REJECTION_HOLD_MS,
  CATALOG_PROFILE_UNREACHABLE_PAUSE_MS,
  CATALOG_RATE_LIMIT_PAUSE_MS,
  type CatalogOutcome,
  catalogCoverageSource,
} from '../../src/index.ts';
import {
  CAPABILITIES_INCOMPATIBLE_BODY,
  catalog,
  clock,
  PROFILE_MALFORMED_BODY,
  product,
  RATE_LIMIT_BODY,
  type Script,
  scripted,
  searchReply,
  searchRequest,
} from './fixtures.ts';

const leadsBody = () => searchReply([product('a', 'Sock', [{}])]);
const rpcError = (error: unknown) => JSON.stringify({ jsonrpc: '2.0', id: 1, error });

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
    const { door, sent } = scripted({ status: 424, body: unreachableBody }, { body: leadsBody() });
    const { source, ticket } = catalog(door, c);
    const first = await source.search(searchRequest(c.now()), ticket());
    expect(first).toMatchObject({
      kind: 'failed',
      reason: 'profile_unreachable',
      coverage: { attempted: true, completed: false },
    });
    coverageOf(first);
    const start = c.now();
    c.set(start + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS - 1);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'failed',
      reason: 'profile_unreachable',
    });
    expect(sent).toHaveLength(1);
    c.set(start + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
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
  const { door, sent } = scripted(...scripts);
  const { source, ticket } = catalog(door, c);
  const outcome = await source.search(searchRequest(c.now()), ticket());
  return { outcome, sent, source, ticket, c };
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
    const { door, sent } = scripted({ hang: true });
    const { source, issuer } = catalog(door, clock(), { now: Date.now });
    const outcome = await source.search(
      searchRequest(Date.now(), { deadline: Date.now() + 30 }),
      issuer.issue({
        trigger: 'user',
        searchRunId: 'run-hang',
        runType: 'fast_search',
        deadline: Date.now() + 60_000,
      }),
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
    const { door, sent } = scripted({});
    const { source, ticket } = catalog(door, c);
    const late = await source.search(searchRequest(c.now(), { deadline: c.now() }), ticket());
    expect(late).toMatchObject({ kind: 'timed_out', cause: 'deadline' });
    const controller = new AbortController();
    controller.abort();
    const cancelled = await source.search(
      searchRequest(c.now(), { signal: controller.signal }),
      ticket(),
    );
    expect(cancelled).toMatchObject({ kind: 'timed_out', cause: 'cancelled' });
    expect(sent).toHaveLength(0);
  });

  it('rate limited: a 429 names its wait, and the source rests until then without a request', async () => {
    const c = clock();
    const { door, sent } = scripted(
      { status: 429, body: RATE_LIMIT_BODY, retryAfterMs: 30_000 },
      { body: leadsBody() },
    );
    const { source, ticket } = catalog(door, c);
    const first = await source.search(searchRequest(c.now()), ticket());
    expect(first).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 30_000,
      pausedUntil: c.now() + 30_000,
      sent: true,
      coverage: { attempted: true, completed: false, timedOut: false },
    });
    coverageOf(first);
    c.set(c.now() + 29_999);
    const resting = await source.search(searchRequest(c.now(), { query: 'other' }), ticket());
    expect(resting).toMatchObject({ kind: 'rate_limited', sent: false });
    expect(sent).toHaveLength(1);
    c.set(c.now() + 1);
    expect(await source.search(searchRequest(c.now(), { query: 'other' }), ticket())).toMatchObject(
      { kind: 'leads' },
    );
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

  it('rate limited: a wait over an hour, from the header or the body, is cut to an hour', async () => {
    expect(CATALOG_MAX_RETRY_AFTER_MS).toBe(60 * 60 * 1000);
    const fromBody = await once({
      status: 429,
      body: rpcError({ code: -32000, message: 'x', data: { retry_after: 1e9 } }),
      retryAfterMs: null,
    });
    expect(fromBody.outcome).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: CATALOG_MAX_RETRY_AFTER_MS,
      pausedUntil: fromBody.c.now() + CATALOG_MAX_RETRY_AFTER_MS,
    });
    const fromHeader = await once({ status: 429, body: RATE_LIMIT_BODY, retryAfterMs: 9e12 });
    expect(fromHeader.outcome).toMatchObject({ retryAfterMs: CATALOG_MAX_RETRY_AFTER_MS });
  });

  it('profile rejection: -32001 with a profile_* code, as seen live on 2026-11-23', async () => {
    const { outcome, sent, source, ticket, c } = await once({
      status: 422,
      body: PROFILE_MALFORMED_BODY,
    });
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
    const again = await source.search(searchRequest(c.now(), { query: 'other' }), ticket());
    expect(again).toMatchObject({ kind: 'profile_rejected', sent: false });
    expect(sent).toHaveLength(1);
  });

  it('profile rejection: -32001 without a UCP code, a profile_* code alone, and capabilities_incompatible', async () => {
    const bare = rpcError({ code: -32001, message: 'x' });
    expect((await once({ status: 424, body: bare })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: '-32001' },
    });
    const tooLarge = rpcError({ code: -32602, message: 'x', data: { code: 'profile_too_large' } });
    expect((await once({ status: 400, body: tooLarge })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: 'profile_too_large' },
    });
    expect((await once({ body: CAPABILITIES_INCOMPATIBLE_BODY })).outcome).toMatchObject({
      kind: 'profile_rejected',
      settingsError: { code: 'capabilities_incompatible' },
    });
  });

  it.each<[string, Script, string]>([
    [
      'an MCP request timeout (-32001 with its own code) on a 504',
      {
        status: 504,
        body: rpcError({
          code: -32001,
          message: 'Request timed out',
          data: { code: 'request_timeout' },
        }),
      },
      'http',
    ],
    [
      'a bare -32001 on a 503',
      { status: 503, body: rpcError({ code: -32001, message: 'x' }) },
      'http',
    ],
    ['a profile code on a 502', { status: 502, body: PROFILE_MALFORMED_BODY }, 'http'],
    [
      '-32001 with a code that is not a profile code, on a 4xx',
      {
        status: 408,
        body: rpcError({ code: -32001, message: 'x', data: { code: 'request_timeout' } }),
      },
      'catalog_error',
    ],
    [
      '-32001 with a code that is not a plain code',
      { status: 400, body: rpcError({ code: -32001, message: 'x', data: { code: 'bad code!' } }) },
      'catalog_error',
    ],
    // -32001 with any `data` member at all is not the bare rejection (MCP SDKs send
    // `data: { timeout }` for a request timeout).
    ...(
      [
        ['a string', 'a string'],
        ["the MCP SDK's timeout shape", { timeout: 60_000 }],
        ['a null code', { code: null }],
        ['an empty code', { code: '' }],
        ['a number code', { code: 123 }],
        ['an empty object', {}],
        ['an array', []],
      ] as const
    ).flatMap(([name, data]) =>
      [422, 200].map((status): [string, Script, string] => [
        `-32001 whose data is ${name}, at ${status}`,
        { status, body: rpcError({ code: -32001, message: 'x', data }) },
        'catalog_error',
      ]),
    ),
    ...[408, 307, 201].map((status): [string, Script, string] => [
      `a bare -32001 at ${status}`,
      { status, body: rpcError({ code: -32001, message: 'x' }) },
      'catalog_error',
    ]),
    [
      'an undocumented profile_* code',
      {
        status: 422,
        body: rpcError({ code: -32001, message: 'x', data: { code: 'profile_odd' } }),
      },
      'catalog_error',
    ],
  ])('not a profile rejection: %s', async (_, script, reason) => {
    const { outcome, sent, source, ticket, c } = await once(script, { body: leadsBody() });
    expect(outcome).toMatchObject({ kind: 'failed', reason });
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'leads',
    });
    expect(sent).toHaveLength(2);
  });

  it('not a profile rejection: a 429 carrying -32001 is a rate limit, its wait honoured', async () => {
    const { outcome, c } = await once({
      status: 429,
      body: rpcError({ code: -32001, message: 'slow down' }),
      retryAfterMs: 1000,
    });
    expect(outcome).toMatchObject({
      kind: 'rate_limited',
      retryAfterMs: 1000,
      pausedUntil: c.now() + 1000,
    });
  });

  it('profile rejection: a bare -32001 (no data, or data null) at a 4xx or a 200, and codes in any case', async () => {
    for (const [status, body] of [
      [422, rpcError({ code: -32001, message: 'x' })],
      [400, rpcError({ code: -32001, message: 'x', data: null })],
      [200, rpcError({ code: -32001, message: 'x' })],
    ] as const) {
      expect((await once({ status, body })).outcome, String(status)).toMatchObject({
        kind: 'profile_rejected',
        settingsError: { code: '-32001' },
      });
    }
    for (const code of ['PROFILE_MALFORMED', 'Profile_Malformed', 'Invalid_Profile_URL']) {
      const body = rpcError({ code: -32001, message: 'x', data: { code } });
      expect((await once({ status: 422, body })).outcome, code).toMatchObject({
        kind: 'profile_rejected',
        settingsError: { code: code.toLowerCase() },
      });
    }
  });

  it('rests after a 429 on the monotonic clock: setting the wall clock forward does not end it', async () => {
    const c = clock();
    const { door, sent } = scripted(
      { status: 429, body: RATE_LIMIT_BODY, retryAfterMs: 30 * 60 * 1000 },
      { body: leadsBody() },
    );
    const { source, ticket } = catalog(door, c);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'rate_limited',
      sent: true,
    });
    c.setWall(c.now() + 60 * 60 * 1000);
    expect(await source.search(searchRequest(c.now(), { query: 'other' }), ticket())).toMatchObject(
      { kind: 'rate_limited', sent: false, pausedUntil: c.now() + 30 * 60 * 1000 },
    );
    expect(sent).toHaveLength(1);
    c.set(c.now() + 30 * 60 * 1000);
    expect(await source.search(searchRequest(c.now(), { query: 'other' }), ticket())).toMatchObject(
      { kind: 'leads' },
    );
    expect(sent).toHaveLength(2);
  });

  it('rests after profile_unreachable on the monotonic clock: setting the wall clock back does not extend it', async () => {
    const c = clock();
    const body = rpcError({ code: -32001, message: 'x', data: { code: 'profile_unreachable' } });
    const { door, sent } = scripted({ status: 424, body }, { body: leadsBody() });
    const { source, ticket } = catalog(door, c);
    await source.search(searchRequest(c.now()), ticket());
    c.setWall(c.now() - 24 * 60 * 60 * 1000);
    c.set(c.now() + CATALOG_PROFILE_UNREACHABLE_PAUSE_MS);
    expect(await source.search(searchRequest(c.now(), { query: 'other' }), ticket())).toMatchObject(
      { kind: 'leads' },
    );
    expect(sent).toHaveLength(2);
  });

  it('a profile rejection lifts after 24 hours on the source clock', async () => {
    const { outcome, sent, source, ticket, c } = await once(
      { status: 422, body: PROFILE_MALFORMED_BODY },
      { body: leadsBody() },
    );
    expect(outcome).toMatchObject({ kind: 'profile_rejected' });
    const start = c.now();
    c.set(start + CATALOG_PROFILE_REJECTION_HOLD_MS - 1);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'profile_rejected',
      sent: false,
    });
    // Setting the wall clock forward does not lift it; time passing does.
    c.setWall(start + 7 * CATALOG_PROFILE_REJECTION_HOLD_MS);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'profile_rejected',
      sent: false,
    });
    c.set(c.now() + 1);
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'leads',
    });
    expect(sent).toHaveLength(2);
  });

  it('a profile rejection lifts as soon as the profile URL setting changes', async () => {
    const c = clock();
    const { door, sent } = scripted(
      { status: 422, body: PROFILE_MALFORMED_BODY },
      { body: leadsBody() },
    );
    let setting =
      'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json';
    const { source, ticket } = catalog(door, c, { profileUrl: () => setting });
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'profile_rejected',
    });
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'profile_rejected',
      sent: false,
    });
    setting = 'https://profiles.agentic-dasher.test/agent-profile.json';
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'leads',
    });
    expect(sent.map((r) => r.search.profileUrl)).toEqual([
      'https://cdn.jsdelivr.net/gh/1mshy/shopping-agent@agent-profile-v1/lab/catalog/agent-profile.json',
      'https://profiles.agentic-dasher.test/agent-profile.json',
    ]);
    setting = 'http://not-https.example/p.json';
    expect(await source.search(searchRequest(c.now()), ticket())).toMatchObject({
      kind: 'failed',
      reason: 'invalid_request',
      coverage: { attempted: false },
    });
    expect(sent).toHaveLength(2);
  });

  it.each<[string, Script, string]>([
    ['a server error', { status: 503, body: 'down', contentType: 'text/html' }, 'http'],
    ['a wall', { status: 403, body: '<html>', contentType: 'text/html' }, 'walled'],
    ['a body that is not JSON', { body: '<html>' }, 'invalid_response'],
    ['a reply to another id', { body: '{"jsonrpc":"2.0","id":2,"result":{}}' }, 'invalid_response'],
    [
      'a result with no products',
      { body: '{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{}}}' },
      'invalid_response',
    ],
    [
      'another JSON-RPC error',
      { status: 400, body: '{"jsonrpc":"2.0","id":1,"error":{"code":-32602,"message":"bad"}}' },
      'catalog_error',
    ],
    [
      'a network failure',
      { outcome: { kind: 'network_error', rung: 'api', code: 'ECONNRESET' } },
      'network',
    ],
    [
      'a policy refusal',
      { outcome: { kind: 'refused_by_policy', rung: 'api', reason: 'budget' } },
      'refused_by_policy',
    ],
    ['a transport that throws', { throws: true }, 'network'],
  ])('any other failure: %s', async (_, script, reason) => {
    const walled = reason === 'walled';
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

describe("Shopify's strings and codes are bounded before they reach a setting, a detail or a log", () => {
  const noisy = `line one\nline two\r\u0000\u001b[31m\u202eevil\u2028${'x'.repeat(500)}`;

  it('a server message is one line, at most 200 characters', async () => {
    const { outcome } = await once({
      status: 422,
      body: rpcError({
        code: -32001,
        message: 'x',
        data: { code: 'profile_malformed', content: noisy },
      }),
    });
    if (outcome.kind !== 'profile_rejected') throw new Error(outcome.kind);
    const message = outcome.settingsError.serverMessage ?? '';
    expect(message).toMatch(/^line one line two/);
    expect(message).not.toMatch(/[\p{Cc}\u2028\u202e]/u);
    expect(message.length).toBeLessThanOrEqual(200);
  });

  it('replaces every control and format character and lone surrogate, and caps at 200 UTF-16 units on a code-point boundary', () => {
    for (const ch of ['؜', '​', '‍', '﻿', '­', '⁦', '\u0085']) {
      expect(serverText(`a${ch}b`), ch.codePointAt(0)?.toString(16)).toBe('a b');
    }
    for (const lone of ['a\ud800b', 'a\udc00b', `${'x'.repeat(199)}\ud83d`]) {
      expect(serverText(lone)?.isWellFormed(), JSON.stringify(lone)).toBe(true);
    }
    const emoji = serverText('😀'.repeat(300)) ?? '';
    expect(emoji.length).toBe(200);
    expect(emoji.isWellFormed()).toBe(true);
    const odd = serverText(`x${'😀'.repeat(300)}`) ?? '';
    expect(odd.length).toBe(199);
    expect(odd.isWellFormed()).toBe(true);
    expect(serverText('plain text')).toBe('plain text');
  });

  it('keeps a UCP code only if it is a plain code of at most 64 characters', async () => {
    for (const code of ['bad\ncode', 'a'.repeat(65), '<script>', 'profile_x y']) {
      const { outcome } = await once({
        status: 400,
        body: rpcError({ code: -32602, message: 'x', data: { code } }),
      });
      expect(outcome).toMatchObject({ kind: 'failed', reason: 'catalog_error' });
      if (outcome.kind !== 'failed') throw new Error(outcome.kind);
      expect(outcome.detail).toBe('JSON-RPC error -32602');
    }
    const plain = await once({
      status: 400,
      body: rpcError({ code: -32602, message: 'x', data: { code: 'Some.Code-1_x' } }),
    });
    expect(plain.outcome).toMatchObject({ detail: 'JSON-RPC error -32602 (some.code-1_x)' });
    const ucp = await once({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          structuredContent: {
            ucp: { status: 'error' },
            messages: [{ type: 'error', code: 'odd\ncode', content: noisy }],
          },
        },
      }),
    });
    expect(ucp.outcome).toMatchObject({ kind: 'failed', detail: 'UCP error without a code' });
  });
});
