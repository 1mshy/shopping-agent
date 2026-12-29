// Whether a listing was ever dearer in the condition it has now (S§5.8 "Alert rules", P2-C4-f1).
// Pure. The drop rule's own baseline (price-rules.ts) comes from all of a listing's reads, whatever
// its page said of the goods at each; this says whether the fall it found is one of these goods. The
// corpus area `drop-own-condition` is its definition of done.
import type { Condition } from '@agentic-dasher/shared';
import type { AlertListingRead } from './price-rules.ts';

export interface OwnConditionInput {
  /** Every read of the listing in the caller's window, oldest first. The last is judged. */
  readonly reads: readonly AlertListingRead[];
  /** What the page had stated last before the oldest of them; null where it had stated nothing. */
  readonly statedBefore: Condition | null;
}

/** The condition a statement gives, every grade of used goods as `used`; null where it states none. */
const statedKind = (stated: Condition | null | undefined): Condition | null => {
  if (stated === null || stated === undefined || stated === 'unknown') return null;
  return stated.startsWith('used') ? 'used' : stated;
};

/**
 * Whether an earlier read of the listing, in stock and in the currency of the last one, had a higher
 * price than the last one while the goods were in the condition they have at the last one. A read
 * that states no condition has the one stated last before it. One made before any was stated can be
 * of any goods, so it counts for every condition. By whatever method a price was read, it counts:
 * the drop rule compares like with like, this only asks whether the goods ever cost more.
 */
export function wasDearerInItsCondition({ reads, statedBefore }: OwnConditionInput): boolean {
  const judged = reads[reads.length - 1];
  if (judged === undefined || judged.kind !== 'observation' || judged.price === null) return false;
  let condition = statedKind(statedBefore);
  const dearerIn = new Set<Condition | null>();
  for (const read of reads) {
    if (read.kind !== 'observation') continue;
    condition = statedKind(read.statedCondition) ?? condition;
    if (read.availability !== 'in' || read.currency !== judged.currency) continue;
    if (read.price !== null && read.price > judged.price) dearerIn.add(condition);
  }
  return dearerIn.has(condition) || dearerIn.has(null);
}
