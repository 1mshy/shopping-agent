// P2-J2: the judge's confirmation is the search's alone. A watch, its lookup and its sweep keep the
// code tiers' identity (S§5.4 "Verdict cache"): nothing on that path loads the judge's code, so there
// is no call to it and no wait on it, and what the judge said of a row in a search changes nothing.
import { decideMatch, MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CODE_ONLY_VERSIONS, identityOf, verdictKeys } from '../../src/sweep/identity.ts';
import { checkListing } from '../../src/sweep/index.ts';
import { type Candidate, createWatchService } from '../../src/watches/index.ts';
import { CA, Clock, depsOf, eventsOf, PROFILE, readOf, TempDb } from './harness.ts';

/** The modules of the judge that were loaded; each is a stand-in with nothing in it. */
const loaded = vi.hoisted(() => [] as string[]);
vi.mock('../../src/search/judged.ts', () => {
  loaded.push('judged');
  return {};
});
vi.mock('../../src/search/model/judge.ts', () => {
  loaded.push('judge');
  return {};
});
vi.mock('../../src/search/model/steps.ts', () => {
  loaded.push('steps');
  return {};
});

const NAME = 'Acme NV900 SSD';
const FOUND: Candidate = {
  ...{ url: 'https://shop.example.ca/products/nv900', storeHost: 'shop.example.ca' },
  ...{ marketPrefix: '', title: NAME, brand: null, mpn: null, sku: null, gtin: null, variant: {} },
};

let tmp: TempDb;
let clock: Clock;
let service: ReturnType<typeof createWatchService>;
beforeEach(() => {
  tmp = new TempDb();
  clock = new Clock();
  service = createWatchService({
    ...{ db: tmp.db, now: clock.now, market: () => CA },
    discover: async () => [FOUND],
  });
});
afterEach(() => tmp.dispose());

async function watch(input: string) {
  const { watch: made } = service.create(PROFILE, {
    ...{ input, targetPrice: { amountMinor: 12_000, currency: 'CAD' } },
  });
  await service.runLookup(made.id);
  const row = service.get(PROFILE, made.id).listings[0];
  if (row === undefined) throw new Error('no listing');
  return { id: made.id, listingId: row.listingId, role: row.role };
}
const sweep = (listingId: number) => {
  const read = readOf({ title: NAME });
  const result = { kind: 'read', read, methods: [], candidates: read.candidates } as const;
  return checkListing(
    depsOf(tmp, clock, async () => result),
    listingId,
    { force: true },
  );
};

/** What the judge would have written of this listing in a search for the watch's product. */
function judgeSaid(listingId: number, relation: 'variant' | 'unknown') {
  const row = tmp.db.orm
    .select()
    .from(schema.listing)
    .innerJoin(schema.store, eq(schema.store.id, schema.listing.storeId))
    .where(eq(schema.listing.id, listingId))
    .get();
  if (row === undefined) throw new Error('no listing');
  tmp.db.orm
    .insert(schema.matchVerdict)
    .values({
      specFp: specFingerprint({ ...ASKED }),
      listingFp: verdictKeys(row.listing, row.store).primary,
      ...{ relation, differingAttrs: [], decidedBy: 'model', matcherVersion: MATCHER_VERSION },
      ...{ promptVersion: 'search-judge-1', modelId: 'm', decidedAt: clock.iso() },
    })
    .run();
  return row;
}
const ASKED = {
  ...{ name: NAME, brand: null, model: null, mpn: null, gtin: null },
  ...{ mustHave: [], packQuantity: null },
};

it('the listing is exact by the title rules alone, the kind a search sends to the judge', () => {
  expect(decideMatch({ asked: ASKED, listing: { ...FOUND } })).toMatchObject({
    relation: 'exact',
    decidedBy: 'rules',
  });
});

it.each(['variant', 'unknown'] as const)(
  'a name watch tracks and alerts on it by the rules, though the judge said %s in a search',
  async (relation) => {
    const { id, listingId, role } = await watch(NAME);
    expect(role).toBe('tracked');
    const { listing, store } = judgeSaid(listingId, relation);
    await sweep(listingId);
    expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', watchId: id, listingId }]);
    const w = tmp.db.orm.select().from(schema.watch).where(eq(schema.watch.id, id)).get();
    const link = tmp.db.orm.select().from(schema.watchListing).get();
    if (w === undefined || link === undefined) throw new Error('no watch');
    for (const versions of [
      CODE_ONLY_VERSIONS,
      { ...CODE_ONLY_VERSIONS, promptVersion: 'search-judge-1', modelId: 'm' },
    ]) {
      expect(identityOf(tmp.db, { watch: w, link, listing, store, versions })).toMatchObject({
        ...{ confirmed: true, relation: 'exact', by: 'rules' },
      });
    }
    expect(loaded).toEqual([]);
  },
);

it('a watch made from its link is the person’s word, and nothing is asked', async () => {
  const { id, listingId, role } = await watch(FOUND.url);
  expect(role).toBe('tracked');
  await sweep(listingId);
  expect(eventsOf(tmp.db)).toMatchObject([{ kind: 'price_drop', watchId: id, listingId }]);
  expect(loaded).toEqual([]);
});
