import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import {
  allowedHosts,
  approvedStorefronts,
  buildSample,
  countriesOf,
  loadGoldInputs,
  queryOf,
  SAMPLE_FILE,
  type SampleFile,
  type SplitManifest,
  sampleMatches,
  selectProducts,
  sha256Hex,
  siteOf,
  storesFor,
} from './sample.ts';

it('selects the first 40 development ids by SHA-256 and leaves out wh-1000xm5', () => {
  const { split } = loadGoldInputs();
  const { dev, excluded, heldOut } = selectProducts(split);
  expect(dev).toHaveLength(40);
  expect(excluded).toEqual(['wh-1000xm5']);
  expect(heldOut).toHaveLength(20);
  const hashes = dev.map((id) => sha256Hex(id));
  expect([...hashes].sort()).toEqual(hashes);
  expect(dev.slice(0, 3)).toEqual(['mx-master-3s-de', 'sn850x-2tb', 'anker-737']);
  expect(sha256Hex('wh-1000xm5') > (hashes.at(-1) as string)).toBe(true);
});

it('stops when the hash order would leave out another product', () => {
  const ids = Array.from({ length: 41 }, (_, i) => `p${i}`);
  const split: SplitManifest = {
    assignments: ids.map((productId) => ({ productId, side: 'dev' })),
  };
  expect(() => selectProducts(split)).toThrow(/wh-1000xm5/);
  expect(() => selectProducts({ assignments: split.assignments.slice(1) })).toThrow(/41/);
});

it('takes the 20 approved storefronts as Canadian and the owner additions as US and DE', () => {
  const fronts = approvedStorefronts();
  expect(fronts).toHaveLength(24);
  const per = (c: string) => fronts.filter((f) => f.country === c).map((f) => f.host);
  expect(per('CA')).toHaveLength(20);
  expect(per('US')).toEqual(['www.bestbuy.com', 'www.homedepot.com']);
  expect(per('DE')).toEqual(['www.alternate.de', 'www.notebooksbilliger.de']);
  const prefix = (host: string) => fronts.find((f) => f.host === host)?.marketPrefix;
  expect(prefix('www.bestbuy.ca')).toBe('/en-ca');
  expect(prefix('www.anker.com')).toBe('/ca');
  expect(prefix('www.homedepot.ca')).toBe('');
  expect(prefix('ca.store.bambulab.com')).toBe('');
});

it('allows only the storefronts and their www twins', () => {
  const hosts = allowedHosts(approvedStorefronts());
  expect(hosts.has('www.bestbuy.ca')).toBe(true);
  expect(hosts.has('bestbuy.ca')).toBe(true);
  expect(hosts.has('ca.store.bambulab.com')).toBe(true);
  expect(hosts.has('store.bambulab.com')).toBe(false);
  expect(hosts.has('www.amazon.ca')).toBe(false);
  expect(hosts.has('rdap.org')).toBe(false);
  expect(hosts.size).toBe(47);
  expect(siteOf('WWW.BestBuy.ca')).toBe('bestbuy.ca');
});

it('orders a product market storefronts by hash and takes at most four', () => {
  const fronts = approvedStorefronts();
  const ca = storesFor('sn850x-2tb', 'CA', fronts);
  expect(ca).toHaveLength(4);
  expect(ca.every((f) => f.country === 'CA')).toBe(true);
  const keys = ca.map((f) => sha256Hex(`sn850x-2tb\n${f.host}`));
  expect([...keys].sort()).toEqual(keys);
  const all = fronts
    .filter((f) => f.country === 'CA')
    .map((f) => sha256Hex(`sn850x-2tb\n${f.host}`))
    .sort();
  expect(keys).toEqual(all.slice(0, 4));
  expect(
    storesFor('x', 'US', fronts)
      .map((f) => f.host)
      .sort(),
  ).toEqual(['www.bestbuy.com', 'www.homedepot.com']);
  expect(storesFor('x', 'DE', fronts)).toHaveLength(2);
  expect(storesFor('x', 'GB', fronts)).toEqual([]);
});

it('forms the query from brand and model only', () => {
  expect(
    queryOf({ brand: 'Logitech', model: 'MX Master 3S', mustHave: { colour: 'Graphite' } }),
  ).toBe('Logitech MX Master 3S');
  expect(queryOf({ brand: 'Anker', model: 'Anker 737  Power Bank' })).toBe('Anker 737 Power Bank');
  expect(queryOf({ brand: null, model: 'K1C' })).toBe('K1C');
  expect(queryOf({ brand: 'Brita', model: null })).toBe('Brita');
  expect(queryOf({ brand: 'Western Digital', model: 'WD_BLACK SN850X', mpn: 'WDS200T2X0E' })).toBe(
    'Western Digital WD_BLACK SN850X',
  );
});

it('holds the committed sample to the rule', () => {
  const { split, products } = loadGoldInputs();
  const expected = buildSample(split, countriesOf(products));
  const text = readFileSync(SAMPLE_FILE, 'utf8');
  expect(sampleMatches(text, expected)).toBe(true);
  const sample = JSON.parse(text) as SampleFile;
  expect(sample.storefrontsPerCountry).toEqual({ CA: 20, US: 2, DE: 2 });
  expect(sample.products.filter((p) => p.side === 'dev')).toHaveLength(40);
  expect(sample.products.filter((p) => p.side === 'held_out')).toHaveLength(20);
  expect(sample.products.every((p) => p.stores.length >= 1 && p.stores.length <= 4)).toBe(true);
  expect(sampleMatches(text.replace('www.alternate.de', 'www.example.de'), expected)).toBe(false);
});

it('refuses a product outside CA, US and DE', () => {
  const { split, products } = loadGoldInputs();
  const countries = countriesOf(products);
  countries.set('anker-737', 'GB');
  expect(() => buildSample(split, countries)).toThrow(/anker-737 has country GB/);
});
