// The capability record and prices edited by hand (requirement 5), roles (6) and deletion (11).
import { schema } from '@agentic-dasher/db';
import { type EndpointPrices, UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { LlmError } from '../../src/llm/index.ts';
import { claude, localEndpoint, type Rig, rig, rowOf, sent, signal } from './harness.ts';

let r: Rig;
afterEach(() => r?.dispose());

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

const PRICES: EndpointPrices = {
  currency: 'EUR',
  standard: {
    inputNanosPerMTok: 0,
    outputNanosPerMTok: 2_000_000_000,
    cacheReadNanosPerMTok: null,
    cacheWriteNanosPerMTok: null,
  },
  longPrompt: null,
};

describe('the record edited by hand (requirement 5)', () => {
  it('validates with the shared schemas, stores, and shows the edit', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const bad = [
      { capabilities: { ...endpoint.capabilities, supportsTools: 'maybe' } },
      { capabilities: { ...endpoint.capabilities, extra: 1 } },
      { prices: { ...PRICES, standard: { ...PRICES.standard, inputNanosPerMTok: 0.5 } } },
      { prices: { ...PRICES, currency: 'usd' } },
      {},
    ];
    for (const body of bad) {
      const e = await refusal(() => r.service.editRecord(endpoint.id, body));
      expect(e.code).toBe('invalid');
    }
    r.clock.advance(1000);
    const caps = {
      ...endpoint.capabilities,
      supportsForcedToolChoice: 'no' as const,
      contextLength: 32768,
    };
    const edited = r.service.editRecord(endpoint.id, { capabilities: caps, prices: PRICES });
    expect(edited.capabilities).toEqual(caps);
    // A zero the person set is kept as zero; an unknown price stays null.
    expect(edited.prices).toEqual(PRICES);
    expect(rowOf(r.db, endpoint.id)?.inputPriceNanosPerMtok).toBe(0);
    expect(rowOf(r.db, endpoint.id)?.cacheReadPriceNanosPerMtok).toBeNull();
    expect(edited.updatedAt > endpoint.updatedAt).toBe(true);
    expect(r.service.editRecord(endpoint.id, { prices: null }).prices).toBeNull();
  });

  it('is never overwritten by a later probe: the probe returns the difference to apply', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const caps = { ...endpoint.capabilities, supportsTools: 'no' as const, contextLength: 999 };
    r.service.editRecord(endpoint.id, { capabilities: caps, prices: PRICES });
    const again = await r.service.probe(endpoint.id, signal());
    if (!again.probe.ok) throw new Error(again.probe.reason);
    expect(again.probe.applied).toBe(false);
    expect(again.endpoint.capabilities).toEqual(caps);
    expect(again.endpoint.prices).toEqual(PRICES);
    const fields = (again.probe.difference ?? []).map((d) => d.field).sort();
    expect(fields).toEqual(['capabilities.contextLength', 'capabilities.supportsTools', 'prices']);
    const tools = again.probe.difference?.find((d) => d.field === 'capabilities.supportsTools');
    expect(tools).toEqual({ field: 'capabilities.supportsTools', stored: 'no', probed: 'yes' });
  });

  it('is filled by a probe when the endpoint holds none', async () => {
    r = rig();
    r.route = () => ({ reject: new TypeError('fetch failed') });
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    expect(endpoint.capabilities).toEqual(UNKNOWN_CAPABILITIES);
    r.route = (await import('./harness.ts')).endpoints();
    const again = await r.service.probe(endpoint.id, signal());
    expect(again.probe.ok && again.probe.applied).toBe(true);
    expect(again.endpoint.capabilities.supportsTools).toBe('yes');
    expect(again.endpoint.capabilitiesProbedAt).not.toBeNull();
  });
});

describe('roles (requirement 6)', () => {
  it('serves each role from at most one enabled endpoint and refuses a second without a swap', async () => {
    r = rig();
    await r.service.create(claude(), signal());
    const before = sent(r).length;
    const e = await refusal(r.service.create(claude({ name: 'Second' }), signal()));
    expect(e.code).toBe('conflict');
    expect(e.fields).toEqual(['role']);
    // Refused before any probe was sent, and nothing saved.
    expect(sent(r).length).toBe(before);
    expect(r.service.list()).toHaveLength(1);
  });

  it('swaps in one transaction when asked', async () => {
    r = rig();
    const first = (await r.service.create(claude(), signal())).endpoint;
    const second = (await r.service.create(claude({ name: 'Second', replace: true }), signal()))
      .endpoint;
    expect(second.disabledAt).toBeNull();
    expect(r.service.get(first.id).disabledAt).not.toBeNull();
    expect(r.service.forRole('judge')?.endpointId).toBe(second.id);
    // Enabling the first again needs the swap too.
    const e = await refusal(() => r.service.enable(first.id, {}));
    expect(e.code).toBe('conflict');
    r.service.enable(first.id, { replace: true });
    expect(r.service.forRole('judge')?.endpointId).toBe(first.id);
    expect(r.service.get(second.id).disabledAt).not.toBeNull();
  });

  it("maps the table's own one-per-role rule to a refusal when a writer races the save", async () => {
    r = rig();
    const route = r.route;
    let raced = false;
    r.route = (req) => {
      if (!raced) {
        raced = true;
        const t = new Date(r.clock.now()).toISOString();
        r.db.orm.run(
          sql`insert into llm_endpoint (base_url, model_id, role, wire, name, created_at, updated_at, consecutive_failures) values ('http://127.0.0.1:1/v1', 'x', 'planner', 'chat_completions', 'racer', ${t}, ${t}, 0)`,
        );
      }
      return route(req);
    };
    const e = await refusal(r.service.create(localEndpoint(), signal()));
    expect(e.code).toBe('conflict');
    expect(r.service.list().map((x) => x.name)).toEqual(['racer']);
  });

  it('keeps a disabled endpoint, frees its role, and enables only what passed a probe', async () => {
    r = rig();
    const { endpoint } = await r.service.create(localEndpoint(), signal());
    const off = r.service.disable(endpoint.id);
    expect(off.disabledAt).not.toBeNull();
    expect(r.service.forRole('planner')).toBeNull();
    expect(r.service.list()).toHaveLength(1);
    expect(r.service.enable(endpoint.id, {}).disabledAt).toBeNull();
    r.route = () => ({ reject: new TypeError('fetch failed') });
    const never = (await r.service.create(localEndpoint({ role: 'chat' }), signal())).endpoint;
    const e = await refusal(() => r.service.enable(never.id, {}));
    expect(e.message).toMatch(/probe/);
  });

  it('refuses a role change into a taken role unless swapped', async () => {
    r = rig();
    const a = (await r.service.create(localEndpoint(), signal())).endpoint;
    const b = (await r.service.create(claude(), signal())).endpoint;
    const e = await refusal(r.service.update(b.id, { role: 'planner' }, signal()));
    expect(e.code).toBe('conflict');
    await r.service.update(b.id, { role: 'planner', replace: true }, signal());
    expect(r.service.forRole('planner')?.endpointId).toBe(b.id);
    expect(r.service.get(a.id).disabledAt).not.toBeNull();
  });
});

describe('deletion (requirement 11)', () => {
  it('removes the row and its ciphertext, and leaves run records alone', async () => {
    r = rig();
    const { endpoint } = await r.service.create(claude(), signal());
    const t = new Date(r.clock.now()).toISOString();
    // A run whose model call this endpoint served, as the recorder writes it: by role and model.
    r.db.orm.run(
      sql`insert into run (id, profile_id, type, status, started_at, ended_at, max_turns, deadline_ms, max_input_tokens, max_spend_nanos, spend_currency, budget_hits_json, turns, cost_source)
          values (1, 1, 'fast_search', 'completed', ${t}, ${t}, 1, 20000, 1000, 1000, 'USD', '[]', 1, 'none')`,
    );
    r.db.orm.run(
      sql`insert into run_step (run_id, profile_id, step_index, operation_name, started_at, ended_at, role, prompt_version, provider_name, request_model, finish_reasons_json, cost_source)
          values (1, 1, 0, 'chat', ${t}, ${t}, 'judge', 'judge@1', 'anthropic', ${endpoint.model}, '["end_turn"]', 'none')`,
    );
    const runsBefore = r.db.orm.all(
      sql`select * from run join run_step on run_step.run_id = run.id`,
    );
    r.service.remove(endpoint.id);
    expect(rowOf(r.db, endpoint.id)).toBeUndefined();
    expect(r.db.orm.select().from(schema.llmEndpoint).all()).toHaveLength(0);
    expect(runsBefore).toHaveLength(1);
    expect(r.db.orm.all(sql`select * from run join run_step on run_step.run_id = run.id`)).toEqual(
      runsBefore,
    );
    // No table refers to an endpoint row, so no run record can lose one.
    const tables = r.db.orm.all<{ name: string }>(
      sql`select name from sqlite_master where type = 'table'`,
    );
    for (const { name } of tables) {
      const keys = r.db.orm.all<{ table: string }>(
        sql.raw(`pragma foreign_key_list(${JSON.stringify(name)})`),
      );
      expect(keys.map((k) => k.table)).not.toContain('llm_endpoint');
    }
    expect(r.service.forRole('judge')).toBeNull();
    const e = await refusal(() => r.service.remove(endpoint.id));
    expect(e.code).toBe('not_found');
  });
});
