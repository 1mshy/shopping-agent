// The per-engine token bucket (S§5.3; migration 0010 `search_engine_bucket`): 20 queries an hour,
// refilled in whole intervals, and the TooManyRequests back-off. In memory and on SQLite.
import { schema } from '@agentic-dasher/db';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUCKET_CAPACITY,
  BUCKET_REFILL_MS,
  type BucketStore,
  backOffEngine,
  ENGINE_BACKOFF_MS,
  engineKey,
  memoryBucketStore,
  refillBucket,
  returnToken,
  sqliteBucketStore,
  takeToken,
} from '../../src/index.ts';
import { T0, type TempDatabase, tempDatabase } from './helpers.ts';

const POLICY = { capacity: BUCKET_CAPACITY, refillMs: BUCKET_REFILL_MS };

describe('refillBucket', () => {
  it('starts at 20 queries an hour, one every three minutes', () => {
    expect(BUCKET_CAPACITY).toBe(20);
    expect(BUCKET_REFILL_MS * BUCKET_CAPACITY).toBe(3_600_000);
    expect(ENGINE_BACKOFF_MS).toBe(600_000);
  });

  it('adds floor(elapsed / interval) tokens and moves refilledAt on by whole intervals', () => {
    const row = { tokens: 3, refilledAt: T0, backoffUntil: null };
    expect(refillBucket(row, T0 + BUCKET_REFILL_MS - 1, POLICY)).toEqual(row);
    expect(refillBucket(row, T0 + 2 * BUCKET_REFILL_MS + 5_000, POLICY)).toEqual({
      tokens: 5,
      refilledAt: T0 + 2 * BUCKET_REFILL_MS,
      backoffUntil: null,
    });
  });

  it('stops at the size and then sets refilledAt to now', () => {
    const row = { tokens: 19, refilledAt: T0, backoffUntil: null };
    const at = T0 + 7 * BUCKET_REFILL_MS + 123;
    expect(refillBucket(row, at, POLICY)).toEqual({
      tokens: 20,
      refilledAt: at,
      backoffUntil: null,
    });
  });

  it('brings a level above a lowered size down to it, and a clock that went back to now', () => {
    expect(
      refillBucket({ tokens: 20, refilledAt: T0, backoffUntil: null }, T0, {
        capacity: 5,
        refillMs: 720_000,
      }),
    ).toEqual({
      tokens: 5,
      refilledAt: T0,
      backoffUntil: null,
    });
    expect(
      refillBucket({ tokens: 2, refilledAt: T0 + 60_000, backoffUntil: null }, T0, POLICY),
    ).toEqual({
      tokens: 2,
      refilledAt: T0,
      backoffUntil: null,
    });
  });
});

describe('engineKey', () => {
  it('qualifies an engine by its provider, and a single-engine provider is its own engine', () => {
    expect(engineKey('searxng', 'brave')).toBe('searxng:brave');
    expect(engineKey('searxng-external', 'duckduckgo')).toBe('searxng-external:duckduckgo');
    expect(engineKey('tavily', 'tavily')).toBe('tavily');
  });
});

function contract(name: string, make: () => BucketStore): void {
  describe(name, () => {
    it('gives a new engine a full bucket and refuses the 21st query in the hour', () => {
      const store = make();
      for (let i = 0; i < 20; i++) {
        expect(takeToken(store, 'searxng:brave', T0 + i, POLICY)).toEqual({ kind: 'admitted' });
      }
      expect(takeToken(store, 'searxng:brave', T0 + 20, POLICY)).toEqual({
        kind: 'empty',
        nextTokenAt: T0 + BUCKET_REFILL_MS,
      });
      // Another engine has its own bucket.
      expect(takeToken(store, 'searxng:duckduckgo', T0 + 20, POLICY).kind).toBe('admitted');
      // One interval later exactly one query more.
      expect(takeToken(store, 'searxng:brave', T0 + BUCKET_REFILL_MS, POLICY).kind).toBe(
        'admitted',
      );
      expect(takeToken(store, 'searxng:brave', T0 + BUCKET_REFILL_MS, POLICY).kind).toBe('empty');
      expect(store.read('searxng:brave')).toEqual({
        tokens: 0,
        refilledAt: T0 + BUCKET_REFILL_MS,
        backoffUntil: null,
      });
    });

    it('takes no token while the engine backs off, and admits again once it is over', () => {
      const store = make();
      takeToken(store, 'searxng:brave', T0, POLICY);
      backOffEngine(store, 'searxng:brave', T0 + ENGINE_BACKOFF_MS, T0, POLICY);
      expect(takeToken(store, 'searxng:brave', T0 + ENGINE_BACKOFF_MS - 1, POLICY)).toEqual({
        kind: 'backoff',
        until: T0 + ENGINE_BACKOFF_MS,
      });
      // Three intervals refilled the one query taken; the refused take took nothing.
      expect(store.read('searxng:brave')?.tokens).toBe(20);
      expect(takeToken(store, 'searxng:brave', T0 + ENGINE_BACKOFF_MS, POLICY).kind).toBe(
        'admitted',
      );
    });

    it('gives a token back, never above the bucket size, and keeps a back-off', () => {
      const store = make();
      takeToken(store, 'searxng:brave', T0, POLICY);
      takeToken(store, 'searxng:brave', T0, POLICY);
      returnToken(store, 'searxng:brave', T0, POLICY);
      expect(store.read('searxng:brave')?.tokens).toBe(19);
      returnToken(store, 'searxng:brave', T0, POLICY);
      returnToken(store, 'searxng:brave', T0, POLICY);
      expect(store.read('searxng:brave')?.tokens).toBe(20);
      backOffEngine(store, 'searxng:brave', T0 + ENGINE_BACKOFF_MS, T0, POLICY);
      returnToken(store, 'searxng:brave', T0, POLICY);
      expect(store.read('searxng:brave')).toMatchObject({
        tokens: 20,
        backoffUntil: T0 + ENGINE_BACKOFF_MS,
      });
    });

    it('reports the back-off it stored: a longer one already running is kept', () => {
      const store = make();
      expect(backOffEngine(store, 'tavily', T0 + 3_600_000, T0, POLICY)).toBe(T0 + 3_600_000);
      expect(backOffEngine(store, 'tavily', T0 + 600_000, T0, POLICY)).toBe(T0 + 3_600_000);
    });

    it('never shortens a back-off already running', () => {
      const store = make();
      backOffEngine(store, 'tavily', T0 + 3_600_000, T0, POLICY);
      backOffEngine(store, 'tavily', T0 + ENGINE_BACKOFF_MS, T0, POLICY);
      expect(store.read('tavily')?.backoffUntil).toBe(T0 + 3_600_000);
    });

    it('does not overdraw under concurrent takes', async () => {
      const store = make();
      const takes = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          Promise.resolve().then(() => takeToken(store, 'exa', T0 + (i % 3), POLICY)),
        ),
      );
      expect(takes.filter((t) => t.kind === 'admitted')).toHaveLength(20);
      expect(store.read('exa')?.tokens).toBe(0);
    });
  });
}

contract('memoryBucketStore', () => memoryBucketStore());

let temp: TempDatabase;
beforeEach(() => {
  temp = tempDatabase();
});
afterEach(() => {
  temp.dispose();
});

contract('sqliteBucketStore', () => sqliteBucketStore(temp.open()));

describe('sqliteBucketStore on the table', () => {
  it('stores the level in whole queries and instants in the S§4 form', () => {
    const db = temp.open();
    const store = sqliteBucketStore(db);
    // A fraction of a millisecond rounds up, as every stored instant does.
    takeToken(store, 'searxng:brave', T0 + 0.4, POLICY);
    backOffEngine(store, 'searxng:brave', T0 + ENGINE_BACKOFF_MS, T0 + 1, POLICY);
    expect(db.orm.select().from(schema.searchEngineBucket).all()).toEqual([
      {
        engine: 'searxng:brave',
        tokens: 19,
        refilledAt: '2026-12-07T09:00:00.001Z',
        backoffUntil: '2026-12-07T09:10:00.000Z',
      },
    ]);
  });

  it('keeps the level across a restart and two connections never overdraw one bucket', () => {
    const a = sqliteBucketStore(temp.open());
    const b = sqliteBucketStore(temp.open());
    let admitted = 0;
    for (let i = 0; i < 30; i++) {
      const store = i % 2 === 0 ? a : b;
      if (takeToken(store, 'searxng:duckduckgo', T0, POLICY).kind === 'admitted') admitted++;
    }
    expect(admitted).toBe(20);
    const reopened = sqliteBucketStore(temp.open());
    expect(reopened.read('searxng:duckduckgo')?.tokens).toBe(0);
  });

  it('refuses an engine key the table would refuse', () => {
    const store = sqliteBucketStore(temp.open());
    expect(() => takeToken(store, '', T0, POLICY)).toThrow(RangeError);
    expect(() => takeToken(store, 'x'.repeat(129), T0, POLICY)).toThrow(RangeError);
  });
});
