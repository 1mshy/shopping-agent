// One invocation of a run on a scripted lab: what is booked when something is lost, what a resume
// asks again, and what the manifest holds. No network.
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  json,
  messagesRoute,
  type Reply,
  recorded,
  routed,
  type Seen,
} from '../../../packages/llm/test/probe/helpers.ts';
import { MODEL } from '../lib/args.ts';
import { Manifest, readRecords } from '../lib/files.ts';
import type { Batch } from '../lib/plan.ts';
import { PROBE_RESERVE_NANOS, runSession } from '../lib/session.ts';
import {
  type BatchRecord,
  type Endpoint,
  type Lab,
  openLiveLab,
  WORST_BATCH_NANOS,
} from '../lib/step.ts';
import { record } from './fixtures.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-judge-session-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const MANIFEST: Omit<Manifest, 'endpoint' | 'capNanos'> = {
  formatVersion: 1,
  runId: 'x',
  createdAt: 'now',
  commit: 'c',
  rowsSha256: 's',
  model: 'm',
  matcherVersion: 'v',
  promptVersion: 'p',
  effort: 'medium',
};
const PRICES = {
  currency: 'USD',
  standard: {
    ...{ inputNanosPerMTok: 100_000_000, outputNanosPerMTok: 500_000_000 },
    ...{ cacheReadNanosPerMTok: 10_000_000, cacheWriteNanosPerMTok: 125_000_000 },
  },
  longPrompt: null,
} as const;
const ENDPOINT: Endpoint = { prices: PRICES, capabilities: UNKNOWN_CAPABILITIES };
const PLANNED: Batch[] = ['a', 'b', 'c'].map((id) => ({
  ...{ key: `A/${id}#1`, part: 'A', trial: 1 },
  ask: { name: 'x', brand: null, model: null, mustHave: [] },
  rows: [{ id, listing: { title: 't', brand: null, mpn: null, gtin: null, variant: {} } }],
}));
const COST = 200_000;
const PROBE = 500_000;
/** What the harness books for a failed call: the output cap at its price, and the input's bound. */
const HELD = 2_100_000;
/** A batch whose call failed: no reply, so no verdict. */
const lost = (batch: Batch): BatchRecord =>
  record({
    ...{ key: batch.key, rows: batch.rows.map((r) => r.id), status: 'failed', verdicts: {} },
    ...{ costNanos: HELD, calls: [{ reply: null, attempts: [{ reply: null }] }] },
  });

function start(
  o: {
    readonly lab?: Partial<Lab>;
    readonly fails?: string;
    readonly capNanos?: number;
    readonly limit?: number;
    readonly planned?: readonly Batch[];
  } = {},
) {
  const seen = { opened: 0, closed: 0, judged: [] as string[] };
  const lab: Lab = {
    judge: async (batch) => {
      seen.judged.push(batch.key);
      return record({ key: batch.key, rows: batch.rows.map((r) => r.id), costNanos: COST });
    },
    probeNanos: PROBE,
    endpoint: ENDPOINT,
    close: () => {
      seen.closed += 1;
    },
    ...o.lab,
  };
  const end = runSession({
    dir,
    manifest: { ...MANIFEST, capNanos: o.capNanos ?? 500_000_000 },
    planned: o.planned ?? PLANNED,
    limit: o.limit ?? Number.POSITIVE_INFINITY,
    key: null,
    openLab: async () => {
      seen.opened += 1;
      if (o.fails !== undefined) throw new Error(o.fails);
      return lab;
    },
    say: () => {},
  });
  return { seen, end };
}
const manifest = () => Manifest.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));

describe('an invocation', () => {
  it('books the probe and each batch at what they cost, and closes the lab', async () => {
    const { seen, end } = start();
    expect(await end).toEqual({ stopped: 'done', started: 3, spentNanos: PROBE + 3 * COST });
    expect(seen).toMatchObject({ opened: 1, closed: 1 });
    expect(readRecords(dir)).toMatchObject({ open: { batches: 0, probes: 0 } });
  });

  it('asks only for what has no record when it is started again, an invalid reply not among it', async () => {
    const failing: Partial<Lab> = {
      judge: async (b) => ({
        ...lost(b),
        costNanos: COST,
        calls: [{ reply: { stop: { kind: 'end_turn' } } }],
      }),
    };
    expect(await start({ limit: 1, lab: failing }).end).toMatchObject({ stopped: 'limit' });
    const { seen, end } = start();
    expect(await end).toMatchObject({ stopped: 'done', spentNanos: 2 * PROBE + 3 * COST });
    expect(seen.judged).toEqual(['A/b#1', 'A/c#1']);
  });

  it('contacts nothing when nothing is left to ask', async () => {
    await start().end;
    const { seen, end } = start();
    expect(await end).toEqual({ stopped: 'done', started: 0, spentNanos: PROBE + 3 * COST });
    expect(seen.opened).toBe(0);
  });
});

describe('a batch the model gave no reply for', () => {
  const PLAN = PLANNED.concat(
    ['d', 'e'].map((id) => ({
      ...(PLANNED[0] as Batch),
      key: `A/${id}#1`,
      rows: [{ ...(PLANNED[0] as Batch).rows[0], id }] as Batch['rows'],
    })),
  );
  /** A lab that fails the batches named, this time. */
  const failing = (...keys: string[]) => {
    const judged: string[] = [];
    const judge: Lab['judge'] = async (b) => {
      judged.push(b.key);
      const ok = record({ key: b.key, rows: b.rows.map((r) => r.id), costNanos: COST });
      return keys.includes(b.key) ? lost(b) : ok;
    };
    return { judged, judge };
  };
  const go = (lab: ReturnType<typeof failing>, more: { capNanos?: number; limit?: number } = {}) =>
    start({ planned: PLAN, lab: { judge: lab.judge }, ...more }).end;
  const attempts = () => readRecords(dir).records.map((r) => `${r.key}/${r.attempt}`);

  it('is asked once more by the next invocation, before the rest', async () => {
    const first = failing('A/a#1', 'A/b#1', 'A/c#1');
    expect(await go(first)).toMatchObject({ stopped: 'failing', started: 3 });
    const second = failing();
    expect(await go(second)).toEqual({
      ...{ stopped: 'done', started: 5 },
      // Both attempts count against the one cap.
      spentNanos: 2 * PROBE + 3 * HELD + 5 * COST,
    });
    expect(second.judged).toEqual(['A/a#1', 'A/b#1', 'A/c#1', 'A/d#1', 'A/e#1']);
    expect(attempts()).toEqual([
      ...['A/a#1/1', 'A/b#1/1', 'A/c#1/1'],
      ...['A/a#1/2', 'A/b#1/2', 'A/c#1/2', 'A/d#1/1', 'A/e#1/1'],
    ]);
    const third = failing();
    expect(await go(third)).toMatchObject({ stopped: 'done', started: 0 });
  });

  it('is not asked again by the invocation that lost it', async () => {
    const lab = failing('A/b#1');
    expect(await go(lab)).toMatchObject({ stopped: 'done', started: 5 });
    expect(lab.judged).toEqual(PLAN.map((p) => p.key));
  });

  it('is not asked a third time', async () => {
    await go(failing('A/b#1'));
    const second = failing('A/b#1');
    await go(second);
    expect(second.judged).toEqual(['A/b#1']);
    const third = failing();
    expect(await go(third)).toMatchObject({ stopped: 'done', started: 0 });
    expect(third.judged).toEqual([]);
    expect(attempts().filter((x) => x.startsWith('A/b'))).toEqual(['A/b#1/1', 'A/b#1/2']);
  });

  it('keeps its second chance while the outage lasts: the first failure stops the resume', async () => {
    await go(failing('A/a#1', 'A/b#1', 'A/c#1'));
    const still = failing('A/a#1', 'A/b#1', 'A/c#1');
    expect(await go(still)).toMatchObject({ stopped: 'failing', started: 1 });
    const after = failing();
    expect(await go(after)).toMatchObject({ stopped: 'done', started: 4 });
    expect(after.judged).toEqual(['A/b#1', 'A/c#1', 'A/d#1', 'A/e#1']);
  });

  it('is not asked where the cap has no room for it', async () => {
    await go(failing('A/e#1'));
    const lab = failing();
    const spent = PROBE + 4 * COST + HELD;
    const capNanos = 500_000_000;
    expect(readRecords(dir).records.reduce((n, r) => n + (r.costNanos ?? 0), PROBE)).toBe(spent);
    expect(spent + WORST_BATCH_NANOS).toBeLessThan(capNanos);
    expect(await go(lab)).toMatchObject({ started: 1, spentNanos: spent + PROBE + COST });
  });

  it.each([
    ['truncated', [{ reply: { stop: { kind: 'truncated' } } }]],
    [
      'invalid, and its repair failed',
      [{ reply: { stop: { kind: 'end_turn' } } }, { reply: null }],
    ],
  ])('is another thing than a reply that was %s: that stays as it is', async (_, calls) => {
    const judge: Lab['judge'] = async (b) => ({ ...lost(b), costNanos: COST, calls });
    await start({ planned: PLAN, limit: 1, lab: { judge } }).end;
    const lab = failing();
    await go(lab);
    expect(lab.judged).toEqual(['A/b#1', 'A/c#1', 'A/d#1', 'A/e#1']);
  });

  it('is asked in the plan’s order with nothing before it when nothing failed', async () => {
    const lab = failing();
    await go(lab);
    expect(lab.judged).toEqual(PLAN.map((p) => p.key));
    expect(attempts()).toEqual(PLAN.map((p) => `${p.key}/1`));
  });
});

describe('spend that leaves no record', () => {
  it('is booked at its worst for a probe that failed', async () => {
    await expect(start({ fails: 'the probe failed' }).end).rejects.toThrow('the probe failed');
    expect(readRecords(dir)).toMatchObject({ probes: [], open: { batches: 0, probes: 1 } });
    expect(await start().end).toMatchObject({
      spentNanos: PROBE_RESERVE_NANOS + PROBE + 3 * COST,
    });
  });

  it('is booked at its worst for a batch that threw after its call, which is asked again', async () => {
    const throws: Partial<Lab> = {
      judge: async () => {
        throw new Error('disk full');
      },
    };
    const first = start({ lab: throws });
    await expect(first.end).rejects.toThrow('disk full');
    expect(first.seen.closed).toBe(1);
    expect(readRecords(dir)).toMatchObject({ records: [], open: { batches: 1, probes: 0 } });
    const { seen, end } = start();
    expect(await end).toMatchObject({ spentNanos: WORST_BATCH_NANOS + 2 * PROBE + 3 * COST });
    expect(seen.judged).toHaveLength(3);
    // The record settles the second start only: the first stays booked.
    expect(readRecords(dir)).toMatchObject({ open: { batches: 1, probes: 0 } });
  });

  it('cannot pass the cap however often a probe fails', async () => {
    const capNanos = 3 * PROBE_RESERVE_NANOS;
    for (let i = 0; i < 3; i += 1) {
      await expect(start({ fails: 'no', capNanos }).end).rejects.toThrow('no');
    }
    const { seen, end } = start({ capNanos });
    expect(await end).toEqual({ stopped: 'cap', started: 0, spentNanos: capNanos });
    expect(seen.opened).toBe(0);
  });

  it('cannot pass the cap however often a batch throws', async () => {
    const capNanos = 2 * (WORST_BATCH_NANOS + PROBE) + PROBE;
    const lab: Partial<Lab> = {
      judge: async () => {
        throw new Error('again');
      },
    };
    let calls = 0;
    for (let i = 0; i < 10; i += 1) {
      const { end } = start({ lab, capNanos });
      const stopped = await end.then(
        (e) => e.stopped,
        () => 'threw',
      );
      if (stopped === 'cap') break;
      calls += 1;
    }
    expect(calls).toBe(2);
  });
});

describe('the manifest', () => {
  it('holds the prices and capabilities the run used', async () => {
    await start({ limit: 1 }).end;
    expect(manifest().endpoint).toEqual(ENDPOINT);
  });

  it('takes another measured speed, which says nothing about what is sent', async () => {
    await start({ limit: 1 }).end;
    const faster = { ...UNKNOWN_CAPABILITIES, outputTokensPerSecond: 123.4 };
    const endpoint = { prices: PRICES, capabilities: faster };
    expect(await start({ lab: { endpoint } }).end).toMatchObject({ stopped: 'done' });
    expect(manifest().endpoint).toEqual(ENDPOINT);
  });

  it.each([
    ['prices', { ...ENDPOINT, prices: { ...PRICES, longPrompt: null, currency: 'CAD' as const } }],
    [
      'capabilities',
      {
        ...ENDPOINT,
        capabilities: { ...UNKNOWN_CAPABILITIES, supportsJsonSchema: 'yes' as const },
      },
    ],
  ])('refuses to go on with other %s, before any batch', async (what, endpoint) => {
    await start({ limit: 1 }).end;
    const { seen, end } = start({ lab: { endpoint } });
    await expect(end).rejects.toThrow(`other ${what}`);
    expect(seen).toMatchObject({ judged: [], closed: 1 });
  });

  it('refuses a folder whose records have lost their manifest, before anything is contacted', async () => {
    await start({ limit: 1 }).end;
    rmSync(join(dir, 'manifest.json'));
    const { seen, end } = start();
    await expect(end).rejects.toThrow('no manifest.json');
    expect(seen.opened).toBe(0);
    // Nor is one written, or the next try would go on under this invocation's prompt.
    expect(readdirSync(dir)).not.toContain('manifest.json');
  });

  it('refuses another commit before anything is contacted', async () => {
    await start({ limit: 1 }).end;
    const { seen, end } = start({ capNanos: 400_000_000 });
    await expect(end).rejects.toThrow('capNanos');
    expect(seen.opened).toBe(0);
  });
});

it('a line that was cut stops the reading instead of losing what it booked', async () => {
  await start({ limit: 1 }).end;
  appendFileSync(join(dir, 'batches.jsonl'), '{"kind":"star');
  expect(() => readRecords(dir)).toThrow();
});

describe('the real lab, on the committed recordings of the model', () => {
  const KEY = 'sk-test-Zq8vX2mN4pR7tY1wK6jH3gF9dS5aL0cB';
  const LIST = {
    anthropic: {
      id: 'anthropic',
      models: {
        [MODEL]: {
          id: MODEL,
          limit: { context: 200_000, output: 64_000 },
          cost: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
        },
      },
    },
  };
  /** What no recording answers gets the recorded product record: valid JSON, and no verdict. */
  const known = (req: Seen): Reply => {
    const reply = messagesRoute(req);
    return reply.reject === undefined ? reply : recorded('anthropic', 'messages-json-schema');
  };
  const live = (route: (req: Seen) => Reply) => {
    const fetch = routed(route);
    const prefillFetch = routed(() => json(LIST));
    const end = runSession({
      ...{ dir, planned: PLANNED, limit: Number.POSITIVE_INFINITY, key: KEY, say: () => {} },
      manifest: { ...MANIFEST, capNanos: 500_000_000 },
      openLab: () =>
        openLiveLab({
          ...{ model: MODEL, keyText: KEY, baseUrl: undefined, say: () => {} },
          ...{ fetch, prefillFetch },
        }),
    });
    return { fetch, prefillFetch, end };
  };
  // A temporary folder of this test's own: other files open labs at the same time.
  let own: string;
  beforeEach(() => {
    own = mkdtempSync(join(tmpdir(), 'dasher-judge-own-'));
    // What `tmpdir()` reads: TMPDIR, and on Windows TEMP.
    for (const name of ['TMPDIR', 'TEMP']) vi.stubEnv(name, own);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(own, { recursive: true, force: true });
  });

  it('saves and probes the endpoint, notes its prices, and sends the list no key', async () => {
    let folder: string[] = [];
    const { fetch, prefillFetch, end } = live((req) => {
      folder = readdirSync(own);
      return known(req);
    });
    // Three batches with no verdict in a row: the run takes that for an outage.
    expect(await end).toMatchObject({ stopped: 'failing', started: 3 });
    expect(manifest().endpoint?.prices).toEqual({
      currency: 'USD',
      standard: {
        inputNanosPerMTok: 100_000_000,
        outputNanosPerMTok: 500_000_000,
        cacheReadNanosPerMTok: 10_000_000,
        cacheWriteNanosPerMTok: 125_000_000,
      },
      longPrompt: null,
    });
    expect(manifest().endpoint?.capabilities.contextLength).toBeGreaterThan(0);
    const { probes, records, open } = readRecords(dir);
    expect(probes[0]?.costNanos).toBeGreaterThan(0);
    expect(probes[0]?.costNanos).toBeLessThan(PROBE_RESERVE_NANOS);
    expect(records.every((r) => (r.costNanos ?? 0) > 0)).toBe(true);
    expect(open).toEqual({ batches: 0, probes: 0 });
    expect(new Set(fetch.seen.map((s) => new URL(s.url).host))).toEqual(
      new Set(['api.anthropic.com']),
    );
    expect(prefillFetch.seen.map((s) => s.url)).toEqual(['https://models.dev/api.json']);
    expect(JSON.stringify(prefillFetch.seen)).not.toContain(KEY);
    for (const file of readdirSync(dir)) {
      expect(readFileSync(join(dir, file), 'utf8'), file).not.toContain(KEY);
    }
    expect(folder).toEqual([expect.stringMatching(/^dasher-judge-eval-/)]);
    expect(readdirSync(own)).toEqual([]);
  });

  it('books a probe whose key was refused, and leaves no folder with the key', async () => {
    const refused = { type: 'error', error: { type: 'authentication_error', message: KEY } };
    const { end } = live(() => json(refused, 401));
    const error = await end.then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toContain('unauthenticated');
    expect(error?.message).not.toContain(KEY);
    expect(readRecords(dir).open).toEqual({ batches: 0, probes: 1 });
    expect(readdirSync(own)).toEqual([]);
  });
});
