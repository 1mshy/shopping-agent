// S§5.5 "Title signal": a condition word in a listing's title is a signal of its own, beside the
// condition the page states. The subject reads the class of that word, or nothing.

/** The class of condition word a title carries. `used` is no grade: a title states none. */
export type TitleCondition = 'refurbished' | 'open_box' | 'used' | 'for_parts';

export interface TitleConditionCase {
  /** Kebab-case, unique in this area. */
  readonly id: string;
  readonly title: string;
  /** What a search was for, in the cases about it: no text a search holds changes the answer. */
  readonly asked?: string;
  /** What the rule gives. */
  readonly expected: TitleCondition | null;
  /**
   * What a shopper would say, only where that is not what the rule gives: a known limit of the
   * rule, listed for the owner. The rule is not tuned to these.
   */
  readonly shopper?: { readonly answer: TitleCondition | null; readonly why: string };
}

export type TitleConditionOf = (title: string) => TitleCondition | null;
