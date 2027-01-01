// What a listing keeps of another product at its address (S§5.8; `listing.other_product_json`,
// migration 0019): the product id its last read was refused for, a person's word that this is still
// their product, and the pages its endpoint has called another product's (`elsewhere`). own.ts decides
// whose an answer is and knows nothing of this file: a person's word changes what the listing holds,
// never the rule.
//
// The word ends when the person takes it back, or by itself when the first product answers again.
// Either is more than putting the first id back. The reads made meanwhile put the other product's
// variants on the listing and its title among those the listing has had, and own.ts accepts on
// either. A store search can write its title, SKU and options there as well. So the listing gets back
// what it was, and the time of those reads is kept (`apart`): nothing they gave speaks for the listing
// any more, no title, price, stock or condition (rows.ts `itsOwn`), and the answer that was refused
// is refused again. They stay in the history a person sees.
//
// `apart` is one time, from the first word to the last end: what the listing's own product was read
// for between two words is left out with the rest.
//
// `elsewhere` is what the shop said and not the person, so a word and its end leave it as it is: while
// the word holds, the pages of the product taken are read (own.ts `strangerAt`), and after it they are
// refused again.
import {
  ListingOtherProduct,
  ListingReadIdentifiers,
  type OtherProductPage,
  VariantsSeen,
} from '@agentic-dasher/shared';
import type { CheckRow, ListingRow } from './rows.ts';

type Holds = Pick<ListingRow, 'otherProduct'>;
type Taken = NonNullable<ListingOtherProduct['taken']>;

/** The stored record, or null when there is none (or it does not parse). */
export function otherProductOf(listing: Holds): ListingOtherProduct | null {
  const parsed = ListingOtherProduct.safeParse(listing.otherProduct);
  return parsed.success ? parsed.data : null;
}

const orNull = (record: ListingOtherProduct): ListingOtherProduct | null =>
  Object.keys(record).length === 0 ? null : record;

/** The pages the shop's endpoint has called another product's (own.ts `elsewhereAfter`). */
export function elsewhereOf(listing: Holds): readonly OtherProductPage[] {
  return otherProductOf(listing)?.elsewhere ?? [];
}

/**
 * The record after a read: `refused` is that read's, or gone with it; `elsewhere` is what the read's
 * answers left of it.
 */
export function afterRead(
  listing: Holds,
  refused: ListingOtherProduct['refused'] | null,
  elsewhere: readonly OtherProductPage[],
): ListingOtherProduct | null {
  const { refused: _, elsewhere: __, ...rest } = otherProductOf(listing) ?? {};
  return orNull({
    ...rest,
    ...(refused == null ? {} : { refused }),
    ...(elsewhere.length === 0 ? {} : { elsewhere: [...elsewhere] }),
  });
}

/**
 * The id the listing's last read was refused for, or null. Only by that read's own time and cause: a
 * build from before the column leaves an older one standing, and an unblock takes the cause away.
 */
export function refusedNumber(
  listing: Holds,
  check: Pick<CheckRow, 'lastReadAt' | 'lastError'> | null | undefined,
): string | null {
  const refused = otherProductOf(listing)?.refused;
  if (refused === undefined) return null;
  const cause = check?.lastError;
  if (cause !== 'other_id_here' && cause !== 'other_id_elsewhere') return null;
  return refused.at === check?.lastReadAt ? refused.id : null;
}

/** A person's word in force, or null. */
export function takenNumber(listing: Holds): Taken | null {
  return otherProductOf(listing)?.taken ?? null;
}

/**
 * The SKU of the product the listing's number stands for, or null where none is known. The row holds
 * the first one that was read and no later one. While a person's word holds that is the product's from
 * before the word, and says nothing of the one taken.
 */
export function ownSkuOf(listing: Pick<ListingRow, 'otherProduct' | 'sku'>): string | null {
  return takenNumber(listing) === null ? listing.sku : null;
}

type Patch = Partial<ListingRow>;

/**
 * The listing with the refused id for its own. `at`: no read made before the word is as late. A word on
 * top of one that holds keeps that one's way back: to what the listing was before the first.
 */
export function takeNumber(listing: ListingRow, id: string, at: string): Patch {
  const { refused: _, ...rest } = otherProductOf(listing) ?? {};
  if (takenNumber(listing) !== null) return { platformProductId: id, otherProduct: rest };
  const before = {
    id: listing.platformProductId as string,
    title: listing.title,
    sku: listing.sku,
    externalId: listing.externalId,
    condition: listing.condition,
    variant: listing.variant,
    identifiers: ListingReadIdentifiers.safeParse(listing.identifiers).data ?? null,
    variantsSeen: VariantsSeen.safeParse(listing.variantsSeen).data ?? null,
  };
  return { platformProductId: id, otherProduct: { ...rest, taken: { at, before } } };
}

/** The listing as it was before the word `taken`; `to` is the time of the last read made under it. */
export function takeNumberBack(listing: ListingRow, taken: Taken, to: string | null): Patch {
  const { id, ...before } = taken.before;
  const { apart: earlier, elsewhere } = otherProductOf(listing) ?? {};
  const apart = to !== null && to >= taken.at ? { from: earlier?.from ?? taken.at, to } : earlier;
  return {
    platformProductId: id,
    ...before,
    otherProduct: orNull({
      ...(apart === undefined ? {} : { apart }),
      ...(elsewhere === undefined ? {} : { elsewhere }),
    }),
  };
}

/**
 * The same where a good read at `atMs` gave the listing the id `id` and that is the one it had before
 * the word: the first product answers again, and the word ends by itself. Null for any other read.
 */
export function wordEnded(listing: ListingRow, id: string | null, atMs: number): Patch | null {
  const taken = takenNumber(listing);
  if (taken === null || taken.before.id !== id) return null;
  // Every read of a listing is later than the one before it (check.ts), so this one stays outside.
  // That `apart` ends right before it is also how the card knows of this end (rows.ts `wordEndedAt`).
  return takeNumberBack(listing, taken, new Date(atMs - 1).toISOString());
}
