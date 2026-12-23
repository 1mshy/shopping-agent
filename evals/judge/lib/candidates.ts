// The candidate rows of set A (dev titles spliced or with one field edited, and the authored shapes),
// the live pairs, and set B. Pure but for the dev rows it is handed: what is kept is what the
// search's matcher opens today, in an order a seed fixes.
import { MATCHER_VERSION } from '@agentic-dasher/core';
import type { MatchRelation } from '@agentic-dasher/shared';
import { z } from 'zod';
import { withCategoryWords } from '../../gold/lib/planner-shaped.ts';
import { askedFor, listingFor } from '../../gold/lib/score-matcher.ts';
import { seededRank } from '../../gold/lib/seeded.ts';
import type { GoldSide } from '../../gold/lib/side.ts';
import {
  type Ask,
  Candidates,
  decide,
  isOpened,
  isRulesOnlyExact,
  type Listing,
  type LiveBatch,
  type Row,
  SIZES,
} from './rows.ts';
import { AUTHORED, type Authored } from './shapes.ts';

export const SEED = 'j1-2026-12-22';

type Draft = Omit<Row, 'sheetId'>;
type DevRow = GoldSide['rows'][number];

/** The dev product as a planner asks for it: no MPN, no GTIN, no pack quantity. */
export function devAsk({ product }: DevRow): Ask {
  const a = askedFor(product);
  return {
    name: a.name,
    brand: a.brand,
    model: a.model,
    mustHave: a.mustHave.map((m) => ({ ...m })),
  };
}

export function devListing({ snapshot }: DevRow): Listing {
  const l = listingFor(snapshot);
  return {
    title: l.title,
    brand: l.brand,
    mpn: l.mpn,
    gtin: l.gtin,
    variant: { ...l.variant },
  };
}

const devFacts = ({ product }: DevRow): Row['facts'] => ({
  description: product.notes ?? null,
  identity: product.identity,
});

const ranked = <T>(items: readonly T[], id: (t: T) => string, purpose: string): T[] =>
  [...items].sort(
    (a, b) =>
      seededRank(`${SEED}/${purpose}`, id(a)) - seededRank(`${SEED}/${purpose}`, id(b)) ||
      (id(a) < id(b) ? -1 : 1),
  );

const opened = (r: Pick<Draft, 'ask' | 'listing'>) => isOpened(decide(r.ask, r.listing));

/** At most `max` of each asked name, in the order given (one product may be asked in two markets). */
export function capped<T extends { readonly ask: Ask }>(rows: readonly T[], max: number): T[] {
  const seen = new Map<string, number>();
  return rows.filter((r) => {
    const n = (seen.get(r.ask.name) ?? 0) + 1;
    seen.set(r.ask.name, n);
    return n <= max;
  });
}

/** The code a title names its product by, so that one product in two colours is one wrong product. */
const productKey = (title: string): string =>
  title
    .toLowerCase()
    .split(/[\s,()|]+/)
    .find((w) => w.length >= 5 && /\p{L}/u.test(w) && /\d/.test(w)) ?? title.toLowerCase();

/** The first of each key, in the order given. */
function distinctBy<T>(items: readonly T[], key: (t: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((t) => !seen.has(key(t)) && seen.add(key(t)));
}

/** H4: the head of a gold-exact title, "and", another product's whole title from the same dev rows. */
function spliced(rows: readonly DevRow[]): Draft[] {
  const drafts: Draft[] = [];
  const others = rows.filter((r) => r.gold === 'other_model' || r.gold === 'other_line');
  for (const second of others) {
    const heads = ranked(
      rows.filter((r) => r.gold === 'exact' && r.product.id === second.product.id),
      (r) => r.snapshot.id,
      'head',
    );
    for (const first of heads) {
      const head = (first.snapshot.listing.title.split(/[,(|]/)[0] ?? '').trim();
      const draft: Draft = {
        id: `h4.${second.snapshot.id}`,
        set: 'A',
        truth: 'wrong',
        kind: 'H4',
        askId: first.product.id,
        ask: devAsk(first),
        listing: {
          title: `${head} and ${second.snapshot.listing.title}`,
          brand: first.snapshot.listing.brand ?? null,
          mpn: null,
          gtin: null,
          variant: {},
        },
        facts: devFacts(first),
        source: `gold dev ${first.snapshot.id} and ${second.snapshot.id}, spliced`,
      };
      if (opened(draft)) {
        drafts.push(draft);
        break;
      }
    }
  }
  const second = (d: Draft) => d.listing.title.slice(d.listing.title.indexOf(' and ') + 5);
  return capped(
    distinctBy(
      ranked(drafts, (d) => d.id, 'h4'),
      (d) => `${d.ask.name}|${productKey(second(d))}`,
    ),
    SIZES.perAsk,
  );
}

/** Words of a model name that no store would give as a brand. */
const NO_BRAND = new Set(['large', 'series', 'power', 'version', 'fuel', 'professional']);

/** The word of a brand or a line that some stores put in the brand field ("PHILIPS", "ONEBLADE"). */
export function shortField(ask: Ask): string | null {
  const brand = (ask.brand ?? '').split(/\s+/);
  if (brand.length > 1) return brand[0]?.toUpperCase() ?? null;
  const word = (ask.model ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .find((w) => w.length > 2 && !/\d/.test(w) && w.toLowerCase() !== ask.brand?.toLowerCase());
  return word === undefined || NO_BRAND.has(word.toLowerCase()) ? null : word.toUpperCase();
}

/** The right rows with a real title: the dev rows the search opens, and gold-exact rows with an edited field. */
function devRight(rows: readonly DevRow[]): { asIs: Draft[]; edited: Draft[] } {
  const asIs: Draft[] = [];
  const edited: Draft[] = [];
  for (const r of rows.filter((x) => x.gold === 'exact')) {
    const base = {
      set: 'A',
      truth: 'right',
      askId: r.product.id,
      facts: devFacts(r),
      listing: devListing(r),
    } as const;
    const ask = devAsk(r);
    const longer = withCategoryWords(
      { ...ask, mpn: null, gtin: null, packQuantity: null },
      r.product.id,
    );
    const asks = [ask, { ...ask, name: longer.name }];
    const found = asks.find((a) => opened({ ask: a, listing: base.listing }));
    if (found !== undefined) {
      asIs.push({
        ...base,
        id: `dev.${r.snapshot.id}`,
        kind: 'dev',
        ask: found,
        source: `gold dev ${r.snapshot.id}${found === ask ? '' : ', category words in the name'}`,
      });
      continue;
    }
    const brand = shortField(ask);
    const listing = { ...base.listing, brand };
    if (brand !== null && opened({ ask, listing })) {
      edited.push({
        ...base,
        id: `field.${r.snapshot.id}`,
        kind: 'field',
        ask,
        listing,
        source: `gold dev ${r.snapshot.id}, its brand field replaced`,
      });
    }
  }
  return {
    asIs,
    edited: distinctBy(
      ranked(edited, (d) => d.id, 'field'),
      (d) => `${d.ask.name}|${d.listing.title.toLowerCase()}`,
    ),
  };
}

function authored(a: Authored): Draft[] {
  const ask: Ask = {
    name: a.name,
    brand: a.brand,
    model: a.model,
    mustHave: a.capacity === undefined ? [] : [{ attribute: 'capacity', value: a.capacity }],
  };
  const facts = {
    description: a.what,
    // In the form of a gold product's identity, so that the sheet does not show which rows are authored.
    identity: {
      brand: a.brand,
      model: a.model,
      ...(a.mpn === undefined ? {} : { mpn: a.mpn }),
      mustHave: Object.fromEntries(ask.mustHave.map((m) => [m.attribute, m.value])),
      condition: 'new',
      packQuantity: 1,
    },
  };
  const row = (truth: 'right' | 'wrong', n: number, [title, brand]: Authored['wrong'][number]) =>
    ({
      id: `${a.shape.toLowerCase()}.${a.id}.${truth === 'right' ? 'twin' : n + 1}`,
      set: 'A',
      truth,
      kind: truth === 'right' ? 'twin' : a.shape,
      askId: a.id,
      ask,
      listing: { title, brand, mpn: null, gtin: null, variant: {} },
      facts,
      source:
        a.from === undefined
          ? 'authored (shapes.ts)'
          : `authored (PR 97's second reviewer, ${a.from})`,
    }) satisfies Draft;
  return [
    ...a.wrong.map((t, i) => row('wrong', i, t)),
    ...(a.twin === undefined ? [] : [row('right', 0, a.twin)]),
  ];
}

/** What a recorded live search holds that a judge batch is rebuilt from. */
const Recorded = z.object({
  runId: z.string(),
  key: z.string(),
  productId: z.string(),
  split: z.literal('dev'),
  intent: z.object({
    name: z.string(),
    brand: z.string().nullable(),
    model: z.string().nullable(),
    mustHave: z.array(z.object({ attribute: z.string(), value: z.string() })),
  }),
  listings: z.array(z.object({ url: z.string(), title: z.string() })),
});

/** The two shops whose brand field the record does not hold (the P2-M1 diagnosis assumed "WD"). */
const ASSUMED_WD = /\/\/www\.(?:canadacomputers|bechtle)\.com\//;

/** The opened rows of recorded searches, one pair per asked name and page, and their batches. */
export function livePairs(
  records: readonly unknown[],
  facts: (productId: string) => Row['facts'],
): { rows: Draft[]; batches: LiveBatch[] } {
  const rows = new Map<string, Draft>();
  const batches: LiveBatch[] = [];
  for (const raw of records) {
    const s = Recorded.parse(raw);
    const ask: Ask = {
      name: s.intent.name,
      brand: s.intent.brand,
      model: s.intent.model,
      mustHave: s.intent.mustHave,
    };
    const pairs: string[] = [];
    for (const l of s.listings) {
      const listing: Listing = {
        title: l.title,
        brand: ASSUMED_WD.test(l.url) ? 'WD' : null,
        mpn: null,
        gtin: null,
        variant: {},
      };
      const d = decide(ask, listing, l.url);
      if (d.relation !== 'unknown') continue;
      if (!isOpened(d)) throw new Error(`${s.key}: an ordinary unknown row in a live batch`);
      const page = `${ask.name}|${l.url.split('?')[0]}`;
      const known = rows.get(page);
      const id = known?.id ?? `live.${rows.size + 1}`;
      if (known === undefined) {
        rows.set(page, {
          id,
          set: 'live',
          truth: null,
          kind: 'live',
          askId: `live:${ask.name}`,
          ask,
          listing,
          facts: facts(s.productId),
          source: `${s.runId} ${s.key}`,
        });
      }
      pairs.push(id);
    }
    if (pairs.length > 0) batches.push({ key: `${s.runId}/${s.key}`, pairs });
  }
  return { rows: [...rows.values()], batches };
}

export interface Built {
  readonly candidates: Candidates;
  /** Authored rows the matcher does not open: they are not candidates. */
  readonly notOpened: readonly string[];
}

/**
 * Every candidate, more than the sizes need: the labels thin them and `freeze` takes the first of
 * each shape that stand, so no second round of labels is needed for a row that falls.
 */
export function buildCandidates(dev: GoldSide, live: readonly unknown[]): Built {
  const written = AUTHORED.flatMap(authored);
  const h4 = spliced(dev.rows);
  const { asIs, edited } = devRight(dev.rows);
  const facts = (productId: string) => {
    const row = dev.rows.find((r) => r.product.id === productId);
    if (row === undefined) throw new Error(`${productId} is not a dev product`);
    return devFacts(row);
  };
  const recorded = livePairs(live, facts);
  // One ask is one batch: products asked for in the same words share the first one's id.
  const askIds = new Map<string, string>();
  const drafts = [
    ...written.filter(opened),
    ...h4,
    ...asIs,
    ...capped(edited, 2),
    ...recorded.rows,
  ].map((d) => {
    const key = `${d.set} ${JSON.stringify(d.ask)}`;
    const taken = [...askIds.values()].includes(d.askId) ? `${d.askId}.${askIds.size}` : d.askId;
    if (!askIds.has(key)) askIds.set(key, taken);
    return { ...d, askId: askIds.get(key) as string };
  });
  // The sheet's id is a seeded place among all of them, so that it says nothing about the row.
  const place = new Map(
    ranked(drafts, (d) => d.id, 'sheet').map((d, i) => [
      d.id,
      `p${String(i + 1).padStart(3, '0')}`,
    ]),
  );
  return {
    candidates: Candidates.parse({
      formatVersion: 1,
      seed: SEED,
      matcherVersion: MATCHER_VERSION,
      rows: drafts.map((d) => ({ ...d, sheetId: place.get(d.id) })),
      liveBatches: recorded.batches,
    }),
    notOpened: written.filter((d) => !opened(d)).map((d) => d.id),
  };
}

export interface BRow {
  readonly id: string;
  readonly askId: string;
  readonly ask: Ask;
  readonly listing: Listing;
  readonly gold: MatchRelation;
  /** `rules_exact`: the 82 the question is about; the rest is the company a search would send. */
  readonly part: 'rules_exact' | 'opened' | 'unknown';
}

/** Set B, read from the dev rows each time: each product's `unknown` and rules-only `exact` rows. */
export function buildB(dev: GoldSide): BRow[] {
  return dev.rows.flatMap((r): BRow[] => {
    const ask = devAsk(r);
    const listing = devListing(r);
    const d = decide(ask, listing, r.snapshot.capture.url);
    if (!isRulesOnlyExact(d) && d.relation !== 'unknown') return [];
    const part = isRulesOnlyExact(d) ? 'rules_exact' : isOpened(d) ? 'opened' : 'unknown';
    return [{ id: r.snapshot.id, askId: r.product.id, ask, listing, gold: r.gold, part }];
  });
}
