// P2-8d: what the placeholders of a search show: `{asked:ID}` its query, and its three counts.
import { describe, expect, it } from 'vitest';
import { askedOf, countsOf, searchHandles } from '../../src/chat/slots.ts';
import type { SearchRunView } from '../../src/search/types.ts';

const asked = (input: string | null, ...typed: string[]) => askedOf({ input }, typed);

describe('what a search looked for, as a reply may show it', () => {
  it.each([
    ['Acme ZX100', 'Find me an Acme ZX100.'],
    ['Acme ZX100', 'the ACME zx100, please'],
    ['Acme ZX100 case', "My ZX100's case broke"],
    ['Acme Sound 7 Pro', 'Best price for an “Acme Sound 7 Pro”?'],
    ['Acme ZX100', 'Acme ＺＸ１００'],
    ['Acme Aurora', 'anything'],
    ['two-pack Aurora', 'a two-pack of it'],
    ['iPhone 15', 'no digit here', 'then iPhone 15'],
  ])('%s, when the person typed: %s %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBe(query);
  });

  it.each([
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
    // A sign or a brace, typed or not.
    ['Acme ZX100 $499', 'an Acme ZX100 $499'],
    ['Acme ZX100 499€', 'an Acme ZX100 499€'],
    ['Acme 20%', 'Acme 20%'],
    ['Acme {price:1}', 'Acme {price:1}'],
    [' ', 'x'],
  ])('nothing of %s, when the person typed: %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBeNull();
  });

  it('nothing of a search that is gone, or holds no query', () => {
    expect(askedOf(null, ['x'])).toBeNull();
    expect(asked(null, 'x')).toBeNull();
  });

  it('states what it cannot see: a figure the person did type, and the order of the words', () => {
    expect(asked('Acme ZX100 under 900', 'an Acme ZX100 under 900 dollars')).toBe(
      'Acme ZX100 under 900',
    );
    expect(asked('Acme 7 Sound', 'Acme Sound 7')).toBe('Acme 7 Sound');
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

  it('are offered beside its result, by its id, and only what may be named', () => {
    const counts = {
      shops_read: '{shops:12}',
      shops_that_qualified: '{qualified:12}',
      listings_found: '{found:12}',
    };
    const only = 'is the only way to name what this search looked for';
    expect(searchHandles(view(), [])).toEqual({ asked_for: `{asked:12} ${only}`, counts });
    expect(searchHandles(view({ input: 'Acme 5' }), ['Acme'])).toEqual({ counts });
    expect(searchHandles(view({ result: null }), [])).toEqual({
      asked_for: `{asked:12} ${only}`,
    });
    expect(searchHandles(null, [])).toEqual({});
  });
});
