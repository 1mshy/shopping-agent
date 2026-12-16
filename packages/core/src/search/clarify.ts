// S§5.4 "Clarify in code": after the first retrieval, one chip question when the candidates split
// on an attribute the intent leaves open and the groups' median prices differ by about 15% or
// more, with a default that never blocks. Pure. See the definitions at `clarifyChip`.
import type { Money } from '@agentic-dasher/shared';
import { analyseListing } from '../matching/analyse.ts';
import { compactKey } from '../matching/codes.ts';
import { attributeKey, checkMustHave } from '../matching/must-have.ts';
import { basisPoints, isAmount, medianHalfUp, twiceMedian } from '../prices/common.ts';
import type { RankIntent, RankListing, SearchResult } from './rank.ts';

/** The spread that asks: the dearer group's median at least 115% of the cheaper one's. */
export const CLARIFY_SPREAD_BP = 1_500;
/** Listings a value needs before its median counts towards a split. */
export const CLARIFY_MIN_GROUP = 2;
/** The largest price step the exception for outliers asks about: the dearer median ≤ 4 × cheaper. */
const STEP_MAX_RATIO = 4n;

/**
 * An attribute whose name has one of these words is cosmetic: its split is grouped and never
 * asked. Colour and shade in the languages stores write them (the matcher's colour names, colour,
 * color and farbe, among them), and finish and pattern.
 */
export const COSMETIC_WORDS: ReadonlySet<string> = new Set([
  'colour',
  'colours',
  'color',
  'colors',
  'colourway',
  'colorway',
  'colourways',
  'colorways',
  'farbe',
  'farben',
  'farbton',
  'farbtöne',
  'couleur',
  'couleurs',
  'colore',
  'colori',
  'kleur',
  'kleuren',
  'kolor',
  'kolory',
  'cor',
  'cores',
  'färg',
  'farge',
  'farve',
  'väri',
  'barva',
  'shade',
  'shades',
  'hue',
  'hues',
  'tint',
  'tints',
  'tone',
  'tones',
  'finish',
  'finishes',
  'pattern',
  'patterns',
]);

/** A name that also has one of these words names a size or amount, so it is not cosmetic. */
export const SIZING_WORDS: ReadonlySet<string> = new Set([
  'size',
  'sizes',
  'sizing',
  'storage',
  'capacity',
  'memory',
  'ram',
  'length',
  'width',
  'height',
  'pack',
  'packs',
  'quantity',
  'qty',
  'count',
  'größe',
  'grösse',
  'speicher',
  'kapazität',
  'taille',
  'talla',
  'taglia',
  'maat',
]);

export interface ClarifyInput {
  readonly intent: Pick<RankIntent, 'currency' | 'mustHave'>;
  readonly listings: readonly RankListing[];
  /** The ranked result of these listings: the outlier rule's decisions are taken from it. */
  readonly result: SearchResult;
}

export interface ClarifyOption {
  /** The value as compared: lower case, letters and digits only ("256 GB" → "256gb"). */
  readonly key: string;
  /** The value as a store wrote it (the first in code-unit order among the group's). */
  readonly label: string;
  /** The median item price of the group, rounded half up. */
  readonly median: Money;
  /** The listings with this value, ascending. */
  readonly listingIds: readonly number[];
}

export interface ClarifyChip {
  /** The attribute name, as `attributeKey` writes it. */
  readonly attribute: string;
  /** Every value seen, by median ascending, then key. */
  readonly options: readonly ClarifyOption[];
  /** (dearer - cheaper) / cheaper median, basis points rounded down; null when cheaper is 0. */
  readonly spreadBp: number | null;
  /** Non-blocking: until the person picks, every option is shown, grouped. */
  readonly default: 'show_all_grouped';
}

export type ClarifyDecision =
  | { readonly ask: true; readonly chip: ClarifyChip }
  | {
      readonly ask: false;
      readonly reason: 'no_open_split' | 'spread_under_threshold' | 'attribute_names_differ';
    };

interface ValueGroup {
  readonly key: string;
  label: string;
  readonly prices: number[];
  readonly listingIds: number[];
}

/** One offer of one value of an attribute, before outliers are taken out. */
interface Member {
  readonly value: string;
  readonly price: number;
  readonly listingId: number;
  readonly storeId: number;
  /** The outlier rule set it apart. */
  readonly outlier: boolean;
}

/** The group of these offers of one value; null when there are none. */
function valueGroup(key: string, kept: readonly Member[]): ValueGroup | null {
  const first = kept[0];
  if (first === undefined) return null;
  let label = first.value;
  for (const m of kept) if (m.value < label) label = m.value;
  return {
    key,
    label,
    prices: kept.map((m) => m.price),
    listingIds: kept.map((m) => m.listingId),
  };
}

/**
 * The values of one attribute: each value's offers that the outlier rule did not set apart, and,
 * by the exception for outliers (PR 70's third review, ruling C, bounded by PR 73's fourth round),
 * a value whose every offer was set apart when there are at least CLARIFY_MIN_GROUP of them, from
 * at least two stores, and its median and the nearest tier's are at most STEP_MAX_RATIO apart. The
 * nearest tier is the value with the lowest median among those with at least CLARIFY_MIN_GROUP
 * offers not set apart; without one, no exception.
 */
function valueGroups(members: ReadonlyMap<string, readonly Member[]>): Map<string, ValueGroup> {
  const groups = new Map<string, ValueGroup>();
  const whole: [string, readonly Member[]][] = [];
  for (const [key, of] of members) {
    const kept = valueGroup(
      key,
      of.filter((m) => !m.outlier),
    );
    if (kept !== null) groups.set(key, kept);
    else if (of.length >= CLARIFY_MIN_GROUP && new Set(of.map((m) => m.storeId)).size >= 2) {
      whole.push([key, of]);
    }
  }
  let nearest: bigint | null = null;
  for (const g of groups.values()) {
    if (g.prices.length < CLARIFY_MIN_GROUP) continue;
    const twice = twiceMedian(g.prices);
    if (nearest === null || twice < nearest) nearest = twice;
  }
  for (const [key, of] of whole) {
    if (nearest === null) break;
    const twice = twiceMedian(of.map((m) => m.price));
    const [lo, hi] = twice < nearest ? [twice, nearest] : [nearest, twice];
    const group = valueGroup(key, of);
    if (hi <= STEP_MAX_RATIO * lo && group !== null) groups.set(key, group);
  }
  return groups;
}

/** The words of an attribute name, camel case split, in lower case. */
function wordsOf(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}]+/u);
}

/** A colour, shade, finish or pattern word in the name, and no size or amount word. */
function cosmetic(name: string): boolean {
  const words = wordsOf(name);
  return words.some((w) => COSMETIC_WORDS.has(w)) && !words.some((w) => SIZING_WORDS.has(w));
}

/**
 * The chip, or why none. Definitions (the spec gives "about 15%" and nothing else):
 * - Candidates: offers judged `exact` or `variant` (the asked product and its variants), retail,
 *   new or of unknown condition, in a store that is not blocked, with a verified item price in the
 *   intent currency and not known to be out of stock (unknown stock may headline, so it may be
 *   asked about), that the ranked result placed and did not set apart as an invalid listing nor as
 *   an outlier. Their attribute values are the options their pages state; a value is compared as
 *   letters and digits in lower case ("256 GB" is "256gb"). A listing that breaks a must-have of
 *   the intent, as the matcher's `checkMustHave` reads its options, is not one.
 * - The exception for outliers (PR 70's third review, ruling C, bounded by PR 73's fourth round):
 *   when every offer of one value of an attribute was set apart as an outlier, there are at least
 *   CLARIFY_MIN_GROUP of them, they come from at least two stores, and the dearer of their median
 *   and the nearest tier's (the lowest median among the attribute's values with at least
 *   CLARIFY_MIN_GROUP offers not set apart) is at most 4 times the cheaper, that value's offers are
 *   candidates for that attribute. A price step an open attribute explains (two 128 GB offers at
 *   100 beside three 512 GB at 200, all judged exact) is a question, not only a suspicion; the
 *   headline and the "set apart" reason are unchanged. A value with offers that were not set apart
 *   keeps only those, so one misread cannot make a question, nor one store's, nor a step too large
 *   to be one product's (128 GB at 1.10 beside 256 GB at 101.00).
 * - An open attribute: one the intent's must-haves do not name, none of whose values is a
 *   must-have's value (so `Capacity: 256 GB` is fixed by `storage: 256 GB`), and not cosmetic (a
 *   colour, shade, finish or pattern word in its name and no size or amount word), whose split is
 *   grouped and never asked.
 * - Two differently named attributes sharing a value among the candidates (`Storage: 128 GB` and
 *   `Capacity: 128GB`) may be one attribute written two ways: a chip about either would list only
 *   part of the offers, so neither is asked (`attribute_names_differ`; a missed question is
 *   harmless, as the default shows everything grouped). This goes, and the names are compared as
 *   the matcher's identity (`optionKey`) instead, once the matcher exports it.
 * - A split: at least two values with CLARIFY_MIN_GROUP candidates each. The spread compares the
 *   dearest and cheapest of those values' exact medians: it asks when the dearer is at least 115%
 *   of the cheaper (cross-multiplied, so 14.99% does not ask and 15% does).
 * - Of several attributes that ask, the largest spread, then the first name; the chip offers every
 *   value seen for it, by median, then key.
 */
export function clarifyChip(input: ClarifyInput): ClarifyDecision {
  const { currency, mustHave } = input.intent;
  const fixed = new Set(mustHave.map((m) => attributeKey(m.attribute)));
  const fixedValues = new Set(mustHave.map((m) => compactKey(m.value)).filter((v) => v !== ''));
  const { result } = input;
  const rows = [...result.groups.exact, ...result.groups.substitute, ...result.groups.used];
  // Only listings the ranked result placed and found valid: one it left out (no usable id) or set
  // apart as invalid is never read further, so nothing a single listing holds can throw here.
  const placed = new Set(rows.map((r) => r.listingId));
  const outliers = new Set<number>();
  for (const r of result.apart) {
    if (r.apart === 'invalid_listing') continue;
    placed.add(r.listingId);
    if (r.exclusions.includes('outlier')) outliers.add(r.listingId);
  }
  const membersByAttribute = new Map<string, Map<string, Member[]>>();
  for (const l of input.listings) {
    if (typeof l !== 'object' || l === null || !placed.has(l.listingId)) continue;
    const o = l.observation;
    const relation = l.verdict?.relation;
    if (relation !== 'exact' && relation !== 'variant') continue;
    if (l.channel !== 'retail' || (l.condition !== 'new' && l.condition !== 'unknown')) continue;
    if (l.trustTier === 'blocked' || o === null || o.availability === 'out') continue;
    if (o.currency !== currency || !isAmount(o.effective)) continue;
    const options = l.options ?? {};
    if (mustHave.length > 0) {
      const v = analyseListing({
        title: '',
        brand: null,
        mpn: null,
        gtin: null,
        variant: options,
        url: null,
      });
      const check = checkMustHave(mustHave, v.own, v.prepared, v.variantTokens, options);
      if (check.kind === 'conflict') continue;
    }
    // One value per attribute and listing: the first in code-unit order when names collide.
    const values = new Map<string, string>();
    for (const [name, raw] of Object.entries(options)) {
      const attribute = attributeKey(name);
      const value = typeof raw === 'string' ? raw.trim() : '';
      if (attribute === 'attribute' || fixed.has(attribute)) continue;
      if (cosmetic(name) || compactKey(value) === '') continue;
      const held = values.get(attribute);
      if (held === undefined || value < held) values.set(attribute, value);
    }
    const outlier = outliers.has(l.listingId);
    for (const [attribute, value] of values) {
      const groups = membersByAttribute.get(attribute) ?? new Map<string, Member[]>();
      membersByAttribute.set(attribute, groups);
      const key = compactKey(value);
      const members = groups.get(key) ?? [];
      groups.set(key, members);
      members.push({
        value,
        price: o.effective,
        listingId: l.listingId,
        storeId: l.storeId,
        outlier,
      });
    }
  }
  const byAttribute = new Map<string, Map<string, ValueGroup>>();
  for (const [attribute, members] of membersByAttribute) {
    const groups = valueGroups(members);
    if (groups.size > 0) byAttribute.set(attribute, groups);
  }
  // A must-have's value in an attribute fixes it, whatever its name.
  for (const [attribute, groups] of byAttribute) {
    if ([...groups.keys()].some((k) => fixedValues.has(k))) byAttribute.delete(attribute);
  }
  // Quadratic in the distinct attribute names (about 5 s at 4,000 names, PR 70's third review);
  // it stays, as a run's candidates state tens of names, and it goes with the name grouping once
  // the matcher exports its option identity.
  const ambiguous = new Set<string>();
  const attributes = [...byAttribute.keys()];
  for (const a of attributes) {
    for (const b of attributes) {
      const keysOfB = byAttribute.get(b);
      if (a === b || keysOfB === undefined) continue;
      if ([...(byAttribute.get(a)?.keys() ?? [])].some((k) => keysOfB.has(k))) ambiguous.add(a);
    }
  }

  let split = false;
  let blocked = false;
  let best: { attribute: string; lo: bigint; hi: bigint } | null = null;
  for (const [attribute, groups] of byAttribute) {
    const medians = [...groups.values()]
      .filter((g) => g.prices.length >= CLARIFY_MIN_GROUP)
      .map((g) => twiceMedian(g.prices))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lo = medians[0];
    const hi = medians.at(-1);
    if (medians.length < 2 || lo === undefined || hi === undefined) continue;
    split = true;
    if (hi <= lo || 10_000n * hi < BigInt(10_000 + CLARIFY_SPREAD_BP) * lo) continue;
    if (ambiguous.has(attribute)) {
      blocked = true;
      continue;
    }
    const wider =
      best === null ||
      hi * best.lo > best.hi * lo ||
      (hi * best.lo === best.hi * lo && attribute < best.attribute);
    if (wider) best = { attribute, lo, hi };
  }
  if (best === null) {
    const reason = blocked
      ? 'attribute_names_differ'
      : split
        ? 'spread_under_threshold'
        : 'no_open_split';
    return { ask: false, reason };
  }
  const options = [...(byAttribute.get(best.attribute)?.values() ?? [])]
    .map((g) => ({ g, twice: twiceMedian(g.prices) }))
    .sort((a, b) =>
      a.twice !== b.twice ? (a.twice < b.twice ? -1 : 1) : a.g.key < b.g.key ? -1 : 1,
    )
    .map(({ g, twice }) => ({
      key: g.key,
      label: g.label,
      median: { amountMinor: medianHalfUp(twice), currency },
      listingIds: [...g.listingIds].sort((a, b) => a - b),
    }));
  return {
    ask: true,
    chip: {
      attribute: best.attribute,
      options,
      spreadBp: best.lo === 0n ? null : basisPoints(best.hi - best.lo, best.lo, 'down'),
      default: 'show_all_grouped',
    },
  };
}
