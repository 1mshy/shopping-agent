// P2-F7: a name a model wrote is sent as a search (to the web search, the Catalog, a shop's own
// search) only when it is plain text beside what the person typed (S§5.6 "Rules for the planner's
// name", plain-query.ts); else the typed text is.
import type { PlannerOutput } from '@agentic-dasher/shared';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('what a search sends out as its query', () => {
  let w: World;
  afterEach(() => w.dispose());

  /** Runs one search with every arm on; what each arm was sent. */
  async function sent(
    request: Omit<StartRequest, 'origin'>,
    models: SearchServiceDeps['models'] = {},
  ) {
    w = new World();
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

  it('1f: a refined search of a pasted link sends the page’s title, as the first one did', async () => {
    const url = 'https://shop.example.ca/products/acme';
    w = new World();
    w.reads.set(url, [{ read: { title: 'Acme: re:Zero vol.II' } }]);
    const svc = w.build();
    const started = svc.start({ input: url, origin: 'user' });
    if (!started.ok) throw new Error('not started');
    await w.finish(started.searchRunId);
    const title = 'Acme: re:Zero vol.II';
    expect(w.webCalls.map((c) => c.query)).toEqual([title, `${title} Canada`]);
    const intent = w.intent(started.searchRunId);
    w.dispose();
    const out = await sent({ input: url, intent, refines: 1 });
    expect(out).toMatchObject(everywhere(title));
    expect(out.logged).toEqual([]);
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
