// P2-C4: a page that states used goods is read as "used". What the chat's tools, its records of
// earlier calls and its placeholders say of it: the page's own word, as of the read that stated it,
// with what the title says beside it and never in its place. Through runs with a scripted model.
import type { ChatPriced } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { A, urlOf } from './harness.ts';
import { asks, lastReply, says, Talk } from './run-harness.ts';

const HOUR = 3_600_000;
const QUERY = 'Acme Zed';

let t: Talk;
let id: number;
beforeEach(async () => {
  t = new Talk();
  id = await t.open();
});
afterEach(() => t.dispose());

const search = asks([['search_products', { query: QUERY }]]);
const look = (listing: number) => asks([['get_listing', { listing_id: listing }]]);
const idOf = (host: string) => t.listing(urlOf(host)).id;
/** The one at 100.00 states used goods, a dearer one new goods. */
function pages(title: string) {
  t.script(QUERY, {
    [urlOf('a')]: { read: { title, condition: 'used', sticker: 10_000 } },
    [urlOf('b')]: { read: { title: 'Acme Zed kettle', condition: 'new', sticker: 12_000 } },
  });
}
const priced = (view: Parameters<typeof lastReply>[0]) =>
  lastReply(view).segments.find((s): s is Extract<typeof s, ChatPriced> => s.kind === 'price');

describe('a listing whose page states used goods', () => {
  it.each([
    ['Acme Zed kettle', null],
    ['Acme Zed kettle (Open Box)', 'open_box'],
  ])('is told as used, and its title %s beside it', async (title, inTitle) => {
    pages(title);
    await t.ask(id, 'find it', search, says('Found.'));
    const l = idOf('a');
    const readAt = String(t.search.get(1)?.createdAt).slice(0, 13);
    const [found] = t.results(1);
    expect(found.used.rows).toMatchObject([
      { listing_id: l, condition: 'used', title_condition: inTitle },
    ]);
    expect(found.headline).toMatchObject({ listing_id: idOf('b'), condition: 'new' });
    await t.world.advance(HOUR * 5);
    const view = await t.ask(id, 'and that one?', look(l), says(`It is {price:${l}}.`));
    const [looked] = t.results(t.requests.length - 1);
    expect(looked).toMatchObject({
      condition_when_read: 'used',
      condition_read_at: expect.stringContaining(readAt),
      last_search: { title_condition: inTitle },
    });
    // Its price stands with the condition that read stated, and what the search made of its title.
    expect(priced(view)).toMatchObject({
      read: { condition: 'used', readAt: looked.condition_read_at },
      judged: { titleCondition: inTitle },
    });
  });

  it('is told by the newest read that states one, an earlier answer as it was', async () => {
    pages('Acme Zed kettle');
    await t.ask(id, 'find it', search, says('Found.'));
    const l = idOf('a');
    await t.ask(id, 'and that one?', look(l), says(`{price:${l}}`));
    const at = (await t.read(id)).messages.length - 1;
    const watch = t.watches.create(A, { input: urlOf('a') }).watch.id;
    await t.watches.runLookup(watch);
    await t.world.advance(HOUR);
    t.swept(l, { effective: 10_000, statedCondition: 'unknown' });
    await t.world.advance(HOUR);
    const now = async () => {
      await t.ask(id, 'and now?', look(l), says('Ok.'));
      const { condition_when_read: is, condition_read_at: read } = t.results(
        t.requests.length - 1,
      )[0];
      return [is, read];
    };
    // A read that stated none leaves it, with the time of the one that did.
    const [is, stated] = await now();
    expect(is).toBe('used');
    const later = new Date(t.world.clock.ms).toISOString();
    t.swept(l, { effective: 10_000, statedCondition: 'new' });
    expect(await now()).toEqual(['new', later]);
    expect(later > stated).toBe(true);
    const message = (await t.read(id)).messages[at];
    expect(message?.author === 'assistant' && message.segments[0]).toMatchObject({
      read: { condition: 'used', readAt: stated },
    });
  });

  it('is named in the record of an earlier call, whole or cut short', async () => {
    pages('Acme Zed kettle');
    await t.ask(id, 'find it', search, look(1), look(2), says('Found.'));
    const l = idOf('a');
    /** What the next turn is given of the looks so far: the names under which each says "used". */
    async function carried() {
      t.requests.length = 0;
      await t.ask(id, 'and?', says('Ok.'));
      const records = (t.requests[0]?.messages ?? []).flatMap((m) =>
        m.role === 'tool_result' ? [JSON.parse(m.content)] : [],
      );
      const looks = records.filter((r) => 'listing_id' in r && !('search_id' in r));
      return looks.map((r) => ({
        listing: r.listing_id,
        cut: 'cut_to_fit' in r,
        used: Object.keys(r).filter((key) => r[key] === 'used'),
      }));
    }
    // As of then (P2-8d-f18), and as one that was once a read has stated another.
    const both = (cut: boolean, name = 'cond_then') =>
      [1, 2].map((listing) => ({ listing, cut, used: listing === l ? [name] : [] }));
    expect(await carried()).toEqual(both(false));
    // Six answers more: with the three before and the question, they go along in twenty messages.
    for (const k of 'abcdef') {
      const query = `Acme Other ${k}`;
      const hosts = Array.from({ length: 8 }, (_, i) => urlOf(`shop-${i}-${k}`));
      const read = { read: { title: `${query} kettle, black, new` } };
      t.script(query, Object.fromEntries(hosts.map((url) => [url, read])));
      await t.ask(id, 'more', asks([['search_products', { query }]]), says('Found.'));
    }
    expect(await carried()).toEqual(both(true));
    await t.world.advance(HOUR);
    t.swept(l, { effective: 10_000, statedCondition: 'new' });
    expect(await carried()).toEqual(both(true, 'cond_was'));
  });
});
