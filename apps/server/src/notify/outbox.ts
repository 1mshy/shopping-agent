// The outbox pass (S§5.11, S§2.11, S§2.12): take the pending deliveries that are due, send each
// through its channel's adapter, record each channel's outcome. No model anywhere (S§2.4).
//
// Guarantees, and where they come from:
// - Only `accepted` (the adapter saw the channel confirm acceptance: a 2xx, or the in-app row) sets
//   accepted_at. Every state change is a plain UPDATE of one delivery; nothing is upserted or
//   deleted, and the audit triggers stay as they are.
// - Claiming is a lease: in one IMMEDIATE transaction the pass picks the due deliveries and moves
//   their next_attempt_at to now + leaseMs. A concurrent pass (same process or another one on the
//   same file) does not see them as due, so it does not send them too. Every outcome UPDATE is
//   conditional on the delivery still being pending (and, except for acceptance, on still holding
//   the lease), so a late pass cannot overwrite a newer decision.
// - A crash at any point leaves the delivery pending with its lease, so it is due again when the
//   lease runs out: before the send, after it, or between a successful send and the UPDATE. The
//   last case sends the message a second time: delivery is AT LEAST ONCE, never "accepted without
//   acceptance". The webhook carries an Idempotency-Key so a receiver can drop the repeat; ntfy has
//   no such key.
// - A request that this app ends itself (the run's deadline, which a sleep of the machine can bring
//   about, or a stop of the server) says nothing of the channel: the delivery stays pending and is
//   sent again, a second time where the channel had taken the first (P2-S20). It is not counted below.
// - Repeats end. A try that connected and got no answer within the limit, or was reset, may have been
//   taken: the message then waits minutes to hours by the policy's own table, and after
//   MAX_UNANSWERED such tries it is `failed` with the end reason `unanswered`, never tried again. What
//   is said of it is that it may have arrived (P2-S21b). Once the channel accepts a message again, the
//   others that wait for this reason are due at once, each at most once in WAKE_EVERY_MS.
// - Channels are independent: each channel's deliveries run in order, channels run side by side,
//   and one channel's failures (or thrown errors) never fail the pass or another channel. A batch
//   takes one delivery of each channel in turn, so a dead channel's backlog never fills it.
// - One message does not hold its channel: one that got an error status or no answer goes to the end
//   of its channel's queue, and the others keep their place (P2-S21a). Where no connection was made,
//   or the channel gave a time (Retry-After), it is taken not to be about the
//   message: all that were claimed wait together and go out in the order they were recorded. One
//   recorded while the failing pass runs, or left out of its batch, can go before them; and a
//   message that is given a time at every try still holds its channel.
// - A run is one for all channels, so a slow channel keeps the others' new messages waiting. One whose
//   answers take longer than SLOW_TRY_MS starts nothing more after SLOW_CHANNEL_MS (P2-S21b).
// - Deliveries of a disabled or removed channel are never claimed (channels.ts parks them).
import {
  type AttemptResult,
  decideDeliveryRetry,
  UNANSWERED_WAITS_MS,
  WAKE_EVERY_MS,
} from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { NotificationEvent } from '@agentic-dasher/shared';
import { and, asc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import type { SecretBox } from '../secrets/index.ts';
import type { ChannelOutcome, ErrorClass, MessageLabel } from './adapters/index.ts';
import { buildMessage, loadAlertRecords } from './message.ts';
import { eventById, eventFromRow, immediate, iso } from './store.ts';
import { resolveTarget } from './target.ts';

/**
 * How long an answer may take. Long enough for a receiver that does its work before it answers: one
 * that is given up on is sent the message again. A connection has the platform's own limit of 10 s.
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** An answer that took longer than this makes its channel a slow one. */
const SLOW_TRY_MS = 10_000;
/** From this long into the run a slow channel starts no try, so with the last one it ends by 110 s. */
const SLOW_CHANNEL_MS = 80_000;
/**
 * How long a claimed delivery is held. It must exceed the longest a run can last (the job's deadline,
 * 5 min, or without one four requests of DEFAULT_REQUEST_TIMEOUT_MS and three waits of at most 30 s
 * for one delivery, 210 s); a pass that dies leaves its deliveries due again after this.
 */
export const DEFAULT_LEASE_MS = 10 * 60_000;
export const DEFAULT_BATCH_SIZE = 200;
/** When a channel cannot be sent through at all (its secret no longer decrypts), try again then. */
export const DEFAULT_UNAVAILABLE_RETRY_MS = 5 * 60_000;

export interface OutboxPassOptions {
  readonly db: Database;
  readonly secrets: SecretBox;
  /** Epoch milliseconds (the scheduler's clock). */
  readonly now: () => number;
  /** The job's signal: on abort no new attempt starts and what is in flight is left pending. */
  readonly signal?: AbortSignal;
  /** The job's partial-results reporter (cumulative counts, for Diagnostics). */
  readonly report?: (partial: Record<string, unknown>) => void;
  /** Waits between attempts; injected by tests. Rejects on abort. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  readonly fetch?: typeof fetch;
  readonly requestTimeoutMs?: number;
  readonly leaseMs?: number;
  readonly batchSize?: number;
  readonly unavailableRetryMs?: number;
  /** Labels the caller supplies for an event (a caution store is added by code on its own). */
  readonly labelsFor?: (event: NotificationEvent) => readonly MessageLabel[];
  /** Errors that did not fail the pass. Never given a secret. */
  readonly onError?: (error: unknown, context: string) => void;
}

export type DeliveryResult = 'accepted' | 'failed' | 'retry' | 'released' | 'unavailable' | 'error';

export interface PassDelivery {
  readonly deliveryId: number;
  readonly channelId: number;
  readonly result: DeliveryResult;
  /** Attempts made in this pass. */
  readonly attempts: number;
  readonly errorClass: ErrorClass | null;
  /** Redacted. */
  readonly detail: string | null;
}

export interface OutboxPassResult {
  readonly claimed: number;
  readonly accepted: number;
  readonly failed: number;
  /** Attempted and left pending for a later pass. */
  readonly retry: number;
  /** Not attempted, or not again: their channel deferred, the pass was stopped, or another alert replaced it. */
  readonly released: number;
  readonly unavailable: number;
  readonly errors: number;
  readonly deliveries: readonly PassDelivery[];
}

interface Claimed {
  readonly id: number;
  readonly eventId: number;
  readonly channelId: number;
  /** next_attempt_at before the claim. */
  readonly original: string;
  /** next_attempt_at while claimed: the lease token. */
  readonly lease: string;
  /** Its tries so far that may have been taken without an answer. */
  readonly unanswered: number;
}

const { delivery, channel } = schema;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(handle);
      reject(signal.reason);
    };
    const handle = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    handle.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Picks the due deliveries of enabled channels and leases them, in one IMMEDIATE transaction. Within
 * a channel the oldest due time goes first; the channels take turns, so that each gets its share of
 * the batch however many another one has waiting.
 */
function claim(db: Database, nowMs: number, leaseMs: number, batchSize: number): Claimed[] {
  const now = iso(nowMs);
  const lease = iso(nowMs + leaseMs);
  return immediate(db, () => {
    const due = db.orm
      .select({
        id: delivery.id,
        eventId: delivery.eventId,
        channelId: delivery.channelId,
        nextAttemptAt: delivery.nextAttemptAt,
        unanswered: delivery.unanswered,
      })
      .from(delivery)
      .innerJoin(channel, eq(channel.id, delivery.channelId))
      .where(
        and(
          eq(delivery.state, 'pending'),
          lte(delivery.nextAttemptAt, now),
          isNull(channel.disabledAt),
          isNull(channel.removedAt),
        ),
      )
      .orderBy(
        sql`row_number() over (partition by ${delivery.channelId} order by ${delivery.nextAttemptAt}, ${delivery.id})`,
        asc(delivery.nextAttemptAt),
        asc(delivery.id),
      )
      .limit(batchSize)
      .all();
    const claimed: Claimed[] = [];
    for (const d of due) {
      const original = d.nextAttemptAt;
      if (original === null) continue;
      if (decideDeliveryRetry({ kind: 'due', now, nextAttemptAt: original }).action !== 'attempt') {
        continue;
      }
      const changed = db.orm
        .update(delivery)
        .set({ nextAttemptAt: lease })
        .where(
          and(
            eq(delivery.id, d.id),
            eq(delivery.state, 'pending'),
            eq(delivery.nextAttemptAt, original),
          ),
        )
        .run().changes;
      if (changed === 1) claimed.push({ ...d, original, lease, unanswered: d.unanswered ?? 0 });
    }
    return claimed;
  });
}

/** The channel confirmed acceptance: the only write that sets accepted_at (S§2.11). */
function recordAccepted(db: Database, d: Claimed, attempts: number, at: string): void {
  db.orm
    .update(delivery)
    .set({
      state: 'accepted',
      outcome: 'accepted',
      attempts: sql`${delivery.attempts} + ${attempts}`,
      nextAttemptAt: null,
      acceptedAt: at,
      endReason: null,
    })
    .where(and(eq(delivery.id, d.id), ne(delivery.state, 'accepted')))
    .run();
}

/**
 * The channel has accepted `d`: its messages that wait for want of an answer are due now, in the
 * order they were recorded. Not one in this pass's hands (it holds the lease and has its turn), nor
 * one that is due later than such a wait can be: it is parked, or was given a time by the channel. A
 * shorter time given after a try without an answer looks like such a wait, and is cut short once.
 */
function wakeUnanswered(db: Database, d: Claimed, nowMs: number): void {
  const now = iso(nowMs);
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: now, wokenAt: now })
    .where(
      and(
        eq(delivery.channelId, d.channelId),
        eq(delivery.state, 'pending'),
        isNotNull(delivery.unanswered),
        gt(delivery.nextAttemptAt, now),
        lte(delivery.nextAttemptAt, iso(nowMs + Math.max(...UNANSWERED_WAITS_MS))),
        ne(delivery.nextAttemptAt, d.lease),
        or(isNull(delivery.wokenAt), lte(delivery.wokenAt, iso(nowMs - WAKE_EVERY_MS))),
      ),
    )
    .run();
}

/** Ended: refused, or with `unanswered` given up on after that many tries without an answer. */
function recordFailed(db: Database, d: Claimed, attempts: number, unanswered?: number): void {
  db.orm
    .update(delivery)
    .set({
      state: 'failed',
      outcome: 'failed',
      attempts: sql`${delivery.attempts} + ${attempts}`,
      nextAttemptAt: null,
      acceptedAt: null,
      ...(unanswered === undefined ? {} : { unanswered, endReason: 'unanswered' as const }),
    })
    .where(
      and(
        eq(delivery.id, d.id),
        eq(delivery.state, 'pending'),
        eq(delivery.nextAttemptAt, d.lease),
      ),
    )
    .run();
}

/** Attempted, not accepted, retryable: stays pending until `next`. */
function recordRetry(
  db: Database,
  d: Claimed,
  attempts: number,
  next: string,
  unanswered?: number,
): void {
  db.orm
    .update(delivery)
    .set({
      outcome: 'retry',
      attempts: sql`${delivery.attempts} + ${attempts}`,
      nextAttemptAt: next,
      ...(unanswered === undefined ? {} : { unanswered }),
    })
    .where(
      and(
        eq(delivery.id, d.id),
        eq(delivery.state, 'pending'),
        eq(delivery.nextAttemptAt, d.lease),
      ),
    )
    .run();
}

/** Not attempted: gives the lease back, due again at `next`. Attempts and outcome are unchanged. */
function release(db: Database, d: Claimed, next: string): void {
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: next })
    .where(
      and(
        eq(delivery.id, d.id),
        eq(delivery.state, 'pending'),
        eq(delivery.nextAttemptAt, d.lease),
      ),
    )
    .run();
}

/**
 * Whether the pass still holds the delivery's lease. Not where a later alert has replaced it since the
 * claim, the person no longer wants it, or its channel was switched off: then it is not to be sent any
 * more.
 */
function inHand(db: Database, d: Claimed): boolean {
  const row = db.orm
    .select({ next: delivery.nextAttemptAt })
    .from(delivery)
    .where(eq(delivery.id, d.id))
    .get();
  return row?.next === d.lease;
}

function later(a: string, b: string): string {
  return a > b ? a : b;
}

/** Whether a failure says nothing of the message: no name found, or no connection made. */
const aboutTheChannel = (o: ChannelOutcome): boolean =>
  o.attempt.kind === 'transport_error' && o.errorClass !== 'stopped';

/** Whether the channel said when to come again. */
const gaveATime = (a: AttemptResult): boolean => a.kind === 'http_status' && a.retryAfter !== null;

const isListingAlert = (
  e: NotificationEvent,
): e is Extract<NotificationEvent, { watchId: number }> =>
  e.kind === 'price_drop' || e.kind === 'restock' || e.kind === 'new_listing';

/**
 * One outbox pass. Fits the scheduler as a job handler:
 * `handler: (ctx) => runOutboxPass({ ...deps, signal: ctx.signal, report: ctx.report })`; its
 * result is a JSON object for the run's detail. It throws only when the claim itself fails (the
 * database is unusable); everything after the claim is per delivery.
 */
export async function runOutboxPass(options: OutboxPassOptions): Promise<OutboxPassResult> {
  const { db, now } = options;
  const signal = options.signal ?? new AbortController().signal;
  const sleep = options.sleep ?? defaultSleep;
  const onError = options.onError ?? (() => {});
  const sendContext = {
    signal,
    timeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    fetch: options.fetch ?? globalThis.fetch,
  };
  const unavailableRetryMs = options.unavailableRetryMs ?? DEFAULT_UNAVAILABLE_RETRY_MS;

  const claimed = claim(
    db,
    now(),
    options.leaseMs ?? DEFAULT_LEASE_MS,
    options.batchSize ?? DEFAULT_BATCH_SIZE,
  );
  const results: PassDelivery[] = [];
  const counts = {
    claimed: claimed.length,
    accepted: 0,
    failed: 0,
    retry: 0,
    released: 0,
    unavailable: 0,
    errors: 0,
  };
  const done = (r: PassDelivery) => {
    results.push(r);
    counts[r.result === 'error' ? 'errors' : r.result] += 1;
    options.report?.({ ...counts });
  };

  const byChannel = new Map<number, Claimed[]>();
  for (const d of claimed) byChannel.set(d.channelId, [...(byChannel.get(d.channelId) ?? []), d]);

  async function runChannel(channelId: number, queue: readonly Claimed[]): Promise<void> {
    let row: typeof channel.$inferSelect | undefined;
    try {
      row = db.orm.select().from(channel).where(eq(channel.id, channelId)).get();
    } catch (error) {
      onError(error, `outbox: channel ${channelId}`);
    }
    const resolved = row === undefined ? null : resolveTarget(row, options.secrets);
    if (resolved === null || !resolved.ok) {
      const reason = resolved === null ? 'the channel could not be read' : resolved.reason;
      for (const d of queue) {
        try {
          release(db, d, iso(now() + unavailableRetryMs));
        } catch (error) {
          onError(error, `outbox: delivery ${d.id}`);
        }
        done({
          deliveryId: d.id,
          channelId,
          result: 'unavailable',
          attempts: 0,
          errorClass: null,
          detail: reason,
        });
      }
      return;
    }
    const { adapter, target } = resolved;
    /** Set once the channel deferred: the rest of its queue waits, unattempted. */
    let deferred = false;
    /** From when all of the queue is due, where the failure was not about the message sent. */
    let together: string | null = null;
    const startedAt = now();
    let slow = false;
    /** Whether a slow channel has had its share of the run by then. */
    const spent = (waitMs = 0) => slow && now() + waitMs - startedAt >= SLOW_CHANNEL_MS;

    for (const d of queue) {
      if (deferred || signal.aborted || spent()) {
        try {
          release(db, d, together === null ? d.original : later(d.original, together));
        } catch (error) {
          onError(error, `outbox: delivery ${d.id}`);
        }
        done({
          deliveryId: d.id,
          channelId,
          result: 'released',
          attempts: 0,
          errorClass: null,
          detail: null,
        });
        continue;
      }
      const attempts: AttemptResult[] = [];
      let last: ChannelOutcome | null = null;
      try {
        const eventRow = eventById(db, d.eventId);
        if (eventRow === undefined) throw new Error(`event ${d.eventId} is missing`);
        const event = eventFromRow(eventRow);
        const records = isListingAlert(event) ? loadAlertRecords(db, event, 'to send') : null;
        const message = buildMessage(event, records, options.labelsFor?.(event) ?? [], now());
        let result: DeliveryResult | null = null;
        while (result === null) {
          if (signal.aborted) {
            // Stopped before this attempt: the delivery stays pending, due at once.
            if (attempts.length === 0) {
              release(db, d, d.original);
              result = 'released';
            } else {
              recordRetry(db, d, attempts.length, iso(now()));
              result = 'retry';
            }
            break;
          }
          if (!inHand(db, d)) {
            result = 'released';
            break;
          }
          const sentAt = now();
          last = await adapter.send(message, target, sendContext);
          attempts.push(last.attempt);
          const at = iso(now());
          slow ||= last.attempt.kind !== 'transport_error' && now() - sentAt > SLOW_TRY_MS;
          const unanswered = d.unanswered + (last.attempt.kind === 'unanswered' ? 1 : 0);
          const decision = decideDeliveryRetry({
            kind: 'after_attempt',
            now: at,
            attempts,
            unanswered,
          });
          switch (decision.action) {
            case 'accepted':
              recordAccepted(db, d, attempts.length, at);
              result = 'accepted';
              try {
                wakeUnanswered(db, d, now());
              } catch (error) {
                onError(error, `outbox: channel ${channelId}`);
              }
              break;
            case 'fail':
              recordFailed(db, d, attempts.length);
              result = 'failed';
              break;
            case 'give_up':
              recordFailed(db, d, attempts.length, unanswered);
              last = {
                ...last,
                detail: `${last.detail}; sent ${unanswered} times without an answer, so it may have arrived; not sent again`,
              };
              deferred = true;
              result = 'failed';
              break;
            case 'back_off':
              // This message alone waits; the others keep their place and go in the next pass.
              recordRetry(db, d, attempts.length, decision.notBefore, unanswered);
              deferred = true;
              result = 'retry';
              break;
            case 'defer':
              // Due now is behind all that was already due, unless those are moved with it.
              recordRetry(db, d, attempts.length, decision.notBefore ?? at);
              deferred = true;
              together = decision.notBefore ?? (aboutTheChannel(last) ? at : null);
              result = 'retry';
              break;
            case 'wait_and_retry':
              if (spent(decision.waitMs)) {
                const next = iso(now() + decision.waitMs);
                recordRetry(db, d, attempts.length, next);
                deferred = true;
                together = aboutTheChannel(last) || gaveATime(last.attempt) ? next : null;
                result = 'retry';
                break;
              }
              try {
                await sleep(decision.waitMs, signal);
              } catch {
                recordRetry(db, d, attempts.length, iso(now()));
                result = 'retry';
              }
              break;
            default:
              throw new Error(`unexpected decision ${decision.action}`);
          }
        }
        done({
          deliveryId: d.id,
          channelId,
          result,
          attempts: attempts.length,
          errorClass: result === 'accepted' ? null : (last?.errorClass ?? null),
          detail: result === 'accepted' ? null : (last?.detail ?? null),
        });
      } catch (error) {
        // A database or message error: the delivery keeps its lease and is due again when the
        // lease runs out (at least once). Never fails the pass or another channel.
        onError(error, `outbox: delivery ${d.id}`);
        done({
          deliveryId: d.id,
          channelId,
          result: 'error',
          attempts: attempts.length,
          errorClass: last?.errorClass ?? null,
          detail: 'an internal error stopped this delivery; it will be retried',
        });
      }
    }
  }

  await Promise.all([...byChannel].map(([channelId, queue]) => runChannel(channelId, queue)));
  results.sort((a, b) => a.deliveryId - b.deliveryId);
  return { ...counts, deliveries: results };
}
