// P2-6b: the search API's contract (search-api.ts) and what the stream gained: the `clarify` block
// (S§5.4 "Clarify in code") and the `cut` state of a store read.
import { describe, expect, it } from 'vitest';
import {
  applyBlockPatch,
  CancelSearchResponse,
  ClarifyRecord,
  EventCursor,
  RefineSearchBody,
  SEARCH_INPUT_MAX_CHARACTERS,
  SearchListQuery,
  StartSearchBody,
  StartSearchResponse,
  StreamBlock,
  streamEventOf,
} from '../src/index.ts';
import { expectRefused, expectValid } from './check.ts';

const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' });
const options = [
  { value: '128 GB', offers: 3, stores: 2, median: cad(79_900) },
  { value: '256 GB', offers: 2, stores: 2, median: cad(99_900) },
];
const clarify = {
  type: 'clarify',
  attribute: 'Storage',
  attributeKey: 'storage',
  options,
  spreadBp: 2_503,
  default: 'show_all_grouped',
};
const reading = {
  type: 'store_read',
  state: 'reading',
  host: 'www.bestbuy.ca',
  storeId: 4,
  url: 'https://www.bestbuy.ca/en-ca/product/17396614',
  observationId: null,
  price: null,
  wallVendor: null,
};

describe('the clarify block (S§5.4, S§5.6)', () => {
  it('validates: the name as stated, and per option its value, offers, stores and median', () => {
    expectValid(StreamBlock, clarify);
    expectValid(StreamBlock, { ...clarify, spreadBp: null });
  });

  it('refuses a formatted price, a float and a missing currency', () => {
    const withMedian = (median: unknown) => ({
      ...clarify,
      options: [{ ...options[0], median }, options[1]],
    });
    expectRefused(StreamBlock, withMedian('$799.00'), 'options.0.median');
    expectRefused(
      StreamBlock,
      withMedian({ amountMinor: 799.5, currency: 'CAD' }),
      'options.0.median.amountMinor',
    );
    expectRefused(StreamBlock, withMedian({ amountMinor: 79_900 }), 'options.0.median.currency');
  });

  it('refuses medians in two currencies, fewer than two options, and more stores than offers', () => {
    const usd = { ...options[1], median: { amountMinor: 99_900, currency: 'USD' } };
    expectRefused(StreamBlock, { ...clarify, options: [options[0], usd] }, 'options');
    expectRefused(StreamBlock, { ...clarify, options: [options[0]] }, 'options');
    const more = { ...options[0], offers: 1, stores: 2 };
    expectRefused(StreamBlock, { ...clarify, options: [more, options[1]] }, 'options.0.stores');
  });

  it('refuses a spread that is not integer basis points, and a key that is not an attribute name', () => {
    expectRefused(StreamBlock, { ...clarify, spreadBp: 25.03 }, 'spreadBp');
    expectRefused(StreamBlock, { ...clarify, spreadBp: -1 }, 'spreadBp');
    expectRefused(StreamBlock, { ...clarify, attributeKey: 'Storage' }, 'attributeKey');
    expectRefused(StreamBlock, { ...clarify, default: 'storage' }, 'default');
  });

  it('is kept in the stored result as a decision, asked or not', () => {
    const { type: _, ...chip } = clarify;
    expectValid(ClarifyRecord, { ask: true, ...chip });
    expectValid(ClarifyRecord, { ask: false, reason: 'spread_under_threshold' });
    expectValid(ClarifyRecord, { ask: false, reason: 'invalid_intent' });
    expectRefused(ClarifyRecord, { ask: false, reason: 'because' }, 'reason');
  });
});

describe('a store read the cut left unfinished (S§5.6)', () => {
  it('is patched from reading to cut, and the block still validates', () => {
    const patched = applyBlockPatch(reading, [{ op: 'replace', path: '/state', value: 'cut' }]);
    expect(patched).toMatchObject({ ok: true, block: { state: 'cut' } });
  });

  it('carries no observation or price', () => {
    expectRefused(
      StreamBlock,
      { ...reading, state: 'cut', observationId: 5, price: cad(100) },
      'observationId',
    );
  });
});

describe('the search API bodies and parameters', () => {
  it('bounds the input at what the input decision takes, in code points', () => {
    expect(SEARCH_INPUT_MAX_CHARACTERS).toBe(1_000);
    expectValid(StartSearchBody, { input: 'Widget Pro' });
    expectValid(StartSearchBody, { input: '𝒳'.repeat(1_000) });
    expectRefused(StartSearchBody, { input: 'x'.repeat(1_001) }, 'input');
    expectRefused(StartSearchBody, { input: 'x', profileId: 2 }, '');
    expectRefused(StartSearchBody, { input: 7 }, 'input');
  });

  it('takes a refinement as an attribute and a value, nothing else', () => {
    expectValid(RefineSearchBody, { attribute: 'Storage', value: '256 GB' });
    expectRefused(RefineSearchBody, { attribute: '', value: '256 GB' }, 'attribute');
    expectRefused(RefineSearchBody, { attribute: 'Storage', value: '256 GB', mustHave: [] }, '');
  });

  it('pages the list by a cursor and a bounded limit', () => {
    expect(SearchListQuery.parse({})).toEqual({});
    expect(SearchListQuery.parse({ limit: '20', before: '7' })).toEqual({ limit: 20, before: 7 });
    for (const bad of [{ limit: '0' }, { limit: '101' }, { limit: '1.5' }, { before: 'abc' }]) {
      expect(SearchListQuery.safeParse(bad).success).toBe(false);
    }
  });

  it('reads an event cursor as a non-negative integer only', () => {
    expect(EventCursor.parse('0')).toBe(0);
    expect(EventCursor.parse('42')).toBe(42);
    for (const bad of ['-1', '1.5', 'abc', '', '01', ' 1', '1 ', '9007199254740992', '1e3']) {
      expect(EventCursor.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('answers a start and a cancel in their shapes', () => {
    expectValid(StartSearchResponse, { searchRunId: 3, status: 'queued' });
    expectRefused(StartSearchResponse, { searchRunId: 3, status: 'completed' }, 'status');
    expectValid(CancelSearchResponse, { ok: false, status: 'completed' });
    expectValid(CancelSearchResponse, { ok: false, status: null });
  });

  it('turns one SSE message back into a StreamEvent, or refuses it', () => {
    const data = JSON.stringify({ blockId: 1, block: reading });
    expect(streamEventOf('block', '3', data)).toEqual({
      event: 'block',
      seq: 3,
      blockId: 1,
      block: reading,
    });
    expect(streamEventOf('block', 'x', data)).toBeNull();
    expect(streamEventOf('block', '3', '{')).toBeNull();
    expect(streamEventOf('patch', '3', data)).toBeNull();
    expect(
      streamEventOf('block', '3', JSON.stringify({ seq: 9, blockId: 1, block: reading })),
    ).toBeNull();
  });
});
