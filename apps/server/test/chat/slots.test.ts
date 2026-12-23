// P2-8d: what the placeholders of a search show: `{asked:ID}` its query, and its three counts.
import { describe, expect, it } from 'vitest';
import { askedOf, countsOf, searchHandles } from '../../src/chat/slots.ts';
import type { SearchRunView } from '../../src/search/types.ts';

const asked = (input: string | null, ...typed: string[]) => askedOf({ input }, typed);

describe('what a search looked for, as a reply may show it', () => {
  it.each([
    ['Acme ZX100', 'Find me an Acme ZX100.'],
    ['Acme ZX100', 'the ACME zx100, please'],
    ['Acme ZX100 case', "My Acme ZX100's case broke"],
    ['Acme Sound 7 Pro', 'Best price for an “Acme Sound 7 Pro”?'],
    ['Acme ZX100', 'Acme ＺＸ１００'],
    ['two-pack Aurora', 'a two-pack of the Aurora'],
    ['iPhone 15', 'no digit here', 'then iPhone 15'],
    // The marks around a word are not of it, typed or searched for.
    ['Acme ZX100', 'Acme ZX100?'],
    ['Acme ZX100', 'the Acme (ZX100), or what'],
    ['Acme ZX100', "Acme's ZX100's lid"],
    ['Acme ZX100', "'Acme ZX100'... «Acme»!"],
    ['Acme (ZX100)', 'Acme ZX100'],
    ["Acme ZX100's", 'Acme ZX100'],
    ['"Acme" ZX100.', 'Acme ZX100'],
    // A mark that touches a number, typed so.
    ['Acme 27" monitor', 'an Acme 27" monitor'],
    ['Acme 27 monitor', 'an Acme 27" monitor'],
    ['Acme Aurora C++', 'Acme Aurora C++'],
    ['Black & Decker', 'a black & decker'],
    ['Acme ZX100', '¿ZX100 de Acme?'],
    ['Acme ZX100', '¡ZX100!'],
    ['Acme ZX100', 'Acme ZX100。'],
    ['Acme ZX100', 'Acme ZX100、'],
    // Words with no number are the model's to choose: the view says that they are what was searched.
    ['burr grinder', 'a gift for someone who loves coffee?'],
    ['Acme Aurora kettle', 'something like that but cheaper'],
    ['Apple iPhone 15 Pro', 'best price for an iphone 15 pro?'],
    ['noise-cancelling headphones', 'noise cancelling headphones?'],
    ['Acme Aurora Plus', 'Acme Aurora'],
    ['salt & pepper mill', 'a mill'],
    ['running shoe - blue', 'running shoes'],
    ['Acme ZX100 verified genuine', 'an Acme ZX100'],
  ])('%s, when the person typed: %s %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBe(query);
  });

  it.each([
    // A sign, a point or a unit against a number, which nobody typed so.
    ['Acme -900', 'Acme under 900'],
    ['Acme .900', 'Acme under 900'],
    ['Acme ,900', 'Acme under 900'],
    ['Acme ≤900', 'Acme under 900'],
    ['Acme ~900', 'Acme under 900'],
    ['Acme 900+', 'Acme under 900'],
    ['Acme 900″', 'Acme under 900'],
    ['Acme 900"', 'Acme under 900'],
    ['Acme 6’', 'Acme with 6 feet'],
    ['Acme 900k', 'Acme under 900'],
    ['Acme - 900', 'Acme under 900'],
    ['Acme 900 +', 'Acme under 900'],
    ['Acme . 900', 'Acme under 900'],
    ['Acme " 900', 'Acme under 900'],
    ['Acme .5', 'an Acme with 5 stars'],
    ['Acme 900', 'an Acme under $900'],
    // A digit nobody typed, or typed as another word.
    ['Acme ZX200', 'Find me an Acme ZX100.'],
    ['Acme ZX100', 'Find me the thing we spoke of.'],
    ['Acme ZX100', 'Acme ZX1000 or ZX10'],
    ['Acme ZX100 for 499', 'an Acme ZX100'],
    ['Acme ZX 100', 'an Acme ZX100'],
    ['Acme ZX\u200B100', 'an Acme ZX100'],
    ['Acme ½', 'an Acme'],
    ['Acme 💯', 'Acme 💯'],
    // A number word nobody typed.
    ['Acme Sound seven', 'Acme Sound 7'],
    ['two-pack Aurora', 'an Aurora'],
    ['Acme sev\u200Ben', 'an Acme'],
    // A sign or a brace, typed or not.
    ['Acme ZX100 $499', 'an Acme ZX100 $499'],
    ['Acme ZX100 499€', 'an Acme ZX100 499€'],
    ['Acme 20%', 'Acme 20%'],
    ['Acme 20﹪', 'Acme 20﹪'],
    ['Acme 20\u00AD％', 'Acme 20\u00AD％'],
    ['Acme {price:1}', 'Acme {price:1}'],
    [' ', 'x'],
  ])('nothing of %s, when the person typed: %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBeNull();
  });

  it('nothing of a search that is gone, or holds no query', () => {
    expect(askedOf(null, ['x'])).toBeNull();
    expect(asked(null, 'x')).toBeNull();
  });

  it('is read in one pass, however long the marks are', () => {
    const from = performance.now();
    expect(asked('Acme', `${')'.repeat(200_000)}a Acme ${'"'.repeat(200_000)}`)).toBe('Acme');
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  it('states what it cannot see: a typed figure, words beside one, other languages, the order', () => {
    expect(asked('Acme ZX100 under 900', 'an Acme ZX100 under 900 dollars')).toBe(
      'Acme ZX100 under 900',
    );
    expect(asked('Acme 7 Sound', 'Acme Sound 7')).toBe('Acme 7 Sound');
    expect(asked('Acme CAD 900', 'Acme under 900')).toBe('Acme CAD 900');
    expect(asked('Acme 九百元', 'an Acme')).toBe('Acme 九百元');
  });
});

describe('the counts of a search', () => {
  const row = (listingId: number) => ({
    ...{ listingId, observationId: null, observedAt: null, price: null, relation: 'exact' },
  });
  const source = (kind: string, completed: boolean) => ({ kind, completed });
  const view = (over: object = {}) =>
    ({
      ...{ id: 12, input: 'Acme Aurora' },
      coverage: {
        sources: [
          ...[source('store', true), source('store', true), source('store', false)],
          source('web_search', true),
        ],
      },
      result: {
        kind: 'ranked',
        rulesOnly: true,
        result: {
          headline: { listingId: 1, qualifiedStores: 3 },
          noHeadline: null,
          groups: { exact: [row(1)], substitute: [row(2)], used: [row(3)] },
          apart: [row(4), row(5)],
        },
      },
      ...over,
    }) as unknown as SearchRunView;

  it('are of its stored rows: stores read, stores that qualified, listings with those apart', () => {
    expect(countsOf(view())).toEqual({ shops: 2, qualified: 3, found: 5 });
  });

  it('say none qualified when the search has no headline', () => {
    const none = view();
    const result = { ...(none.result as { result: object }).result, headline: null };
    expect(countsOf({ ...none, result: { ...none.result, result } } as never)?.qualified).toBe(0);
  });

  it('are none for a search with no ranked result, no coverage, or no row', () => {
    expect(countsOf(null)).toBeNull();
    for (const over of [{ result: null }, { result: { kind: 'failed' } }, { coverage: null }]) {
      expect(countsOf(view(over))).toBeNull();
    }
  });

  it('are none for a ranked result this version cannot read whole', () => {
    const whole = view().result as unknown as { result: { groups: object } };
    for (const groups of [
      { ...whole.result.groups, used: [{ listingId: 'x' }] },
      { ...whole.result.groups, used: undefined },
    ]) {
      const result = { ...whole, result: { ...whole.result, groups } };
      expect(countsOf(view({ result }))).toBeNull();
      expect(searchHandles(view({ result }), [])).not.toHaveProperty('counts');
    }
  });

  it('are offered beside its result, by its id, and only what may be named', () => {
    const counts = {
      shops_read: '{shops:12}',
      shops_that_qualified: '{qualified:12}',
      // The model is told that this counts what was set apart too, other products among it.
      listings_found_other_products_included: '{found:12}',
    };
    const only = 'is the only way to name what this search looked for';
    const typed = ['an acme aurora'];
    expect(searchHandles(view(), typed)).toEqual({ asked_for: `{asked:12} ${only}`, counts });
    expect(searchHandles(view({ input: 'Acme 5' }), typed)).toEqual({
      asked_for:
        'no placeholder for this search: say "my search", or what kind of product it was for, with no number',
      counts,
    });
    expect(searchHandles(view({ result: null }), typed)).toEqual({
      asked_for: `{asked:12} ${only}`,
    });
    expect(searchHandles(null, [])).toEqual({});
  });
});
