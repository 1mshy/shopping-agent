// An exact the matcher takes back (S§5.4 "Two readings", P2-M1) on the alert path: the `unknown` of
// the two restricting rules is stored by the next read like any code verdict, in the place of the
// `exact` before it, and the search's option never reaches a sweep.
import { decideMatch, MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  askedOf,
  CODE_ONLY_VERSIONS,
  identityOf,
  saveCodeDecision,
  verdictKeys,
} from '../../src/sweep/identity.ts';
import { checkListing } from '../../src/sweep/index.ts';
import {
  Clock,
  depsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  readOf,
  storeRow,
  TempDb,
  watchRow,
} from './harness.ts';

let tmp: TempDb;
let clock: Clock;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
});
afterEach(() => tmp.dispose());

/** A name watch on a discovered listing with a stored `exact`; then a read that shows `title`. */
async function readAfterExact(name: string, title: string, storedUnder = MATCHER_VERSION) {
  const listingId = insertListing(tmp.db, clock, { storeId: insertStore(tmp.db) });
  tmp.db.orm.update(schema.listing).set({ title }).where(eq(schema.listing.id, listingId)).run();
  const watchId = insertWatch(tmp.db, clock);
  tmp.db.orm
    .update(schema.watch)
    .set({ kind: 'query', input: name })
    .where(eq(schema.watch.id, watchId))
    .run();
  follow(tmp.db, watchId, listingId, 'discovery');
  const rows = () => {
    const watch = watchRow(tmp.db, watchId);
    const listing = listingRow(tmp.db, listingId);
    const store = listing && storeRow(tmp.db, listing.storeId);
    const link = tmp.db.orm.select().from(schema.watchListing).get();
    if (!watch || !listing || !store || !link) throw new Error('rows missing');
    return { watch, listing, store, link };
  };
  const { watch, listing, store } = rows();
  const exact = { relation: 'exact', differingAttrs: [], decidedBy: 'rules', rule: 'x' } as const;
  saveCodeDecision(
    tmp.db,
    specFingerprint(askedOf(watch)),
    verdictKeys(listing, store),
    exact,
    clock.iso(),
  );
  tmp.db.orm.update(schema.matchVerdict).set({ matcherVersion: storedUnder }).run();
  const identity = () => identityOf(tmp.db, { ...rows(), versions: CODE_ONLY_VERSIONS });
  const before = identity();
  clock.advance(60_000);
  const read = readOf({ title });
  const deps = depsOf(tmp, clock, async () => ({
    kind: 'read',
    read,
    methods: [],
    candidates: read.candidates,
  }));
  expect((await checkListing(deps, listingId, { force: true })).outcome.kind).toBe('read');
  const current = tmp.db.orm
    .select()
    .from(schema.matchVerdict)
    .where(eq(schema.matchVerdict.matcherVersion, MATCHER_VERSION))
    .all();
  return { before, after: identity(), current, asked: askedOf(watch) };
}

const SHORTER = ['Acme ZX440T', 'Blender Acme, ZX440', 'code_shorter'] as const;
const LOOSE = ['Acme NV900', 'Acme SSD M.2, NV900T', 'loosely_named'] as const;

describe('an exact that is taken back', () => {
  it.each([SHORTER, LOOSE])('"%s" on "%s" (%s) replaces the stored exact', async (...row) => {
    const [name, title, rule] = row;
    const { before, after, current, asked } = await readAfterExact(name, title);
    const listing = { title, brand: null, mpn: null, gtin: null, variant: {}, url: null };
    expect(decideMatch({ asked, listing }).rule).toBe(rule);
    expect(before.confirmed).toBe(true);
    expect(current).toMatchObject([{ relation: 'unknown', decidedBy: 'rules' }]);
    expect(after).toMatchObject({ confirmed: false, relation: 'unknown', by: 'rules' });
  });

  it('an exact stored by the matcher before it does not count, before the read or after', async () => {
    const [name, title] = SHORTER;
    const { before, after } = await readAfterExact(name, title, 'matcher-t12.4');
    expect(before).toMatchObject({ confirmed: false, by: null });
    expect(after).toMatchObject({ confirmed: false, relation: 'unknown', by: 'rules' });
  });
});

describe('a rejection the search would open', () => {
  it('is stored as the rejection it is', async () => {
    const { after, current } = await readAfterExact('Acme NV90 SSD', 'Acme NV90 M.2 SSD');
    expect(current).toMatchObject([{ relation: 'other_model', decidedBy: 'rules' }]);
    expect(after).toMatchObject({ confirmed: false, relation: 'other_model' });
  });
});
