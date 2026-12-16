// P2-6b, what the stream gained in the pipeline: a store read the cut left unfinished is patched
// to `cut` before the end (S§5.6); the clarifying chip (S§5.4) is a `clarify` block before the
// coverage block and is kept in the stored result; a refined search runs a ready intent with no
// interpret step.
import type { SearchIntent, StreamBlock } from '@agentic-dasher/shared';
import { foldStream } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { clarifyRecord } from '../../../src/search/pipeline.ts';
import type { SearchLogRecord, StoredResult } from '../../../src/search/types.ts';
import { hits, SEC, World } from '../harness.ts';

const ENGINE = 'searxng:duckduckgo';
const page = (host: string) => `https://${host}.example.ca/products/widget-pro`;

function blocks(w: World, id: number): StreamBlock[] {
  const folded = foldStream(w.events(id));
  if (!folded.ok) throw new Error(folded.error);
  return folded.blocks;
}
function stateOf(w: World, id: number, host: string): string | undefined {
  const b = blocks(w, id).find((x) => x.type === 'store_read' && x.host === `${host}.example.ca`);
  return b?.type === 'store_read' ? b.state : undefined;
}

describe('a store read the cut left unfinished (S§5.6)', () => {
  let w: World;
  afterEach(() => w.dispose());

  it('is patched from reading to cut before the end at the deadline; a finished read keeps its state', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', {
      outcome: { hits: hits(ENGINE, page('a'), page('b'), page('c')) },
    });
    w.reads.set(page('a'), [{ delayMs: SEC, read: { title: 'Widget Pro', sticker: 4_999 } }]);
    w.reads.set(page('b'), [{ hang: true, fail: 'no_price' }]);
    w.reads.set(page('c'), [{ delayMs: 2 * SEC, fail: 'wall' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const id = started.searchRunId;
    expect(stateOf(w, id, 'a')).toBe('priced');
    expect(stateOf(w, id, 'b')).toBe('cut');
    expect(stateOf(w, id, 'c')).toBe('walled');
    const events = w.events(id);
    const cutAt = events.findIndex(
      (e) => e.event === 'patch' && e.ops.some((op) => op.path === '/state' && op.value === 'cut'),
    );
    expect(cutAt).toBeGreaterThan(0);
    expect(cutAt).toBeLessThan(events.length - 1);
    expect(events.at(-1)?.event).toBe('end');
  });

  it('is patched to cut at a cancel too', async () => {
    w = new World();
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, page('a')) } });
    w.reads.set(page('a'), [{ hang: true, fail: 'no_price' }]);
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro' });
    if (!started.ok) throw new Error('not started');
    await w.advance(3 * SEC);
    expect(stateOf(w, started.searchRunId, 'a')).toBe('reading');
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    expect(w.run(started.searchRunId)?.status).toBe('cancelled');
    expect(stateOf(w, started.searchRunId, 'a')).toBe('cut');
  });
});

describe('the clarifying chip (S§5.4 "Clarify in code")', () => {
  let w: World;
  afterEach(() => w.dispose());

  function storageRun(cheap: number, dear: number) {
    const hosts = ['a', 'b', 'c', 'd'];
    w.webAnswers.set('Widget Pro', { outcome: { hits: hits(ENGINE, ...hosts.map(page)) } });
    for (const [i, h] of hosts.entries()) {
      const storage = i < 2 ? '128 GB' : '256 GB';
      const sticker = (i < 2 ? cheap : dear) + i;
      w.reads.set(page(h), [
        { read: { title: 'Widget Pro', sticker, variant: { Storage: storage } } },
      ]);
    }
    const svc = w.build();
    const started = svc.start({ input: 'Widget Pro' });
    if (!started.ok) throw new Error('not started');
    return started.searchRunId;
  }

  it('emits one clarify block before the coverage block, and keeps the decision in the result', async () => {
    w = new World();
    const id = storageRun(79_900, 99_900);
    await w.finish(id);
    const all = blocks(w, id);
    const at = all.findIndex((b) => b.type === 'clarify');
    expect(all.filter((b) => b.type === 'clarify')).toHaveLength(1);
    expect(at).toBeLessThan(all.findIndex((b) => b.type === 'coverage'));
    const block = all[at];
    expect(block).toEqual({
      type: 'clarify',
      attribute: 'Storage',
      attributeKey: 'storage',
      options: [
        { value: '128 GB', offers: 2, stores: 2, median: { amountMinor: 79_901, currency: 'CAD' } },
        { value: '256 GB', offers: 2, stores: 2, median: { amountMinor: 99_903, currency: 'CAD' } },
      ],
      spreadBp: expect.any(Number),
      default: 'show_all_grouped',
    });
    const stored = w.run(id)?.result as StoredResult;
    expect(stored.kind).toBe('ranked');
    if (stored.kind !== 'ranked' || block?.type !== 'clarify') return;
    const { type: _, ...chip } = block;
    expect(stored.clarify).toEqual({ ask: true, ...chip });
  });

  it('emits no block when the chip does not ask, and keeps why', async () => {
    w = new World();
    const id = storageRun(79_900, 81_900);
    await w.finish(id);
    expect(blocks(w, id).some((b) => b.type === 'clarify')).toBe(false);
    const stored = w.run(id)?.result as StoredResult;
    expect(stored).toMatchObject({
      kind: 'ranked',
      clarify: { ask: false, reason: 'spread_under_threshold' },
    });
  });

  it('turns a refusal into no block and a coded log record, without its detail', () => {
    const logs: SearchLogRecord[] = [];
    const record = clarifyRecord(
      { ask: false, reason: 'invalid_intent', detail: 'the currency is not one' },
      new Map(),
      (r) => logs.push(r),
      7,
    );
    expect(record).toEqual({ ask: false, reason: 'invalid_intent' });
    expect(logs).toEqual([
      { level: 'warn', event: 'clarify_refused', searchRunId: 7, code: 'invalid_intent' },
    ]);
  });
});

describe('a refined search: a ready intent (S§5.4)', () => {
  let w: World;
  afterEach(() => w.dispose());

  const intent: SearchIntent = {
    kind: 'exact',
    name: 'Widget Pro',
    brand: null,
    model: null,
    mustHave: [{ attribute: 'storage', value: '256 GB' }],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
    gtin: null,
    mpn: null,
    currency: 'CAD',
    location: { country: 'CA', postalCode: null },
    budget: null,
  };

  it('runs it with no interpret step, even with a model configured, and links the run it refines', async () => {
    w = new World();
    let interpreted = 0;
    const svc = w.build({
      models: {
        interpret: async () => {
          interpreted += 1;
          throw new Error('not to be called');
        },
      },
    });
    const started = svc.start({ input: 'Widget Pro', intent, refines: 41 });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    expect(interpreted).toBe(0);
    const plan = blocks(w, started.searchRunId).find((b) => b.type === 'plan');
    expect(plan).toEqual({ type: 'plan', mode: 'fast', intent, queries: [] });
    expect(w.intent(started.searchRunId)).toEqual(intent);
    expect(w.run(started.searchRunId)?.budget).toMatchObject({ refines: 41 });
    expect(w.webCalls.map((c) => c.query)).toContain('Widget Pro');
  });

  it('refuses a ready intent made under another market, and an intent that does not validate', () => {
    w = new World();
    const svc = w.build();
    const usd = {
      ...intent,
      currency: 'USD' as const,
      location: { country: 'US', postalCode: null },
    };
    expect(svc.start({ input: 'Widget Pro', intent: usd })).toMatchObject({
      ok: false,
      code: 'market_changed',
    });
    const bad = { ...intent, mustHave: [{ attribute: 'Storage', value: '256 GB' }] };
    expect(svc.start({ input: 'Widget Pro', intent: bad })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
  });
});
