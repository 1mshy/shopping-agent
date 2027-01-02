// A page refused for the work that reading it would ask (S§2.7) has a cause of its own (P2-W3b), and
// so has one without a version that is surely the one followed (`variant_not_found`, P2-W7). Only the
// name differs: how often it is read again, what is counted, queued and alerted are to the last
// column those of a page that showed no price, which is what such a read was called before.
import type { Fetcher } from '@agentic-dasher/fetch';
import type { ListingReadResult } from '@agentic-dasher/sources';
import { afterEach, describe, expect, it } from 'vitest';
import { page } from '../../../../packages/sources/test/structured/helpers.ts';
import { checkListing } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import { listingState } from '../../src/sweep/state.ts';
import {
  Clock,
  checkRow,
  depsOf,
  eventsOf,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  MIN,
  observationsOf,
  readOf,
  resultOf,
  type Scripted,
  storeRow,
  TempDb,
  watchRow,
} from './harness.ts';

const URL_ = 'https://shop.example.ca/p/widget';
const HOUR = 60 * MIN;
const NAMED = ['too_much_work', 'variant_not_found'] as const;
type Reason = 'no_price' | (typeof NAMED)[number];
/** `by default`: a variant that the reader took by default, with its price (S§5.2). */
type Step = Reason | number | 'out' | 'by default';

const made: TempDb[] = [];
afterEach(() => {
  for (const tmp of made.splice(0)) tmp.dispose();
});

function shop() {
  const tmp = new TempDb();
  made.push(tmp);
  const clock = new Clock();
  const storeId = insertStore(tmp.db, { host: 'shop.example.ca' });
  const id = insertListing(tmp.db, clock, { storeId, url: URL_ });
  const watchId = insertWatch(tmp.db, clock, { restock: true });
  follow(tmp.db, watchId, id);
  return { tmp, clock, storeId, id, watchId };
}

function resultFor(step: Step): ListingReadResult {
  if (typeof step === 'number') return resultOf({ price: step });
  if (step === 'out') return resultOf({ price: null, availability: 'out' });
  if (step === 'by default') {
    const A = { key: 'sku:A', label: 'A', named: true, selector: { sku: 'A' } };
    const B = { key: 'sku:B', label: 'B', named: true, selector: { sku: 'B' } };
    const variants = { byDefault: true, chosen: A, seen: [A, B] };
    const read = readOf({ sticker: 9_000, variants });
    return { kind: 'read', read, methods: [], candidates: read.candidates };
  }
  const failed = resultOf({ fail: 'no_price' } satisfies Scripted);
  return failed.kind === 'failed' ? { ...failed, reason: step } : failed;
}

/** Each step read at the moment the sweep has set for it, and everything stored after each. */
async function life(steps: readonly Step[]) {
  const { tmp, clock, storeId, id, watchId } = shop();
  const seen = [];
  for (const step of steps) {
    const due = checkRow(tmp.db, id)?.nextCheckAt;
    clock.ms = Math.max(clock.ms, Date.parse(due ?? ''));
    const logs: SweepLogRecord[] = [];
    const { outcome } = await checkListing(
      depsOf(tmp, clock, async () => resultFor(step), logs),
      id,
    );
    const row = watchRow(tmp.db, watchId);
    if (row === undefined) throw new Error('no watch');
    // Numbered over the file by the harness.
    const { dedupeKey: _, input: __, ...watch } = row;
    seen.push({
      due,
      outcome,
      listing: listingRow(tmp.db, id),
      check: checkRow(tmp.db, id),
      store: storeRow(tmp.db, storeId),
      watch,
      events: eventsOf(tmp.db).map(({ kind, observationId, createdAt }) => ({
        kind,
        observationId,
        createdAt,
      })),
      prices: observationsOf(tmp.db, id).map((o) => o.sticker),
      logs,
    });
  }
  return seen;
}

describe.each(NAMED)('a read that ended %s and one that showed no price', (name) => {
  const many = (step: Step, n: number): Step[] => Array.from({ length: n }, () => step);
  type Seen = Awaited<ReturnType<typeof life>>;
  const alerts = (seen: Seen) => seen.at(-1)?.events.map((e) => e.kind);
  // With each, that it is a life worth comparing: it does back off, queue a new lookup and alert.
  const LIVES: [string, (f: Reason) => Step[], (seen: Seen) => void][] = [
    ['ten in a row', (f) => [10_000, ...many(f, 10)], backsOff],
    [
      'from the first read on',
      (f) => [f, f, 10_000],
      (seen) => expect(seen.map((s) => s.listing?.consecutiveErrors)).toEqual([1, 2, 0]),
    ],
    [
      'one between two low reads',
      (f) => [...many(10_000, 6), 9_000, f, 9_000],
      (seen) => expect(alerts(seen)).toEqual(['price_drop']),
    ],
    [
      'one between sold out and back',
      (f) => [10_000, 'out', f, 10_000],
      (seen) => expect(alerts(seen)).toEqual(['restock']),
    ],
  ];
  function backsOff(seen: Seen) {
    const waits = seen.slice(1).map(({ check }) => {
      return (Date.parse(check?.nextCheckAt ?? '') - Date.parse(check?.lastReadAt ?? '')) / HOUR;
    });
    expect(waits.slice(0, 2)).toEqual([0.5, 1]);
    expect(waits.at(-1)).toBeGreaterThan(1);
    expect(seen.at(-1)?.listing?.consecutiveErrors).toBe(10);
    expect(seen.some((s) => s.watch.lookupState === 'queued')).toBe(true);
  }

  it.each(LIVES)(
    'are the same but for the name: %s',
    async (_, steps, worthIt) => {
      const [named, none] = [await life(steps(name)), await life(steps('no_price'))];
      const renamed = JSON.parse(JSON.stringify(named).replaceAll(name, 'no_price'));
      expect(renamed).toEqual(JSON.parse(JSON.stringify(none)));
      // And it is the name that differs, where the read is kept.
      const at = steps(name).indexOf(name);
      expect(named[at]).toMatchObject({
        outcome: { kind: 'failed', cause: name },
        check: { lastError: name },
        store: { lastError: name },
      });
      worthIt(named);
    },
    30_000,
  );
});

// The sweep itself refuses such a read, and stores the variants it saw with it (check.ts 4a').
it('a default refused on a listing with a history counts, backs off and queues as no price does', async () => {
  const after = async (step: Step) => {
    const seen = await life([10_000, ...Array.from({ length: 10 }, () => step)]);
    return seen.map(({ due, outcome, listing, check, store, watch, events, prices }) => ({
      cause: check?.lastError,
      offered: listing?.variantsSeen?.seen.length ?? 0,
      same: {
        ...{ due, kind: outcome.kind, watch, events, prices },
        ...{ errors: listing?.consecutiveErrors, goneAt: listing?.goneAt },
        check: { ...check, lastError: null },
        store: { ...store, lastError: null },
      },
    }));
  };
  const [refused, none] = [await after('by default'), await after('no_price')];
  expect(refused.map((s) => s.same)).toEqual(none.map((s) => s.same));
  expect(refused.map((s) => s.same.errors)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  expect(refused.at(-1)).toMatchObject({
    ...{ cause: 'variant_not_found', offered: 2 },
    same: { prices: [10_000], watch: { lookupState: 'queued' } },
  });
});

it('a page too deep for the readers, through the ladder the sweep runs: its cause, and the last price stays', async () => {
  const { tmp, clock, id } = shop();
  const product =
    '<script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"@type":"Offer","price":"9.99","priceCurrency":"CAD","availability":"InStock"}}</script>';
  let html = `<html><head>${product}</head><body></body></html>`;
  const fetcher: Fetcher = {
    get: async () => ({
      outcome: { kind: 'ok', rung: 'http' },
      response: page(html, URL_),
      robots: null,
      closedUntil: null,
    }),
  };
  const read = async () => {
    clock.advance(HOUR);
    const { readListing: _, ...real } = depsOf(tmp, clock, async () => resultFor(1), [], {
      fetcher,
    });
    return (await checkListing(real, id, { force: true })).outcome;
  };
  expect((await read()).kind).toBe('read');
  html = `<html><head>${product}</head><body>${'<div>'.repeat(600)}</body></html>`;
  expect(await read()).toMatchObject({ kind: 'failed', cause: 'too_much_work' });
  expect(listingState(tmp.db, id)).toMatchObject({
    lastError: 'too_much_work',
    shown: { freshness: 'stale', price: { amountMinor: 999, currency: 'CAD' } },
  });
  html = `<html><head>${product}</head><body></body></html>`;
  expect((await read()).kind).toBe('read');
  expect(listingState(tmp.db, id)?.lastError).toBeNull();
});
