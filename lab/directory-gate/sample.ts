// The directory gate's frozen inputs (docs/orchestration.md, "Directory gate preregistration";
// docs/plan.md, Phase 1 exit criteria): which development products are measured, which approved
// storefronts each product is searched on, and the name a person would type for it. Pure: the
// functions here read nothing and contact nothing. `node lab/directory-gate/sample.ts --write`
// writes `sample.json` beside this file; `--check` exits 1 when that file differs from what the
// rule gives today.
//
// Development products (preregistered, binding): the 41 development ids of the v1 split manifest
// (`evals/gold/sets/matcher-v1/split.json`), sorted by the hexadecimal SHA-256 of each UTF-8 id,
// ascending; the first 40 are measured. The one left out must be `wh-1000xm5`; anything else stops
// the build of the sample. The 20 held-out ids are all measured, in the same hash order.
//
// Store sample rule (one rule for every product, no product chosen by hand):
// 1. A storefront's market is the market it was approved for. The 20 storefronts of the approved
//    48-hour sample (docs/orchestration.md, "Approved 48-hour sample") were approved and read as
//    Canadian storefronts (CA, CAD) in the live check: each is the storefront of its approved
//    listing URL, that is its host and that URL's market prefix (apps/server's `marketPrefixOf`,
//    the store row a pasted link of it creates). The owner's four additions are national sites:
//    www.bestbuy.com and www.homedepot.com sell in the United States (US, USD); www.alternate.de
//    and www.notebooksbilliger.de sell in Germany (DE, EUR). Their storefront is the site root.
// 2. A storefront is market-appropriate for a product exactly when its market's country is the
//    product's `country`. Other storefronts a host may run for another market (for example
//    leevalley.com/en-us) were not approved and are not used: that would be a substitution.
// 3. Per product, the market-appropriate storefronts are ordered by the hexadecimal SHA-256 of the
//    UTF-8 string `<product id>\n<storefront host>`, ascending, and the first four are taken
//    (preregistered cap: at most four stores per product). The order spreads the 20 Canadian
//    storefronts over the Canadian products without looking at what any store sells.
// Approved storefronts per country: CA 20 (4 per product), US 2 (both, for every US product), DE 2
// (both, for every DE product). Nothing is padded with another host.
//
// The query (what a name watch is created with): the product's brand and model as a person would
// type them, `<brand> <model>`, or the model alone when it already starts with the brand. No
// must-have value (capacity, colour, edition), MPN or GTIN is added: the server's name lookup
// sends the watch's own input and nothing else (apps/server/src/watches/service.ts `lookupQuery`).
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { marketPrefixOf } from '../../apps/server/src/directory/storefront.ts';

export type Country = 'CA' | 'US' | 'DE';
export type Side = 'dev' | 'held_out';

export interface GateMarket {
  readonly country: Country;
  readonly currency: 'CAD' | 'USD' | 'EUR';
  /** BCP 47, the market setting's language (S§2.3). */
  readonly language: string;
}

export const MARKETS: Readonly<Record<Country, GateMarket>> = {
  CA: { country: 'CA', currency: 'CAD', language: 'en-CA' },
  US: { country: 'US', currency: 'USD', language: 'en-US' },
  DE: { country: 'DE', currency: 'EUR', language: 'de-DE' },
};

export interface Storefront {
  /** The storefront's host, as its store row holds it. */
  readonly host: string;
  /** Its market prefix ('' for none), as its store row holds it. */
  readonly marketPrefix: string;
  readonly country: Country;
  /** Where the approval comes from: the approved listing URL, or the owner's addition. */
  readonly approvedAs: string;
}

/** The 20 listing URLs of the approved 48-hour sample, in the order the ledger lists them. */
export const APPROVED_LISTING_URLS: readonly string[] = [
  'https://www.bestbuy.ca/en-ca/product/logitech-mx-master-3s-bluetooth-darkfield-high-precision-sensor-mouse-black/19467786',
  'https://www.homedepot.ca/product/dewalt-20v-max-atomic-lithium-ion-compact-1-2-inch-hammer-drill-kit-with-1-2-0ah-battery-charger-and-bag/1001770010',
  'https://www.staples.ca/products/3135031-en-logitech-mx-master-3s-bluetooth-edition-performance-wireless-mouse-black',
  'https://www.rona.ca/en/product/dewalt-20-v-max-brushless-compact-drill-driver-kit-with-battery-charger-dcd793d1-00277649',
  'https://www.homehardware.ca/en/20v-max-12-cordless-hammer-drill-kit-with-battery-charger/p/1239025',
  'https://www.londondrugs.com/products/logitech-mk540-advanced-wireless-keyboard-and-mouse-set-carbon-920-008671/p/L0015914',
  'https://www.visions.ca/sony-top-end-headphones-in-black-openbox',
  'https://www.canadiantire.ca/en/pdp/dewalt-dcd793d1-20v-max-compact-brushless-cordless-1-2-in-drill-driver-0548723p.html',
  'https://www.cdw.ca/product/wd-black-sn770m-wdbdnh0020bbk-wrsn-ssd-2-tb-pcie-4.0-x4-nvme/8475121',
  'https://www.anker.com/ca/products/a1695-anker-power-bank-25000mah-165w?variant=8323451584662',
  'https://www.canac.ca/canac/en/2/p/18-v-1-2-in-cordless-drill-driver/66003260',
  'https://www.bmr.ca/en/dewalt-brushless-cordless-drill-driver-atomic-20v-max-1-2-001-9647.html',
  'https://www.bureauengros.com/products/3135031-fr-logitech-souris-sans-fil-hautes-performances-mx-master-3s-edition-bluetooth-noire',
  'https://www.canadacomputers.com/en/desktop-laptop-internal-ssds/233286/samsung-990-pro-2tb-m-2-nvme-pcie-4-0-solid-state-drive-mz-v9p2t0b-am.html',
  'https://www.sail.ca/en-ca/products/the-north-face-wawona-6-tent-6-person-1493003?variant=56879252373664',
  'https://www.leevalley.com/en-ca/shop/tools/hand-tools/planes/block/47881-veritas-low-angle-block-plane',
  'https://www.newegg.ca/SAMSUNG-2TB-990-PRO-NVMe-2-0/p/N82E16820147861',
  'https://ca.store.bambulab.com/products/a1-mini',
  'https://www.canakit.com/raspberry-pi-5-8gb.html',
  'https://www.pishop.ca/product/raspberry-pi-5-8gb/',
];

/** The owner's four additions for this comparison, with the market each national site serves. */
export const OWNER_ADDITIONS: readonly { readonly site: string; readonly country: Country }[] = [
  { site: 'bestbuy.com', country: 'US' },
  { site: 'homedepot.com', country: 'US' },
  { site: 'alternate.de', country: 'DE' },
  { site: 'notebooksbilliger.de', country: 'DE' },
];

export const MAX_STORES_PER_PRODUCT = 4;
export const MEASURED_DEVELOPMENT = 40;
export const EXPECTED_DEVELOPMENT = 41;
export const EXPECTED_EXCLUDED = 'wh-1000xm5';

export function sha256Hex(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Rule 1: the 24 approved storefronts and their markets. */
export function approvedStorefronts(): Storefront[] {
  const fronts: Storefront[] = APPROVED_LISTING_URLS.map((raw) => {
    const url = new URL(raw);
    return {
      host: url.hostname,
      marketPrefix: marketPrefixOf(url.pathname),
      country: 'CA',
      approvedAs: raw,
    };
  });
  for (const { site, country } of OWNER_ADDITIONS) {
    fronts.push({ host: `www.${site}`, marketPrefix: '', country, approvedAs: `owner: ${site}` });
  }
  return fronts;
}

/**
 * The hosts a request may reach: each storefront's host and, for a `www.` host, the same name
 * without it (one site; a redirect between the two stays on it). Every other host is refused.
 */
export function allowedHosts(fronts: readonly Storefront[]): Set<string> {
  const hosts = new Set<string>();
  for (const f of fronts) {
    hosts.add(f.host);
    if (f.host.startsWith('www.')) hosts.add(f.host.slice(4));
  }
  return hosts;
}

/** The site a host belongs to, for pacing: `www.x` and `x` are paced as one. */
export function siteOf(host: string): string {
  const h = host.toLowerCase();
  return h.startsWith('www.') ? h.slice(4) : h;
}

export interface SplitManifest {
  readonly assignments: readonly { readonly productId: string; readonly side: string }[];
}

export interface GoldIdentity {
  readonly brand: string | null;
  readonly model: string | null;
  readonly mpn?: string | null;
  readonly gtin?: string | null;
  readonly mustHave?: Readonly<Record<string, string>>;
  readonly condition?: string;
  readonly packQuantity?: number | null;
}

export interface GoldProduct {
  readonly id: string;
  readonly country: string;
  readonly category?: string;
  readonly identity: GoldIdentity;
}

const byHash = (a: string, b: string) => {
  const ha = sha256Hex(a);
  const hb = sha256Hex(b);
  return ha < hb ? -1 : ha > hb ? 1 : 0;
};

/** The preregistered selection: 40 of the 41 development ids, and the held-out ids. */
export function selectProducts(split: SplitManifest): {
  dev: string[];
  excluded: string[];
  heldOut: string[];
} {
  const sides = new Map<string, string>();
  for (const a of split.assignments) {
    if (sides.has(a.productId)) throw new Error(`product ${a.productId} is assigned twice`);
    sides.set(a.productId, a.side);
  }
  const dev = [...sides].filter(([, side]) => side === 'dev').map(([id]) => id);
  const heldOut = [...sides].filter(([, side]) => side === 'held_out').map(([id]) => id);
  if (dev.length !== EXPECTED_DEVELOPMENT) {
    throw new Error(`expected ${EXPECTED_DEVELOPMENT} development products, found ${dev.length}`);
  }
  const sorted = [...dev].sort(byHash);
  const excluded = sorted.slice(MEASURED_DEVELOPMENT);
  if (excluded.length !== 1 || excluded[0] !== EXPECTED_EXCLUDED) {
    throw new Error(
      `the preregistration excludes ${EXPECTED_EXCLUDED}; the hash order excludes ${excluded.join(', ')}`,
    );
  }
  return { dev: sorted.slice(0, MEASURED_DEVELOPMENT), excluded, heldOut: heldOut.sort(byHash) };
}

/** Rules 2 and 3: at most four market-appropriate storefronts, in the product's hash order. */
export function storesFor(
  productId: string,
  country: string,
  fronts: readonly Storefront[],
): Storefront[] {
  return fronts
    .filter((f) => f.country === country)
    .map((f) => ({ f, key: sha256Hex(`${productId}\n${f.host}`) }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .slice(0, MAX_STORES_PER_PRODUCT)
    .map(({ f }) => f);
}

/** The name a person types for the product: brand and model, nothing the store must also show. */
export function queryOf(identity: GoldIdentity): string {
  const brand = (identity.brand ?? '').replace(/\s+/g, ' ').trim();
  const model = (identity.model ?? '').replace(/\s+/g, ' ').trim();
  if (model === '') return brand;
  if (brand === '' || model.toLowerCase().startsWith(`${brand.toLowerCase()} `)) return model;
  if (model.toLowerCase() === brand.toLowerCase()) return model;
  return `${brand} ${model}`;
}

export interface SampleProduct {
  readonly id: string;
  readonly side: Side;
  readonly country: Country;
  /** Storefront hosts, in search order. */
  readonly stores: readonly string[];
}

export interface SampleFile {
  readonly formatVersion: 1;
  readonly goldSet: 'matcher-v1';
  readonly rule: string;
  readonly maxStoresPerProduct: number;
  readonly storefronts: readonly Storefront[];
  readonly storefrontsPerCountry: Readonly<Record<Country, number>>;
  readonly development: { readonly measured: number; readonly excluded: readonly string[] };
  readonly products: readonly SampleProduct[];
}

export const RULE_TEXT =
  'A storefront is market-appropriate for a product when the country of the market it was approved for is the product country (the 20 approved live-check storefronts: CA; www.bestbuy.com, www.homedepot.com: US; www.alternate.de, www.notebooksbilliger.de: DE). Per product, the market-appropriate storefronts are ordered by hex SHA-256 of "<product id>\\n<storefront host>" ascending and the first four are taken.';

function countryOf(value: string, id: string): Country {
  if (value === 'CA' || value === 'US' || value === 'DE') return value;
  throw new Error(`product ${id} has country ${value}, not CA, US or DE`);
}

/**
 * The whole frozen sample. Each product's country comes from its entry in the gold set's
 * products.json; nothing else of the entry is read here.
 */
export function buildSample(
  split: SplitManifest,
  countries: ReadonlyMap<string, string>,
): SampleFile {
  const fronts = approvedStorefronts();
  const { dev, excluded, heldOut } = selectProducts(split);
  const products: SampleProduct[] = [];
  for (const [side, ids] of [
    ['dev', dev],
    ['held_out', heldOut],
  ] as const) {
    for (const id of ids) {
      const raw = countries.get(id);
      if (raw === undefined) throw new Error(`product ${id} is not in products.json`);
      const country = countryOf(raw, id);
      products.push({
        id,
        side,
        country,
        stores: storesFor(id, country, fronts).map((f) => f.host),
      });
    }
  }
  const perCountry = { CA: 0, US: 0, DE: 0 };
  for (const f of fronts) perCountry[f.country]++;
  return {
    formatVersion: 1,
    goldSet: 'matcher-v1',
    rule: RULE_TEXT,
    maxStoresPerProduct: MAX_STORES_PER_PRODUCT,
    storefronts: fronts,
    storefrontsPerCountry: perCountry,
    development: { measured: dev.length, excluded },
    products,
  };
}

export function serialiseSample(sample: SampleFile): string {
  return `${JSON.stringify(sample, null, 2)}\n`;
}

/**
 * Whether the committed file holds exactly the sample the rule gives. Compared as data, not bytes:
 * the repository's formatter lays the JSON out its own way. The run records the SHA-256 of the
 * file's bytes as committed.
 */
export function sampleMatches(fileText: string, expected: SampleFile): boolean {
  return serialiseSample(JSON.parse(fileText) as SampleFile) === serialiseSample(expected);
}

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(here, '..', '..');
export const SAMPLE_FILE = join(here, 'sample.json');
export const GOLD_DIR = join(REPO_ROOT, 'evals', 'gold', 'sets', 'matcher-v1');

/** Reads the two gold-set files the sample needs: the split, and each product's country. */
export function loadGoldInputs(goldDir = GOLD_DIR): {
  split: SplitManifest;
  products: ReadonlyMap<string, GoldProduct>;
} {
  const split = JSON.parse(readFileSync(join(goldDir, 'split.json'), 'utf8')) as SplitManifest;
  const list = JSON.parse(readFileSync(join(goldDir, 'products.json'), 'utf8')) as GoldProduct[];
  return { split, products: new Map(list.map((p) => [p.id, p])) };
}

export function countriesOf(products: ReadonlyMap<string, GoldProduct>): Map<string, string> {
  return new Map([...products].map(([id, p]) => [id, p.country]));
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode !== '--write' && mode !== '--check') {
    console.error('usage: node lab/directory-gate/sample.ts --write | --check');
    process.exit(2);
  }
  const { split, products } = loadGoldInputs();
  const sample = buildSample(split, countriesOf(products));
  if (mode === '--write') {
    // Then `pnpm format` lays it out as the repository does; commit that.
    writeFileSync(SAMPLE_FILE, serialiseSample(sample));
    console.info(`wrote ${SAMPLE_FILE}`);
  } else {
    const current = readFileSync(SAMPLE_FILE, 'utf8');
    if (!sampleMatches(current, sample)) {
      console.error('sample.json differs from the rule');
      process.exit(1);
    }
    console.info(`sample.json matches the rule, sha256 ${sha256Hex(current)}`);
  }
}
