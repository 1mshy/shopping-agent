// The watch API (S§5.8, S§5.12 Watches, S§5.15 human-only doors). A Hono sub-app, not mounted here:
// the integration unit mounts it behind the session middleware, e.g.
// `app.route('/api', createWatchRoutes(…))`. Every body and query is validated with the zod
// schemas of packages/shared (watch-api.ts). No route takes a profile id from the client.
//
//   POST   /watches               create (save first), then the immediate lookup attempt
//   GET    /watches               list (?includeArchived=1 adds archived ones)
//   GET    /watches/:id           one watch with its listings
//   PATCH  /watches/:id           rules, pause/resume, user-confirmed reference
//   DELETE /watches/:id           archive (the UI's delete)
//   POST   /watches/:id/listings/:listingId/{exclude,track,wrong-match}
//   POST   /watches/:id/listings/:listingId/variant   follow another variant the last read saw
//   POST   /watches/:id/listings/:listingId/unblock   read a gone page again; this watch may add it
//   POST   /watches/:id/listings/:listingId/product   take the other product number the shop answers
//                                 with for the listing's, or take that back
//   GET    /listings/:id          one listing with its deal verdict (judgeDeal at now)
//   GET    /listings/:id/history  observations oldest first, for the chart
//   POST   /refresh               idempotent: the injected refresh (the scheduler's trigger);
//                                 with { watchId }, also when that watch is next checked
//   GET    /notifications         the in-app feed, newest first, paged
//   GET    /diagnostics/jobs      the scheduler's health and the recent job runs
//   GET    /diagnostics/fetch     the host_access playbook and the available rungs
//
// A refusal answers `{ error: { code, message, fields? } }` with 400, 404 or 409.
import { judgeDeal } from '@agentic-dasher/core';
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import {
  CreateWatchBody,
  type CreateWatchResponse,
  type ListingCurrency,
  type ListingHistory,
  type NotificationItem,
  type NotificationsPage,
  NotificationsQuery,
  ProductNumberBody,
  type Rung,
  SwitchVariantBody,
  UpdateWatchBody,
} from '@agentic-dasher/shared';
import { and, asc, desc, eq, lt } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { buildMessage, loadAlertRecords } from '../notify/message.ts';
import { eventFromRow } from '../notify/store.ts';
import type { JobHealth } from '../scheduler/index.ts';
import { CLAIM_LEASE_MS } from '../sweep/policy.ts';
import { itsOwn, sweepObservation } from '../sweep/rows.ts';
import { WatchError, type WatchErrorCode, type WatchService } from './service.ts';

/** What `refresh()` answers: the scheduler's trigger result, without its promise. */
export interface RefreshResult {
  readonly runId: number;
  readonly joined: boolean;
}

/**
 * What stands between one watch and its next check, as it was when a refresh was asked: `due`, a
 * listing is due, and is read in the sweep now running or in a later one (a sweep takes its list when
 * it starts, and waits for the network and for a store that is held back); `being_checked_or_soon`, a
 * listing is being read, or is due by its own schedule within CLAIM_LEASE_MS: the rows do not tell
 * which; `not_due`, nothing is due before `nextCheckAt`, which a refresh does not bring forward
 * (S§5.8); `paused` and `market_not_set`, nothing is checked at all; `nothing_followed`, it follows
 * no listing.
 */
export type WatchRefreshState =
  | {
      readonly state:
        | 'due'
        | 'being_checked_or_soon'
        | 'paused'
        | 'market_not_set'
        | 'nothing_followed';
    }
  | { readonly state: 'not_due'; readonly nextCheckAt: string };

const RefreshWatch = z.object({ watchId: z.int().positive() });

/** The watch a refresh is asked for: none unless the body is an object that names one. */
function refreshWatchId(text: string): number | null {
  let raw: unknown = null;
  try {
    raw = JSON.parse(text);
  } catch {
    // No body, or one that is not JSON, asks for a refresh as an empty one does.
  }
  if (typeof raw !== 'object' || raw === null || !Object.hasOwn(raw, 'watchId')) return null;
  const parsed = RefreshWatch.safeParse(raw);
  if (!parsed.success) {
    throw new WatchError('invalid', 'watchId is not the id of a watch', fieldsOf(parsed.error));
  }
  return parsed.data.watchId;
}

/** The fetch rungs available in Phase 1 (S§5.1); the browser rung is an add-on. */
export const AVAILABLE_RUNGS: readonly Rung[] = ['api', 'http'];

export interface WatchRoutesDeps {
  readonly db: Database;
  readonly watches: WatchService;
  /** Bound by the orchestrator to the scheduler's `trigger` (a running job is joined). */
  readonly refresh: () => RefreshResult;
  /** The scheduler's health (`scheduler.health`). */
  readonly jobs?: () => readonly JobHealth[];
  /** Milliseconds since the epoch, for the deal verdict's `now`. */
  readonly now?: () => number;
  /** The user's market country, the deal verdict's market key. */
  readonly marketCountry?: () => string | null;
  /** The profile of the request's session; v1 has one (S§1.2). */
  readonly profileId?: (c: Context) => number;
}

const STATUS: Record<WatchErrorCode, 400 | 404 | 409> = {
  invalid: 400,
  not_one_link_or_name: 400,
  not_an_http_link: 400,
  target_not_positive: 400,
  drop_out_of_range: 400,
  cooldown_too_short: 400,
  not_found: 404,
  market_not_set: 409,
  currency_mismatch: 409,
  no_currency_yet: 409,
  archived: 409,
};

const IdParam = z.coerce.number().int().positive();
const ListingAction = z.enum(['exclude', 'track', 'wrong-match']);

function refusal(c: Context, error: unknown) {
  if (error instanceof WatchError) {
    return c.json(
      {
        error: {
          code: error.code,
          message: error.message,
          ...(error.fields ? { fields: error.fields } : {}),
        },
      },
      STATUS[error.code],
    );
  }
  throw error;
}

function fieldsOf(error: z.ZodError): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const issue of error.issues) fields[issue.path.join('.') || '_'] = issue.message;
  return fields;
}

async function body<T extends z.ZodType>(c: Context, schemaOf: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new WatchError('invalid', 'the body is not JSON');
  }
  const parsed = schemaOf.safeParse(raw);
  if (!parsed.success) {
    throw new WatchError(
      'invalid',
      'the body does not have the expected shape',
      fieldsOf(parsed.error),
    );
  }
  return parsed.data;
}

function idOf(c: Context, what: string): number {
  const parsed = IdParam.safeParse(c.req.param('id'));
  if (!parsed.success) throw new WatchError('not_found', `no such ${what}`);
  return parsed.data;
}

export function createWatchRoutes(deps: WatchRoutesDeps) {
  const { db, watches } = deps;
  const o = db.orm;
  const profileOf = deps.profileId ?? (() => DEFAULT_PROFILE_ID);

  function history(listingId: number): ListingHistory {
    const { listing, priceObservation: p } = schema;
    const exists = o
      .select({ id: listing.id, currency: listing.currency })
      .from(listing)
      .where(eq(listing.id, listingId))
      .get();
    if (exists === undefined) throw new WatchError('not_found', 'no such listing');
    const points = o
      .select({
        observationId: p.id,
        observedAt: p.observedAt,
        currency: p.currency,
        effective: p.effective,
        sticker: p.sticker,
        availability: p.availability,
      })
      .from(p)
      .where(and(eq(p.listingId, listingId), sweepObservation()))
      .orderBy(asc(p.observedAt), asc(p.id))
      .all();
    // The line is the listing's own currency (S§2.2); the client draws the points in it and counts
    // the others as left out. Until a priced read records it, it is `unknown`.
    return { listingId, currency: exists.currency, points };
  }

  /**
   * One listing and its deal verdict (S§5.5) from its own observations at now. Peers are not
   * passed yet (the cross-store form needs the product grouping of Phase 2), so that tier says
   * `no_peers`. A refusal of the verdict (an unknown currency, say) is shown as such.
   *
   * The verdict is within one currency: the listing's. An older observation in another currency
   * is no price in it, so it goes to the verdict as a read with no price: never compared, never in
   * the median, the levels or the lowest, and the time it held counts for nothing (it ends the
   * price read before it, as a read whose currency is unknown does). judgeDeal refuses a mixed
   * history rather than filter it, so the choice is made here. The time of another product that a
   * person took for the listing's is no part of it (sweep/rows.ts `itsOwn`); the chart shows it.
   */
  function listingDetail(listingId: number) {
    const { listing, store, priceObservation: p } = schema;
    const l = o
      .select({
        id: listing.id,
        storeId: listing.storeId,
        url: listing.urlCanonical,
        title: listing.title,
        condition: listing.condition,
        currency: listing.currency,
        storeHost: store.host,
        trustTier: store.trustTier,
      })
      .from(listing)
      .innerJoin(store, eq(store.id, listing.storeId))
      .where(eq(listing.id, listingId))
      .get();
    if (l === undefined) throw new WatchError('not_found', 'no such listing');
    const history = o
      .select({
        id: p.id,
        observedAt: p.observedAt,
        effective: p.effective,
        currency: p.currency,
        availability: p.availability,
      })
      .from(p)
      .where(and(eq(p.listingId, listingId), sweepObservation(), itsOwn(db, listingId)))
      .orderBy(asc(p.observedAt), asc(p.id))
      .all();
    // Until the sweep records the listing's currency, the latest priced read's currency stands.
    const latestPriced = [...history].reverse().find((h) => h.currency !== 'unknown');
    const currency: ListingCurrency =
      l.currency !== 'unknown' ? l.currency : (latestPriced?.currency ?? 'unknown');
    // Only a listing whose currency is recorded is judged in it with other currencies left
    // unpriced. When its newest priced read is in another currency the store has moved away
    // from it: the verdict is refused as mixed_currency, naming that read, rather than judged as
    // "no current price". Without a recorded currency, the verdict's currency is the newest
    // read's and the whole history goes to judgeDeal, which refuses any other currency in it.
    const recorded = l.currency !== 'unknown';
    const newestPriced = [...history]
      .reverse()
      .find((h) => h.currency !== 'unknown' && h.effective !== null);
    const movedTo =
      recorded && newestPriced !== undefined && newestPriced.currency !== currency
        ? newestPriced
        : null;
    const inCurrency = recorded
      ? history.map((h) =>
          h.currency === currency || h.currency === 'unknown'
            ? h
            : { ...h, currency: 'unknown' as const, effective: null },
        )
      : history;
    const judged: ReturnType<typeof judgeDeal> | null =
      history.length === 0
        ? null
        : movedTo !== null
          ? {
              ok: false,
              refusal: {
                code: 'mixed_currency',
                detail: `the newest priced read, observation ${movedTo.id}, is in ${movedTo.currency}; the listing is in ${currency}`,
              },
            }
          : judgeDeal({
              now: new Date((deps.now ?? Date.now)()).toISOString(),
              listing: {
                listingId,
                storeId: l.storeId,
                currency,
                condition: l.condition,
                market: deps.marketCountry?.() ?? '',
              },
              history: inCurrency,
              peers: [],
            });
    // What the watch page shows for the store's move to another currency: a plain sentence (the
    // code and detail stay for logs and tests).
    const message =
      movedTo === null
        ? null
        : `The newest price this store gave is in ${movedTo.currency}, but this listing is priced in ${currency}. Prices in different currencies are never compared, so there is no deal verdict until a price in ${currency} is read again.`;
    return {
      listing: { ...l, conditionUnknown: l.condition === 'unknown' },
      verdict: judged?.ok ? judged.value : null,
      verdictRefusal:
        judged && !judged.ok
          ? { ...judged.refusal, ...(message === null ? {} : { message }) }
          : null,
    };
  }

  /**
   * What stands between a watch and its next check, from its checks as they stood before the refresh,
   * the time then, and the sweep it started or joined. A check claims its listing by moving
   * `next_check_at` to CLAIM_LEASE_MS after the claim and leaves no other mark, so a listing may be
   * being read when its time is one that this sweep can have set: that long after the sweep's start
   * at the soonest, that long from now at the latest (for a sweep just started, never). A listing
   * whose own schedule falls between the two looks the same and is not being read, hence the state's
   * name. A lease a dead process left is from before this sweep, and the listing is indeed next
   * checked when it ends.
   */
  function refreshState(
    checks: ReturnType<WatchService['checksOf']>,
    nowMs: number,
    runId: number,
  ): WatchRefreshState {
    if (checks.kind !== 'checked') return { state: checks.kind };
    const [soonest] = checks.nextCheckAts;
    if (soonest === undefined) return { state: 'nothing_followed' };
    if (Date.parse(soonest) <= nowMs) return { state: 'due' };
    const { jobRun } = schema;
    const startedAt = o
      .select({ at: jobRun.startedAt })
      .from(jobRun)
      .where(eq(jobRun.id, runId))
      .get()?.at;
    const from = startedAt === undefined ? nowMs : Date.parse(startedAt);
    const claimed = checks.nextCheckAts.some((at) => {
      const claimedAt = Date.parse(at) - CLAIM_LEASE_MS;
      return claimedAt >= from && claimedAt <= nowMs;
    });
    return claimed
      ? { state: 'being_checked_or_soon' }
      : { state: 'not_due', nextCheckAt: soonest };
  }

  function notifications(profileId: number, query: NotificationsQuery): NotificationsPage {
    const { notificationEvent: e, delivery: d, channel: ch } = schema;
    const limit = query.limit ?? 50;
    const rows = o
      .select()
      .from(e)
      .where(
        and(
          eq(e.profileId, profileId),
          query.before !== undefined ? lt(e.id, query.before) : undefined,
        ),
      )
      .orderBy(desc(e.id))
      .limit(limit + 1)
      .all();
    const page = rows.slice(0, limit);
    const items = page.map((r): NotificationItem => {
      const event = eventFromRow(r);
      const records = 'watchId' in event ? loadAlertRecords(db, event) : null;
      const message = buildMessage(event, records);
      const inApp = o
        .select({ state: d.state })
        .from(d)
        .innerJoin(ch, eq(ch.id, d.channelId))
        .where(and(eq(d.eventId, r.id), eq(ch.type, 'in_app')))
        .get();
      return {
        eventId: r.id,
        kind: r.kind,
        createdAt: r.createdAt,
        watchId: r.watchId,
        listingId: r.listingId,
        title: message.title,
        body: message.body,
        url: message.url,
        inApp: inApp?.state ?? null,
      };
    });
    const last = page.at(-1);
    return { items, next: rows.length > limit && last !== undefined ? last.id : null };
  }

  return new Hono()
    .post('/watches', async (c) => {
      try {
        const input = await body(c, CreateWatchBody);
        const result = watches.create(profileOf(c), input);
        if (result.created) {
          // Save first: the row is committed; only now is the lookup attempted.
          await watches.runLookup(result.watch.id, c.req.raw.signal);
          const fresh = watches.get(profileOf(c), result.watch.id).watch;
          return c.json({ created: true, watch: fresh } satisfies CreateWatchResponse, 201);
        }
        return c.json({ created: false, watch: result.watch } satisfies CreateWatchResponse, 200);
      } catch (error) {
        return refusal(c, error);
      }
    })
    .get('/watches', (c) => {
      const includeArchived = c.req.query('includeArchived') === '1';
      return c.json({ watches: watches.list(profileOf(c), { includeArchived }) });
    })
    .get('/watches/:id', (c) => {
      try {
        return c.json(watches.get(profileOf(c), idOf(c, 'watch')));
      } catch (error) {
        return refusal(c, error);
      }
    })
    .patch('/watches/:id', async (c) => {
      try {
        const id = idOf(c, 'watch');
        const input = await body(c, UpdateWatchBody);
        return c.json({ watch: watches.update(profileOf(c), id, input) });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .delete('/watches/:id', (c) => {
      try {
        return c.json({ watch: watches.archive(profileOf(c), idOf(c, 'watch')) });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .post('/watches/:id/listings/:listingId/variant', async (c) => {
      try {
        const id = idOf(c, 'watch');
        const listingId = IdParam.safeParse(c.req.param('listingId'));
        if (!listingId.success) throw new WatchError('not_found', 'no such listing');
        const input = await body(c, SwitchVariantBody);
        return c.json({
          listing: watches.switchVariant(profileOf(c), id, listingId.data, input.key),
        });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .post('/watches/:id/listings/:listingId/unblock', (c) => {
      try {
        const id = idOf(c, 'watch');
        const listingId = IdParam.safeParse(c.req.param('listingId'));
        if (!listingId.success) throw new WatchError('not_found', 'no such listing');
        return c.json({
          ...watches.unblockListing(profileOf(c), id, listingId.data),
        });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .post('/watches/:id/listings/:listingId/product', async (c) => {
      try {
        const id = idOf(c, 'watch');
        const listingId = IdParam.safeParse(c.req.param('listingId'));
        if (!listingId.success) throw new WatchError('not_found', 'no such listing');
        const input = await body(c, ProductNumberBody);
        return c.json({
          ...watches.setProductNumber(profileOf(c), id, listingId.data, input),
        });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .post('/watches/:id/listings/:listingId/:action', (c) => {
      try {
        const id = idOf(c, 'watch');
        const listingId = IdParam.safeParse(c.req.param('listingId'));
        const action = ListingAction.safeParse(c.req.param('action'));
        if (!listingId.success || !action.success) {
          throw new WatchError('not_found', 'no such listing action');
        }
        const verb = action.data === 'wrong-match' ? 'wrong_match' : action.data;
        return c.json({
          listing: watches.setListingRole(profileOf(c), id, listingId.data, verb),
        });
      } catch (error) {
        return refusal(c, error);
      }
    })
    .get('/listings/:id', (c) => {
      try {
        return c.json(listingDetail(idOf(c, 'listing')));
      } catch (error) {
        return refusal(c, error);
      }
    })
    .get('/diagnostics/jobs', (c) => {
      const { job, jobRun } = schema;
      const runs = o
        .select({
          id: jobRun.id,
          job: job.name,
          status: jobRun.status,
          reason: jobRun.reason,
          startedAt: jobRun.startedAt,
          endedAt: jobRun.endedAt,
          coalescedSlots: jobRun.coalescedSlots,
          detail: jobRun.detail,
        })
        .from(jobRun)
        .innerJoin(job, eq(job.id, jobRun.jobId))
        .orderBy(desc(jobRun.startedAt), desc(jobRun.id))
        .limit(50)
        .all();
      return c.json({ jobs: deps.jobs?.() ?? [], runs });
    })
    .get('/diagnostics/fetch', (c) => {
      const hosts = o
        .select()
        .from(schema.hostAccess)
        .orderBy(asc(schema.hostAccess.host), asc(schema.hostAccess.pageKind))
        .all();
      return c.json({ rungs: AVAILABLE_RUNGS, hosts });
    })
    .get('/listings/:id/history', (c) => {
      try {
        return c.json(history(idOf(c, 'listing')));
      } catch (error) {
        return refusal(c, error);
      }
    })
    .post('/refresh', async (c) => {
      try {
        const watchId = refreshWatchId(await c.req.text());
        if (watchId === null) {
          const { runId, joined } = deps.refresh();
          return c.json({ runId, joined }, 202);
        }
        // Read before the sweep starts: a check it begins at once moves its listing's time.
        const checks = watches.checksOf(profileOf(c), watchId);
        const nowMs = (deps.now ?? Date.now)();
        const { runId, joined } = deps.refresh();
        const watch = refreshState(checks, nowMs, runId);
        return c.json({ runId, joined, watch }, 202);
      } catch (error) {
        return refusal(c, error);
      }
    })
    .get('/notifications', (c) => {
      try {
        const parsed = NotificationsQuery.safeParse(c.req.query());
        if (!parsed.success) {
          throw new WatchError('invalid', 'the query is not valid', fieldsOf(parsed.error));
        }
        return c.json(notifications(profileOf(c), parsed.data));
      } catch (error) {
        return refusal(c, error);
      }
    });
}

export type WatchRoutes = ReturnType<typeof createWatchRoutes>;
