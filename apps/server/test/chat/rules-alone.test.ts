// P2-8d-f24: `identity_checked_by_rules_only` is said of a search only where it shows a listing as the
// very product and title rules alone decided that. It was said also where a barcode or a part number had
// decided every row, and the model told people that such a match was not confirmed.
import { MATCHER_VERSION } from '@agentic-dasher/core';
import { schema } from '@agentic-dasher/db';
import type { MatchRelation } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SHORT } from '../../src/chat/carried.ts';
import { specOf } from '../../src/search/model/judge.ts';
import type { JudgeRequest, ModelSteps } from '../../src/search/types.ts';
import { verdictKeys } from '../../src/sweep/identity.ts';
import { SEC } from '../search/harness.ts';
import { type Answer, Chat, urlOf } from './harness.ts';

const FIELD = 'identity_checked_by_rules_only';
const NAME = 'Acme ZX100';

let chat: Chat;
beforeEach(() => {
  chat = new Chat();
});
afterEach(() => chat.dispose());

/** A page whose own part number is the model asked for, and one that says the name in its title alone. */
const coded = (sticker: number, title = NAME) => ({
  read: {
    ...{ title, sticker },
    identifiers: { brand: 'Acme', mpn: 'ZX100', gtin: null, sku: null, externalId: null },
  },
});
const titled = (sticker: number, title = NAME) => ({ read: { title, sticker } });

type Pages = Readonly<Record<string, ReturnType<typeof coded> | ReturnType<typeof titled>>>;
async function search(pages: Pages, models?: Partial<ModelSteps>): Promise<Answer['json']> {
  chat.script(NAME, Object.fromEntries(Object.entries(pages).map(([s, p]) => [urlOf(s), p])));
  const services = models && { search: chat.world.build({ models }) };
  let answer: Answer | null = null;
  void chat.call('search_products', { query: NAME }, { services }).then((a) => {
    answer = a;
  });
  for (let t = 0; t < 90 * SEC && answer === null; t += 250) await chat.world.advance(250);
  if (answer === null) throw new Error('the tool did not answer');
  return (answer as Answer).json;
}
// biome-ignore lint/suspicious/noExplicitAny: a parsed tool result, read freely by the tests
type Json = any;
/** Who decided what of every row shown, by group. */
const decided = (json: Json) =>
  ['exact', 'substitute', 'used', 'set_apart'].flatMap((g) =>
    json[g].rows.map((r: Json) => `${r.match} by ${r.match_decided_by}`),
  );
/** Whether the tool says it, its record in a later turn, that record with no row left, and its stub. */
function says(json: Json) {
  const short = SHORT.search_products?.(json, () => ({}));
  if (short === undefined) throw new Error('no such tool');
  const all = [json, short.with(short.rows), short.with([]), short.stub];
  // Absent and not `false`: a model reads out what it is given.
  return all.map((r) => (Object.hasOwn(r, FIELD) ? r[FIELD] : 'absent'));
}
const SAID = [true, true, true, true];
const NOT_SAID = ['absent', 'absent', 'absent', 'absent'];

it('not where an identifier decided every match', async () => {
  const json = await search({ a: coded(9_000), b: coded(9_900) });
  expect(decided(json)).toEqual(['exact by identifier', 'exact by identifier']);
  expect(chat.search.get(json.search_id)?.result).toMatchObject({ rulesOnly: true });
  expect(says(json)).toEqual(NOT_SAID);
});

it('where one exact match among those of an identifier is by rules, the first offer or not', async () => {
  for (const [first, second] of [
    [coded(9_000), titled(9_900)],
    [titled(9_000), coded(9_900)],
  ] as const) {
    const json = await search({ a: first, b: second });
    expect(decided(json).sort()).toEqual(['exact by identifier', 'exact by rules']);
    expect(says(json)).toEqual(SAID);
  }
});

it('not where rules decided only that a listing is another product', async () => {
  const other = titled(4_000, 'Acme ZX200');
  const json = await search({ a: coded(9_000), b: other });
  expect(decided(json).sort()).toEqual(['exact by identifier', 'other_model by rules']);
  expect(says(json)).toEqual(NOT_SAID);
  const none = await search({ b: other });
  expect(decided(none)).toEqual(['other_model by rules']);
  expect(says(none)).toEqual(NOT_SAID);
});

it('not where a model decided, and where it left one to the rules it is said', async () => {
  const judge =
    (n: number) =>
    async ({ listings }: JudgeRequest) =>
      listings.slice(0, n).map(({ listingId }) => ({ listingId, relation: 'exact' as const }));
  const pages = { a: titled(9_000), b: titled(9_900) };
  const whole = await search(pages, { judge: judge(2) });
  expect(decided(whole)).toEqual(['exact by model', 'exact by model']);
  expect(says(whole)).toEqual(NOT_SAID);
  const part = await search(pages, { judge: judge(1) });
  expect(decided(part).sort()).toEqual(['exact by model', 'exact by rules']);
  expect(chat.world.run(part.search_id)?.result).toMatchObject({ rulesOnly: false });
  expect(says(part)).toEqual(SAID);
});

it('not where a person decided', async () => {
  const pages = { a: titled(9_000) };
  const first = await search(pages);
  expect(decided(first)).toEqual(['exact by rules']);
  expect(says(first)).toEqual(SAID);
  const relation: MatchRelation = 'exact';
  const { listing, store, matchVerdict } = schema;
  const [found] = chat.db.orm
    .select()
    .from(listing)
    .innerJoin(store, eq(store.id, listing.storeId))
    .all();
  if (found === undefined) throw new Error('nothing stored');
  chat.db.orm
    .insert(matchVerdict)
    .values({
      ...{ specFp: specOf(chat.world.intent(first.search_id)) },
      ...{ listingFp: verdictKeys(found.listing, found.store).primary, relation },
      ...{ differingAttrs: [], decidedBy: 'person', matcherVersion: MATCHER_VERSION },
      ...{ promptVersion: null, modelId: null, decidedAt: new Date().toISOString() },
    })
    .run();
  const json = await search(pages);
  expect(decided(json)).toEqual(['exact by person']);
  expect(says(json)).toEqual(NOT_SAID);
});

it('not where nothing was found, nor of a search with no result', async () => {
  const json = await search({});
  expect(json.headline.listing_id).toBeNull();
  expect(says(json)).toEqual(NOT_SAID);
  const none = SHORT.search_products?.({ search_id: 7, no_result: true }, () => ({}));
  expect([none?.with([]), none?.stub]).not.toContainEqual(
    expect.objectContaining({ [FIELD]: true }),
  );
});

it('of an older search by its rows, whatever the field said as it was stored', async () => {
  const code = await search({ a: coded(9_000) });
  const title = await search({ b: titled(9_000) });
  for (const stored of [true, false]) {
    // As the tool stored it before: the search's own `rulesOnly`.
    expect(says({ ...code, [FIELD]: stored }).slice(1)).toEqual(NOT_SAID.slice(1));
    expect(says({ ...title, [FIELD]: stored }).slice(1)).toEqual(SAID.slice(1));
  }
});
