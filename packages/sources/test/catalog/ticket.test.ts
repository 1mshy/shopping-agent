// Never called from watches, sweeps or scheduled jobs (S§5.3): the call needs a ticket only a
// user-started search can get. The compile-time half is in ticket.types.ts.
import { describe, expect, it } from 'vitest';
import {
  CATALOG_CALLS_PER_TICKET,
  CATALOG_TICKET_MAX_LIFETIME_MS,
  createCatalogSource,
  type UserSearchStart,
  UserSearchTicket,
} from '../../src/index.ts';
import { clock, product, scripted, searchReply, searchRequest, ticket } from './fixtures.ts';

const body = searchReply([product('a', 'Sock', [{}])]);

describe('the job-path refusal', () => {
  it.each<[string, Record<string, unknown>]>([
    ['a scheduled trigger', { trigger: 'scheduled' }],
    ['a sweep', { trigger: 'sweep' }],
    ['a recommendation job', { runType: 'recommendation_job' }],
    ['a dig-deeper store run', { runType: 'store_run' }],
    ['a chat run', { runType: 'chat' }],
    ['no search run', { searchRunId: '' }],
    ['a past deadline', { deadline: 1_000 }],
    ['a standing ticket', { deadline: 2_000 + CATALOG_TICKET_MAX_LIFETIME_MS + 1 }],
  ])('issues no ticket for %s', (_, change) => {
    const start = {
      trigger: 'user',
      searchRunId: 'run-1',
      runType: 'fast_search',
      deadline: 2_000 + 40_000,
      ...change,
    } as unknown as UserSearchStart;
    expect(() => UserSearchTicket.issue(start, 2_000)).toThrow(RangeError);
  });

  it('issues one for a fast search and a dig-deeper job a person started', () => {
    for (const runType of ['fast_search', 'deep_job'] as const) {
      const t = UserSearchTicket.issue(
        {
          trigger: 'user',
          searchRunId: 'run-1',
          runType,
          deadline: 2_000 + CATALOG_TICKET_MAX_LIFETIME_MS,
        },
        2_000,
      );
      expect(UserSearchTicket.isTicket(t)).toBe(true);
      expect(t.runType).toBe(runType);
    }
  });

  it.each<[string, unknown]>([
    ['no ticket', undefined],
    ['an object shaped like one', { searchRunId: 'run-1', runType: 'fast_search', deadline: 9e15 }],
    ['a copy of a real one', { ...ticket(Date.now()) }],
    ['an object made from its prototype', Object.create(UserSearchTicket.prototype)],
  ])('makes no request with %s', async (_, forged) => {
    const c = clock();
    const { transport, sent } = scripted({ body });
    const outcome = await createCatalogSource({ transport, now: c.now }).search(
      searchRequest(c.now()),
      forged as UserSearchTicket,
    );
    expect(outcome).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      coverage: { attempted: false },
    });
    expect(sent).toHaveLength(0);
  });

  it("refuses a ticket once its search's deadline has passed", async () => {
    const c = clock();
    const { transport, sent } = scripted({ body });
    const source = createCatalogSource({ transport, now: c.now });
    const t = ticket(c.now());
    c.set(t.deadline);
    expect(await source.search(searchRequest(c.now()), t)).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
      detail: "the ticket's search is over",
    });
    expect(sent).toHaveLength(0);
  });

  it(`allows ${CATALOG_CALLS_PER_TICKET} searches per ticket, cached or not, and no more`, async () => {
    const c = clock();
    const { transport, sent } = scripted({ body });
    const source = createCatalogSource({ transport, now: c.now });
    const t = ticket(c.now());
    for (let i = 0; i < CATALOG_CALLS_PER_TICKET; i++) {
      expect(await source.search(searchRequest(c.now(), { query: `q${i}` }), t)).toMatchObject({
        kind: 'leads',
      });
    }
    expect(await source.search(searchRequest(c.now(), { query: 'one more' }), t)).toMatchObject({
      kind: 'failed',
      reason: 'ticket_refused',
    });
    expect(sent).toHaveLength(CATALOG_CALLS_PER_TICKET);
  });
});
