import { describe, it } from 'vitest';
import { CoverageRecord } from '../src/index.ts';
import { expectRefused, expectValid } from './check.ts';

const flags = { enabled: true, attempted: true, completed: true, walled: false, timedOut: false };
const counts = { foundUnverified: 0, verified: 0 };

// A fast search in Canada (S§5.6 step 2): the Catalog, two engines (Brave did not answer in time),
// three directory stores (one walled, one cut by the deadline), and a disabled marketplace.
const record = {
  sources: [
    { kind: 'catalog', ...flags, foundUnverified: 6, verified: 0 },
    { kind: 'web_search', engine: 'duckduckgo', ...flags, foundUnverified: 9, verified: 3 },
    { kind: 'web_search', engine: 'brave', ...flags, completed: false, timedOut: true, ...counts },
    {
      kind: 'store',
      host: 'www.bestbuy.ca',
      storeId: 4,
      ...flags,
      foundUnverified: 1,
      verified: 2,
    },
    {
      kind: 'store',
      host: 'shop.example.ca',
      storeId: null,
      ...flags,
      completed: true,
      walled: true,
      ...counts,
    },
    {
      kind: 'store',
      host: 'slow.example.ca',
      storeId: 9,
      ...flags,
      completed: false,
      timedOut: true,
      ...counts,
    },
    {
      kind: 'marketplace',
      adapterId: 'kijiji',
      ...flags,
      enabled: false,
      attempted: false,
      completed: false,
      ...counts,
    },
  ],
};
const store = record.sources[3];

describe('CoverageRecord (S§2.8)', () => {
  it('accepts a realistic record, including an unresponsive engine', () => {
    expectValid(CoverageRecord, record);
    expectValid(CoverageRecord, { sources: [] });
    // Enabled but never attempted (the deadline came first).
    expectValid(CoverageRecord, {
      sources: [{ ...store, attempted: false, completed: false, ...counts }],
    });
  });

  it('cannot attempt a disabled source, or complete, wall or time out an unattempted one', () => {
    const one = (o: object) => ({ sources: [{ ...store, ...o }] });
    expectRefused(CoverageRecord, one({ enabled: false }), 'sources.0.attempted');
    expectRefused(CoverageRecord, one({ attempted: false }), 'sources.0.completed');
    const idle = { attempted: false, completed: false, ...counts };
    expectRefused(CoverageRecord, one({ ...idle, walled: true }), 'sources.0.walled');
    expectRefused(CoverageRecord, one({ ...idle, timedOut: true }), 'sources.0.timedOut');
  });

  it('cannot count what was not attempted, nor be completed and timed out at once', () => {
    const one = (o: object) => ({ sources: [{ ...store, ...o }] });
    const idle = { attempted: false, completed: false };
    expectRefused(
      CoverageRecord,
      one({ ...idle, verified: 1, foundUnverified: 0 }),
      'sources.0.verified',
    );
    expectRefused(
      CoverageRecord,
      one({ ...idle, verified: 0, foundUnverified: 2 }),
      'sources.0.foundUnverified',
    );
    expectRefused(CoverageRecord, one({ timedOut: true }), 'sources.0.timedOut');
  });

  it('says what a cancel stopped: asked, not completed, and absent otherwise (P2-W3b)', () => {
    const one = (o: object) => ({ sources: [{ ...store, completed: false, ...o }] });
    expectValid(CoverageRecord, one({ stopped: true }));
    // A read there had timed out, or failed, before the cancel stopped another.
    expectValid(
      CoverageRecord,
      one({ stopped: true, timedOut: true, readFailures: ['timed_out'] }),
    );
    expectRefused(CoverageRecord, one({ stopped: true, completed: true }), 'sources.0.stopped');
    expectRefused(
      CoverageRecord,
      one({ stopped: true, attempted: false, ...counts }),
      'sources.0.stopped',
    );
    expectRefused(CoverageRecord, one({ stopped: false }), 'sources.0.stopped');
  });

  it('holds counts as non-negative integers and refuses model-shaped extras', () => {
    expectRefused(CoverageRecord, { sources: [{ ...store, verified: 1.5 }] }, 'sources.0.verified');
    expectRefused(CoverageRecord, { sources: [{ ...store, verified: -1 }] }, 'sources.0.verified');
    expectRefused(CoverageRecord, { sources: [{ ...store, note: 'mostly fine' }] }, 'sources.0');
    expectRefused(CoverageRecord, { sources: [{ ...store, kind: 'deal_feed' }] }, 'sources.0.kind');
  });

  it('names a store’s failed reads by reason, each once, where it was asked and did not complete', () => {
    const one = (o: object) => ({ sources: [{ ...store, completed: false, ...o }] });
    expectValid(CoverageRecord, one({ readFailures: ['timed_out', 'not_found'], timedOut: true }));
    expectRefused(CoverageRecord, one({ readFailures: [] }), 'sources.0.readFailures');
    const twice = { readFailures: ['empty', 'empty'] };
    expectRefused(CoverageRecord, one(twice), 'sources.0.readFailures');
    expectRefused(CoverageRecord, one({ readFailures: ['HTTP 503'] }), 'sources.0.readFailures.0');
    const failed = { readFailures: ['empty'] };
    expectRefused(CoverageRecord, one({ ...failed, completed: true }), 'sources.0.readFailures');
    const idle = { ...failed, attempted: false, ...counts };
    expectRefused(CoverageRecord, one(idle), 'sources.0.readFailures');
  });

  it('says how many sources it leaves out, when it does', () => {
    expectValid(CoverageRecord, { ...record, sourcesLeftOut: 1 });
    for (const n of [0, -1, 1.5, '1', null]) {
      expectRefused(CoverageRecord, { ...record, sourcesLeftOut: n }, 'sourcesLeftOut');
    }
  });

  it('names the model steps that gave no answer, each once', () => {
    const record = (modelSteps: unknown) => ({ sources: [], modelSteps });
    const cut = { step: 'judge', ended: 'cut' };
    expectValid(CoverageRecord, record([{ step: 'interpret', ended: 'failed' }, cut]));
    expectRefused(CoverageRecord, record([]), 'modelSteps');
    expectRefused(CoverageRecord, record([cut, { ...cut, ended: 'failed' }]), 'modelSteps');
    expectRefused(CoverageRecord, record([{ ...cut, ended: 'answered' }]), 'modelSteps.0.ended');
    expectRefused(CoverageRecord, record([{ ...cut, step: 'chat' }]), 'modelSteps.0.step');
    expectRefused(CoverageRecord, record([{ ...cut, error: 'x' }]), 'modelSteps.0');
  });

  it('says what became of every offer the Catalog returned (P2-V3)', () => {
    const dropped = {
      other_currency: 4,
      no_link: 0,
      no_title: 0,
      duplicate: 0,
      over_cap: 0,
      malformed: 0,
      not_a_link: 0,
      per_host_cap: 1,
    };
    const answer = { asked: 20, products: 10, total: 20, offers: 10, dropped, handedOn: 5 };
    const one = (o: object, answered: object = answer) => ({
      sources: [{ ...record.sources[0], answer: answered, ...o }],
    });
    expectValid(CoverageRecord, one({}));
    expectValid(CoverageRecord, one({}, { ...answer, total: null }));
    // Every offer is either handed on or dropped for a reason.
    expectRefused(CoverageRecord, one({}, { ...answer, handedOn: 6 }), 'sources.0.answer');
    const { per_host_cap: _, ...seven } = dropped;
    expectRefused(
      CoverageRecord,
      one({}, { ...answer, dropped: seven }),
      'sources.0.answer.dropped.per_host_cap',
    );
    const extra = { ...answer, dropped: { ...dropped, dear: 0 } };
    expectRefused(CoverageRecord, one({}, extra), 'sources.0.answer.dropped');
    const idle = { attempted: false, completed: false, ...counts };
    expectRefused(CoverageRecord, one(idle), 'sources.0.answer');
    // It is the Catalog's alone.
    expectRefused(CoverageRecord, { sources: [{ ...store, answer }] }, 'sources.0');
  });

  it('lists each source once and identifies it properly', () => {
    expectRefused(CoverageRecord, { sources: [store, { ...store, storeId: 5 }] }, 'sources');
    const catalog = record.sources[0];
    expectRefused(CoverageRecord, { sources: [catalog, catalog] }, 'sources');
    expectRefused(
      CoverageRecord,
      { sources: [{ ...store, host: 'WWW.BestBuy.ca' }] },
      'sources.0.host',
    );
    expectRefused(
      CoverageRecord,
      { sources: [{ ...store, host: 'https://bestbuy.ca' }] },
      'sources.0.host',
    );
    const engine = record.sources[1];
    expectRefused(
      CoverageRecord,
      { sources: [{ ...engine, engine: 'Duck Duck Go' }] },
      'sources.0.engine',
    );
  });
});
