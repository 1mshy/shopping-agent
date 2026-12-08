// The Catalog is a lead source for user-initiated searches only (S§5.3): never for watches, sweeps
// or scheduled jobs. That rule is a property of the call, not a comment: `CatalogSource.search`
// requires a `UserSearchTicket`, and a ticket
//   - can only come from `UserSearchTicket.issue`, which takes `trigger: 'user'` and a run type of
//     a search a person started (`fast_search`, or `deep_job`, the dig-deeper a person opts into
//     per search). A watch, a sweep or a recommendation job has no such run type, and S§2.9's
//     queue work has no run at all;
//   - is nominal: an object literal, a copy or a cast is not a ticket (an ECMAScript private
//     field, checked with `#issued in value`);
//   - lives only as long as the one search it was issued for: its deadline is the search's own and
//     may be at most `CATALOG_TICKET_MAX_LIFETIME_MS` away, so no job can hold a standing ticket;
//   - allows at most `CATALOG_CALLS_PER_TICKET` searches, so one user search cannot become a
//     harvesting loop ("No bulk harvesting", lab/catalog/SOURCES.md §5).
import type { RunType } from '@agentic-dasher/shared';

/** The run types of a search a person started (S§5.6 fast mode, S§5.6 "Dig deeper"). */
export const USER_SEARCH_RUN_TYPES = [
  'fast_search',
  'deep_job',
] as const satisfies readonly RunType[];
export type UserSearchRunType = (typeof USER_SEARCH_RUN_TYPES)[number];

/** Catalog searches one ticket allows (the query and at most two variants of it). */
export const CATALOG_CALLS_PER_TICKET = 3;
/** The furthest a ticket's deadline may be from its issue: a dig-deeper job's 10 min, with room. */
export const CATALOG_TICKET_MAX_LIFETIME_MS = 15 * 60 * 1000;

/** What the user-initiated search path knows when a person starts a search. */
export interface UserSearchStart {
  readonly trigger: 'user';
  /** The saved `search_run` (S§2.9: saved before any retailer is contacted). */
  readonly searchRunId: string;
  readonly runType: UserSearchRunType;
  /** The search's own deadline, epoch milliseconds. The ticket is void from then on. */
  readonly deadline: number;
}

/** Why `search` refused a ticket; no request was made. */
export type TicketRefusal = 'not_a_ticket' | 'expired' | 'spent';

interface TicketState {
  calls: number;
  readonly deadline: number;
}

const states = new WeakMap<UserSearchTicket, TicketState>();

/** Proof that a Catalog search serves a search a person started; see the module comment. */
export class UserSearchTicket {
  readonly #issued = true;
  readonly searchRunId: string;
  readonly runType: UserSearchRunType;
  readonly deadline: number;

  private constructor(start: UserSearchStart) {
    this.searchRunId = start.searchRunId;
    this.runType = start.runType;
    this.deadline = start.deadline;
    states.set(this, { calls: 0, deadline: start.deadline });
    Object.freeze(this);
  }

  /**
   * Issues the ticket for one user-started search. Throws a RangeError for anything else (a value
   * that got past the types: another trigger or run type, a deadline that is past, or one further
   * than `CATALOG_TICKET_MAX_LIFETIME_MS` from `now`).
   */
  static issue(start: UserSearchStart, now: number = Date.now()): UserSearchTicket {
    const problems = [
      start.trigger !== 'user' && 'the trigger is not a user',
      !(USER_SEARCH_RUN_TYPES as readonly string[]).includes(start.runType) &&
        `run type ${String(start.runType)} is not a search a person started`,
      (typeof start.searchRunId !== 'string' ||
        start.searchRunId.length === 0 ||
        start.searchRunId.length > 200) &&
        'no search run id',
      (!Number.isFinite(start.deadline) || start.deadline <= now) && 'the deadline is past',
      start.deadline - now > CATALOG_TICKET_MAX_LIFETIME_MS &&
        'the deadline is further than one search can last',
    ].filter((p): p is string => typeof p === 'string');
    if (problems.length > 0) {
      throw new RangeError(`no Catalog ticket: ${problems.join('; ')}`);
    }
    return new UserSearchTicket(start);
  }

  /** True only for a ticket `issue` made. */
  static isTicket(value: unknown): value is UserSearchTicket {
    return typeof value === 'object' && value !== null && #issued in value;
  }
}

/**
 * Spends one search of the ticket at `now`; null when allowed, else why not. Module-internal: not
 * exported from the package.
 */
export function spendTicket(ticket: unknown, now: number): TicketRefusal | null {
  if (!UserSearchTicket.isTicket(ticket)) return 'not_a_ticket';
  const state = states.get(ticket);
  if (state === undefined) return 'not_a_ticket';
  if (now >= state.deadline) return 'expired';
  if (state.calls >= CATALOG_CALLS_PER_TICKET) return 'spent';
  state.calls += 1;
  return null;
}
