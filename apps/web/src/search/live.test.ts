// The progress stream's reducer (S§5.6 "Progress stream"), on recorded-style sequences.
import { describe, expect, it } from 'vitest';
import {
  candidate,
  coverageRecord,
  message,
  plan,
  pricedOps,
  reading,
  storeSource,
  wholeLog,
} from './fixtures.ts';
import { applyMessage, blocksOf, EMPTY_LIVE, type LiveState, type SseMessage } from './live.ts';

const fold = (messages: readonly SseMessage[], from: LiveState = EMPTY_LIVE) =>
  messages.reduce(applyMessage, from);

describe('the whole log in order', () => {
  it('holds every block, patched, and the end', () => {
    const state = fold(wholeLog());
    expect(state.broken).toBeNull();
    expect(state.lastSeq).toBe(9);
    expect(state.blocks.map((b) => b.blockId)).toEqual([1, 2, 3, 4, 5, 6]);
    const reads = blocksOf(state, 'store_read');
    expect(reads.map((r) => r.state)).toEqual(['priced', 'walled']);
    expect(reads[0]?.price).toEqual({ amountMinor: 39_999, currency: 'CAD' });
    expect(reads[1]?.wallVendor).toBe('cloudflare');
    expect(state.end?.status).toBe('completed');
  });

  it('does not change the state it was given', () => {
    const before = fold(wholeLog().slice(0, 3));
    const copy = JSON.stringify(before);
    applyMessage(before, wholeLog()[3] as SseMessage);
    expect(JSON.stringify(before)).toBe(copy);
  });
});

describe('a reconnect mid-way', () => {
  it('resumes after the last id with no duplicate and no gap', () => {
    const log = wholeLog();
    const firstConnection = fold(log.slice(0, 4));
    expect(firstConnection.lastSeq).toBe(4);
    // The browser sends Last-Event-ID 4; the server replays from 5.
    const resumed = fold(log.slice(4), firstConnection);
    expect(resumed).toEqual(fold(log));
    expect(resumed.blocks).toHaveLength(6);
  });

  it('refuses an event sent again (a duplicate is never applied twice)', () => {
    const log = wholeLog();
    const state = fold([...log.slice(0, 5), log[4] as SseMessage]);
    expect(state.broken).toBe('out_of_order');
    expect(state.blocks).toHaveLength(4);
    expect(state.lastSeq).toBe(5);
  });

  it('refuses a gap', () => {
    const log = wholeLog();
    const state = fold([...log.slice(0, 3), log[4] as SseMessage]);
    expect(state.broken).toBe('out_of_order');
    expect(state.lastSeq).toBe(3);
  });
});

describe('a store read patched to each state', () => {
  const opened = fold([message(1, 'block', { blockId: 1, block: reading('a.example.ca') })]);
  const patched = (ops: unknown[]) =>
    blocksOf(fold([message(2, 'patch', { blockId: 1, ops })], opened), 'store_read')[0];

  it('priced, with its price and observation', () => {
    const read = patched(pricedOps(4, 9033, 1999));
    expect(read?.state).toBe('priced');
    expect(read?.observationId).toBe(9033);
  });

  it('no_price, walled and cut', () => {
    expect(patched([{ op: 'replace', path: '/state', value: 'no_price' }])?.state).toBe(
      'no_price',
    );
    const walled = patched([
      { op: 'replace', path: '/state', value: 'walled' },
      { op: 'replace', path: '/wallVendor', value: 'datadome' },
    ]);
    expect(walled?.state).toBe('walled');
    expect(walled?.wallVendor).toBe('datadome');
    expect(patched([{ op: 'replace', path: '/state', value: 'cut' }])?.state).toBe('cut');
  });

  it('refuses a patch that leaves the block invalid (a price on a read not priced)', () => {
    const state = fold(
      [message(2, 'patch', { blockId: 1, ops: [{ op: 'replace', path: '/price', value: 5 }] })],
      opened,
    );
    expect(state.broken).toBe('bad_patch');
    expect(blocksOf(state, 'store_read')[0]?.state).toBe('reading');
  });

  it('refuses a patch to a block never seen', () => {
    const state = fold(
      [message(2, 'patch', { blockId: 7, ops: [{ op: 'replace', path: '/state', value: 'cut' }] })],
      opened,
    );
    expect(state.broken).toBe('unknown_block');
  });
});

describe('a cancelled run', () => {
  it('keeps its partial evidence: the cut read, the candidate found, the end coverage', () => {
    const cutCoverage = {
      sources: [
        storeSource('www.bestbuy.ca'),
        storeSource('slow.example.ca', { completed: false, timedOut: true, verified: 0 }),
      ],
    };
    const state = fold([
      message(1, 'block', { blockId: 1, block: plan }),
      message(2, 'block', { blockId: 2, block: reading('www.bestbuy.ca') }),
      message(3, 'block', { blockId: 3, block: reading('slow.example.ca') }),
      message(4, 'patch', { blockId: 2, ops: pricedOps(4, 9033, 39_999) }),
      message(5, 'block', { blockId: 4, block: candidate(33, 'www.bestbuy.ca', 39_999) }),
      message(6, 'patch', { blockId: 3, ops: [{ op: 'replace', path: '/state', value: 'cut' }] }),
      message(7, 'end', { status: 'cancelled', coverage: cutCoverage }),
    ]);
    expect(state.broken).toBeNull();
    expect(state.end?.status).toBe('cancelled');
    expect(state.end?.coverage.sources).toHaveLength(2);
    expect(blocksOf(state, 'store_read').map((r) => r.state)).toEqual(['priced', 'cut']);
    expect(blocksOf(state, 'candidate')).toHaveLength(1);
  });

  it('refuses anything after the end', () => {
    const state = fold([
      message(1, 'end', { status: 'cancelled', coverage: coverageRecord }),
      message(2, 'block', { blockId: 1, block: plan }),
    ]);
    expect(state.broken).toBe('after_end');
    expect(state.blocks).toHaveLength(0);
  });
});

describe('a malformed message', () => {
  it('is not applied, and nothing after it is', () => {
    const log = wholeLog();
    const bad: SseMessage = { event: 'block', id: '3', data: '{"blockId": 3' };
    const state = fold([...log.slice(0, 2), bad, ...log.slice(2)]);
    expect(state.broken).toBe('malformed');
    expect(state.lastSeq).toBe(2);
    expect(state.blocks).toHaveLength(2);
    expect(state.end).toBeNull();
  });

  it('refuses an unknown event, a bad id and a block that does not validate', () => {
    const block = { blockId: 1, block: plan };
    expect(applyMessage(EMPTY_LIVE, message(1, 'reset', block)).broken).toBe('malformed');
    expect(applyMessage(EMPTY_LIVE, { ...message(1, 'block', block), id: 'x' }).broken).toBe(
      'malformed',
    );
    const invalid = { blockId: 1, block: { ...plan, mode: 'turbo' } };
    expect(applyMessage(EMPTY_LIVE, message(1, 'block', invalid)).broken).toBe('malformed');
  });

  it('refuses a block id used twice', () => {
    const state = fold([
      message(1, 'block', { blockId: 1, block: plan }),
      message(2, 'block', { blockId: 1, block: reading('a.example.ca') }),
    ]);
    expect(state.broken).toBe('duplicate_block');
  });
});
