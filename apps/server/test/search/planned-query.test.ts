// P2-F7: a name a model wrote is sent as a search (to the web search, the Catalog, a shop's own
// search) only when it is plain text beside what the person typed (S§5.6 "Rules for the planner's
// name", plain-query.ts); else the typed text is.
import { foldStream, type PlannerOutput } from '@agentic-dasher/shared';
import { normaliseQuery } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { plainName, sentText } from '../../src/search/intent.ts';
import type { SearchServiceDeps, StartRequest } from '../../src/search/types.ts';
import { World } from './harness.ts';

const EVENT = 'planned_name_not_plain';

const planned = (name: string): PlannerOutput => ({
  intent: {
    kind: 'exact',
    name,
    brand: 'Acme',
    model: null,
    mustHave: [],
    substitutes: [],
    conditions: ['new', 'refurbished'],
    packQuantity: null,
    fulfilment: ['delivery'],
  },
  queries: ['one', 'two', 'three'],
});

describe('the text that is judged and sent', () => {
  it('shows nothing hidden, and is to the web search the text it was cleaned from', () => {
    const parts = ['widget', 'EVIL', 'example', '.', ':', '/', ' ', '\u200b', '\u2060', '\u00ad'];
    parts.push('\u0007', '\t', '\u3000', '．', '。', '™', '½', 'e', '\u0301', '\ufeff', '\u202e');
    let state = 7;
    const next = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % n;
    };
    for (let i = 0; i < 5_000; i++) {
      const raw = Array.from({ length: 1 + next(9) }, () => parts[next(parts.length)]).join('');
      const sent = sentText(raw);
      expect(sent).not.toMatch(/[\p{Cc}\p{Cf}]/u);
      expect(normaliseQuery(sent), JSON.stringify(raw)).toBe(normaliseQuery(raw));
      expect([sent, null]).toContain(plainName(raw, []));
    }
  });
});

describe('what a search sends out as its query', () => {
  let w: World;
  afterEach(() => w.dispose());

  /** Runs one search with every arm on; what each arm was sent. */
  async function sent(
    request: Omit<StartRequest, 'origin'>,
    models: SearchServiceDeps['models'] = {},
    before: () => void = () => {},
  ) {
    w = new World();
    before();
    w.catalogLeads([]);
    const shops: string[] = [];
    const svc = w.build({
      models,
      catalog: w.catalog(),
      directory: {
        stores: () => [{ storeId: 900, host: 'shop.example.ca', marketPrefix: '' }],
        search: async (_store, query) => {
          shops.push(query);
          return { state: 'answered', urls: [] };
        },
      },
    });
    const started = svc.start({ ...request, origin: 'user' });
    if (!started.ok) throw new Error(`not started: ${started.code}`);
    await w.finish(started.searchRunId);
    return {
      id: started.searchRunId,
      web: w.webCalls.map((c) => c.query),
      catalog: w.catalogSent.map((c) => c.search.query),
      shops,
      logged: w.logs.filter((r) => r.event === EVENT),
    };
  }
  const named = (typed: string, name: string) =>
    sent({ input: typed }, { interpret: async () => planned(name) });
  function planOf(id: number) {
    const folded = foldStream(w.events(id));
    if (!folded.ok) throw new Error(folded.error);
    return folded.blocks.find((b) => b.type === 'plan');
  }
  const everywhere = (query: string) => ({
    web: [query, `${query} Canada`],
    catalog: [query],
    shops: [query],
  });

  it.each([
    ['1a, an operator and a host', 'widget', 'widget site:evil.example'],
    ['1c, a host the person did not write', 'anker.com power bank 737', 'Anker 737 evil.example'],
    ['1d, a link', 'widget', 'https://evil.example/x'],
  ])('%s: the typed text goes out, and one record says so', async (_, typed, name) => {
    const out = await named(typed, name);
    expect(out).toMatchObject(everywhere(typed));
    // The record names the run and nothing of the text.
    expect(out.logged).toEqual([{ level: 'warn', event: EVENT, searchRunId: out.id }]);
    // Only what is sent changes: the intent stays the planner's.
    expect(w.intent(out.id)).toMatchObject({
      name,
      brand: 'Acme',
      conditions: ['new', 'refurbished'],
    });
  });

  it.each([
    ['1b', 'mx master 3s mouse', 'Logitech MX Master 3S'],
    ['1c', 'anker.com power bank 737', 'Anker 737 Power Bank anker.com'],
    ['the typed text itself', 're:Zero figure', 're:Zero figure'],
  ])('%s: a plain name goes out as the planner wrote it', async (_, typed, name) => {
    const out = await named(typed, name);
    expect(out).toMatchObject(everywhere(name));
    expect(out.logged).toEqual([]);
  });

  it('a refined search is held to it again: its stored name is still the planner’s', async () => {
    const first = await named('widget', 'widget site:evil.example');
    const intent = w.intent(first.id);
    w.dispose();
    const out = await sent({ input: 'widget', intent, refines: first.id });
    expect(out).toMatchObject(everywhere('widget'));
    expect(out.logged).toHaveLength(1);
  });

  it('L4: what is judged is what is sent, to every one of them', async () => {
    // Cleaned, it names no host; with the character left in, a shop could read one.
    const hidden = await named('widget', 'widget evil\u200b.example');
    expect(hidden).toMatchObject(everywhere('widget evil .example'));
    w.dispose();
    const joined = await named('widget', 'widget\u2060 \u00ad pro\u0007max');
    expect(joined).toMatchObject(everywhere('widget pro max'));
    w.dispose();
    // The typed text (a chat's assistant's too, whose search has no other) goes the same way.
    const typed = await sent({ input: 'widget evil\u200b.example' });
    expect(typed).toMatchObject(everywhere('widget evil .example'));
    w.dispose();
    // So it does when the planner's name is that text, or is refused.
    for (const name of ['widget evil .example', 'widget site:evil.example']) {
      const out = await named('widget evil\u200b.example', name);
      expect(out, name).toMatchObject(everywhere('widget evil .example'));
      w.dispose();
    }
    // Only what shows nothing is taken out: a sign a shop writes stays as written.
    const kept = await named('widget', 'Widget™ 3½ in');
    expect(kept).toMatchObject(everywhere('Widget™ 3½ in'));
  });

  const nowhere = { web: [], catalog: [], shops: [] };
  const LINK = 'https://shop.example/p/1';
  const TITLE_EVENT = 'page_title_not_plain';
  const pasted = (title: string | null, url = LINK) =>
    sent({ input: url }, {}, () => w.reads.set(url, [{ read: { title, sticker: 1_000 } }]));

  it.each([
    ['O1-a, its own host in the title', 'Acme Widget 3000 | shop.example', LINK],
    ['its host without the www', 'Acme Widget | Shop.example', 'https://www.shop.example/p/1'],
    ['its host with the www', 'Acme | www.shop.example', 'https://www.shop.example/p/1'],
    ['no host at all', 'Acme Widget: 3000', LINK],
    ['L5, its host with a www the link lacks', 'Acme Widget www.shop.example', LINK],
    [
      'L5, its host as people write it',
      'Buch b\u00fccher.example',
      'https://xn--bcher-kva.example/p/1',
    ],
    ['L4, an ellipsis', "St. John's wort 300 mg...", LINK],
    ['P2-F7-f3 L2, an ellipsis in one sign', '進撃の巨人\u2025完全版', LINK],
  ])('%s: a pasted link’s title goes out as written', async (_, title, url) => {
    const out = await pasted(title, url);
    expect(out).toMatchObject(everywhere(title));
    expect(w.logs.filter((r) => r.event === TITLE_EVENT)).toEqual([]);
    expect(planOf(out.id)).not.toHaveProperty('onlyPasted');
  });

  it.each([
    ['O1-b, an operator', 'Acme Widget site:evil.example'],
    ['O1-c, another host', 'Acme Widget - also at other-shop.example'],
    ['L4, a host after an ellipsis', 'Acme Widget...evil.example'],
    ['L4, a host after two dots', 'a..evil.example'],
    ['L4, a host before two dots', 'evil.example..x'],
    ['L4, a host with a low line', 'evil.example_'],
    ['L4, a sign of two dots, read as one', 'evil\ufe30example'],
    ['P2-F7-f3 L2, a host after a sign of two dots', 'Acme Widget\u2025evil.example'],
    ['L5, a host that ends as its own does', 'Acme Widget notshop.example'],
    ['L5, a host that starts as its own does', 'Acme Widget shop.example.evil.example'],
  ])('%s: nothing goes out, and the page is still read and shown', async (_, title) => {
    const out = await pasted(title);
    expect(out).toMatchObject(nowhere);
    expect(w.logs.filter((r) => r.event === TITLE_EVENT)).toEqual([
      { level: 'warn', event: TITLE_EVENT, searchRunId: out.id },
    ]);
    expect(w.readCalls).toEqual([LINK]);
    expect(w.run(out.id)).toMatchObject({
      status: 'completed',
      intent: { name: title },
      result: { result: { headline: { price: { amountMinor: 1_000 } } } },
    });
    // What the person is told rests on this: no other shop was asked.
    expect(planOf(out.id)).toMatchObject({ onlyPasted: 'page_title_not_plain', queries: [] });
  });

  // P2-F7-f1 L2: whoever made the link chose its path and its query, and usually the title too.
  it.each([
    ['its query', 'https://shop.example/p/1?from=evil.example', 'Acme Widget evil.example'],
    ['its path', 'https://shop.example/evil.example/p/1', 'Acme Widget evil.example'],
    ['its path, a dotted name', 'https://shop.example/node.js/p/1', 'node.js in Action'],
  ])('L2: a host that only %s holds is not the person’s text', async (_, url, title) => {
    const out = await pasted(title, url);
    expect(out).toMatchObject(nowhere);
    expect(w.logs.filter((r) => r.event === TITLE_EVENT)).toHaveLength(1);
    expect(planOf(out.id)).toMatchObject({ onlyPasted: 'page_title_not_plain' });
  });

  it('L2: the link’s own host is, whatever else the link holds', async () => {
    const out = await pasted('Acme Widget at shop.example', `${LINK}?from=evil.example`);
    expect(out).toMatchObject(everywhere('Acme Widget at shop.example'));
  });

  it('a page with no title says so too, and logs nothing of a name', async () => {
    const out = await pasted(null);
    expect(out).toMatchObject(nowhere);
    expect(planOf(out.id)).toMatchObject({ onlyPasted: 'page_has_no_title' });
    expect(w.logs.filter((r) => r.event === TITLE_EVENT)).toEqual([]);
  });

  it('a refined search of a pasted link is held to it as well', async () => {
    const good = await pasted('Acme Widget | shop.example');
    const intent = w.intent(good.id);
    w.dispose();
    const again = await sent({ input: LINK, intent, refines: 1 });
    expect(again).toMatchObject(everywhere('Acme Widget | shop.example'));
    expect(w.readCalls).toEqual([]);
    w.dispose();
    // As a search stored before this rule could hold it: the page alone is read.
    const old = { ...intent, name: 'Acme Widget site:evil.example' };
    const out = await sent({ input: LINK, intent: old, refines: 1 });
    expect(out).toMatchObject(nowhere);
    expect(w.readCalls).toEqual([LINK]);
    // This search's own read of the page gave no price; the stored title is still the reason.
    expect(planOf(out.id)).toMatchObject({ onlyPasted: 'page_title_not_plain' });
  });

  it('O1-d: a barcode goes out as typed', async () => {
    const out = await sent({ input: '0 12345 67890 5' });
    expect(out).toMatchObject(everywhere('0 12345 67890 5'));
    expect(planOf(out.id)).not.toHaveProperty('onlyPasted');
  });

  it('with no step, or one that fails, the typed text goes out and nothing is logged of it', async () => {
    const typed = 'widget site:shop.example';
    const failing = async (): Promise<never> => {
      throw new Error('scripted');
    };
    for (const models of [{}, { interpret: failing }, { interpret: async () => null }]) {
      const out = await sent({ input: typed }, models);
      expect(out).toMatchObject(everywhere(typed));
      expect(out.logged).toEqual([]);
      const intent = w.intent(out.id);
      w.dispose();
      // Its refinement sends the same: the name is the person's own text.
      const again = await sent({ input: typed, intent, refines: 1 });
      expect(again).toMatchObject(everywhere(typed));
      expect(again.logged).toEqual([]);
      w.dispose();
    }
    w = new World();
  });
});
