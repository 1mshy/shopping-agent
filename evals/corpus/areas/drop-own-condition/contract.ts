// Contract of the drop rule's question about the goods themselves (S§5.8 "Alert rules", P2-C4-f1):
// was this listing ever dearer in the condition it has now? The rule's arithmetic is the area
// `alert-price-rules`; that one is handed its reference price, so it cannot hold this.
import type { Condition, ListingCurrency } from '@agentic-dasher/shared';

/** One read of the listing, oldest first in a case. In stock and in CAD unless it says otherwise. */
export interface ReadStep {
  /** What the page stated at this read; `unknown` for nothing. */
  readonly stated: Condition;
  /** Integer minor units. */
  readonly price: number;
  readonly availability?: 'out' | 'unknown';
  readonly currency?: ListingCurrency;
  /** By another method than the others. */
  readonly otherMethod?: true;
}

export interface OwnConditionCase {
  readonly id: string;
  readonly what: string;
  /** What the page had stated last before the first of `reads`; none when left out. */
  readonly statedBefore?: Condition;
  /** The last is the read a drop would be told on. */
  readonly reads: readonly ReadStep[];
  /** Whether a drop that the rule finds may be told: these goods were dearer before. */
  readonly expected: boolean;
  readonly why: string;
}
