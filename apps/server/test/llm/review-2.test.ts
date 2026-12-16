// Fix round 2 of PR 75: the named cases of each ruling, written down as tables first (items 1 to
// 10), and the tests for the five mutants that survived round 1 (item 11).
import { schema } from '@agentic-dasher/db';
import { EndpointKey } from '@agentic-dasher/llm';
import { EndpointRecordMeta, HealthResponse } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { chatServer } from '../../../../packages/llm/test/probe/helpers.ts';
import { BREAKER_OPEN_MS, BREAKER_TRIAL_MS, LlmError, llmHealthJob } from '../../src/llm/index.ts';
import { CreateInput, checkTarget, ModelsInput, parse, scrubMeta } from '../../src/llm/store.ts';
import type { JobContext } from '../../src/scheduler/index.ts';
import { call } from '../auth/harness.ts';
import {
  claude,
  endpoints,
  json,
  KEY,
  LOCAL,
  leaks,
  localEndpoint,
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
afterEach(() => r?.dispose());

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

/** Whether any run of 12 characters of `form` is in `text` (case ignored when `anyCase`). */
function formLeak(text: string, form: string, anyCase = false): boolean {
  const t = anyCase ? text.toLowerCase() : text;
  const f = anyCase ? form.toLowerCase() : form;
  for (let i = 0; i + 12 <= f.length; i++) if (t.includes(f.slice(i, i + 12))) return true;
  return false;
}

/** Every form of `key` the service's scrubber knows: its text in any case, base64, percent. */
function anyForm(text: string, key: string): boolean {
  const bytes = Buffer.from(key);
  const b64: string[] = [];
  for (let o = 0; o < 3; o++) {
    const enc = Buffer.concat([Buffer.alloc(o), bytes]).toString('base64');
    const core = enc.slice(Math.ceil((8 * o) / 6), Math.floor((8 * (o + bytes.length)) / 6));
    b64.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return (
    formLeak(text, key, true) ||
    b64.some((f) => formLeak(text, f)) ||
    formLeak(text, encodeURIComponent(key), true)
  );
}

// ---------------------------------------------------------------------------------------------
// Item 1: the record meta is scrubbed of the key before it is stored and before it is returned.

const OR_BASE = 'https://openrouter.ai/api/v1';

/**
 * OpenRouter's model list, whose per-request fee echoes whatever `echo` makes of the bearer key
 * it was sent (the price note copies up to 40 characters of it). A wrong key is refused.
 */
function openRouter(echo: (key: string) => string, expected = KEY) {
  return (req: Seen): Reply => {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${expected}`) return json({ error: { message: 'no' } }, 401);
    const sent = auth.slice('Bearer '.length);
    const models = {
      data: [
        {
          id: 'local-model',
          context_length: 32768,
          pricing: { prompt: '0.000001', completion: '0.000002', request: echo(sent) },
        },
      ],
    };
    return chatServer({ ...LOCAL, models, basePath: '/api/v1' })(req);
  };
}

const PCT_KEY = 'sk-pct+with/slash=eq+more/xyz+0123';

const ECHOES: readonly (readonly [string, string, (k: string) => string])[] = [
  ['its own text', KEY, (k) => k],
  ['upper-cased', KEY, (k) => k.toUpperCase()],
  ['base64', KEY, (k) => Buffer.from(k).toString('base64')],
  ['base64url, shifted', KEY, (k) => Buffer.from(` ${k}`).toString('base64url')],
  ['percent-encoded', PCT_KEY, (k) => encodeURIComponent(k)],
  ['percent-encoded, lower case', PCT_KEY, (k) => encodeURIComponent(k).toLowerCase()],
];

describe('item 1: the record meta holds no form of the key', () => {
  for (const [what, key, echo] of ECHOES) {
    it(`in the row, get, create, update and probe-again responses (echo: ${what})`, async () => {
      r = rig();
      const cookie = await signIn(r);
      const body = (over: Record<string, unknown> = {}) =>
        localEndpoint({ baseUrl: OR_BASE, key, role: 'judge', ...over });
      const texts: string[] = [];
      const rows: string[] = [];
      const check = async (id: number) => {
        const view = r.service.get(id);
        // The note is there (the probe read the fee), only without the key.
        expect(view.recordMeta?.prices.incomplete).toBe(true);
        expect(view.recordMeta?.prices.note).toMatch(/per-request fee/);
        rows.push(JSON.stringify(rowOf(r.db, id)?.recordMeta));
        texts.push(await (await call(r.app, `/api/llm/endpoints/${id}`, { cookie })).text());
      };

      // Create.
      r.route = openRouter(echo, key);
      const created = await call(r.app, '/api/llm/endpoints', { body: body(), cookie });
      expect(created.status).toBe(201);
      texts.push(await created.clone().text());
      const a = ((await created.json()) as { endpoint: { id: number } }).endpoint.id;
      await check(a);

      // Update: a local endpoint moved to OpenRouter, the key brought again.
      r.route = endpoints({ key });
      const local = await r.service.create(
        localEndpoint({ key, role: 'chat', name: 'L' }),
        signal(),
      );
      r.route = openRouter(echo, key);
      const updated = await call(r.app, `/api/llm/endpoints/${local.endpoint.id}`, {
        method: 'PATCH',
        body: { baseUrl: OR_BASE, key },
        cookie,
      });
      expect(updated.status).toBe(200);
      texts.push(await updated.text());
      await check(local.endpoint.id);

      // Probe again: saved off while unreachable (no record), then probed again.
      r.route = unreachable;
      const off = await r.service.create(body({ role: 'browse', name: 'B' }), signal());
      expect(off.probe.ok).toBe(false);
      r.route = openRouter(echo, key);
      const again = await call(r.app, `/api/llm/endpoints/${off.endpoint.id}/probe`, {
        method: 'POST',
        cookie,
      });
      expect(again.status).toBe(200);
      texts.push(await again.text());
      await check(off.endpoint.id);

      const everything = [...texts, ...rows].join('\n');
      expect(texts).toHaveLength(6);
      expect(anyForm(everything, key)).toBe(false);
      expect(leaks(everything, key)).toBe(false);
    });
  }

  it('in a view of a row whose stored meta already holds the key (written before this rule)', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const meta = r.service.get(endpoint.id).recordMeta;
    if (meta === null) throw new Error('no meta');
    r.db.orm
      .update(T)
      .set({ recordMeta: { ...meta, prices: { incomplete: true, note: `fee ${KEY}` } } })
      .where(eq(T.id, endpoint.id))
      .run();
    expect(anyForm(JSON.stringify(r.service.get(endpoint.id)), KEY)).toBe(false);
    expect(anyForm(JSON.stringify(r.service.list()), KEY)).toBe(false);
  });
});

describe('item 1: a scrubbed note stays within its bound', () => {
  it('cuts a note the scrub lengthened past 1,000 characters, so the meta still parses', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const meta = r.service.get(endpoint.id).recordMeta;
    if (meta === null) throw new Error('no meta');
    // Runs of 8 of the key, each hidden as the longer [REDACTED].
    const note = `${KEY.slice(0, 8)} `.repeat(111);
    expect(note.length).toBeLessThanOrEqual(1000);
    const stored = { ...meta, prices: { incomplete: true, note } };
    r.db.orm.update(T).set({ recordMeta: stored }).where(eq(T.id, endpoint.id)).run();
    const shown = r.service.get(endpoint.id).recordMeta;
    expect(EndpointRecordMeta.safeParse(shown).success).toBe(true);
    expect(shown?.prices.note?.length).toBe(1000);
    expect(leaks(JSON.stringify(shown), KEY)).toBe(false);
    const scrubbed = scrubMeta(EndpointRecordMeta.parse(stored), new EndpointKey(KEY));
    expect(EndpointRecordMeta.safeParse(scrubbed).success).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 2: the model id is part of a connection.

describe('item 2: a model change is a new connection', () => {
  it('drops the old served object’s reports after a model change', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const old = r.service.forRole('planner');
    const u = await r.service.update(endpoint.id, { model: 'other-model' }, signal());
    expect(u.probe?.ok).toBe(true);
    for (let i = 0; i < 3; i++) await old?.breaker.recordFailure('network');
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(0);
    const now = r.service.forRole('planner');
    expect(now).not.toBe(old);
    expect(await now?.breaker.isOpen()).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 3: a key over plain http only to a local name or a loopback, private or link-local address.

describe('item 3: where a key may go over plain http', () => {
  const ACCEPTED = [
    'http://127.0.0.1:11434/v1',
    'http://192.168.1.5/v1',
    'http://10.0.0.2/v1',
    'http://172.16.0.1/v1',
    'http://172.31.255.255/v1',
    'http://100.100.1.1/v1',
    'http://169.254.1.1/v1',
    'http://[::1]/v1',
    'http://[fd00::1]/v1',
    'http://[fe80::1]/v1',
    'http://[::ffff:192.168.1.5]/v1',
    'http://localhost/v1',
    'http://ollama/v1',
    'http://box.lan/v1',
  ];
  const REFUSED = [
    'http://203.0.113.7/v1',
    'http://3627734734/v1',
    'http://172.32.0.1/v1',
    'http://100.128.0.1/v1',
    'http://[2001:db8::1]/v1',
    'http://[::ffff:8.8.8.8]/v1',
    'http://ai./v1',
  ];

  it('accepts each named local target with a key', () => {
    const wrong = ACCEPTED.filter((u) => {
      try {
        checkTarget('chat_completions', u, true);
        return false;
      } catch {
        return true;
      }
    });
    expect(wrong).toEqual([]);
  });

  it('refuses each named public target with a key, on the key field', () => {
    const wrong = REFUSED.filter((u) => {
      try {
        checkTarget('chat_completions', u, true);
        return true;
      } catch (e) {
        return !(
          e instanceof LlmError &&
          e.fields.join() === 'key' &&
          /plain http/.test(e.message)
        );
      }
    });
    expect(wrong).toEqual([]);
  });

  it('keeps the rule without a key as it was: every one of them is accepted', () => {
    for (const u of [...ACCEPTED, ...REFUSED]) {
      expect(() => checkTarget('chat_completions', u, false), u).not.toThrow();
    }
  });

  it('judges an address however it is spelled, as the URL parser reads it', () => {
    for (const u of ['http://0x7f.1/v1', 'http://2130706433/v1', 'http://0300.0250.1.5/v1']) {
      expect(() => checkTarget('chat_completions', u, true), u).not.toThrow();
    }
    for (const u of ['http://0xcb.0.113.7/v1', 'http://[::ffff:cb00:7107]/v1']) {
      expect(() => checkTarget('chat_completions', u, true), u).toThrow(/plain http/);
    }
  });

  it('keeps https to any host with a key', () => {
    for (const u of ['https://203.0.113.7/v1', 'https://[2001:db8::1]/v1', 'https://ai./v1']) {
      expect(() => checkTarget('chat_completions', u, true), u).not.toThrow();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Item 4: one trial per connection, held by the service.

describe('item 4: the trial after the open window belongs to the connection', () => {
  async function openThenRename() {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const first = r.service.forRole('planner');
    for (let i = 0; i < 3; i++) await first?.breaker.recordFailure('server_error');
    r.clock.advance(BREAKER_OPEN_MS);
    r.clock.advance(1);
    await r.service.update(endpoint.id, { name: 'Renamed' }, signal());
    const second = r.service.forRole('planner');
    if (first === null || second === null) throw new Error('no endpoint');
    expect(second).not.toBe(first);
    return { a: first.breaker, b: second.breaker, endpoint };
  }

  for (const order of ['old first', 'new first'] as const) {
    it(`lets exactly one of two served objects through (${order})`, async () => {
      const { a, b } = await openThenRename();
      const [x, y] = order === 'old first' ? [a, b] : [b, a];
      expect([await x.isOpen(), await y.isOpen()]).toEqual([false, true]);
      expect([await x.isOpen(), await y.isOpen()]).toEqual([true, true]);
      r.clock.advance(BREAKER_TRIAL_MS - 1);
      expect([await x.isOpen(), await y.isOpen()]).toEqual([true, true]);
      r.clock.advance(1);
      expect([await y.isOpen(), await x.isOpen()]).toEqual([false, true]);
    });
  }

  it('frees the trial when it reports, through either object', async () => {
    const { a, b } = await openThenRename();
    expect(await a.isOpen()).toBe(false);
    await a.recordSuccess();
    expect([await a.isOpen(), await b.isOpen()]).toEqual([false, false]);
  });

  it('treats a trial whose start is later than now (a clock stepped back) as expired', async () => {
    const { a, b } = await openThenRename();
    // Well past the window, so stepping back 10 s stays past it.
    r.clock.advance(20_000);
    expect(await a.isOpen()).toBe(false);
    expect(await b.isOpen()).toBe(true);
    r.clock.advance(-10_000);
    expect(await b.isOpen()).toBe(false);
    expect(await a.isOpen()).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 5: prices are served only from a meta that parses and says they are complete.

describe('item 5: incomplete prices fail closed', () => {
  it('serves no prices when the meta is missing or does not parse, and nothing crashes', async () => {
    r = rig();
    const cookie = await signIn(r);
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const prices = {
      currency: 'USD',
      standard: {
        inputNanosPerMTok: 1_000_000_000,
        outputNanosPerMTok: 2_000_000_000,
        cacheReadNanosPerMTok: null,
        cacheWriteNanosPerMTok: null,
      },
      longPrompt: null,
    };
    r.service.editRecord(endpoint.id, { prices });
    expect(r.service.forRole('planner')?.prices).toEqual(prices);
    expect(r.service.forRole('planner')?.pricesIncomplete).toBe(false);
    let n = 0;
    for (const meta of [null, { sources: 3 }, { prices: { incomplete: false } }, { x: [] }]) {
      n += 1;
      r.db.orm
        .update(T)
        .set({ recordMeta: meta, updatedAt: new Date(r.clock.now() + 1000 * n).toISOString() })
        .where(eq(T.id, endpoint.id))
        .run();
      const served = r.service.forRole('planner');
      expect(served?.prices, JSON.stringify(meta)).toBeNull();
      expect(served?.pricesIncomplete, JSON.stringify(meta)).toBe(true);
      expect(r.service.get(endpoint.id).recordMeta).toBeNull();
      const health = await call(r.app, '/api/health');
      expect(health.status).toBe(200);
      expect(HealthResponse.parse(await health.json()).llm?.planner?.configured).toBe(true);
      expect((await call(r.app, '/api/llm/endpoints', { cookie })).status).toBe(200);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Item 6: a key can be removed without a probe; the endpoint is then off until a probe passes.

describe('item 6: removing a key during an outage', () => {
  it('applies key: null without a probe, switches the endpoint off, and says it is not probed', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.route = unreachable;
    const before = sent(r).length;
    const u = await r.service.update(endpoint.id, { key: null, name: 'No key' }, signal());
    expect(sent(r).length).toBe(before);
    expect(u.probe).toBeNull();
    expect(u.applied).toBe(true);
    expect(u.endpoint.keyState).toBe('none');
    expect(u.endpoint.name).toBe('No key');
    expect(u.endpoint.disabledAt).not.toBeNull();
    expect(u.endpoint.recordMeta?.lastProbe).toBeNull();
    expect(rowOf(r.db, endpoint.id)?.authEnc).toBeNull();
    expect(r.service.forRole('planner')).toBeNull();
  });

  it('needs a probe that passes before it is switched on again', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    await r.service.update(endpoint.id, { key: null }, signal());
    expect((await refusal(() => r.service.enable(endpoint.id, {}))).message).toMatch(/probe/);
    expect(
      (await refusal(r.service.update(endpoint.id, { enable: true }, signal()))).message,
    ).toMatch(/probe/);
    // A probe that fails (the server wants a key) does not do.
    r.route = endpoints();
    const failed = await r.service.probe(endpoint.id, signal());
    expect(failed.probe.ok).toBe(false);
    expect((await refusal(() => r.service.enable(endpoint.id, {}))).message).toMatch(/probe/);
    // One that passes does.
    r.route = endpoints({ keyless: true });
    const passed = await r.service.probe(endpoint.id, signal());
    expect(passed.probe.ok).toBe(true);
    expect(r.service.enable(endpoint.id, {}).disabledAt).toBeNull();
    expect(r.service.forRole('planner')?.endpoint.key).toBeNull();
  });

  it('refuses key: null with enable: true, and changes nothing', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = rowOf(r.db, endpoint.id);
    const e = await refusal(r.service.update(endpoint.id, { key: null, enable: true }, signal()));
    expect(e.code).toBe('invalid');
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
  });

  it('stays refused on the Messages wire, which needs a key', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    const before = rowOf(r.db, endpoint.id);
    const e = await refusal(r.service.update(endpoint.id, { key: null }, signal()));
    expect(e.fields).toEqual(['key']);
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
  });

  it('keeps refusing a new key while the server is down: the old key serves', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const before = rowOf(r.db, endpoint.id);
    r.route = unreachable;
    const u = await r.service.update(endpoint.id, { key: OTHER_KEY }, signal());
    expect(u.probe?.ok).toBe(false);
    expect(u.applied).toBe(false);
    expect(rowOf(r.db, endpoint.id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 7: a switch-off is never dropped.

describe('item 7: a switch-off sent with a change whose probe fails', () => {
  for (const how of ['fails', 'is cancelled'] as const) {
    it(`switches the endpoint off and leaves the rest when the probe ${how}`, async () => {
      r = rig();
      const { endpoint } = await r.service.create(localEndpoint(), signal());
      const before = rowOf(r.db, endpoint.id);
      r.route = () => json({ error: { message: 'busy' } }, 503);
      const ac = new AbortController();
      if (how === 'is cancelled') ac.abort();
      const u = await r.service.update(
        endpoint.id,
        { key: OTHER_KEY, name: 'New', model: 'other', enable: false },
        ac.signal,
      );
      expect(u.probe?.ok).toBe(false);
      expect(u.applied).toBe(false);
      const after = rowOf(r.db, endpoint.id);
      if (before === undefined || after === undefined) throw new Error('no row');
      expect(after.disabledAt).not.toBeNull();
      expect(Date.parse(after.updatedAt ?? '')).toBeGreaterThan(Date.parse(before.updatedAt ?? ''));
      const { disabledAt: _a, updatedAt: _b, ...rest } = after;
      const { disabledAt: _c, updatedAt: _d, ...was } = before;
      expect(rest).toEqual(was);
      expect(u.endpoint.disabledAt).not.toBeNull();
      expect(r.service.forRole('planner')).toBeNull();
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Item 8: a key is 8 or more characters of visible ASCII, without `"` or `\`.

describe('item 8: what a key may hold', () => {
  const short = () => {
    try {
      parse(ModelsInput, { key: 'short' });
    } catch (e) {
      if (e instanceof LlmError) return { message: e.message, fields: e.fields };
    }
    throw new Error('a short key was taken');
  };

  it('takes exactly the visible ASCII characters but the quote and the backslash', () => {
    const wrong: string[] = [];
    const chars = [
      ...Array.from({ length: 128 }, (_, i) => String.fromCharCode(i)),
      ' ',
      'é',
      ' ',
      '\u{1f511}',
    ];
    for (const c of chars) {
      const code = c.codePointAt(0) ?? 0;
      const allowed = code >= 0x21 && code <= 0x7e && c !== '"' && c !== '\\';
      for (const key of [`abcd${c}efgh`, `${c}abcdefgh`, `abcdefgh${c}`]) {
        for (const input of [ModelsInput, CreateInput] as const) {
          const body =
            input === ModelsInput
              ? { key }
              : { name: 'n', model: 'm', role: 'judge', wire: 'chat_completions', key };
          let refused: { message: string; fields: readonly string[] } | null = null;
          try {
            parse(input, body);
          } catch (e) {
            if (!(e instanceof LlmError)) throw e;
            refused = { message: e.message, fields: e.fields };
          }
          if (allowed ? refused !== null : JSON.stringify(refused) !== JSON.stringify(short())) {
            wrong.push(`${JSON.stringify(key)} ${refused === null ? 'taken' : refused.message}`);
          }
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it('refuses a key over 1,000 characters the same way', () => {
    expect(() => parse(ModelsInput, { key: 'k'.repeat(1001) })).toThrow(short().message);
    expect(() => parse(ModelsInput, { key: 'k'.repeat(1000) })).not.toThrow();
  });

  it('so a key’s JSON-escaped form is itself', () => {
    for (let code = 0x21; code <= 0x7e; code++) {
      const c = String.fromCharCode(code);
      if (c === '"' || c === '\\') continue;
      expect(JSON.stringify(c)).toBe(`"${c}"`);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Item 9: the health job's miss count belongs to the connection.

describe('item 9: one miss on the old base URL and one on the new is not down', () => {
  it('starts the count again when the endpoint moves', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch });
    r.route = unreachable;
    await job.handler(context());
    r.route = endpoints();
    const moved = await r.service.update(
      endpoint.id,
      { baseUrl: 'http://127.0.0.2:8080/v1', key: KEY },
      signal(),
    );
    expect(moved.probe?.ok).toBe(true);
    r.route = unreachable;
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(0);
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(1);
  });

  it('starts it again on a model change too', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const job = llmHealthJob({ db: r.db, secrets: r.secrets, now: r.clock.now, fetch: r.fetch });
    r.route = unreachable;
    await job.handler(context());
    r.route = endpoints();
    await r.service.update(endpoint.id, { model: 'other-model' }, signal());
    r.route = unreachable;
    await job.handler(context());
    expect(systemEvents(r)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------
// Item 10: every write moves the row's updatedAt strictly forward.

describe('item 10: a row switched off by another save', () => {
  it('advances in the same millisecond, so a form loaded before is refused', async () => {
    r = rig();
    const a = (await r.service.create(localEndpoint({ name: 'A' }), signal())).endpoint;
    await r.service.create(localEndpoint({ name: 'B', replace: true }), signal());
    const after = r.service.get(a.id);
    expect(after.disabledAt).not.toBeNull();
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(a.updatedAt));
    const e = await refusal(
      r.service.update(a.id, { name: 'Stale', expectedUpdatedAt: a.updatedAt }, signal()),
    );
    expect(e.code).toBe('conflict');
  });

  for (const path of ['create', 'update', 'enable'] as const) {
    it(`advances past a later stamp the row already holds (switched off by ${path})`, async () => {
      r = rig();
      const a = (await r.service.create(localEndpoint({ name: 'A' }), signal())).endpoint;
      const b = (await r.service.create(localEndpoint({ name: 'B', enable: false }), signal()))
        .endpoint;
      const ahead = new Date(r.clock.now() + 60_000).toISOString();
      r.db.orm.update(T).set({ updatedAt: ahead }).where(eq(T.id, a.id)).run();
      if (path === 'create') {
        await r.service.create(localEndpoint({ name: 'C', replace: true }), signal());
      } else if (path === 'update') {
        await r.service.update(b.id, { enable: true, replace: true }, signal());
      } else {
        r.service.enable(b.id, { replace: true });
      }
      const after = r.service.get(a.id);
      expect(after.disabledAt, path).not.toBeNull();
      expect(Date.parse(after.updatedAt), path).toBeGreaterThan(Date.parse(ahead));
    });
  }
});

// ---------------------------------------------------------------------------------------------
// Item 11: the mutants that survived round 1.

describe('item 11: the surviving mutants', () => {
  it('a key change alone is a new connection: the old object’s reports are dropped', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const old = r.service.forRole('planner');
    r.route = endpoints({ key: OTHER_KEY });
    const u = await r.service.update(endpoint.id, { key: OTHER_KEY }, signal());
    expect(u.probe?.ok).toBe(true);
    for (let i = 0; i < 3; i++) await old?.breaker.recordFailure('network');
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(0);
  });

  it('a model change resets the breaker’s count', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const b = r.service.forRole('planner')?.breaker;
    for (let i = 0; i < 2; i++) await b?.recordFailure('network');
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(2);
    await r.service.update(endpoint.id, { model: 'other-model' }, signal());
    expect(rowOf(r.db, endpoint.id)?.consecutiveFailures).toBe(0);
  });

  it('scrubs a key echoed only percent-encoded', async () => {
    r = rig();
    const cookie = await signIn(r);
    r.route = (req) => {
      const sentKey = (req.headers.authorization ?? '').slice('Bearer '.length);
      const pct = encodeURIComponent(sentKey);
      return json({ error: { message: `bad ${pct} / ${pct.toLowerCase()}` } }, 401);
    };
    const res = await call(r.app, '/api/llm/endpoints', {
      body: localEndpoint({ key: PCT_KEY }),
      cookie,
    });
    const text = await res.text();
    expect(text).toMatch(/unauthenticated/);
    expect(text).toMatch(/bad /);
    expect(formLeak(text, encodeURIComponent(PCT_KEY), true)).toBe(false);
  });

  it('leaves the llm part out of /api/health while the database probe fails', async () => {
    r = rig({ dbOk: () => false });
    await r.service.create(localEndpoint(), signal());
    const res = await call(r.app, '/api/health');
    expect(res.status).toBe(503);
    expect('llm' in ((await res.json()) as object)).toBe(false);
  });

  it('stores a failed probe-again as the last probe', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.clock.advance(1000);
    r.route = () => json({ error: { message: 'busy' } }, 503);
    const again = await r.service.probe(endpoint.id, signal());
    expect(again.probe.ok).toBe(false);
    expect(r.service.get(endpoint.id).recordMeta?.lastProbe).toEqual({
      ok: false,
      reason: 'unavailable',
      at: again.endpoint.updatedAt,
    });
  });
});
