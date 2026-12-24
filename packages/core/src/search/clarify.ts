// S§5.4 "Clarify in code": after the first retrieval, one chip question when the candidates split
// on an attribute the intent leaves open and the groups' median prices differ by about 15% or
// more, with a default that never blocks. Pure. See the definitions at `clarifyChip`.
import type { Money } from '@agentic-dasher/shared';
import { analyseListing } from '../matching/analyse.ts';
import { compactKey } from '../matching/codes.ts';
import { attributeKey, checkMustHave } from '../matching/must-have.ts';
import { basisPoints, isAmount, medianHalfUp, twiceMedian } from '../prices/common.ts';
import {
  intentProblem,
  placement,
  type RankIntent,
  type RankListing,
  type SearchResult,
} from './rank.ts';

/** The spread that asks: the dearer group's median at least 115% of the cheaper one's. */
export const CLARIFY_SPREAD_BP = 1_500;
/** Listings a value needs before its median counts towards a split. */
export const CLARIFY_MIN_GROUP = 2;
/**
 * The largest price step a question may name: the dearest value's median at most 4 times the
 * cheapest's. A wider step is more likely a misread or another product than a choice to offer.
 */
export const CLARIFY_MAX_STEP = 4;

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
  /**
   * Optional (P2-F5): whether a value of an attribute can be offered, as the caller's refine would
   * take it. `ok`: it can; `value`: this value cannot (too long, a currency or percent
   * sign, empty); `intent`: no value of this attribute could (its name is refused, or the intent
   * has no room). Any other answer counts as `intent`. Absent, every value can be offered.
   */
  readonly offerable?: (attribute: string, label: string) => 'ok' | 'value' | 'intent';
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
  /**
   * (dearer - cheaper) / cheaper median, basis points rounded down; null when cheaper is 0, which
   * the 4-times bound no longer lets ask (PR 73, fifth round).
   */
  readonly spreadBp: number | null;
  /** Non-blocking: until the person picks, every option is shown, grouped. */
  readonly default: 'show_all_grouped';
}

export type ClarifyDecision =
  | { readonly ask: true; readonly chip: ClarifyChip }
  | {
      readonly ask: false;
      readonly reason:
        | 'no_open_split'
        | 'spread_under_threshold'
        | 'attribute_names_differ'
        | 'step_too_large'
        | 'options_too_long'
        | 'not_refinable';
    }
  | {
      /**
       * A refusal: `invalid_intent` for whatever `rankResult` refuses in the intent fields given;
       * `invalid_input` when the input is not an object, its listings not a list, or its result
       * not a ranked result.
       */
      readonly ask: false;
      readonly reason: 'invalid_intent' | 'invalid_input';
      readonly detail: string;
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

/** The values of one attribute: each value's offers that the outlier rule did not set apart. */
function valueGroups(members: ReadonlyMap<string, readonly Member[]>): Map<string, ValueGroup> {
  const groups = new Map<string, ValueGroup>();
  for (const [key, of] of members) {
    const kept = valueGroup(
      key,
      of.filter((m) => !m.outlier),
    );
    if (kept !== null) groups.set(key, kept);
  }
  return groups;
}

/** Twice the exact medians of the cheapest and the dearest value that count towards a split. */
interface Spread {
  readonly lo: bigint;
  readonly hi: bigint;
}

/** An attribute whose split, over every value, asks; no other attribute shares a value with it. */
interface Candidate {
  readonly attribute: string;
  readonly values: readonly ValueGroup[];
  readonly spread: Spread;
}

/** The spread of the values with enough listings; null when fewer than two have: no split. */
function spreadOf(values: readonly ValueGroup[]): Spread | null {
  const medians = values
    .filter((g) => g.prices.length >= CLARIFY_MIN_GROUP)
    .map((g) => twiceMedian(g.prices))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const lo = medians[0];
  const hi = medians.at(-1);
  return medians.length < 2 || lo === undefined || hi === undefined ? null : { lo, hi };
}

/** The dearer median is at least 115% of the cheaper, and above it. */
function asksAt({ lo, hi }: Spread): boolean {
  return hi > lo && 10_000n * hi >= BigInt(10_000 + CLARIFY_SPREAD_BP) * lo;
}

/** The larger spread first, then the first name. */
function widestFirst(a: Candidate, b: Candidate): number {
  const ofA = a.spread.hi * b.spread.lo;
  const ofB = b.spread.hi * a.spread.lo;
  if (ofA !== ofB) return ofA > ofB ? -1 : 1;
  return a.attribute < b.attribute ? -1 : 1;
}

/** The chip about this attribute, or why it cannot be asked (see `clarifyChip`). */
function decideAttribute(
  { attribute, values, spread }: Candidate,
  offerable: ClarifyInput['offerable'],
  currency: Money['currency'],
): ClarifyDecision {
  let chosen = values;
  let over: Spread | null = spread;
  if (offerable !== undefined) {
    const answers = values.map((g) => offerable(attribute, g.label));
    if (answers.some((a) => a !== 'ok' && a !== 'value')) {
      return { ask: false, reason: 'not_refinable' };
    }
    chosen = values.filter((_, i) => answers[i] === 'ok');
    if (chosen.length < 2) return { ask: false, reason: 'options_too_long' };
    over = spreadOf(chosen);
    if (over === null) return { ask: false, reason: 'no_open_split' };
    if (!asksAt(over)) return { ask: false, reason: 'spread_under_threshold' };
  }
  const { lo, hi } = over;
  const named = chosen
    .map((g) => ({ g, twice: twiceMedian(g.prices) }))
    .sort((a, b) =>
      a.twice !== b.twice ? (a.twice < b.twice ? -1 : 1) : a.g.key < b.g.key ? -1 : 1,
    );
  const cheapest = named[0]?.twice ?? 0n;
  const dearest = named.at(-1)?.twice ?? 0n;
  if (dearest > BigInt(CLARIFY_MAX_STEP) * cheapest) {
    return { ask: false, reason: 'step_too_large' };
  }
  const options = named.map(({ g, twice }) => ({
    key: g.key,
    label: g.label,
    median: { amountMinor: medianHalfUp(twice), currency },
    listingIds: [...g.listingIds].sort((a, b) => a - b),
  }));
  return {
    ask: true,
    chip: {
      attribute,
      options,
      spreadBp: lo === 0n ? null : basisPoints(hi - lo, lo, 'down'),
      default: 'show_all_grouped',
    },
  };
}

/** What makes the chip's input unusable (not its intent), or null; never throws on JSON. */
function inputProblem(input: unknown): string | null {
  if (typeof input !== 'object' || input === null) return 'the input is not an object';
  const { listings, result } = input as { listings?: unknown; result?: unknown };
  if (!Array.isArray(listings)) return 'the listings are not a list';
  if (typeof result !== 'object' || result === null) return 'the result is not a ranked result';
  const { groups, apart } = result as { groups?: unknown; apart?: unknown };
  if (typeof groups !== 'object' || groups === null || !Array.isArray(apart)) {
    return 'the result is not a ranked result';
  }
  const g = groups as Record<string, unknown>;
  if (!['exact', 'substitute', 'used'].every((k) => Array.isArray(g[k]))) {
    return 'the result is not a ranked result';
  }
  return null;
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
 * - No exception for outliers (PR 73, fifth round, which removed round 3's): an offer the outlier
 *   rule set apart is never a candidate.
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
 * - The 4-times bound (PR 73, fifth round): no question when, among the values the question would
 *   name, the dearest value's exact median is more than CLARIFY_MAX_STEP times the cheapest's
 *   (`step_too_large`), whatever the offers' relation: 128 GB judged `variant` at 1.00 and 1.20
 *   beside 256 GB at 100.00 asks nothing.
 * - Refusals, never throws: an intent `rankResult` would refuse in any field given (the shared
 *   `intentProblem`; the location, conditions and budget are checked when given, as the parameter
 *   type holds only the currency and must-haves) is `invalid_intent`; an input that is not an
 *   object, listings that are not a list, or a result that is not a ranked result is
 *   `invalid_input`.
 * - It reads only the valid listings `rankResult` placed, found by the same `placement`.
 * - With `offerable` (P2-F5: one decision over the options that can be offered): the attributes are
 *   ordered, and their structural checks run, over every value as above (`no_open_split`,
 *   `attribute_names_differ`, the threshold that makes an attribute a candidate). Then the first
 *   one's options are asked: any `intent` answer is `not_refinable` (it holds for every value of
 *   the attribute); else only the `ok` options stay, and fewer than two is `options_too_long`;
 *   else the split, the spread, its threshold and the step are decided again over those options
 *   alone (no split left among them is `no_open_split`, a spread under 15%
 *   `spread_under_threshold`, a step over 4 times `step_too_large`). The chip offers exactly those
 *   options, and its spread is theirs.
 * - An attribute that is not asked is passed over, and the next is decided the same way (P2-F6),
 *   for every reason but `step_too_large`. Its split over every value asks, or it would not be in
 *   the order, so each of the other four comes of options the caller refused. The step is taken
 *   last, when those left still make a split of 15% or more, and over the options the question would
 *   name, so a dear refused value does not count; where it is over 4 times the question ends,
 *   whatever a narrower split would ask (the orchestrator's ruling of 2026-12-24, open to the
 *   owner). When none is asked, the reason is the first one's.
 */
export function clarifyChip(input: ClarifyInput): ClarifyDecision {
  const unusable = inputProblem(input);
  if (unusable !== null) return { ask: false, reason: 'invalid_input', detail: unusable };
  const problem = intentProblem(input.intent, false);
  if (problem !== null) return { ask: false, reason: 'invalid_intent', detail: problem };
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
  // The valid listings `rankResult` placed, the same objects it read: a malformed listing it left
  // out for sharing a valid one's id never passes for it here.
  for (const l of placement(input.listings).valid) {
    if (!placed.has(l.listingId)) continue;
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
  const candidates: Candidate[] = [];
  for (const [attribute, groups] of byAttribute) {
    const values = [...groups.values()];
    const spread = spreadOf(values);
    if (spread === null) continue;
    split = true;
    if (!asksAt(spread)) continue;
    if (ambiguous.has(attribute)) blocked = true;
    else candidates.push({ attribute, values, spread });
  }
  candidates.sort(widestFirst);
  const [widest, ...narrower] = candidates;
  if (widest === undefined) {
    const reason = blocked
      ? 'attribute_names_differ'
      : split
        ? 'spread_under_threshold'
        : 'no_open_split';
    return { ask: false, reason };
  }
  const first = decideAttribute(widest, input.offerable, currency);
  let decision = first;
  for (const next of narrower) {
    if (decision.ask || decision.reason === 'step_too_large') break;
    decision = decideAttribute(next, input.offerable, currency);
  }
  return decision.ask ? decision : first;
}
