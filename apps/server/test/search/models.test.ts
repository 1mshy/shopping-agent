// The three model injection points (absent in this unit; P2-6c fills them): what code accepts
// from each. The judge decides only what tiers 1-2 left `unknown` or call `exact` by the title rules
// alone; a summary is shown only when every value in it is one the result holds (S§2.1); no step is called after a cancel.
import { foldStream, type SummarySegment } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { Judge, Summarise } from '../../src/search/types.ts';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const A = 'https://a.example.ca/products/acme-zx100';
const B = 'https://b.example.ca/products/acme-zx100-case';
const IDS = { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null };

describe('the model steps, when injected', () => {
  let w: World;
  afterEach(() => w.dispose());

  function setUp() {
    w = new World();
    w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, A, B) } });
    w.reads.set(A, [{ read: { title: 'Acme ZX100', sticker: 5_000 } }]);
    // The page states the asked MPN, and its title names a part: tiers 1-2 leave it unknown.
    w.reads.set(B, [{ read: { title: 'Case for Acme ZX100', identifiers: IDS, sticker: 900 } }]);
  }

  async function run(models: Parameters<World['build']>[0]) {
    const svc = w.build(models);
    const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const folded = foldStream(w.events(started.searchRunId));
    if (!folded.ok) throw new Error(folded.error);
    return { id: started.searchRunId, blocks: folded.blocks };
  }

  it.each([
    ['exact by the title rules alone', undefined, 2, ['model', 'model']],
    ['exact by the MPN it states', IDS, 1, ['identifier', 'model']],
  ])('the judge decides the listing left unknown; beside it one %s', async (_, ids, n, by) => {
    setUp();
    w.reads.set(A, [
      { read: { title: 'Acme ZX100', sticker: 5_000, ...(ids && { identifiers: ids }) } },
    ]);
    const asked: number[][] = [];
    const judge: Judge = async (request) => {
      asked.push(request.listings.map((l) => l.listingId));
      return request.listings.map((l) => ({ listingId: l.listingId, relation: 'other_model' }));
    };
    const { id, blocks } = await run({ models: { judge } });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(n);
    const verdicts = blocks.filter((b) => b.type === 'verdict');
    expect(verdicts.map((v) => v.decidedBy).sort()).toEqual(by);
    expect(w.run(id)?.result).toMatchObject({ kind: 'ranked', rulesOnly: false });
  });

  it('shows a summary whose values the result holds, and drops one with any other value', async () => {
    setUp();
    let fabricated = false;
    const summarise: Summarise = async ({ result }) => {
      const row = result.groups.exact[0];
      if (row === undefined || row.price === null) return [];
      const price: SummarySegment = fabricated
        ? {
            kind: 'money',
            observationId: row.observationId,
            amount: { amountMinor: 1, currency: 'CAD' },
          }
        : { kind: 'money', observationId: row.observationId, amount: row.price };
      return [{ kind: 'text', text: 'Lowest verified:' }, price, { kind: 'store', host: row.host }];
    };
    const shown = await run({ models: { summarise } });
    expect(shown.blocks.filter((b) => b.type === 'summary')).toHaveLength(1);
    w.dispose();
    setUp();
    fabricated = true;
    const dropped = await run({ models: { summarise } });
    expect(dropped.blocks.filter((b) => b.type === 'summary')).toHaveLength(0);
  });

  it('calls no model step after a cancel', async () => {
    setUp();
    w.reads.set(A, [{ delayMs: 5 * SEC, read: { title: 'Acme ZX100', sticker: 5_000 } }]);
    w.reads.set(B, [{ delayMs: 5 * SEC, read: { title: 'Acme ZX100', sticker: 4_000 } }]);
    let calls = 0;
    const judge: Judge = async () => {
      calls += 1;
      return [];
    };
    const summarise: Summarise = async () => {
      calls += 1;
      return [];
    };
    const svc = w.build({ models: { judge, summarise } });
    const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.advance(SEC);
    svc.cancel(started.searchRunId);
    await w.finish(started.searchRunId);
    expect(calls).toBe(0);
    expect(w.run(started.searchRunId)?.status).toBe('cancelled');
  });
});

describe('a summary figure can come from code only (S§2.1, fix round 1)', () => {
  it('drops a summary whose text segment holds a digit, in any script', async () => {
    for (const text of ['Lowest of 3 shops:', 'Lowest of ٣ shops:', 'Lowest at 49.99']) {
      const w = new World();
      try {
        w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, A) } });
        w.reads.set(A, [{ read: { title: 'Acme ZX100', sticker: 5_000 } }]);
        const summarise: Summarise = async ({ result }) => {
          const row = result.groups.exact[0];
          if (row === undefined) return [];
          return [
            { kind: 'text', text },
            { kind: 'store', host: row.host },
          ];
        };
        const svc = w.build({ models: { summarise } });
        const started = svc.start({ input: 'Acme ZX100', origin: 'user' });
        if (!started.ok) throw new Error('not started');
        await w.finish(started.searchRunId);
        const folded = foldStream(w.events(started.searchRunId));
        if (!folded.ok) throw new Error(folded.error);
        expect(
          folded.blocks.filter((b) => b.type === 'summary'),
          text,
        ).toEqual([]);
      } finally {
        w.dispose();
      }
    }
  });
});
