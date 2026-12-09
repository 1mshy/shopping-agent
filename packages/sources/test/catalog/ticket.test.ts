// Never called from watches, sweeps or scheduled jobs (S§5.3): the call needs a ticket that only
// the source's own issuer mints, for a search a person started, on the source's clock, counted per
// search run. The compile-time half is in catalog.types.ts.
import { describe, expect, it } from 'vitest';
import {
  CATALOG_CALLS_PER_SEARCH_RUN,
  CATALOG_MAX_TRACKED_RUNS,
  CATALOG_RUN_MEMORY_MS,
  CATALOG_TICKET_MAX_LIFETIME_MS,
  type UserSearchStart,
  type UserSearchTicket,
} from '../../src/index.ts';
import { catalog, clock, product, scripted, searchReply, searchRequest, T0 } from './fixtures.ts';

const body = searchReply([product('a', 'Sock', [{}])]);

function setup() {
  const c = clock();
  const { door, sent } = scripted({ body });
  return { ...catalog(door, c), sent, c };
}

const start = (deadline: number, searchRunId = 'run-1'): UserSearchStart => ({
  trigger: 'user',
  searchRunId,
  runType: 'fast_search',
  deadline,
});

describe('the job-path refusal', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a scheduled trigger', { trigger: 'scheduled' }],
    ['a sweep', { trigger: 'sweep' }],
    ['a recommendation job', { runType: 'recommendation_job' }],
    ['a dig-deeper store run', { runType: 'store_run' }],
    ['a chat run', { runType: 'chat' }],
    ['no search run', { searchRunId: '' }],
    ['a past deadline', { deadline: T0 - 1 }],
    ['a standing ticket', { deadline: T0 + CATALOG_TICKET_MAX_LIFETIME_MS + 1 }],
  ])('issues no ticket for %s', (_, change) => {
    const { issuer } = setup();
    const value = { ...start(T0 + 40_000), ...change } as unknown as UserSearchStart;
    expect(() => issuer.issue(value)).toThrow(RangeError);
  });

  it('issues one for a fast search and a dig-deeper job a person started', () => {
    const { issuer } = setup();
    for (const runType of ['fast_search', 'deep_job'] as const) {
      const t = issuer.issue({
        trigger: 'user',
        searchRunId: `run-${runType}`,
        runType,
        deadline: T0 + CATALOG_TICKET_MAX_LIFETIME_MS,
      });
      expect(t.runType).toBe(runType);
      expect(t.deadline).toBe(T0 + CATALOG_TICKET_MAX_LIFETIME_MS);
      expect(Object.isFrozen(t)).toBe(true);
    }
  });

  it("takes no time from the caller: a forged `now` cannot make a year's ticket", () => {
    const { issuer } = setup();
    const year = 365 * 24 * 60 * 60 * 1000;
    const issue = issuer.issue as unknown as (s: UserSearchStart, now: number) => unknown;
    expect(() => issue.call(issuer, start(T0 + year), T0 + year - 1000)).toThrow(RangeError);
  });

  it.each<[string, () => unknown]>([
    ['no ticket', () => undefined],
    [
      'an object shaped like one',
      () => ({ searchRunId: 'run-1', runType: 'fast_search', deadline: 9e15 }),
    ],
  ])('makes no request with %s', async (_, forged) => {
    const { source, sent, c } = setup();
    const outcome = await source.search(searchRequest(c.now()), forged() as UserSearchTicket);
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      coverage: { attempted: false },
    });
    expect(sent).toHaveLength(0);
  });

  it('makes no request with a copy of a real ticket, one made from its prototype or its constructor', async () => {
    const { source, ticket, sent, c } = setup();
    const real = ticket();
    const forgeries: unknown[] = [
      { ...real },
      structuredClone(real),
      Object.create(Object.getPrototypeOf(real)),
    ];
    const Ctor = Object.getPrototypeOf(real).constructor as new (...args: unknown[]) => unknown;
    expect(() => new Ctor(Symbol('catalog ticket'), 'run-x', 'fast_search', T0 + 1000)).toThrow(
      TypeError,
    );
    for (const forged of forgeries) {
      expect(await source.search(searchRequest(c.now()), forged as UserSearchTicket)).toMatchObject(
        {
          kind: 'failed',
          reason: 'ticket_refused',
        },
      );
    }
    expect(sent).toHaveLength(0);
  });

  it("is valid only at its issuer's source", async () => {
    const c = clock();
    const { door, sent } = scripted({ body });
    const a = catalog(door, c);
    const b = catalog(door, c);
    expect(await b.source.search(searchRequest(c.now()), a.ticket())).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      detail: "the call carries no ticket of this source's issuer for a user-started search",
    });
    expect(sent).toHaveLength(0);
    expect(await a.source.search(searchRequest(c.now()), a.ticket())).toMatchObject({
      kind: 'leads',
    });
  });

  it("refuses a ticket once its search's deadline has passed, on the source's clock", async () => {
    const { source, ticket, sent, c } = setup();
    const t = ticket();
    c.set(t.deadline);
    expect(await source.search(searchRequest(c.now()), t)).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      detail: "the ticket's search is over",
    });
    expect(sent).toHaveLength(0);
  });

  it('refuses a ticket past its lifetime even if the wall clock was set back', async () => {
    const { source, issuer, sent, c } = setup();
    const t = issuer.issue(start(T0 + CATALOG_TICKET_MAX_LIFETIME_MS));
    c.set(T0 + CATALOG_TICKET_MAX_LIFETIME_MS);
    c.setWall(T0);
    expect(await source.search(searchRequest(c.now()), t)).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
    });
    expect(sent).toHaveLength(0);
  });

  it('caps the request deadline at the ticket end', async () => {
    const { source, issuer, sent, c } = setup();
    const t = issuer.issue(start(T0 + 1000));
    await source.search(searchRequest(c.now(), { deadline: T0 + 600_000 }), t);
    expect(sent[0]?.deadline).toBe(T0 + 1000);
  });

  it(`allows ${CATALOG_CALLS_PER_SEARCH_RUN} searches per ticket, cached or not, and no more`, async () => {
    const { source, ticket, sent, c } = setup();
    const t = ticket();
    for (let i = 0; i < CATALOG_CALLS_PER_SEARCH_RUN; i++) {
      expect(await source.search(searchRequest(c.now(), { query: `q${i}` }), t)).toMatchObject({
        kind: 'leads',
      });
    }
    expect(await source.search(searchRequest(c.now(), { query: 'one more' }), t)).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      detail: 'the search run has made all the Catalog searches one user search may make',
    });
    expect(sent).toHaveLength(CATALOG_CALLS_PER_SEARCH_RUN);
  });

  it('counts calls per search run: a fresh ticket for the same run shares the count', async () => {
    const { source, issuer, sent, c } = setup();
    const outcomes: string[] = [];
    for (let i = 0; i < CATALOG_CALLS_PER_SEARCH_RUN + 2; i++) {
      const t = issuer.issue(start(c.now() + 60_000, 'run-7'));
      outcomes.push((await source.search(searchRequest(c.now(), { query: `q${i}` }), t)).kind);
    }
    expect(outcomes).toEqual(['leads', 'leads', 'leads', 'failed', 'failed']);
    expect(sent).toHaveLength(CATALOG_CALLS_PER_SEARCH_RUN);
  });

  it('gives a second ticket for a live run no later end than the run has', () => {
    const { issuer } = setup();
    issuer.issue(start(T0 + 40_000, 'run-8'));
    expect(issuer.issue(start(T0 + 600_000, 'run-8')).deadline).toBe(T0 + 40_000);
  });

  it('refuses to issue for a run whose earlier ticket has expired, until long after', () => {
    const { issuer, c } = setup();
    issuer.issue(start(T0 + 1000, 'run-9'));
    c.set(T0 + 2000);
    expect(() => issuer.issue(start(c.now() + 60_000, 'run-9'))).toThrow(/the search run is over/);
    // The memory is bounded: once the run is long gone, its id is forgotten.
    c.set(T0 + CATALOG_TICKET_MAX_LIFETIME_MS + CATALOG_RUN_MEMORY_MS);
    expect(() => issuer.issue(start(c.now() + 60_000, 'run-9'))).not.toThrow();
  });

  it(`remembers at most ${CATALOG_MAX_TRACKED_RUNS} live runs and then refuses rather than forget one`, () => {
    const { issuer, c } = setup();
    for (let i = 0; i < CATALOG_MAX_TRACKED_RUNS; i++) issuer.issue(start(T0 + 60_000, `r${i}`));
    expect(() => issuer.issue(start(T0 + 60_000, 'one-more'))).toThrow(/too many search runs/);
    expect(() => issuer.issue(start(T0 + 60_000, 'r0'))).not.toThrow();
    c.set(T0 + CATALOG_TICKET_MAX_LIFETIME_MS + CATALOG_RUN_MEMORY_MS);
    expect(() => issuer.issue(start(c.now() + 60_000, 'one-more'))).not.toThrow();
  });
});
