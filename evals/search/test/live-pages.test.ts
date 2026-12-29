// One search as the runner makes it (`openLive`), with every host scripted, no model and no web
// search: each price it stored is tied to the answers it was read from.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { HttpNetwork } from '../../../packages/fetch/src/index.ts';
import { product, searchReply } from '../../../packages/sources/test/catalog/fixtures.ts';
import { openLive, type Searched } from '../lib/live.ts';
import { loadSearchSet } from '../lib/set.ts';
import {
  CATALOG_MARK,
  html,
  json,
  LINKS,
  pageOf,
  type Reply,
  SESSION,
  SHOPS,
  SSD,
  shops,
} from './shops.ts';

const replay = vi.hoisted(() => ({ breaks: false }));
vi.mock('../lib/pages.ts', async (original) => {
  const real = await original<typeof import('../lib/pages.ts')>();
  const keepPages: typeof real.keepPages = (...asked) => {
    if (replay.breaks) throw new Error('the replay broke');
    return real.keepPages(...asked);
  };
  return { ...real, keepPages };
});

const query = loadSearchSet().queries.find((q) => q.market.country === 'CA');
if (query === undefined) throw new Error('no query');

async function search(network: HttpNetwork): Promise<Searched> {
  const dir = mkdtempSync(join(tmpdir(), 'search-live-test-'));
  const live = await openLive({
    runId: 'r1',
    model: null,
    keyText: null,
    guardKey: null,
    searxngUrl: null,
    keepQueryCache: false,
    cancelAfterMs: null,
    allowUnknownCost: false,
    politenessFile: join(dir, 'politeness.json'),
    say: () => {},
    network,
  });
  try {
    return await live.search({ key: `${query?.id}#1`, query, trial: 1 } as Parameters<
      typeof live.search
    >[0]);
  } finally {
    live.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const leads = (...urls: string[]) =>
  searchReply(
    urls.map((url, i) =>
      product(`c${i}`, `Example ${i}`, [
        { url, amount: 100, seller: { name: `Shop ${i}`, domain: new URL(url).hostname } },
      ]),
    ),
  );
/** Each read by its address: whether it was given again, and the addresses it came from. */
const linksOf = ({ pages }: Searched) =>
  Object.fromEntries(
    (pages?.reads ?? []).map((r) => [
      r.url,
      [r.reproduced, ...r.from.map((i) => pages?.answers[i]?.url)],
    ]),
  );

describe('a recorded search', () => {
  it('ties each price to its answers: a platform endpoint, a page, a page behind a redirect', async () => {
    const got = await search(shops());
    expect(got.entry.kind).toBe('search');
    expect(linksOf(got)).toEqual({
      [LINKS.shopify]: [true, 'https://ssd-shop.example/products/example-nvme-ssd.js'],
      [LINKS.page]: [true, LINKS.page],
      [LINKS.moved]: [true, LINKS.moved],
    });
    const { pages, entry } = got;
    if (entry.kind !== 'search' || pages === null) throw new Error('not kept');
    expect(pages.key).toBe(entry.key);
    expect(pages.reads.map((r) => r.observationId).sort()).toEqual(
      entry.listings.map((l) => l.observationId).sort(),
    );
    expect(pages.answers).toHaveLength(3);
    const shopify = pages.reads.find((r) => r.url === LINKS.shopify);
    expect(shopify).toMatchObject({ variant: '2TB / No' });
    expect(shopify?.identifiers?.externalId).toBe('44000000000002');
    // Each at its own place: with another figure there the readers price otherwise.
    const at = pages.reads.map(({ place, url }) => {
      const text = place === null ? '' : pages.answers[place.answer]?.text;
      return [url, text?.slice(place?.from, place?.to)];
    });
    expect(Object.fromEntries(at)).toEqual({
      ...{ [LINKS.shopify]: '15999', [LINKS.page]: '149.50', [LINKS.moved]: '151.25' },
    });
    const text = JSON.stringify(pages);
    expect(text).not.toContain(CATALOG_MARK);
    expect(text).not.toContain(SESSION);
  }, 120_000);

  it('ties two listings of one shop each to its own answer, and a price to every answer it needed', async () => {
    // No currency cookie on the first endpoint: the reader asks the shop's other view for it.
    const quiet = 'https://quiet-shop.example/products/example-nvme-ssd';
    const product = JSON.parse(SSD);
    const variants = product.variants.map((v: { id: number; price: number }) => ({
      ...{ id: v.id, price: (v.price / 100).toFixed(2), price_currency: 'CAD' },
    }));
    const asked = `${quiet}?variant=44000000000002`;
    const two = ['https://two.example/item/a', 'https://two.example/item/b'] as const;
    const routes: Readonly<Record<string, Reply>> = {
      ...SHOPS,
      [`${quiet}.js`]: json(SSD),
      [`${quiet}.json`]: json(JSON.stringify({ product: { ...product, variants } })),
      [two[0]]: html(pageOf('10.00')),
      [two[1]]: html(pageOf('20.00')),
    };
    const got = await search(shops(routes, leads(asked, ...two)));
    const links = linksOf(got);
    expect(links[two[0]]).toEqual([true, two[0]]);
    expect(links[two[1]]).toEqual([true, two[1]]);
    expect(links[asked]).toEqual([true, `${quiet}.js`, `${quiet}.json`]);
  }, 120_000);

  it('is whole when its answers cannot be read again', async () => {
    replay.breaks = true;
    try {
      const { entry, pages } = await search(shops());
      expect(pages).toBeNull();
      if (entry.kind !== 'search') throw new Error('not recorded');
      expect([entry.status, entry.listings.length]).toEqual(['completed', 3]);
    } finally {
      replay.breaks = false;
    }
  }, 120_000);
});
