// P2-F7: two shops at one price take their places by host, then by link, whichever was read first
// (S§5.5 "Price ties"): the pipeline gives the ranking each listing's link.
import { afterEach, describe, expect, it } from 'vitest';
import { hits, SEC, World } from './harness.ts';

const ENGINE = 'searxng:duckduckgo';
const read = { title: 'Acme ZX100', sticker: 25_900 };

describe('two offers at one price', () => {
  let w: World;
  afterEach(() => w.dispose());

  async function headlineUrl(first: string, second: string): Promise<string | undefined> {
    w = new World();
    w.webAnswers.set('Acme ZX100', { outcome: { hits: hits(ENGINE, first, second) } });
    w.reads.set(first, [{ read }]);
    w.reads.set(second, [{ delayMs: 5 * SEC, read }]);
    const started = w.build().start({ input: 'Acme ZX100', origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const result = w.run(started.searchRunId)?.result as {
      result: { headline: { listingId: number } | null; groups: { exact: unknown[] } };
    };
    expect(result.result.groups.exact).toHaveLength(2);
    const ids = new Map(
      w
        .events(started.searchRunId)
        .flatMap((e) => (e.event === 'block' && e.block.type === 'candidate' ? [e.block] : []))
        .map((b) => [b.listingId, b.url]),
    );
    return ids.get(result.result.headline?.listingId ?? 0);
  }

  it.each([
    ['of two hosts', 'https://a-shop.example/products/x', 'https://b-shop.example/products/x'],
    ['of one host', 'https://shop.example/products/x-1', 'https://shop.example/products/x-2'],
  ])('%s, give one headline whichever is read first', async (_, a, b) => {
    expect(await headlineUrl(a, b)).toBe(a);
    w.dispose();
    expect(await headlineUrl(b, a)).toBe(a);
  });
});
