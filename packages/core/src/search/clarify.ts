// S§5.4 "Clarify in code": after the first retrieval, one chip question when the candidates split
// on an attribute the intent leaves open and the groups' median prices differ by about 15% or
// more, with a default that never blocks. Pure. See the definitions at `clarifyChip`.
import type { Money } from '@agentic-dasher/shared';
import type { RankIntent, RankListing } from './rank.ts';

/** The spread that asks: the dearer group's median at least 115% of the cheaper one's. */
export const CLARIFY_SPREAD_BP = 1_500;
/** Listings a value needs before its median counts towards a split. */
export const CLARIFY_MIN_GROUP = 2;
/** A split on these is cosmetic: the results are grouped and nothing is asked. */
export const COSMETIC_ATTRIBUTES: ReadonlySet<string> = new Set([
  'colour',
  'color',
  'farbe',
  'couleur',
  'colore',
  'kleur',
  'finish',
  'pattern',
]);

export interface ClarifyInput {
  readonly intent: Pick<RankIntent, 'currency' | 'mustHave'>;
  readonly listings: readonly RankListing[];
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

export function clarifyChip(_input: ClarifyInput): ClarifyDecision {
  throw new Error('not implemented');
}
