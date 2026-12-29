// What a listing keeps of another product at its address (S§5.8; `listing.other_product_json`,
// migration 0019): the product id its last read was refused for, and a person's word that this is
// still their product. own.ts decides whose an answer is and knows nothing of this file: a person's
// word changes what the listing holds, never the rule.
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
// `anew` is no person's word (P2-S29). The watches that followed the listing are archived, its last read
// was refused as another product's, and the search of a later watch found a product there under a title
// it never had: the listing begins anew as that one. No read made before counts for it, so the new watch
// gets what a listing of its own would give it. The refused id is not taken for the result's: a shop can
// have changed the product between the two. The id stays until an answer is accepted by the new title or
// SKU (own.ts), which brings its own. It ends by itself with any answer that the listing as it was would
// have taken for its own (check.ts): it is that listing again, with its history, and what was read
// between is `apart`.
import { ListingOtherProduct, ListingReadIdentifiers, VariantsSeen } from '@agentic-dasher/shared';
import type { CheckRow, ListingRow } from './rows.ts';

type Holds = Pick<ListingRow, 'otherProduct'>;
type Taken = NonNullable<ListingOtherProduct['taken']>;
type Anew = NonNullable<ListingOtherProduct['anew']>;

/** The stored record, or null when there is none (or it does not parse). */
export function otherProductOf(listing: Holds): ListingOtherProduct | null {
  const parsed = ListingOtherProduct.safeParse(listing.otherProduct);
  return parsed.success ? parsed.data : null;
}

const orNull = (record: ListingOtherProduct): ListingOtherProduct | null =>
  Object.keys(record).length === 0 ? null : record;

/** The record after a read: `refused` is that read's, or gone with it. */
export function afterRead(
  listing: Holds,
  refused: ListingOtherProduct['refused'] | null,
): ListingOtherProduct | null {
  const { refused: _, ...rest } = otherProductOf(listing) ?? {};
  return orNull({ ...rest, ...(refused == null ? {} : { refused }) });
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

/** Since when the listing is another product's than its archived watches followed, or null. */
export function anewOf(listing: Holds): Anew | null {
  return otherProductOf(listing)?.anew ?? null;
}

type Patch = Partial<ListingRow>;

/** What the listing is now, to be put back later. Only for one whose product number is known. */
const asItIs = (listing: ListingRow): Taken['before'] => ({
  id: listing.platformProductId as string,
  title: listing.title,
  sku: listing.sku,
  externalId: listing.externalId,
  condition: listing.condition,
  variant: listing.variant,
  identifiers: ListingReadIdentifiers.safeParse(listing.identifiers).data ?? null,
  variantsSeen: VariantsSeen.safeParse(listing.variantsSeen).data ?? null,
});

/**
 * The listing with the refused id for its own. `at`: no read made before the word is as late. A word on
 * top of one that holds keeps that one's way back: to what the listing was before the first.
 */
export function takeNumber(listing: ListingRow, id: string, at: string): Patch {
  const { refused: _, ...rest } = otherProductOf(listing) ?? {};
  if (takenNumber(listing) !== null) return { platformProductId: id, otherProduct: rest };
  return {
    platformProductId: id,
    otherProduct: { ...rest, taken: { at, before: asItIs(listing) } },
  };
}

/** The listing as it was before the word `taken`; `to` is the time of the last read made under it. */
export function takeNumberBack(listing: ListingRow, taken: Taken, to: string | null): Patch {
  const { id, ...before } = taken.before;
  const { apart: earlier, anew } = otherProductOf(listing) ?? {};
  const apart = to !== null && to >= taken.at ? { from: earlier?.from ?? taken.at, to } : earlier;
  return {
    platformProductId: id,
    ...before,
    otherProduct: orNull({
      ...(apart === undefined ? {} : { apart }),
      ...(anew === undefined ? {} : { anew }),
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

/**
 * The listing as the product a search found there: the result's title and SKU, and nothing else is known
 * of it. `at` is later than every read it has. Where it began anew before, the way back stays to what it
 * was before the first time.
 */
export function beginAnew(
  listing: ListingRow,
  { title, sku }: Pick<ListingRow, 'title' | 'sku'>,
  at: string,
): Patch {
  const { apart, anew } = otherProductOf(listing) ?? {};
  return {
    ...{ title, sku, externalId: null },
    ...{ condition: 'unknown', identifiers: null, variantsSeen: null },
    otherProduct: {
      ...(apart === undefined ? {} : { apart }),
      anew: { at, before: anew?.before ?? asItIs(listing) },
    },
  };
}

/** The listing as it was before it began anew, or null where it did not. */
export function asItWas(listing: ListingRow): ListingRow | null {
  const anew = anewOf(listing);
  if (anew === null) return null;
  const { id, ...before } = anew.before;
  return { ...listing, platformProductId: id, ...before };
}

/**
 * What a listing that began anew is once an answer is the first product's: what it was. `last` is the
 * time of the newest read stored before that answer. A person's word given meanwhile ends too. `apart`
 * ends at that newest read and not right before the answer, which would say on the card that a
 * person's word ended (rows.ts `wordEndedAt`).
 */
export function anewEnded(listing: ListingRow, last: string | null): Patch | null {
  const anew = anewOf(listing);
  if (anew === null) return null;
  const { id, ...before } = anew.before;
  const earlier = otherProductOf(listing)?.apart;
  const apart =
    last !== null && last >= anew.at ? { from: earlier?.from ?? anew.at, to: last } : earlier;
  return { platformProductId: id, ...before, otherProduct: apart === undefined ? null : { apart } };
}
