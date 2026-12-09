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
/**
 * An attribute whose name has one of these words is cosmetic: its split is grouped and never
 * asked. Colour in the languages stores write it (the matcher's colour names, colour, color and
 * farbe, among them), and finish and pattern.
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
  'finish',
  'finishes',
  'pattern',
  'patterns',
]);

/** True when a word of the attribute's name is a colour, finish or pattern word. */
function cosmetic(name: string): boolean {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}]+/u);
  return words.some((w) => COSMETIC_WORDS.has(w));
}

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
  | { readonly ask: false; readonly reason: 'no_open_split' | 'spread_under_threshold' };

interface ValueGroup {
  readonly key: string;
  label: string;
  readonly prices: number[];
  readonly listingIds: number[];
}

/**
 * The chip, or why none. Definitions (the spec gives "about 15%" and nothing else):
 * - Candidates: offers judged `exact` or `variant` (the asked product and its variants), retail,
 *   new or of unknown condition, in a store that is not blocked, with a verified item price in the
 *   intent currency and not out of stock. Their attribute values are the options their pages
 *   state; a value is compared as letters and digits in lower case ("256 GB" is "256gb").
 *   A listing that breaks a must-have of the intent, as the matcher's `checkMustHave` reads its
 *   options, is not a candidate.
 * - An open attribute: one the intent's must-haves do not name, and not cosmetic (a word of its
 *   name is a colour, finish or pattern word), whose split is grouped and never asked.
 * - A split: at least two values with CLARIFY_MIN_GROUP candidates each. The spread compares the
 *   dearest and cheapest of those values' exact medians: it asks when the dearer is at least 115%
 *   of the cheaper (cross-multiplied, so 14.99% does not ask and 15% does).
 * - Of several attributes that ask, the largest spread, then the first name; the chip offers every
 *   value seen for it, by median, then key.
 */
export function clarifyChip(input: ClarifyInput): ClarifyDecision {
  const { currency } = input.intent;
  const fixed = new Set(input.intent.mustHave.map((m) => attributeKey(m.attribute)));
  const byAttribute = new Map<string, Map<string, ValueGroup>>();
  for (const l of input.listings) {
    const o = l.observation;
    const relation = l.verdict?.relation;
    if (relation !== 'exact' && relation !== 'variant') continue;
    if (l.channel !== 'retail' || (l.condition !== 'new' && l.condition !== 'unknown')) continue;
    if (l.trustTier === 'blocked' || o === null || o.availability === 'out') continue;
    if (o.currency !== currency || !isAmount(o.effective)) continue;
    const options = l.options ?? {};
    if (input.intent.mustHave.length > 0) {
      const v = analyseListing({
        title: '',
        brand: null,
        mpn: null,
        gtin: null,
        variant: options,
        url: null,
      });
      const check = checkMustHave(
        input.intent.mustHave,
        v.own,
        v.prepared,
        v.variantTokens,
        options,
      );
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
    for (const [attribute, value] of values) {
      const groups = byAttribute.get(attribute) ?? new Map<string, ValueGroup>();
      byAttribute.set(attribute, groups);
      const key = compactKey(value);
      const group = groups.get(key) ?? { key, label: value, prices: [], listingIds: [] };
      groups.set(key, group);
      if (value < group.label) group.label = value;
      group.prices.push(o.effective);
      group.listingIds.push(l.listingId);
    }
  }

  let split = false;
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
    const wider =
      best === null ||
      hi * best.lo > best.hi * lo ||
      (hi * best.lo === best.hi * lo && attribute < best.attribute);
    if (wider) best = { attribute, lo, hi };
  }
  if (best === null) {
    return { ask: false, reason: split ? 'spread_under_threshold' : 'no_open_split' };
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
