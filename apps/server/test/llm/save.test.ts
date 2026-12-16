// Saving an endpoint (P2-1e requirements 1 to 4): what is validated, how the key is kept and where
// it may go, and the probe that runs on save.
import { readFileSync } from 'node:fs';
import { schema } from '@agentic-dasher/db';
import { EndpointKey } from '@agentic-dasher/llm';
import { LlmEndpoint } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from '../../src/llm/index.ts';
import {
  claude,
  endpoints,
  json,
  KEY,
  LOCAL_BASE,
  leaks,
  localEndpoint,
  MESSAGES_BASE,
  MODEL,
  OTHER_KEY,
  type Rig,
  rig,
  rowOf,
  sent,
  signal,
  unreachable,
} from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

async function refusal(p: Promise<unknown>): Promise<LlmError> {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(error instanceof LlmError)) throw new Error(`expected an LlmError, got ${String(error)}`);
  return error;
}

const count = (rr: Rig) => rr.db.orm.select().from(schema.llmEndpoint).all().length;

describe('saving validates the endpoint (requirement 1)', () => {
  it('refuses the Responses wire, which has no adapter, and saves nothing', async () => {
    r = rig();
    const e = await refusal(r.service.create(localEndpoint({ wire: 'responses' }), signal()));
    expect(e.code).toBe('invalid');
    expect(e.fields).toEqual(['wire']);
    expect(e.message).toMatch(/no adapter/i);
    expect(count(r)).toBe(0);
    expect(sent(r)).toHaveLength(0);
  });

  it('refuses a Chat Completions endpoint on anthropic.com or under it, pointing to the Messages wire', async () => {
    r = rig();
    for (const baseUrl of [
      'https://api.anthropic.com/v1',
      'https://anthropic.com/v1',
      'https://x.anthropic.com./v1',
    ]) {
      const e = await refusal(r.service.create(localEndpoint({ baseUrl }), signal()));
      expect(e.fields).toEqual(['baseUrl']);
      expect(e.message).toMatch(/Messages wire/);
    }
    expect(count(r)).toBe(0);
    expect(sent(r)).toHaveLength(0);
  });

  it('refuses a base URL the probe would refuse, before anything is sent', async () => {
    r = rig();
    for (const baseUrl of [
      'http://user:pw@127.0.0.1:8080/v1',
      'http://127.0.0.1:8080/v1?x=1',
      'http://127.0.0.1:8080/a/../v1',
      'http://127.0.0.1:8080//v1',
      'http://127.0.0.1:8080/v 1',
      'ftp://127.0.0.1/v1',
      'not a url',
    ]) {
      const e = await refusal(r.service.create(localEndpoint({ baseUrl }), signal()));
      expect(e.fields).toEqual(['baseUrl']);
    }
    expect(sent(r)).toHaveLength(0);
  });

  it('bounds the model id, the name and the role to one line each', async () => {
    r = rig();
    const bad: [Record<string, unknown>, string][] = [
      [{ model: '' }, 'model'],
      [{ model: 'a\nb' }, 'model'],
      [{ model: 'm'.repeat(201) }, 'model'],
      [{ name: '' }, 'name'],
      [{ name: 'a\r\nb' }, 'name'],
      [{ name: 'n'.repeat(101) }, 'name'],
      [{ role: 'boss' }, 'role'],
      [{ extra: 1 }, ''],
    ];
    for (const [over, field] of bad) {
      const e = await refusal(r.service.create(localEndpoint(over), signal()));
      expect(e.code).toBe('invalid');
      if (field !== '') expect(e.fields).toContain(field);
    }
    expect(count(r)).toBe(0);
  });

  it('defaults the Messages base URL to the official one', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    expect(endpoint.baseUrl).toBe(MESSAGES_BASE);
    expect(sent(r).every((s) => s.url.startsWith(`${MESSAGES_BASE}/`))).toBe(true);
  });

  it('needs a key on the Messages wire and not on a local Chat Completions server', async () => {
    r = rig();
    const e = await refusal(r.service.create(claude({ key: undefined }), signal()));
    expect(e.fields).toEqual(['key']);
    r.route = endpoints({ keyless: true });
    const { endpoint, probe } = await r.service.create(localEndpoint({ key: undefined }), signal());
    expect(probe.ok).toBe(true);
    expect(endpoint.hasKey).toBe(false);
    expect(endpoint.keyState).toBe('none');
    expect(sent(r).every((s) => s.headers.authorization === undefined)).toBe(true);
  });
});

describe('the key (requirement 2)', () => {
  it('is at least 8 characters when given, on both wires and for the model list', async () => {
    r = rig();
    for (const short of ['none', 'test', 'the', 'k-7char']) {
      for (const body of [claude({ key: short }), localEndpoint({ key: short })]) {
        const e = await refusal(r.service.create(body, signal()));
        expect(e.message).toMatch(/leave the key empty for a server that needs none/);
        expect(e.fields).toEqual(['key']);
      }
      const m = await refusal(r.service.listModels({ key: short }, signal()));
      expect(m.message).toMatch(/leave the key empty/);
    }
    r.route = endpoints({ keyless: true });
    const { endpoint } = await r.service.create(localEndpoint({ key: undefined }), signal());
    const u = await refusal(r.service.update(endpoint.id, { key: 'none' }, signal()));
    expect(u.message).toMatch(/leave the key empty/);
    expect(sent(r).every((s) => s.headers.authorization === undefined)).toBe(true);
    expect(count(r)).toBe(1);
  });

  it('is stored only encrypted and the view says only that one is set', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    const row = rowOf(r.db, endpoint.id);
    expect(row?.authEnc).toBeInstanceOf(Buffer);
    expect(leaks(row?.authEnc?.toString('latin1') ?? '', KEY)).toBe(false);
    expect(endpoint.hasKey).toBe(true);
    expect(endpoint.keyState).toBe('set');
    const { keyState: _k, recordMeta: _m, ...shared } = endpoint;
    expect(LlmEndpoint.parse(shared)).toEqual(shared);
    expect(leaks(JSON.stringify(endpoint), KEY)).toBe(false);
  });

  it('is bound to its row: a ciphertext copied to another endpoint does not decrypt', async () => {
    r = rig();
    const a = (await r.service.create(claude(), signal())).endpoint;
    const b = (await r.service.create(claude({ name: 'Copy', role: 'chat' }), signal())).endpoint;
    const enc = rowOf(r.db, a.id)?.authEnc ?? null;
    r.db.orm
      .update(schema.llmEndpoint)
      .set({ authEnc: enc })
      .where(eq(schema.llmEndpoint.id, b.id))
      .run();
    expect(r.service.get(a.id).keyState).toBe('set');
    expect(r.service.get(b.id).keyState).toBe('unreadable');
    expect(r.service.forRole('chat')).toBeNull();
    expect(r.service.forRole('judge')).not.toBeNull();
  });

  it('is kept when an update omits it, and replaced only by an explicit field', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    await r.service.update(endpoint.id, { name: 'Renamed' }, signal());
    expect(r.service.get(endpoint.id).keyState).toBe('set');
    expect(r.service.forRole('planner')?.endpoint.key?.equals(new EndpointKey(KEY))).toBe(true);
    r.route = endpoints({ key: OTHER_KEY });
    const res = await r.service.update(endpoint.id, { key: OTHER_KEY }, signal());
    expect(res.probe?.ok).toBe(true);
    expect(sent(r).at(-1)?.headers.authorization).toBe(`Bearer ${OTHER_KEY}`);
  });

  it('is cleared when the base URL changes and the request does not supply one', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    r.route = endpoints({ keyless: true });
    const moved = await r.service.update(
      endpoint.id,
      { baseUrl: 'http://127.0.0.1:9090/v1' },
      signal(),
    );
    expect(moved.endpoint.keyState).toBe('none');
    expect(rowOf(r.db, endpoint.id)?.authEnc).toBeNull();
    // Nothing went to the new host with the old key.
    expect(
      sent(r)
        .filter((s) => s.url.includes(':9090'))
        .every((s) => s.headers.authorization === undefined),
    ).toBe(true);
    // With a key in the same request, the new key is stored and sent.
    r.route = endpoints();
    const again = await r.service.update(endpoint.id, { baseUrl: LOCAL_BASE, key: KEY }, signal());
    expect(again.endpoint.keyState).toBe('set');
  });

  it('cannot move to the Messages wire without a key in the same request', async () => {
    r = rig();
    const local = await r.service.create(localEndpoint({ role: 'chat' }), signal());
    const back = await refusal(
      r.service.update(
        local.endpoint.id,
        { wire: 'anthropic_messages', baseUrl: MESSAGES_BASE, model: MODEL },
        signal(),
      ),
    );
    expect(back.fields).toEqual(['key']);
    expect(rowOf(r.db, local.endpoint.id)?.wire).toBe('chat_completions');
  });

  it('moves with the wire change only when the same request supplies it', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    r.route = endpoints({ keyless: true });
    const moved = await r.service.update(
      endpoint.id,
      { wire: 'chat_completions', baseUrl: LOCAL_BASE, model: 'local-model' },
      signal(),
    );
    expect(moved.endpoint.keyState).toBe('none');
    expect(
      sent(r)
        .filter((s) => s.url.startsWith(LOCAL_BASE))
        .every((s) => s.headers.authorization === undefined),
    ).toBe(true);
  });

  it('leaves the endpoint unusable, not crashed, when the master key changed', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    const other = rig({ temp: r.temp, secretKey: Buffer.alloc(32, 9) });
    expect(other.service.get(endpoint.id).keyState).toBe('unreadable');
    expect(other.service.list()).toHaveLength(1);
    expect(other.service.forRole('judge')).toBeNull();
    const e = await refusal(other.service.probe(endpoint.id, signal()));
    expect(e.message).toMatch(/cannot be decrypted/);
    expect(leaks(other.logs.join('\n'), KEY)).toBe(false);
  });
});

describe('where the key may go (requirement 3)', () => {
  it('goes over plain http only to a local address or name', async () => {
    r = rig();
    const e = await refusal(
      r.service.create(localEndpoint({ baseUrl: 'http://llm.example.com/v1' }), signal()),
    );
    expect(e.fields).toEqual(['key']);
    expect(sent(r)).toHaveLength(0);
    r.route = endpoints({ keyless: true });
    const keyless = await r.service.create(
      localEndpoint({ baseUrl: 'http://llm.example.com/v1', key: undefined }),
      signal(),
    );
    expect(keyless.probe.ok).toBe(true);
    r.route = endpoints();
    for (const [i, baseUrl] of [
      'http://192.168.1.20:11434/v1',
      'http://nas:8080/v1',
      'http://box.lan/v1',
      'https://llm.example.com/v1',
    ].entries()) {
      const ok = await r.service.create(
        localEndpoint({ baseUrl, role: 'judge', name: `n${i}`, enable: false }),
        signal(),
      );
      expect(ok.endpoint.keyState).toBe('set');
    }
  });

  it('never follows a redirect to another origin', async () => {
    r = rig();
    r.route = (req) =>
      new URL(req.url).host === 'elsewhere.example'
        ? json({})
        : { status: 307, headers: { location: 'https://elsewhere.example/v1/chat/completions' } };
    const { probe } = await r.service.create(localEndpoint(), signal());
    expect(probe.ok).toBe(false);
    expect(sent(r).some((s) => s.url.includes('elsewhere.example'))).toBe(false);
  });

  it('reads public model lists without the key, and not at all when the prefill is off', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    expect(r.prefillFetch.seen.length).toBeGreaterThan(0);
    for (const s of r.prefillFetch.seen) {
      expect(leaks(JSON.stringify(s), KEY)).toBe(false);
      expect(s.headers['x-api-key'] ?? s.headers.authorization).toBeUndefined();
    }
    const off = rig({ env: { LLM_PREFILL: 'false' } });
    await off.service.create(claude(), signal());
    expect(off.prefillFetch.seen).toHaveLength(0);
    off.dispose();
  });
});

const CATALOGUE = readFileSync(
  new URL(
    '../../../../packages/llm/test/probe/fixtures/models-dev-claude-haiku-5-5.json',
    import.meta.url,
  ),
  'utf8',
);

describe('the probe on save (requirement 4)', () => {
  it('stores the capabilities, the prices as returned, when it ran, and returns sources and spend', async () => {
    r = rig();
    r.prefillRoute = () => ({
      headers: { 'content-type': 'application/json' },
      chunks: [CATALOGUE],
    });
    r.clock.t = Date.parse('2026-12-15T10:00:00.000Z');
    const { endpoint, probe } = await r.service.create(claude(), signal());
    if (!probe.ok) throw new Error(probe.reason);
    expect(endpoint.disabledAt).toBeNull();
    expect(endpoint.capabilitiesProbedAt).toBe('2026-12-15T10:00:00.000Z');
    expect(endpoint.capabilities.contextLength).toBe(1_000_000);
    expect(endpoint.capabilities.supportsTools).toBe('yes');
    expect(endpoint.prices).toEqual({
      currency: 'USD',
      standard: {
        inputNanosPerMTok: 100_000_000,
        outputNanosPerMTok: 500_000_000,
        cacheReadNanosPerMTok: 10_000_000,
        cacheWriteNanosPerMTok: 125_000_000,
      },
      longPrompt: {
        aboveInputTokens: 100_000,
        card: {
          inputNanosPerMTok: 500_000_000,
          outputNanosPerMTok: 2_500_000_000,
          cacheReadNanosPerMTok: 50_000_000,
          cacheWriteNanosPerMTok: 625_000_000,
        },
      },
    });
    const row = rowOf(r.db, endpoint.id);
    expect(row?.tier2ThresholdTokens).toBe(100_000);
    expect(row?.tier2OutputPriceNanosPerMtok).toBe(2_500_000_000);
    expect(probe.sources).toEqual({
      contextLength: 'endpoint',
      maxOutputTokens: 'endpoint',
      prices: 'models.dev',
    });
    expect(probe.prices).toEqual({ incomplete: false, note: null });
    expect(probe.spend.requests).toBeGreaterThan(0);
    expect(probe.spend.usage['gen_ai.usage.output_tokens']).toBeGreaterThan(0);
    expect(probe.applied).toBe(true);
  });

  it('marks prices from a prefill with a price note as incomplete', async () => {
    r = rig();
    const doc = JSON.parse(CATALOGUE);
    doc.anthropic.models[MODEL].cost.tiers = [
      { input: 1, output: 2, cache_read: 0.1, cache_write: 1, tier: { type: 'batch' } },
    ];
    r.prefillRoute = () => ({
      headers: { 'content-type': 'application/json' },
      chunks: [JSON.stringify(doc)],
    });
    const { endpoint, probe } = await r.service.create(claude(), signal());
    if (!probe.ok) throw new Error(probe.reason);
    expect(endpoint.prices?.standard.inputNanosPerMTok).toBe(100_000_000);
    expect(probe.prices.incomplete).toBe(true);
    expect(probe.prices.note).toMatch(/tier/);
  });

  it('saves an endpoint whose probe fails as a whole disabled, with the reason and scrubbed exchanges', async () => {
    r = rig();
    const { endpoint, probe } = await r.service.create(claude({ key: OTHER_KEY }), signal());
    expect(probe.ok).toBe(false);
    if (probe.ok) return;
    expect(probe.reason).toBe('unauthenticated');
    expect(endpoint.disabledAt).not.toBeNull();
    expect(endpoint.capabilitiesProbedAt).toBeNull();
    expect(endpoint.keyState).toBe('set');
    // The endpoint echoed the key it was sent: nothing of it is in what the service returns.
    expect(sent(r).length).toBeGreaterThan(0);
    expect(leaks(JSON.stringify({ endpoint, probe }), OTHER_KEY)).toBe(false);
    expect(probe.steps.length).toBeGreaterThan(0);
    // Fixed without re-entering everything: the key alone.
    const fixed = await r.service.update(endpoint.id, { key: KEY }, signal());
    expect(fixed.probe?.ok).toBe(true);
    expect(fixed.endpoint.capabilitiesProbedAt).not.toBeNull();
  });

  it('reports an unreachable endpoint and keeps a saved one off', async () => {
    r = rig();
    r.route = unreachable;
    const { endpoint, probe } = await r.service.create(localEndpoint(), signal());
    expect(probe.ok ? null : probe.reason).toBe('unreachable');
    expect(r.service.forRole('planner')).toBeNull();
    expect(endpoint.disabledAt).not.toBeNull();
  });

  it("stops with the request's signal and saves nothing then", async () => {
    r = rig();
    const ac = new AbortController();
    ac.abort();
    const e = await refusal(r.service.create(claude(), ac.signal));
    expect(e.message).toMatch(/cancel/);
    expect(count(r)).toBe(0);
  });
});
