// Fix round 1 of PR 75: the review's reproductions, one block per ruling (M1-M3, L1-L8, the
// notice's name, the prefill setting) and the tests for the mutants that survived the first suite.
import { readFileSync } from 'node:fs';
import { schema } from '@agentic-dasher/db';
import { EndpointKey } from '@agentic-dasher/llm';
import { HealthResponse } from '@agentic-dasher/shared';
import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BREAKER_OPEN_MS, BREAKER_TRIAL_MS, LlmError, llmHealthJob } from '../../src/llm/index.ts';
import { checkTarget } from '../../src/llm/store.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { call } from '../auth/harness.ts';
import {
  claude,
  endpoints,
  json,
  KEY,
  LOCAL_BASE,
  localEndpoint,
  MODEL,
  OTHER_KEY,
  type Reply,
  type Rig,
  rig,
  rowOf,
  type Seen,
  sent,
  signal,
  signIn,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => {
  r?.dispose();
  vi.restoreAllMocks();
});

const T = schema.llmEndpoint;

async function refusal(p: Promise<unknown> | (() => unknown)): Promise<LlmError> {
  let error: unknown = null;
  try {
    await (typeof p === 'function' ? p() : p);
  } catch (e) {
    error = e;
  }
  if (!(error instanceof LlmError)) throw new Error(`expected an LlmError, got ${String(error)}`);
  return error;
}

const CATALOGUE = readFileSync(
  new URL(
    '../../../../packages/llm/test/probe/fixtures/models-dev-claude-haiku-5-5.json',
    import.meta.url,
  ),
  'utf8',
);

/** The catalogue with two long-prompt cards, which the price record cannot hold (a price note). */
function twoCards(): string {
  const doc = JSON.parse(CATALOGUE);
  const cost = doc.anthropic.models[MODEL].cost;
  const tier = cost.tiers[0];
  cost.tiers = [tier, { ...tier, input: 1, tier: { type: 'context', size: 200000 } }];
  return JSON.stringify(doc);
}

/** The local server, refusing every model but the one it serves (a typo is a 404). */
const strict =
  (base: (req: Seen) => Reply) =>
  (req: Seen): Reply =>
    req.method === 'POST' && req.body?.model !== undefined && req.body.model !== 'local-model'
      ? json({ error: { message: 'model not found' } }, 404)
      : base(req);

const context = (): JobContext => ({
  signal: signal(),
  runId: 1,
  reason: 'slot',
  coalescedSlots: 1,
  startedAt: new Date().toISOString(),
  report: () => {},
});

const systemEvents = (rr: Rig) =>
  rr.db.orm
    .select()
    .from(schema.notificationEvent)
    .where(eq(schema.notificationEvent.kind, 'system'))
    .all();

describe('M1: /api/health with a broken database', () => {
  // A broken database as /api/health sees one: its probe fails, and the endpoints cannot be read
  // (the table is gone), while the connection still answers the session guard.
  const OLD_KEYS = [
    'db',
    'jobs',
    'migrationLevel',
    'rssBytes',
    'rungs',
    'status',
    'uptimeS',
    'version',
  ];

  it('answers as it did before the endpoint service: 503, the same JSON, no llm, no default error log', async () => {
    let ok = true;
    r = rig({ dbOk: () => ok });
    await r.service.create(localEndpoint(), signal());
    const fine = HealthResponse.parse(await (await call(r.app, '/api/health')).json());
    expect(fine.llm?.planner).toEqual({ configured: true, breakerOpen: false });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    r.db.exec('ALTER TABLE llm_endpoint RENAME TO llm_endpoint_gone');
    ok = false;
    const res = await call(r.app, '/api/health');
    expect(res.status).toBe(503);
    const broken = HealthResponse.parse(await res.json());
    expect(broken).toMatchObject({ status: 'degraded', db: 'error' });
    expect(Object.keys(broken).sort()).toEqual(OLD_KEYS.sort());
    expect(errors).not.toHaveBeenCalled();
  });

  it('leaves the llm part out, and answers 200, when only the endpoints cannot be read', async () => {
    r = rig();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    r.db.exec('ALTER TABLE llm_endpoint RENAME TO llm_endpoint_gone');
    const res = await call(r.app, '/api/health');
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object).sort()).toEqual(OLD_KEYS.sort());
    expect(errors).not.toHaveBeenCalled();
  });
});

describe('M2: what the record cannot say in its columns', () => {
  it('keeps incomplete prices marked, serves none of them, and the person’s edit clears the mark', async () => {
    r = rig();
    r.prefillRoute = () => ({
      headers: { 'content-type': 'application/json' },
      chunks: [twoCards()],
    });
    const { endpoint, probe } = await r.service.create(claude(), signal());
    if (!probe.ok) throw new Error(probe.reason);
    expect(probe.prices.incomplete).toBe(true);
    const view = r.service.get(endpoint.id);
    expect(view.prices?.standard.inputNanosPerMTok).toBe(100_000_000);
    expect(view.recordMeta?.prices).toEqual({ incomplete: true, note: probe.prices.note });
    expect(view.recordMeta?.sources).toEqual(probe.sources);
    expect(view.recordMeta?.lastProbe).toEqual({ ok: true, at: endpoint.updatedAt });
    const served = r.service.forRole('judge');
    expect(served?.prices).toBeNull();
    expect(served?.pricesIncomplete).toBe(true);
    // The person confirms them: they are now the person's prices, served as known.
    const prices = view.prices;
    const edited = r.service.editRecord(endpoint.id, { prices });
    expect(edited.recordMeta?.prices).toEqual({ incomplete: false, note: null });
    expect(edited.recordMeta?.editedByHand).toEqual({ capabilities: false, prices: true });
    expect(edited.recordMeta?.sources.prices).toBe('person');
    expect(r.service.forRole('judge')?.prices).toEqual(prices);
    expect(r.service.forRole('judge')?.pricesIncomplete).toBe(false);
  });

  it('marks a capability edit, and shows a saved-off endpoint’s probe failure', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const caps = { ...endpoint.capabilities, supportsTools: 'no' as const };
    const edited = r.service.editRecord(endpoint.id, { capabilities: caps });
    expect(edited.recordMeta?.editedByHand).toEqual({ capabilities: true, prices: false });
    const off = await r.service.create(claude({ key: OTHER_KEY }), signal());
    expect(r.service.get(off.endpoint.id).recordMeta?.lastProbe).toEqual({
      ok: false,
      reason: 'unauthenticated',
      at: off.endpoint.createdAt,
    });
  });

  it('reads an unknown or damaged column as nothing known', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.db.orm.update(T).set({ recordMeta: null }).where(eq(T.id, endpoint.id)).run();
    expect(r.service.get(endpoint.id).recordMeta).toBeNull();
    r.db.orm
      .update(T)
      .set({ recordMeta: { sources: 3 } })
      .where(eq(T.id, endpoint.id))
      .run();
    expect(r.service.get(endpoint.id).recordMeta).toBeNull();
    // Round 2, item 5: a meta that does not parse serves no prices (it was false in round 1).
    expect(r.service.forRole('planner')?.prices).toBeNull();
    expect(r.service.forRole('planner')?.pricesIncomplete).toBe(true);
  });
});

describe('M3: an update that needs a probe is applied only if the probe passes', () => {
  it('keeps a serving endpoint as it was when a model typo fails the probe', async () => {
    r = rig();
    r.route = strict(endpoints());
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = rowOf(r.db, endpoint.id);
    const served = r.service.forRole('planner');
    const u = await r.service.update(endpoint.id, { model: 'lcoal-model' }, signal());
    expect(u.probe?.ok).toBe(false);
    expect(u.probe && !u.probe.ok ? u.probe.reason : null).toBe('not_found');
    expect(u.probe && !u.probe.ok ? u.probe.steps.length : 0).toBeGreaterThan(0);
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
    expect(r.service.forRole('planner')).toBe(served);
  });

  it('keeps the old key serving when a key rotation meets a 503', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = rowOf(r.db, endpoint.id);
    r.route = () => json({ error: { message: 'busy' } }, 503);
    const u = await r.service.update(endpoint.id, { key: OTHER_KEY }, signal());
    expect(u.probe?.ok).toBe(false);
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
    expect(r.service.forRole('planner')?.endpoint.key?.equals(new EndpointKey(KEY))).toBe(true);
  });

  it('changes nothing when the probe is cancelled', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = rowOf(r.db, endpoint.id);
    const ac = new AbortController();
    ac.abort();
    const u = await r.service.update(endpoint.id, { key: OTHER_KEY }, ac.signal);
    expect(u.probe && !u.probe.ok ? u.probe.reason : null).toBe('aborted');
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
  });

  it('enables a saved-off endpoint fixed by an update only when asked', async () => {
    r = rig();
    r.route = strict(endpoints());
    const { endpoint } = await r.service.create(localEndpoint({ model: 'typo' }), signal());
    expect(endpoint.disabledAt).not.toBeNull();
    const kept = await r.service.update(endpoint.id, { model: 'local-model' }, signal());
    expect(kept.probe?.ok).toBe(true);
    expect(kept.endpoint.disabledAt).not.toBeNull();
    const on = await r.service.update(endpoint.id, { name: 'Fixed', enable: true }, signal());
    expect(on.probe).toBeNull();
    expect(on.endpoint.disabledAt).toBeNull();
    expect(r.service.forRole('planner')?.endpointId).toBe(endpoint.id);
  });

  it('enables with a passing probe, needs the role free or replace, and refuses without a record', async () => {
    r = rig();
    r.route = strict(endpoints());
    const first = (await r.service.create(localEndpoint(), signal())).endpoint;
    const off = (
      await r.service.create(localEndpoint({ name: 'B', model: 'typo', replace: true }), signal())
    ).endpoint;
    expect(r.service.forRole('planner')?.endpointId).toBe(first.id);
    const e = await refusal(
      r.service.update(off.id, { model: 'local-model', enable: true }, signal()),
    );
    expect(e.code).toBe('conflict');
    expect(rowOf(r.db, off.id)?.modelId).toBe('typo');
    const swapped = await r.service.update(
      off.id,
      { model: 'local-model', enable: true, replace: true },
      signal(),
    );
    expect(swapped.endpoint.disabledAt).toBeNull();
    expect(r.service.get(first.id).disabledAt).not.toBeNull();
    // An endpoint with no record cannot be enabled without a probe.
    r.route = unreachable;
    const bare = (await r.service.create(localEndpoint({ role: 'chat', name: 'C' }), signal()))
      .endpoint;
    const none = await refusal(r.service.update(bare.id, { enable: true }, signal()));
    expect(none.message).toMatch(/probe/);
  });

  it('can switch an endpoint off with the same field', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const u = await r.service.update(endpoint.id, { enable: false }, signal());
    expect(u.endpoint.disabledAt).not.toBeNull();
  });
});

describe('L1: a served object’s breaker belongs to its connection', () => {
  it('drops a report from an object built before the endpoint moved', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const old = r.service.forRole('planner');
    r.clock.advance(1000);
    r.route = endpoints({ key: OTHER_KEY });
    await r.service.update(
      endpoint.id,
      { baseUrl: 'http://127.0.0.2:8080/v1', key: OTHER_KEY },
      signal(),
    );
    for (let i = 0; i < 3; i++) await old?.breaker.recordFailure('network');
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(0);
    expect(await r.service.forRole('planner')?.breaker.isOpen()).toBe(false);
    // A rename is not a new connection: its reports still count.
    const now = r.service.forRole('planner');
    await r.service.update(endpoint.id, { name: 'Renamed' }, signal());
    await now?.breaker.recordFailure('network');
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(1);
  });
});

describe('L2: one trial call after the open window', () => {
  it('lets exactly one through; its failure reopens, its success closes', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const b = r.service.forRole('planner')?.breaker;
    if (b === undefined) throw new Error('no endpoint');
    for (let i = 0; i < 3; i++) await b.recordFailure('server_error');
    r.clock.advance(BREAKER_OPEN_MS);
    expect(await Promise.all([b.isOpen(), b.isOpen(), b.isOpen()])).toEqual([false, true, true]);
    await b.recordFailure('server_error');
    expect(await b.isOpen()).toBe(true);
    expect(rowOf(r.db, endpoint.id)?.breakerOpenUntil).toBe(
      new Date(r.clock.now() + BREAKER_OPEN_MS).toISOString(),
    );
    r.clock.advance(BREAKER_OPEN_MS);
    expect(await b.isOpen()).toBe(false);
    await b.recordSuccess();
    expect([await b.isOpen(), await b.isOpen()]).toEqual([false, false]);
  });

  it('lets another trial through when the first never reported', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const b = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i++) await b?.recordFailure('server_error');
    r.clock.advance(BREAKER_OPEN_MS);
    expect(await b?.isOpen()).toBe(false);
    expect(await b?.isOpen()).toBe(true);
    r.clock.advance(BREAKER_TRIAL_MS);
    expect(await b?.isOpen()).toBe(false);
  });

  it('reads an open-until more than 300 s ahead (a clock stepped back) as 300 s ahead', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const t = r.clock.now();
    r.db.orm
      .update(T)
      .set({
        consecutiveFailures: 3,
        lastFailureAt: new Date(t).toISOString(),
        breakerOpenUntil: new Date(t + 3_600_000).toISOString(),
      })
      .where(eq(T.id, endpoint.id))
      .run();
    const b = r.service.forRole('planner')?.breaker;
    expect(await b?.isOpen()).toBe(true);
    r.clock.advance(BREAKER_OPEN_MS - 1);
    expect(await b?.isOpen()).toBe(true);
    r.clock.advance(1);
    expect(await b?.isOpen()).toBe(false);
  });
});

describe('L3: a host with a trailing dot is never local', () => {
  it('refuses a key over http to an absolute name, and keeps single-label names local', () => {
    for (const u of [
      'http://ai./v1',
      'http://localhost./v1',
      'http://foo.local./v1',
      'http://ollama./v1',
    ]) {
      expect(() => checkTarget('chat_completions', u, true), u).toThrow(/plain http/);
    }
    for (const u of [
      'http://localhost:8080/v1',
      'http://ollama:11434/v1',
      'http://box.lan/v1',
      'http://[::1]:8080/v1',
    ]) {
      expect(() => checkTarget('chat_completions', u, true), u).not.toThrow();
    }
    expect(() => checkTarget('chat_completions', 'http://ai./v1', false)).not.toThrow();
  });
});

/** Whether `text` holds the key in any encoded form: base64 at any alignment, either alphabet, or percent-encoded. */
function encodedLeak(text: string, key: string): boolean {
  const bytes = Buffer.from(key);
  for (let o = 0; o < 3; o++) {
    const enc = Buffer.concat([Buffer.alloc(o), bytes]).toString('base64');
    const core = enc.slice(Math.ceil((8 * o) / 6), Math.floor((8 * (o + bytes.length)) / 6));
    const mid = core.slice(2, 18);
    if (text.includes(mid) || text.includes(mid.replace(/\+/g, '-').replace(/\//g, '_')))
      return true;
  }
  const pct = encodeURIComponent(key);
  return text.includes(pct) || text.toLowerCase().includes(pct.toLowerCase());
}

describe('L4: what the routes return is scrubbed of the key in its encoded forms', () => {
  const k = 'sk-ab+cdefg/hijklmn+opqrstu/vwxyz12+3456789';

  it('in a probe failure that echoes it in base64 and percent-encoded', async () => {
    r = rig();
    const cookie = await signIn(r);
    r.route = (req) => {
      const auth = req.headers.authorization ?? '';
      const b64 = Buffer.from(k).toString('base64');
      const message = [
        `b64=${b64}`,
        `nopad=${b64.replace(/=+$/, '')}`,
        `url=${b64.replace(/\+/g, '-').replace(/\//g, '_')}`,
        `bearer=${Buffer.from(auth).toString('base64')}`,
        `bearer2=${Buffer.from(` ${auth}`).toString('base64url')}`,
        `pct=${encodeURIComponent(k)}`,
        `lower=${encodeURIComponent(k).toLowerCase()}`,
      ].join(' ');
      return json({ error: { message } }, 401);
    };
    const res = await call(r.app, '/api/llm/endpoints', {
      body: localEndpoint({ key: k }),
      cookie,
    });
    const text = await res.text();
    expect(text).toMatch(/unauthenticated/);
    expect(encodedLeak(text, k)).toBe(false);
  });

  it('in the model list’s ids and display names', async () => {
    r = rig();
    const cookie = await signIn(r);
    r.route = (req) =>
      json({
        data: [
          {
            type: 'model',
            id: `m-${req.headers['x-api-key']}-${Buffer.from(KEY).toString('base64')}`,
            display_name: `${encodeURIComponent(KEY)} ${req.headers['x-api-key']}`,
            created_at: '2026-01-01T00:00:00Z',
          },
        ],
        has_more: false,
      });
    const res = await call(r.app, '/api/llm/models', { body: { key: KEY }, cookie });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toMatch(/m-/);
    expect(text.includes(KEY.slice(10, 22))).toBe(false);
    expect(encodedLeak(text, KEY)).toBe(false);
  });
});

describe('L5: one save at a time per role', () => {
  it('refuses a second create for the role while the first one’s probe runs, before any request', async () => {
    r = rig();
    const first = r.service.create(localEndpoint({ name: 'A' }), signal());
    const e = await refusal(
      r.service.create(localEndpoint({ name: 'B', baseUrl: 'http://127.0.0.1:9999/v1' }), signal()),
    );
    expect(e.code).toBe('conflict');
    await first;
    expect(sent(r).some((s) => s.url.includes(':9999'))).toBe(false);
    expect(r.service.list().map((x) => x.name)).toEqual(['A']);
    // Once it is done, the role takes the next save.
    await r.service.create(localEndpoint({ name: 'C', enable: false }), signal());
  });

  it('refuses an update and a probe of the role while another update’s probe runs', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = sent(r).length;
    const a = r.service.update(endpoint.id, { key: KEY }, signal());
    const moved = r.service.update(
      endpoint.id,
      { baseUrl: 'http://127.0.0.2:8080/v1', key: OTHER_KEY },
      signal(),
    );
    const again = r.service.probe(endpoint.id, signal());
    expect((await refusal(moved)).code).toBe('conflict');
    expect((await refusal(again)).code).toBe('conflict');
    await a;
    expect(
      sent(r)
        .slice(before)
        .some((s) => s.url.includes('127.0.0.2')),
    ).toBe(false);
    expect(rowOf(r.db, endpoint.id)?.baseUrl).toBe(LOCAL_BASE);
  });
});

describe('L6: an unexpected error in an llm route', () => {
  it('is a fixed JSON 500, logged as a code and a type only', async () => {
    r = rig();
    const cookie = await signIn(r);
    await r.service.create(localEndpoint(), signal());
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    r.db.exec('ALTER TABLE llm_endpoint RENAME TO llm_endpoint_gone');
    const res = await call(r.app, '/api/llm/endpoints', { cookie });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: { code: 'internal', message: 'the request could not be completed', fields: [] },
    });
    expect(errors).not.toHaveBeenCalled();
    const line = r.logs.find((l) => l.includes('route_error'));
    expect(line).toMatch(/^llm: route_error code=\S+ type=\S+$/);
    expect(line).not.toMatch(/127\.0\.0\.1|llm_endpoint|select/);
  });
});

describe('L7: an unreachable endpoint is down on the second run', () => {
  it('needs two failed free requests in a row; a 401 and an open breaker count at once', async () => {
    r = rig();
    await r.service.create(localEndpoint(), signal());
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch });
    r.route = unreachable;
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(0);
    r.route = endpoints();
    await job.handler(context());
    r.route = unreachable;
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(0);
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(1);
    r.route = endpoints();
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(2);
    r.route = endpoints({ key: OTHER_KEY });
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(3);
  });
});

describe('L8: a form loaded before another change cannot overwrite it', () => {
  it('refuses an update or a record edit whose expectedUpdatedAt is not the row’s', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.clock.advance(1000);
    await r.service.update(endpoint.id, { name: 'Changed' }, signal());
    const after = rowOf(r.db, endpoint.id);
    const before = sent(r).length;
    const u = await refusal(
      r.service.update(
        endpoint.id,
        { key: OTHER_KEY, expectedUpdatedAt: endpoint.updatedAt },
        signal(),
      ),
    );
    expect(u.code).toBe('conflict');
    expect(sent(r).length).toBe(before);
    const e = await refusal(() =>
      r.service.editRecord(endpoint.id, { prices: null, expectedUpdatedAt: endpoint.updatedAt }),
    );
    expect(e.code).toBe('conflict');
    expect(rowOf(r.db, endpoint.id)).toEqual(after);
    const current = r.service.get(endpoint.id).updatedAt;
    const ok = r.service.editRecord(endpoint.id, { prices: null, expectedUpdatedAt: current });
    expect(ok.prices).toBeNull();
  });
});

describe('the down notice’s name', () => {
  it('takes at most 100 characters of the name, on one line, whatever the row holds', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.db.orm
      .update(T)
      .set({ name: `Line one\nline two ${'x'.repeat(300)}`, breakerOpenUntil: null })
      .where(eq(T.id, endpoint.id))
      .run();
    const b = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 3; i++) await b?.recordFailure('server_error');
    await llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch }).handler(
      context(),
    );
    const text = systemEvents(r)[0]?.text ?? '';
    expect(text).not.toMatch(/\n/);
    const quoted = /"([^"]*)"/.exec(text)?.[1] ?? '';
    expect([...quoted].length).toBeLessThanOrEqual(100);
    expect(quoted).toMatch(/^Line one line two x+$/);
  });
});

describe('the prefill setting', () => {
  it('lives in the settings registry and /api/settings switches it off', async () => {
    r = rig();
    const cookie = await signIn(r);
    const put = await call(r.app, '/api/settings/llm.prefill', {
      method: 'PUT',
      body: { value: false },
      cookie,
    });
    expect(put.status).toBe(200);
    await r.service.create(claude(), signal());
    expect(r.prefillFetch.seen).toHaveLength(0);
  });
});

describe('the mutants the first suite let through', () => {
  it('counts a wire change as a move: the key does not follow it', async () => {
    r = rig();
    const { endpoint } = await r.service.create(
      localEndpoint({ baseUrl: 'https://127.0.0.1:8080/v1' }),
      signal(),
    );
    const before = sent(r).length;
    const e = await refusal(
      r.service.update(endpoint.id, { wire: 'anthropic_messages' }, signal()),
    );
    expect(e.fields).toEqual(['key']);
    expect(sent(r).length).toBe(before);
  });

  for (const [what, set] of [
    ['base URL', { baseUrl: 'http://127.0.0.9:8080/v1' }],
    ['wire', { wire: 'anthropic_messages' as const }],
    ['creation time', { createdAt: '2020-01-01T00:00:00.000Z' }],
  ] as const) {
    it(`binds the key to the row's ${what}: edited in the database, it does not decrypt`, async () => {
      r = rig();
      const { endpoint } = await r.service.create(localEndpoint(), signal());
      r.db.orm.update(T).set(set).where(eq(T.id, endpoint.id)).run();
      expect(r.service.get(endpoint.id).keyState).toBe('unreadable');
      expect(r.service.forRole('planner')).toBeNull();
    });
  }

  it('swaps a role only once the new endpoint’s probe passed, in the same transaction', async () => {
    r = rig();
    const first = (await r.service.create(localEndpoint(), signal())).endpoint;
    r.route = unreachable;
    const second = await r.service.create(localEndpoint({ name: 'B', replace: true }), signal());
    expect(second.probe.ok).toBe(false);
    expect(r.service.forRole('planner')?.endpointId).toBe(first.id);
    expect(r.service.get(first.id).disabledAt).toBeNull();
  });

  it('notifies afresh for an endpoint deleted and created again under the same id', async () => {
    r = rig();
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch });
    const down = async () => {
      const b = r.service.forRole('planner')?.breaker;
      for (let i = 0; i < 3; i++) await b?.recordFailure('server_error');
      await job.handler(context());
    };
    const a = (await r.service.create(localEndpoint(), signal())).endpoint;
    await down();
    expect(systemEvents(r)).toHaveLength(1);
    r.service.remove(a.id);
    r.clock.advance(1000);
    const b = (await r.service.create(localEndpoint(), signal())).endpoint;
    expect(b.id).toBe(a.id);
    await down();
    expect(systemEvents(r)).toHaveLength(2);
  });

  it('refuses an update whose row changed while its probe ran', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const route = r.route;
    let changed = false;
    r.route = (req) => {
      if (!changed) {
        changed = true;
        r.clock.advance(1);
        r.service.disable(endpoint.id);
      }
      return route(req);
    };
    const e = await refusal(r.service.update(endpoint.id, { key: KEY }, signal()));
    expect(e.code).toBe('conflict');
    expect(r.service.get(endpoint.id).disabledAt).not.toBeNull();
    expect(r.service.forRole('planner')).toBeNull();
  });
});

describe('nothing else is stored of a refused update', () => {
  it('leaves the database as it was', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const dump = () => r.db.orm.all(sql`select * from llm_endpoint`);
    const before = dump();
    await refusal(r.service.update(endpoint.id, { key: 'short' }, signal()));
    expect(dump()).toEqual(before);
  });
});
