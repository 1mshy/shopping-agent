// P2-8d-f3: where searches made different things of one listing, the price of a reply stands with all
// that they said, each with its search, and never with one search's word alone. Each case through a run
// with a scripted model and the read route.
import { schema } from '@agentic-dasher/db';
import type { ChatPriced, ChatSegment } from '@agentic-dasher/shared';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SEC } from '../search/harness.ts';
import { A, B, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

const HOUR = 3_600 * SEC;
const NO_REFS = { searchRunIds: [], proposalIds: [] };
const PAGES = {
  a: { title: 'Sonex XM4', sticker: 90_000 },
  b: { title: 'Sonex XM4', sticker: 95_000 },
};

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

const script = (query: string, pages: Record<string, object>) =>
  t.script(
    query,
    Object.fromEntries(Object.entries(pages).map(([host, read]) => [urlOf(host), { read }])),
  );
/** A finished search on the search page, and an hour after it. */
async function onPage(query: string, pages: Record<string, object> = PAGES, profileId = A) {
  script(query, pages);
  const started = t.search.start({ input: query, profileId, origin: 'user' });
  if (!started.ok) throw new Error(started.code);
  await t.world.finish(started.searchRunId);
  await t.world.advance(HOUR);
  return started.searchRunId;
}
/** The same by the chat's own tool, its answer naming the first offer alone. */
async function inChat(query: string, pages: Record<string, object> = PAGES) {
  script(query, pages);
  const search = t.searchRows().length + 1;
  await t.ask(
    id,
    `find ${query}`,
    asks([['search_products', { query }]]),
    says(`{headline:${search}}`),
  );
  await t.world.advance(HOUR);
  return search;
}
/** A listing's row in a stored search, with this in it. */
function changed(search: number, listingId: number, its: object) {
  const result = structuredClone(t.search.get(search)?.result) as unknown as {
    result: { groups: Record<string, { listingId: number }[]>; apart: { listingId: number }[] };
  };
  const { groups, apart } = result.result;
  for (const row of [...Object.values(groups).flat(), ...apart]) {
    if (row.listingId === listingId) Object.assign(row, its);
  }
  const { searchRun } = schema;
  t.db.orm
    .update(searchRun)
    .set({ result: result as never })
    .where(eq(searchRun.id, search))
    .run();
}
const idOf = (host: string) => t.listing(urlOf(host)).id;
const look = (listing: number) => asks([['get_listing', { listing_id: listing }]]);
const pricedIn = (segments: readonly ChatSegment[]) =>
  segments.flatMap((s): ChatPriced[] =>
    s.kind === 'price' ? [s] : s.kind === 'headline' && s.offer !== null ? [s.offer] : [],
  );
const shown = async (...steps: Parameters<Talk['ask']>[2][]) =>
  pricedIn(lastReply(await t.ask(id, 'and that one?', ...steps)).segments);
const pinsNow = () => {
  const last = t.store.messages(A, id)?.at(-1);
  return last?.author === 'assistant' ? last.pins : null;
};

describe('a price stands with what every search made of its listing', () => {
  it('in a reply whose run called no tool, of a listing no earlier reply named', async () => {
    const first = await inChat('Sonex XM4');
    const l = idOf('b');
    const second = await onPage('Sonex XM5');
    // The model has search 1's row alone, by which it is the XM4.
    expect(await shown(says(`Yes, {listing:${l}} is that one, for {price:${l}}.`))).toMatchObject([
      {
        judged: { searchId: second, relation: 'other_model', sameRead: true },
        alsoJudged: [{ searchId: first, relation: 'exact', apart: null, sameRead: false }],
      },
    ]);
  });

  it('in a reply written after a look, which gave the model both', async () => {
    const first = await inChat('Sonex XM4');
    const second = await inChat('Sonex XM5');
    const l = idOf('b');
    expect(await shown(look(l), says(`{price:${l}}`))).toMatchObject([
      {
        judged: { searchId: second, relation: 'other_model' },
        alsoJudged: [{ searchId: first, relation: 'exact' }],
      },
    ]);
    const { searches } = t.results(t.requests.length - 1)[0];
    expect(searches.map((s: { match: string }) => s.match)).toEqual(['other_model', 'exact']);
  });

  it('in a reply that keeps an earlier one’s pin: the read and the judgement stay, the later is added', async () => {
    const first = await inChat('Sonex XM4');
    const l = idOf('b');
    const [before] = await shown(look(l), says(`{price:${l}}`));
    expect(before).not.toHaveProperty('alsoJudged');
    const second = await onPage('Sonex XM5', { b: { title: 'Sonex XM4', sticker: 80_000 } });
    const [late] = await shown(says(`{price:${l}}`));
    expect(late).toEqual({
      ...before,
      alsoJudged: [
        expect.objectContaining({ searchId: second, relation: 'other_model', sameRead: false }),
      ],
    });
    expect(late?.judged?.searchId).toBe(first);
    // What was added is no part of what is kept: with the same said again it is made anew.
    await onPage('Sonex XM5', { b: { title: 'Sonex XM5', sticker: 80_000 } });
    const [last] = await shown(says(`{price:${l}}`));
    expect(last).toEqual(before);
  });

  it('nothing is added where they say the same, and nothing of a listing named without a price', async () => {
    await inChat('Sonex XM4');
    const l = idOf('b');
    await onPage('Sonex XM4 headphones');
    const [agreed] = await shown(says(`{price:${l}}`));
    expect(agreed).toMatchObject({ judged: { relation: 'exact' } });
    expect(agreed).not.toHaveProperty('alsoJudged');
    await onPage('Sonex XM5');
    await t.ask(id, 'where?', says(`{listing:${l}} at {store:${l}}`));
    expect(JSON.stringify(pinsNow())).not.toContain('alsoJudged');
    expect(await shown(says(`{price:${l}}`))).toMatchObject([{ alsoJudged: [{}] }]);
    // Nor is it carried from a reply that had a price to one that has none.
    await t.ask(id, 'where?', says(`{listing:${l}} at {store:${l}}`));
    expect(JSON.stringify(pinsNow())).not.toContain('alsoJudged');
  });

  it('a class of its title, which a row from before that was kept does not have', async () => {
    const first = await inChat('Sonex XM4', { b: { title: 'Sonex XM4 for parts' } });
    const l = idOf('b');
    changed(first, l, { titleCondition: undefined });
    const [before] = await shown(says(`{price:${l}}`));
    expect(before).toMatchObject({ judged: { searchId: first, titleCondition: null } });
    const second = await onPage('Sonex XM4 headphones', { b: { title: 'Sonex XM4 for parts' } });
    expect(await shown(says(`{price:${l}}`))).toMatchObject([
      {
        judged: { searchId: first, titleCondition: null },
        alsoJudged: [{ searchId: second, titleCondition: 'for_parts' }],
      },
    ]);
  });

  it('of the same words searched twice the newer speaks, as in a look', async () => {
    await onPage('Sonex XM5');
    const l = idOf('b');
    const newer = await onPage('SONEX xm5', { b: { title: 'Sonex XM5', sticker: 80_000 } });
    await onPage('Sonex XM4');
    const [pin] = await shown(look(l), says(`{price:${l}}`));
    const said = [pin?.judged, ...(pin?.alsoJudged ?? [])].map((j) => j?.searchId);
    const { searches } = t.results(t.requests.length - 1)[0];
    expect(said).not.toContain(newer - 1);
    expect(searches.map((x: { by_search: number }) => x.by_search)).not.toContain(newer - 1);
  });

  it('nothing of another profile’s search, nor of one that ends later', async () => {
    await inChat('Sonex XM4');
    const l = idOf('b');
    await onPage('Sonex XM5', PAGES, B);
    const before = await shown(says(`{price:${l}}`));
    expect(before[0]).not.toHaveProperty('alsoJudged');
    const at = (t.store.messages(A, id)?.length ?? 0) - 1;
    await onPage('Sonex XM5');
    const message = (await t.read(id)).messages[at];
    expect(message?.author === 'assistant' && pricedIn(message.segments)).toEqual(before);
  });

  it('with a headline’s price too, beside what its own search made of it', async () => {
    const first = await inChat('Sonex XM4');
    const second = await onPage('Sonex XM5');
    expect(await shown(says(`{headline:${first}}`))).toMatchObject([
      {
        judged: { searchId: first, relation: 'exact', sameRead: true },
        alsoJudged: [{ searchId: second, relation: 'other_model', sameRead: false }],
      },
    ]);
    // With the headline's price alone: the listing's own pin, of no price, holds nothing of it.
    const offer = pinsNow()?.headlines[0]?.offer?.listingId;
    await shown(says(`{listing:${offer}}: {headline:${first}}`));
    expect(pinsNow()).toMatchObject({ headlines: [{ offer: { alsoJudged: [{}] } }] });
    expect(pinsNow()?.listings[0]).not.toHaveProperty('alsoJudged');
    // Made anew with a headline too: with the same said again nothing is left of it.
    await onPage('Sonex XM5', { a: { title: 'Sonex XM5', sticker: 90_000 } });
    const [last] = await shown(says(`{headline:${first}}`));
    expect(last).toMatchObject({ judged: { searchId: first, relation: 'exact' } });
    expect(last).not.toHaveProperty('alsoJudged');
  });

  it('however many searches have run since', async () => {
    const run = schema.searchRun;
    const first = await inChat('Sonex XM4');
    const l = idOf('b');
    const second = await onPage('Sonex XM5');
    const row = t.db.orm.select().from(run).where(eq(run.id, second)).get();
    if (row === undefined) throw new Error('no search');
    const { id: _, ...copy } = row;
    for (let i = 0; i < 300; i++) {
      t.db.orm
        .insert(run)
        .values({ ...copy, input: `Sonex stand ${i}` })
        .run();
    }
    expect(await shown(says(`{price:${l}}`))).toMatchObject([
      {
        judged: { searchId: second + 300, relation: 'other_model' },
        alsoJudged: [{ searchId: first, relation: 'exact' }],
      },
    ]);
  });

  it('with a watch’s price that was first shown before any search held the listing', async () => {
    const watch = t.watches.create(A, { input: urlOf('b') }).watch.id;
    await t.watches.runLookup(watch);
    const l = idOf('b');
    t.swept((await onPage('Sonex XM5', PAGES, B)) && l, { effective: 70_000 });
    const list = asks([['list_watches', {}]]);
    const [alone] = await shown(list, says(`{price:${l}}`));
    expect(alone).toMatchObject({ judged: null });
    expect(alone).not.toHaveProperty('alsoJudged');
    const search = await onPage('Sonex XM5');
    const [late] = await shown(says(`{price:${l}}`));
    expect(late).toEqual({
      ...alone,
      alsoJudged: [expect.objectContaining({ searchId: search, relation: 'other_model' })],
    });
  });

  it('loses no reply over another search’s row that cannot be kept', async () => {
    const first = await inChat('Sonex XM4');
    const l = idOf('b');
    await onPage('Sonex XM5');
    const last = await onPage('Sonex XM6');
    // Of a later version, a reason this one does not know: that search says nothing here.
    changed(first + 1, l, { apart: 'of_a_later_version' });
    // A read that is gone, or is another listing's: what the search said stays, of no known read.
    changed(first, l, { observationId: 999_999 });
    const [pin] = await shown(says(`{price:${l}}`));
    expect(pin).toMatchObject({
      judged: { searchId: last },
      alsoJudged: [{ searchId: first, relation: 'exact', sameRead: false }],
    });
    expect(pin?.alsoJudged).toHaveLength(1);
  });

  it('is sent to no model, and stored only as true', async () => {
    await inChat('Sonex XM4');
    const l = idOf('b');
    await onPage('Sonex XM5');
    const theirs = await onPage('Sonex XM5', PAGES, B);
    await t.ask(id, 'and that one?', says(`{price:${l}}`));
    const pins = pinsNow();
    const [pin] = pins?.listings ?? [];
    const [other] = pin?.alsoJudged ?? [];
    if (!pins || !pin || !other) throw new Error('no other search');
    await t.ask(id, 'and?', says('Yes.'));
    expect(JSON.stringify(t.requests)).not.toMatch(/alsoJudged/);
    t.store.appendUser(A, id, 'hi');
    const add = (its: object) => () =>
      t.store.appendAssistant(A, id, {
        ...{ text: 'x', runId: null, refs: NO_REFS },
        pins: { ...pins, listings: [{ ...pin, alsoJudged: [{ ...other, ...its }] }] },
      });
    const [elsewhere] = t.db.orm
      .select()
      .from(schema.priceObservation)
      .where(eq(schema.priceObservation.listingId, idOf('a')))
      .all();
    for (const its of [{ searchId: theirs }, { observationId: elsewhere?.id }, { price: 1 }]) {
      expect(add(its), JSON.stringify(its)).toThrow();
    }
    expect(add({})()).toMatchObject({ pins });
  });
});
