import {
  CHAT_REFERENCE_KINDS,
  type ChatPriced,
  type ChatRead,
  type ChatSegment,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t } from '../strings.ts';
import { asGiven, ELEVEN, price, priced, TEN, words } from './fixtures.ts';
import { type FigureView, segmentViews } from './segments.ts';

const c = t.chat;
const READ = priced().read as ChatRead;

function figures(...segments: ChatSegment[]): FigureView[] {
  return segmentViews(segments, asGiven).flatMap((v) => (v.kind === 'figure' ? [v.figure] : []));
}
const figure = (over: Partial<ChatPriced>): FigureView => {
  const [one] = figures(price(over));
  if (one === undefined) throw new Error('no figure');
  return one;
};
const lines = (f: FigureView) => f.lines.map((l) => l.text);
const judged = (over: Partial<NonNullable<ChatPriced['judged']>>) =>
  figure({ judged: { ...(priced().judged as NonNullable<ChatPriced['judged']>), ...over } });

describe('a price and what it is a price of (requirement 3)', () => {
  it('stands with its currency, title, host, time and condition', () => {
    expect(figure({})).toEqual({
      lead: c.priceLead,
      amount: 'CA$900.00',
      none: null,
      title: 'Widget Pro',
      host: 'shop.example',
      lines: [
        { text: `Read on ${TEN}`, warn: false },
        { text: 'Condition a read stated: New', warn: false },
        {
          text: 'In search #3: taken for the product that search looked for',
          warn: false,
          search: {
            id: 3,
            parts: ['In ', 'search #3', ': taken for the product that search looked for'],
          },
        },
      ],
    });
  });

  it('that was not kept says so, whatever else is null, and never "no price read"', () => {
    const f = figure({ kept: false, read: null, judged: null });
    expect([f.amount, f.none, f.lines]).toEqual([null, c.notKept, []]);
    expect([f.title, f.host]).toEqual(['Widget Pro', 'shop.example']);
  });

  it('shows no figure when it was not kept, though a read came along', () => {
    const f = figure({ kept: false });
    expect([f.amount, f.none, f.lines]).toEqual([null, c.notKept, []]);
  });

  it('with no read, or a read with no price, says "no price read"', () => {
    const none = figure({ read: null });
    expect([none.amount, none.none]).toEqual([null, c.noPriceRead]);
    expect(lines(none).join()).not.toContain('Condition');
    const empty = figure({ read: { ...READ, price: null } });
    expect([empty.amount, empty.none]).toEqual([null, c.noPriceRead]);
    expect(lines(empty)).toContain(`Read on ${TEN}`);
  });

  it('is headed as a price only where there is one', () => {
    const heading = (over: Partial<ChatPriced>) => figure(over).lead;
    expect(heading({})).toBe(c.priceLead);
    for (const over of [
      { kept: false },
      { read: null },
      { read: { ...READ, price: null } },
    ] satisfies Partial<ChatPriced>[]) {
      expect(heading(over)).toBe(c.noPriceLead);
    }
    // Which offer a search put first is so with or without its price.
    const offer = priced({ read: null });
    const [first] = figures({ kind: 'headline', searchId: 3, offer, noneBecause: null });
    expect([first?.lead, first?.none]).toEqual([c.headlineLead(3).join(''), c.noPriceRead]);
  });

  it('has no title when none is known or none of it can be seen', () => {
    expect(figure({ title: null }).title).toBeNull();
    expect(figure({ title: '\u200b\u3164' }).title).toBeNull();
  });

  it('says of a condition that it was stated, not stated, or not recorded; null is never new', () => {
    const condition = (value: ChatRead['condition']) =>
      lines(figure({ read: { ...READ, condition: value } })).filter((l) =>
        l.startsWith('Condition'),
      );
    expect(condition('used_fair')).toEqual(['Condition a read stated: Used, fair']);
    expect(condition('unknown')).toEqual([c.conditionNotStated]);
    expect(condition(null)).toEqual([c.conditionNotRecorded]);
  });

  it('says that the page is gone, beside the old price and without one', () => {
    const now = { gone: true };
    expect(figure({ now }).lines).toContainEqual({ text: c.goneWithPrice, warn: true });
    expect(lines(figure({ now, read: null }))).toContain(c.gone);
    expect(lines(figure({ now, kept: false }))).toEqual([c.gone]);
  });
});

describe('what a search made of it (requirement 4)', () => {
  it('names the search with each thing it said', () => {
    const f = judged({
      searchId: 12,
      relation: 'other_model',
      apart: 'outlier',
      titleCondition: 'for_parts',
      sameRead: false,
    });
    expect(lines(f).slice(2)).toEqual([
      'In search #12: another model than that search looked for',
      'In search #12: its title or an option says it is for parts or repair',
      'In search #12: shown apart, because its price is far under what other stores ask',
      'Search #12 did not judge the read shown here.',
    ]);
  });

  it('then each search that said otherwise, with the same words (P2-8d-f3)', () => {
    const own = priced().judged as NonNullable<ChatPriced['judged']>;
    const alsoJudged = [
      { ...own, searchId: 9, relation: 'exact' as const, sameRead: false },
      { ...own, searchId: 4, relation: 'accessory_or_part' as const, apart: 'outlier' as const },
    ];
    const other = { ...own, relation: 'other_model' as const };
    const said = [
      'In search #9: taken for the product that search looked for',
      'Search #9 did not judge the read shown here.',
      'In search #4: an accessory or a part, not the product that search looked for',
      'In search #4: shown apart, because its price is far under what other stores ask',
    ];
    const f = figure({ judged: other, alsoJudged });
    expect(lines(f).slice(2)).toEqual([
      'In search #3: another model than that search looked for',
      ...said,
    ]);
    // With no search in the pin, and beside a search's first offer.
    expect(lines(figure({ judged: null, alsoJudged })).slice(2)).toEqual(said);
    const offer = priced({ judged: own, alsoJudged });
    const [first] = figures({ kind: 'headline', searchId: 3, offer, noneBecause: null });
    expect(first && lines(first).slice(3)).toEqual(said);
  });

  it('says nothing of a null: no search, no reason, no class', () => {
    expect(lines(figure({ judged: null }))).toEqual([
      `Read on ${TEN}`,
      'Condition a read stated: New',
    ]);
    expect(lines(judged({})).join()).not.toMatch(/apart|title says/);
  });

  it('speaks of the read shown only where one is', () => {
    const other = { ...(priced().judged as NonNullable<ChatPriced['judged']>), sameRead: false };
    const said = 'Search #3 did not judge the read shown here.';
    expect(lines(figure({ judged: other }))).toContain(said);
    expect(lines(figure({ judged: other, read: null }))).not.toContain(said);
  });

  it('holds the name of a search apart where the box first names it, and nowhere else (P2-8d-f11)', () => {
    const own = priced().judged as NonNullable<ChatPriced['judged']>;
    const all = {
      relation: 'other_model',
      apart: 'outlier',
      titleCondition: 'for_parts',
      sameRead: false,
    } as const;
    const f = figure({
      judged: { ...own, ...all, searchId: 12 },
      alsoJudged: [{ ...own, ...all, searchId: 1 }],
      now: { gone: true },
    });
    const named = f.lines.filter((l) => l.text.includes('#'));
    // Four lines of each: a link to one page four times over is four stops for a keyboard.
    const none = [undefined, undefined, undefined];
    expect(named.map((l) => l.search?.id)).toEqual([12, ...none, 1, ...none]);
    const links = named.filter((l) => l.search !== undefined);
    expect(links.map((l) => l.search?.parts[1])).toEqual(['search #12', 'search #1']);
    // The parts are the line, whole, and it warns as it did.
    for (const l of links) expect(l.search?.parts.join('')).toBe(l.text);
    const warns = [false, true, true, true];
    expect(named.map((l) => l.warn)).toEqual([...warns, ...warns]);
    expect(f.lines.filter((l) => l.search !== undefined)).toEqual(links);
  });

  it('holds it apart in every box anew, and in the head of a first offer (P2-8d-f11)', () => {
    const own = priced().judged as NonNullable<ChatPriced['judged']>;
    const offer = priced({ alsoJudged: [{ ...own, searchId: 9, sameRead: false }] });
    const headline: ChatSegment = { kind: 'headline', searchId: 3, offer, noneBecause: null };
    const ids = (f: FigureView) =>
      [f.leadSearch, ...f.lines.map((l) => l.search)].flatMap((s) => (s ? [s.id] : []));
    const shown = figures(headline, { kind: 'price', ...offer });
    expect(shown.map(ids)).toEqual([
      [3, 9],
      [3, 9],
    ]);
    expect(shown[0]?.leadSearch).toEqual({ id: 3, parts: c.headlineLead(3) });
    expect(shown[1]?.leadSearch).toBeUndefined();
    // Also where no line of the box names it: nothing judged, or nothing kept.
    for (const over of [{ judged: null }, { kept: false }] satisfies Partial<ChatPriced>[]) {
      const [first] = figures({ ...headline, offer: priced(over) });
      expect(first && ids(first)).toEqual([3]);
    }
  });

  it('gives no "exact match" badge', () => {
    expect(JSON.stringify(judged({ relation: 'exact' }))).not.toMatch(/exact/i);
  });
});

describe('two figures of one listing (requirement 5)', () => {
  const later = priced({
    read: { ...READ, price: { amountMinor: 80_000, currency: 'CAD' }, readAt: ELEVEN },
  });
  const headline: ChatSegment = {
    kind: 'headline',
    searchId: 3,
    offer: priced(),
    noneBecause: null,
  };

  it('are both shown with their times, the older one marked', () => {
    const [first, second] = figures(headline, { kind: 'price', ...later });
    expect([first?.amount, second?.amount]).toEqual(['CA$900.00', 'CA$800.00']);
    expect(first?.lines).toContainEqual({ text: c.olderRead, warn: true });
    expect(second && lines(second)).not.toContain(c.olderRead);
    expect([first && lines(first)[0], second && lines(second)[0]]).toEqual([
      `Read on ${TEN}`,
      `Read on ${ELEVEN}`,
    ]);
  });

  it('marks the older one also when it comes second', () => {
    const [first, second] = figures({ kind: 'price', ...later }, headline);
    expect(first && lines(first)).not.toContain(c.olderRead);
    expect(second && lines(second)).toContain(c.olderRead);
  });

  it('marks nothing between two listings, two mentions of one read, or one not kept', () => {
    const other = { ...later, listingId: 58 };
    const notKept = { ...later, kept: false };
    for (const pair of [
      [headline, { kind: 'price', ...other }],
      [headline, headline],
      [headline, { kind: 'price', ...notKept }],
    ] as ChatSegment[][]) {
      expect(JSON.stringify(figures(...pair))).not.toContain(c.olderRead);
    }
  });
});

describe('the other segments (requirement 1)', () => {
  it('a headline is the offer its search put first, or why there is none', () => {
    const none = (noneBecause: Extract<ChatSegment, { kind: 'headline' }>['noneBecause']) =>
      segmentViews([{ kind: 'headline', searchId: 3, offer: null, noneBecause }], asGiven);
    expect(
      figures({ kind: 'headline', searchId: 3, offer: priced(), noneBecause: null })[0]?.lead,
    ).toBe('The offer that search #3 put first');
    for (const why of ['no_listings', 'none_qualifies', 'no_result', 'not_kept'] as const) {
      const parts = c.noOffer[why]?.(3);
      expect(none(why)).toEqual([
        { kind: 'note', text: parts?.join(''), search: { id: 3, parts } },
      ]);
      expect(parts?.[1]).toMatch(/^[Ss]earch #3$/);
    }
    const parts = c.noOfferUnknown(3);
    expect(none(null)).toEqual([{ kind: 'note', text: parts.join(''), search: { id: 3, parts } }]);
    expect(parts.join('')).toBe('Search #3 has no offer to show here.');
    expect(c.noOffer.not_kept?.(3).join('')).toBe(
      'What search #3 put first was not kept with this answer.',
    );
  });

  it('every segment is shown, one for one and in order', () => {
    const listing = { listingId: 57, title: null, host: 'shop.example' };
    const segments: ChatSegment[] = [
      words('a'),
      { kind: 'listing', ...listing },
      { kind: 'store', listingId: 57, host: 'shop.example' },
      { kind: 'watch', watchId: 4, name: 'a widget', status: 'paused', listing: null },
      { kind: 'watch', watchId: 5, name: null, status: 'active', listing },
      { kind: 'proposal', proposalId: 8, change: null, state: 'expired' },
      words(' '),
    ];
    expect(segmentViews(segments, asGiven)).toEqual([
      { kind: 'words', text: 'a' },
      { kind: 'listing', title: null, host: 'shop.example' },
      { kind: 'store', host: 'shop.example' },
      {
        kind: 'watch',
        watchId: 4,
        name: 'a widget',
        listing: null,
        status: { text: 'paused', code: null },
      },
      {
        kind: 'watch',
        watchId: 5,
        name: null,
        listing: { title: null, host: 'shop.example' },
        status: { text: 'active', code: null },
      },
      { kind: 'proposal', proposalId: 8 },
      { kind: 'words', text: ' ' },
    ]);
  });

  it('what a search looked for is shown as it is, and its counts with their noun (P2-8d)', () => {
    const name = 'Acme ZX100';
    const count = (of: 'shops' | 'qualified' | 'found', n: number, after = '') =>
      segmentViews([{ kind: 'count', searchId: 1, of, count: n }, words(after)], asGiven).map(
        (v) => ('text' in v ? v.text : v.kind),
      );
    const named = (kind: 'asked' | 'chosen') =>
      segmentViews([{ kind, searchId: 1, name }], asGiven);
    expect(named('asked')).toEqual([{ kind: 'asked', name, label: '(as searched)' }]);
    expect(named('chosen')).toEqual([
      { kind: 'asked', name, label: '(search words chosen by the assistant)' },
    ]);
    expect([count('shops', 5), count('qualified', 1), count('found', 0)]).toEqual([
      ['5 shops', ''],
      ['1 shop', ''],
      ['0 listings', ''],
    ]);
    // The noun the assistant wrote too goes, whole and right after the count only.
    expect(count('shops', 1, ' shops were read.')).toEqual(['1 shop', ' were read.']);
    expect(count('shops', 5, '  shop')).toEqual(['5 shops', '']);
    expect(count('qualified', 3, '\u00a0shops, and')).toEqual(['3 shops', ', and']);
    expect(count('found', 2, ' listing')).toEqual(['2 listings', '']);
    expect(count('found', 2, ' listing, all new')).toEqual(['2 listings', ', all new']);
    // Its singular too, whatever follows: the model does not know the count as it writes.
    expect(count('shops', 3, ' shop was read.')).toEqual(['3 shops', ' was read.']);
    expect(count('shops', 0, ' shop qualified')).toEqual(['0 shops', ' qualified']);
    expect(count('shops', 1, ' shop was read')).toEqual(['1 shop', ' was read']);
    // Another word can be a verb there, and a capital begins something else.
    for (const kept of [' offer free shipping.', ' results', ' list', ' Listings']) {
      expect(count('found', 3, kept)).toEqual(['3 listings', kept]);
    }
    for (const kept of [
      ' store credit',
      ' stores',
      ' Shops that qualified: ',
      ' shopkeepers',
      ' shop-worn',
      ' qualifying shops',
      ', shops',
      ' listings',
    ]) {
      expect(count('shops', 4, kept)).toEqual(['4 shops', kept]);
    }
    expect(count('found', 4, ' shops')).toEqual(['4 listings', ' shops']);
    // Words after anything else are never touched.
    expect(segmentViews([words('a'), words(' shops')], asGiven)[1]).toEqual({
      kind: 'words',
      text: ' shops',
    });
  });

  it.each([
    ['Shops read: ', 'shops', 3, '\nShops that qualified: ', 'qualified', 1],
    ['I checked ', 'shops', 3, '\n\nStores that qualified: ', 'qualified', 1],
    ['Listings found: ', 'found', 3, '\nOffers that qualified: ', 'qualified', 1],
    ['read: ', 'shops', 3, ' \nshops that qualified: ', 'qualified', 1],
    ['read: ', 'shops', 3, ' \r\n shops that qualified: ', 'qualified', 1],
    ['found: ', 'found', 3, '\u2028listings that qualified: ', 'qualified', 1],
  ] as const)('nothing goes past a line break: %s{%s}, %i, %j', (lead, of, n, label, next, m) => {
    const shown = segmentViews(
      [
        words(lead),
        { kind: 'count', searchId: 1, of, count: n },
        words(label),
        { kind: 'count', searchId: 1, of: next, count: m },
      ],
      asGiven,
    );
    expect(shown.map((v) => ('text' in v ? v.text : v.kind))).toEqual([
      ...[lead, of === 'found' ? '3 listings' : '3 shops', label, '1 shop'],
    ]);
  });

  it('a name none of which can be seen, and a count of a newer kind, are said to be missing', () => {
    for (const kind of ['asked', 'chosen'] as const) {
      expect(segmentViews([{ kind, searchId: 1, name: '\u200b' }], asGiven)).toEqual([
        { kind: 'note', text: c.missing.asked },
      ]);
    }
    const newer = { kind: 'count', searchId: 1, of: 'toString', count: 2 };
    expect(segmentViews([newer as unknown as ChatSegment], asGiven)).toEqual([
      { kind: 'note', text: c.missingUnknown },
    ]);
  });

  it('something missing, or of a kind not known here, is said in its place', () => {
    for (const of of CHAT_REFERENCE_KINDS) {
      expect(segmentViews([{ kind: 'missing', of, id: 1 }], asGiven)).toEqual([
        { kind: 'note', text: c.missing[of] },
      ]);
    }
    const newer = { kind: 'chart', id: 1 } as unknown as ChatSegment;
    expect(segmentViews([newer], asGiven)).toEqual([{ kind: 'note', text: c.missingUnknown }]);
  });
});

it('no stock is ever told, whatever the read says (requirement 6)', () => {
  const shown = (['in', 'out', 'unknown'] as const).map((availability) =>
    JSON.stringify(figure({ read: { ...READ, availability } })),
  );
  expect(new Set(shown).size).toBe(1);
  expect(shown[0]).not.toMatch(/stock|availab/i);
});
