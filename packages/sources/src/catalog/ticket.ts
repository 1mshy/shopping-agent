// The Catalog is a lead source for user-initiated searches only (S§5.3): never for watches, sweeps
// or scheduled jobs. That rule is a property of the call, not a comment: `CatalogSource.search`
// requires a `UserSearchTicket`, and
//   - only the source's ticket issuer mints one. `createCatalogSource` returns the source and a
//     separate `CatalogTicketIssuer`; a ticket is valid only at the source its issuer belongs to
//     (the issuer's own WeakMap: there is no public constructor, no static, and an object literal,
//     a copy or a cast is not a ticket). The composition root hands the issuer to the search-run
//     service and to nothing else; that service (P2-6a) issues a ticket only after the
//     `search_run` row of a person's search is saved;
//   - `issue` takes `trigger: 'user'` and the run type of a search a person started (`fast_search`,
//     or `deep_job`, the dig-deeper a person opts into per search). A watch, a sweep or a
//     recommendation job has no such run type, and S§2.9's queue work has no run at all;
//   - `issue` takes no time: the issuer reads the source's clocks. A ticket ends at its search's
//     deadline, which may be at most `CATALOG_TICKET_MAX_LIFETIME_MS` away, and at most that long
//     after the issue on the source's monotonic clock too, so no job can hold a standing ticket and
//     setting the wall clock back does not extend one;
//   - calls are counted per search run, not per ticket: at most `CATALOG_CALLS_PER_SEARCH_RUN` for
//     one `searchRunId` while the source remembers the run (its lifetime and an hour after), in
//     this process, however many tickets are issued for it meanwhile, so one user search cannot
//     become a harvesting loop ("No bulk harvesting", lab/catalog/SOURCES.md §5). A second ticket
//     for a live run shares its count and its end; once a run is over, no ticket is issued for its
//     id while it is remembered. After that (75 minutes after its first ticket at the latest) the
//     id is forgotten and would get calls again, and a restart forgets every run: the caller's run
//     ids are fresh `search_run` row ids, and durable counting, if wanted, is P2-6a's;
//   - the bookkeeping is bounded: a run is forgotten `CATALOG_RUN_MEMORY_MS` after its lifetime
//     ends, and at most `CATALOG_MAX_TRACKED_RUNS` are remembered (when that many are, issuing is
//     refused rather than forgetting a live one).
// The search caps its request's deadline at its ticket's (source.ts).
import type { RunType } from '@agentic-dasher/shared';

/** The run types of a search a person started (S§5.6 fast mode, S§5.6 "Dig deeper"). */
export const USER_SEARCH_RUN_TYPES = [
  'fast_search',
  'deep_job',
] as const satisfies readonly RunType[];
export type UserSearchRunType = (typeof USER_SEARCH_RUN_TYPES)[number];

/** Catalog searches one search run allows (the query and at most two variants of it). */
export const CATALOG_CALLS_PER_SEARCH_RUN = 3;
/** The furthest a ticket's end may be from its issue: a dig-deeper job's 10 min, with room. */
export const CATALOG_TICKET_MAX_LIFETIME_MS = 15 * 60 * 1000;
/** How long a run's id is still remembered (and refused) after its lifetime ends. */
export const CATALOG_RUN_MEMORY_MS = 60 * 60 * 1000;
/** The most search runs the issuer remembers at once. */
export const CATALOG_MAX_TRACKED_RUNS = 10_000;

/** What the user-initiated search path knows when a person starts a search. */
export interface UserSearchStart {
  readonly trigger: 'user';
  /** The saved `search_run` (S§2.9: saved before any retailer is contacted). */
  readonly searchRunId: string;
  readonly runType: UserSearchRunType;
  /** The search's own deadline, epoch milliseconds on the source's clock. */
  readonly deadline: number;
}

/** Why `search` refused a ticket; no request was made. */
export type TicketRefusal = 'not_a_ticket' | 'expired' | 'spent';

const MINT = Symbol('catalog ticket');

/** Proof that a Catalog search serves a search a person started; see the module comment. */
class Ticket {
  /** Makes the type nominal: no object literal or structural copy has it. */
  readonly #mint: symbol;
  readonly searchRunId: string;
  readonly runType: UserSearchRunType;
  /** When the ticket ends, epoch milliseconds on the source's clock. */
  readonly deadline: number;

  constructor(mint: symbol, searchRunId: string, runType: UserSearchRunType, deadline: number) {
    this.#mint = mint;
    if (this.#mint !== MINT) {
      throw new TypeError("a Catalog ticket comes only from the source's ticket issuer");
    }
    this.searchRunId = searchRunId;
    this.runType = runType;
    this.deadline = deadline;
    Object.freeze(this);
  }
}

/** A ticket for one search a person started; only a `CatalogTicketIssuer` makes one. */
export type UserSearchTicket = Ticket;

/**
 * Mints tickets for the source it was created with. Give it to the search-run service alone,
 * which issues only after the `search_run` row of a person's search is saved (P2-6a).
 */
export interface CatalogTicketIssuer {
  /**
   * Issues a ticket for one user-started search, on the source's clock. Throws a RangeError for
   * anything else (a value that got past the types: another trigger or run type, no run id, a
   * deadline that is past or further than `CATALOG_TICKET_MAX_LIFETIME_MS` away, a run that is
   * over, or `CATALOG_MAX_TRACKED_RUNS` live runs).
   */
  issue(start: UserSearchStart): UserSearchTicket;
}

interface Run {
  calls: number;
  /** The run's deadline, epoch milliseconds (its first ticket's). */
  readonly deadline: number;
  /** When its tickets end on the monotonic clock: the first issue plus the maximum lifetime. */
  readonly until: number;
}

interface TicketState {
  readonly run: Run;
  readonly deadline: number;
}

/** The source's side of the issuer: module-internal, not exported from the package. */
export interface TicketBook {
  readonly issuer: CatalogTicketIssuer;
  /**
   * Spends one call of the ticket's run. On success, when the ticket ends (epoch milliseconds on
   * the source's clock); else why not.
   */
  spend(
    ticket: unknown,
  ):
    | { readonly ok: true; readonly deadline: number }
    | { readonly ok: false; readonly refusal: TicketRefusal };
}

/**
 * The issuer and its book. `now`: epoch milliseconds (deadlines); `monotonic`: a clock that never
 * goes back (lifetimes and memory).
 */
export function createTicketBook(now: () => number, monotonic: () => number): TicketBook {
  const runs = new Map<string, Run>();
  const tickets = new WeakMap<object, TicketState>();

  const ended = (run: Run, at: number, tick: number) => at >= run.deadline || tick >= run.until;

  /** Forgets runs past their memory (insertion order is issue order on the monotonic clock). */
  function prune(tick: number): void {
    for (const [id, run] of runs) {
      if (tick < run.until + CATALOG_RUN_MEMORY_MS) break;
      runs.delete(id);
    }
  }

  const issuer: CatalogTicketIssuer = Object.freeze({
    issue(start: UserSearchStart): UserSearchTicket {
      const { trigger, searchRunId, runType, deadline } = (start ?? {}) as Partial<UserSearchStart>;
      const at = now();
      const tick = monotonic();
      const problems = [
        trigger !== 'user' && 'the trigger is not a user',
        !(USER_SEARCH_RUN_TYPES as readonly unknown[]).includes(runType) &&
          `run type ${String(runType)} is not a search a person started`,
        (typeof searchRunId !== 'string' || searchRunId.length === 0 || searchRunId.length > 200) &&
          'no search run id',
        (typeof deadline !== 'number' || !Number.isFinite(deadline) || deadline <= at) &&
          'the deadline is past',
        typeof deadline === 'number' &&
          deadline - at > CATALOG_TICKET_MAX_LIFETIME_MS &&
          'the deadline is further than one search can last',
      ].filter((p): p is string => typeof p === 'string');
      if (problems.length > 0) throw new RangeError(`no Catalog ticket: ${problems.join('; ')}`);
      const id = searchRunId as string;
      prune(tick);
      let run = runs.get(id);
      if (run !== undefined && ended(run, at, tick)) {
        throw new RangeError('no Catalog ticket: the search run is over');
      }
      if (run === undefined) {
        if (runs.size >= CATALOG_MAX_TRACKED_RUNS) {
          throw new RangeError('no Catalog ticket: too many search runs are live');
        }
        run = {
          calls: 0,
          deadline: deadline as number,
          until: tick + CATALOG_TICKET_MAX_LIFETIME_MS,
        };
        runs.set(id, run);
      }
      const end = Math.min(deadline as number, run.deadline);
      const ticket = new Ticket(MINT, id, runType as UserSearchRunType, end);
      tickets.set(ticket, { run, deadline: end });
      return ticket;
    },
  });

  return {
    issuer,
    spend(ticket) {
      const state = typeof ticket === 'object' && ticket !== null ? tickets.get(ticket) : undefined;
      if (state === undefined) return { ok: false, refusal: 'not_a_ticket' };
      const at = now();
      const tick = monotonic();
      if (at >= state.deadline || ended(state.run, at, tick))
        return { ok: false, refusal: 'expired' };
      if (state.run.calls >= CATALOG_CALLS_PER_SEARCH_RUN) return { ok: false, refusal: 'spent' };
      state.run.calls += 1;
      return { ok: true, deadline: Math.min(state.deadline, at + (state.run.until - tick)) };
    },
  };
}
