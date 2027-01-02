// The search API (S§5.6, S§5.12; P2-6b): a Hono sub-app that app.ts mounts under /api, behind the
// session guard and CSRF as every protected route. Every body, parameter and query is validated
// with the zod schemas of packages/shared (search-api.ts). No route takes a profile id from the
// client, and a run of another profile is a 404, as one that does not exist.
//
//   POST /search               start (saved first)          201 | 400 | 409 | 503
//   GET  /search               the profile's runs, newest first, `limit` and `before`   200 | 400
//   GET  /search/:id           state, input, market, intent, coverage, stored result    200 | 404
//   POST /search/:id/cancel    what the service's cancel answers; idempotent             200 | 404
//   POST /search/:id/refine    a new run: the stored intent plus an option the chip offered
//                                                            201 | 400 | 404 | 409 | 503
//   GET  /search/:id/events    the progress stream (stream/stream.ts)  200 | 204 | 400 | 404 | 429
//                              (204: the cursor is at or past the run's stored `end`, or the run
//                              is held by no process here, has no `end`, and its newest row, else
//                              its creation, is `idleMs` or more old by the wall clock; a HEAD
//                              answers the same status and headers and opens no stream)
//
// A stream that has closed (its `end`, the idle close, a stop) while its client is not reading
// keeps what it queued behind the socket; when the response has not finished `stallMs` after the
// close, the connection is destroyed, as the stall rule does to a stream still open.
//
// A refusal is `{ error: { code, message } }`: a code and a fixed sentence, never an error's text.
// The stored result is returned as stored (rows of this run's own reads; the pipeline keeps every
// Catalog-derived field out of it), except a failure, which is its code and a fixed sentence.

import type { ServerResponse } from 'node:http';
import { type Database, DEFAULT_PROFILE_ID, schema } from '@agentic-dasher/db';
import {
  type CancelSearchResponse,
  ClarifyRecord,
  EventCursor,
  type MinorUnitCurrency,
  RefineSearchBody,
  type SearchApiErrorCode,
  SearchIntent,
  type SearchListPage,
  SearchListQuery,
  type SearchRunResponse,
  StartSearchBody,
  type StartSearchResponse,
  type StoredResultView,
} from '@agentic-dasher/shared';
import { and, desc, eq, lt, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import type { z } from 'zod';
import { jsonBody } from '../auth/http.ts';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { originOf } from './store.ts';
import { tableSource } from './stream/source.ts';
import { openStream, STREAM_LIMITS, type StreamLimits } from './stream/stream.ts';
import type { SearchService, StartResult, StoredResult } from './types.ts';

/** Open streams per profile; one more is refused 429. */
export const STREAMS_PER_PROFILE = 16;
const LIST_LIMIT = 20;

export interface SearchRoutesDeps {
  readonly db: Database;
  readonly search: SearchService;
  /** The profile of the request's session; v1 has one (S§1.2). */
  readonly profileId?: (c: Context) => number;
  readonly timers?: Timers;
  /** The wall clock, epoch ms: compared with stored stamps at open; the streams' waits do not read it. */
  readonly now?: () => number;
  /** A monotonic clock, ms (`performance.now` by default): the streams' waits read it. */
  readonly monotonic?: () => number;
  readonly limits?: Partial<StreamLimits> & { readonly streamsPerProfile?: number };
}

const STATUS = {
  invalid: 400,
  invalid_input: 400,
  not_offered: 400,
  not_found: 404,
  market_not_set: 409,
  market_changed: 409,
  too_many_streams: 429,
  busy: 503,
  storage_failed: 503,
} as const satisfies Record<SearchApiErrorCode, number>;

const MESSAGE: Partial<Record<SearchApiErrorCode, string>> = {
  invalid: 'The request is not valid.',
  not_found: 'No such search.',
  not_offered: 'Pick one of the options this search offered.',
  too_many_streams: 'Too many open streams; close one and try again.',
};

const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-store, no-transform',
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
} as const;

const FAILED = {
  crashed: 'The search stopped on an internal error.',
  interrupted: 'The server stopped before this search ended.',
} as const;

/** The stored result as shown: a failure is its code and a fixed sentence. */
function shown(result: StoredResult | null): StoredResultView | null {
  if (result?.kind === 'failed') {
    return { kind: 'failed', code: result.code, message: FAILED[result.code] };
  }
  if (result?.kind === 'ranked') {
    const { result: ranked, rulesOnly, clarify } = result;
    return { kind: 'ranked', result: ranked, rulesOnly, clarify: clarify ?? null };
  }
  return result;
}

export function createSearchRoutes(deps: SearchRoutesDeps) {
  const { db, search } = deps;
  const run = schema.searchRun;
  const profileOf = deps.profileId ?? (() => DEFAULT_PROFILE_ID);
  const timers = deps.timers ?? nodeTimers;
  const now = deps.now ?? Date.now;
  const monotonic = deps.monotonic ?? (() => performance.now());
  const idleMs = deps.limits?.idleMs ?? STREAM_LIMITS.idleMs;
  const stallMs = deps.limits?.stallMs ?? STREAM_LIMITS.stallMs;
  const streamsPerProfile = deps.limits?.streamsPerProfile ?? STREAMS_PER_PROFILE;
  const streams = new Map<number, number>();

  const refuse = (c: Context, code: SearchApiErrorCode, message?: string) =>
    c.json({ error: { code, message: message ?? MESSAGE[code] ?? code } }, STATUS[code]);

  const answer = (c: Context, result: StartResult) =>
    result.ok
      ? c.json(
          { searchRunId: result.searchRunId, status: result.status } satisfies StartSearchResponse,
          201,
        )
      : refuse(c, result.code, result.message);

  async function parse<T extends z.ZodType>(c: Context, of: T): Promise<z.infer<T> | null> {
    const parsed = of.safeParse(await jsonBody(c));
    return parsed.success ? parsed.data : null;
  }

  /** The run id of the path when the run is the caller's, with its budget; else null (404). */
  function owned(c: Context): { id: number; budget: unknown; createdAt: string | null } | null {
    const id = EventCursor.safeParse(c.req.param('id'));
    if (!id.success || id.data === 0) return null;
    const row = db.orm
      .select({ profileId: run.profileId, budget: run.budget, createdAt: run.createdAt })
      .from(run)
      .where(eq(run.id, id.data))
      .get();
    return row?.profileId === profileOf(c)
      ? { id: id.data, budget: row.budget, createdAt: row.createdAt }
      : null;
  }

  /** One query: the page, each run's headline price from its result and its store by the listing. */
  function list(profileId: number, limit: number, before?: number): SearchListPage {
    const at = (path: string) => sql.raw(`'$.result.headline.${path}'`);
    const rows = db.orm
      .select({
        id: run.id,
        input: run.input,
        status: run.status,
        createdAt: run.createdAt,
        endedAt: run.endedAt,
        origin: run.origin,
        amount: sql<number | null>`json_extract(${run.result}, ${at('price.amountMinor')})`,
        currency: sql<string | null>`json_extract(${run.result}, ${at('price.currency')})`,
        host: schema.store.host,
      })
      .from(run)
      .leftJoin(
        schema.listing,
        eq(schema.listing.id, sql`json_extract(${run.result}, ${at('listingId')})`),
      )
      .leftJoin(schema.store, eq(schema.store.id, schema.listing.storeId))
      .where(
        and(eq(run.profileId, profileId), before === undefined ? undefined : lt(run.id, before)),
      )
      .orderBy(desc(run.id))
      .limit(limit + 1)
      .all();
    const items = rows.slice(0, limit).map(({ amount, currency, host, ...r }) => ({
      ...r,
      origin: originOf(r.origin),
      headline:
        amount !== null && currency !== null && host !== null
          ? { price: { amountMinor: amount, currency: currency as MinorUnitCurrency }, host }
          : null,
    }));
    return { items, next: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
  }

  return new Hono()
    .post('/search', async (c) => {
      const body = await parse(c, StartSearchBody);
      if (body === null) return refuse(c, 'invalid');
      return answer(
        c,
        search.start({ input: body.input, profileId: profileOf(c), origin: 'user' }),
      );
    })
    .get('/search', (c) => {
      const query = SearchListQuery.safeParse(c.req.query());
      if (!query.success) return refuse(c, 'invalid');
      return c.json(list(profileOf(c), query.data.limit ?? LIST_LIMIT, query.data.before));
    })
    .get('/search/:id', (c) => {
      const own = owned(c);
      const view = own === null ? null : search.get(own.id);
      if (own === null || view === null) return refuse(c, 'not_found');
      const refines = (own.budget as { refines?: unknown } | null)?.refines;
      return c.json({
        ...view,
        result: shown(view.result),
        refines: typeof refines === 'number' ? refines : null,
      } satisfies SearchRunResponse);
    })
    .post('/search/:id/cancel', (c) => {
      const own = owned(c);
      if (own === null) return refuse(c, 'not_found');
      const { ok, status } = search.cancel(own.id, { askedByPerson: true });
      return c.json({ ok, status } satisfies CancelSearchResponse);
    })
    .post('/search/:id/refine', async (c) => {
      const own = owned(c);
      if (own === null) return refuse(c, 'not_found');
      const pick = await parse(c, RefineSearchBody);
      if (pick === null) return refuse(c, 'invalid');
      // Only what code computed for this run: free text never becomes a must-have here.
      const view = search.get(own.id);
      const stored = view?.result?.kind === 'ranked' ? view.result.clarify : undefined;
      const chip = ClarifyRecord.safeParse(stored);
      const offered =
        chip.success && chip.data.ask && chip.data.attribute === pick.attribute
          ? chip.data.options.find((o) => o.value === pick.value)
          : undefined;
      if (!chip.success || !chip.data.ask || offered === undefined) return refuse(c, 'not_offered');
      const old = view?.intent;
      const intent = SearchIntent.safeParse(
        old && {
          ...old,
          mustHave: [...old.mustHave, { attribute: chip.data.attributeKey, value: offered.value }],
        },
      );
      if (!intent.success || !view?.input) {
        return refuse(c, 'not_offered', 'That option cannot be searched as a must-have.');
      }
      if (view.origin === null) {
        return refuse(c, 'not_offered', 'This search cannot be refined; start a new one.');
      }
      const profileId = profileOf(c);
      return answer(
        c,
        search.start({
          input: view.input,
          profileId,
          intent: intent.data,
          refines: own.id,
          // It keeps that search's `input`, so whose words they are stays the same.
          origin: view.origin,
        }),
      );
    })
    .get('/search/:id/events', (c) => {
      const own = owned(c);
      if (own === null) return refuse(c, 'not_found');
      // The header a browser's EventSource sends on reconnect; else `?after=` (fetch clients).
      const after = EventCursor.safeParse(
        c.req.header('last-event-id') ?? c.req.query('after') ?? '0',
      );
      if (!after.success) {
        return refuse(c, 'invalid', 'The last event id is not a non-negative integer.');
      }
      // The client holds the whole log, `end` included: nothing to stream (an EventSource stops on
      // a 204 rather than reconnect). `end` is the last row, so "no row after the cursor" is it.
      const source = tableSource(db, search, own.id);
      const ended = source.ended();
      if (ended && source.read(after.data, 1).length === 0) return c.body(null, 204);
      // No process here holds it, it has no `end`, and nobody has written it for `idleMs`: its
      // process died. A stream would close after `idleMs` and a browser reconnect to it for ever;
      // a 204 stops it, whatever the cursor (GET /search/:id has its state). A run another live
      // process writes has a recent row. Stored stamps are wall-clock times, so `now` reads them.
      if (!ended && !source.held()) {
        const at = Date.parse(source.lastRowAt() ?? own.createdAt ?? '');
        if (now() - at >= idleMs) return c.body(null, 204);
      }
      const profileId = profileOf(c);
      const open = streams.get(profileId) ?? 0;
      if (open >= streamsPerProfile) return refuse(c, 'too_many_streams');
      // HEAD: what the GET would answer, with no stream behind it (Hono runs this handler for a
      // HEAD and drops the body without cancelling it, so a stream here would never close).
      if (c.req.method === 'HEAD') return c.body(null, 200, SSE_HEADERS);
      let counted = false;
      // The node adapter's response, when served by it (not under `app.request`).
      const outgoing = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
      const release = () => {
        if (!counted) return;
        counted = false;
        const left = (streams.get(profileId) ?? 1) - 1;
        if (left > 0) streams.set(profileId, left);
        else streams.delete(profileId);
        // Closed, perhaps with a queue its client is not taking: bounded as the stall rule is.
        if (outgoing === undefined || outgoing.writableFinished || outgoing.destroyed) return;
        const bound = timers.setTimeout(() => {
          if (!outgoing.writableFinished && !outgoing.destroyed) outgoing.destroy();
        }, stallMs);
        outgoing.once('close', () => timers.clearTimeout(bound));
      };
      // The slot is the stream's: taken as it opens, given back if opening throws.
      streams.set(profileId, open + 1);
      counted = true;
      let body: ReadableStream<Uint8Array>;
      try {
        body = openStream(source, {
          timers,
          monotonic,
          afterSeq: after.data,
          ...(deps.limits ? { limits: deps.limits } : {}),
          onClose: release,
        });
      } catch (error) {
        release();
        throw error;
      }
      return c.body(body, 200, SSE_HEADERS);
    });
}

export type SearchRoutes = ReturnType<typeof createSearchRoutes>;
