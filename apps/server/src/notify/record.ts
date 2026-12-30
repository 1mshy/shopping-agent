// Recording an event (S§5.11, S§2.11): the event and one pending delivery per channel that should
// carry it, in one transaction. The event is the audit trail: it is written whether or not any
// channel ever accepts it. A stable key makes recording idempotent: the same key twice returns the
// event already there and adds nothing, so a re-evaluated alert never produces a second in-app
// event or a second push.
import { type Database, schema } from '@agentic-dasher/db';
import { NotificationEvent } from '@agentic-dasher/shared';
import { and, asc, eq, inArray, isNull, lt, ne, type SQL, sql } from 'drizzle-orm';
import { ADAPTERS } from './adapters/index.ts';
import {
  type EventRow,
  ensureInAppChannel,
  eventFromRow,
  immediate,
  iso,
  PARKED_AT,
  REPLACED_AT,
  WITHDRAWN_AT,
} from './store.ts';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * An event to record: the shared NotificationEvent without the row id, the profile defaulting to
 * the caller's and `createdAt` to now.
 */
export type NotificationEventInput = DistributiveOmit<
  NotificationEvent,
  'id' | 'profileId' | 'createdAt'
> & { readonly createdAt?: string };

export interface RecordEventOptions {
  readonly profileId: number;
  readonly event: NotificationEventInput;
  /** Epoch milliseconds. */
  readonly now: () => number;
}

export interface RecordedEvent {
  readonly event: NotificationEvent;
  /** False when an event with this key already existed: nothing was written. */
  readonly created: boolean;
  /** The channels a pending delivery was written for (empty when not created). */
  readonly channelIds: readonly number[];
}

/** The stable key of a listing alert: one per (kind, watch, observation). */
export function alertEventKey(input: {
  readonly kind: 'price_drop' | 'restock' | 'new_listing';
  readonly watchId: number;
  readonly observationId: number;
}): string {
  return `${input.kind}:watch:${input.watchId}:observation:${input.observationId}`;
}

/** Thrown for an event that does not satisfy the shared contract; says which fields, not values. */
export class InvalidEventError extends Error {
  override name = 'InvalidEventError';
}

function findByKey(db: Database, profileId: number, key: string): EventRow | undefined {
  const e = schema.notificationEvent;
  return db.orm
    .select()
    .from(e)
    .where(and(eq(e.profileId, profileId), eq(e.key, key)))
    .get();
}

function isDuplicateRefusal(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (
      /notification_event is never replaced|UNIQUE constraint failed: notification_event/.test(
        e.message,
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Records the event and its pending deliveries in one IMMEDIATE transaction. Must not be called
 * inside an open transaction: use `recordEventInTransaction` there.
 */
export function recordEvent(db: Database, options: RecordEventOptions): RecordedEvent {
  try {
    return immediate(db, () => recordEventInTransaction(db, options));
  } catch (error) {
    // Another writer recorded the same key between our read and our insert: the table refused the
    // duplicate (its trigger), and the event that exists is the answer.
    if (!isDuplicateRefusal(error)) throw error;
    const existing = findByKey(db, options.profileId, options.event.key);
    if (existing === undefined) throw error;
    return { event: eventFromRow(existing), created: false, channelIds: [] };
  }
}

/**
 * The body of `recordEvent`, for a caller that already holds a transaction (the alert evaluation
 * writing its decision and its event together). The caller commits or rolls back.
 */
export function recordEventInTransaction(db: Database, options: RecordEventOptions): RecordedEvent {
  const { profileId } = options;
  const createdAt = options.event.createdAt ?? iso(options.now());
  const candidate = { ...options.event, createdAt, profileId, id: 1 };
  const parsed = NotificationEvent.safeParse(candidate);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || '(event)'))];
    throw new InvalidEventError(
      `the event does not satisfy NotificationEvent: ${fields.join(', ')}`,
    );
  }

  const existing = findByKey(db, profileId, parsed.data.key);
  if (existing !== undefined)
    return { event: eventFromRow(existing), created: false, channelIds: [] };

  const e = parsed.data;
  const row = db.orm
    .insert(schema.notificationEvent)
    .values({
      profileId,
      key: e.key,
      kind: e.kind,
      createdAt: e.createdAt,
      watchId: 'watchId' in e ? e.watchId : null,
      listingId: 'listingId' in e ? e.listingId : null,
      observationId: 'observationId' in e ? e.observationId : null,
      feedCardId: 'feedCardId' in e ? e.feedCardId : null,
      runId: 'runId' in e ? e.runId : null,
      text: 'text' in e ? e.text : null,
    })
    .returning()
    .get();

  const now = iso(options.now());
  const inApp = ensureInAppChannel(db, profileId, now);
  const { channel } = schema;
  const others = db.orm
    .select({ id: channel.id, type: channel.type })
    .from(channel)
    .where(
      and(eq(channel.profileId, profileId), isNull(channel.disabledAt), isNull(channel.removedAt)),
    )
    .orderBy(asc(channel.id))
    .all();
  // Every enabled channel this build can send through; the in-app channel once. A channel of a
  // type with no adapter yet (a Phase 3 type written by a later build and rolled back) gets none.
  const channelIds = [
    inApp.id,
    ...others
      .filter((c) => c.id !== inApp.id && c.type !== 'in_app' && ADAPTERS[c.type] !== undefined)
      .map((c) => c.id),
  ];
  db.orm
    .insert(schema.delivery)
    .values(
      channelIds.map((channelId) => ({
        profileId,
        eventId: row.id,
        channelId,
        state: 'pending' as const,
        attempts: 0,
        outcome: null,
        nextAttemptAt: now,
        acceptedAt: null,
      })),
    )
    .run();
  return { event: eventFromRow(row), created: true, channelIds };
}

/**
 * The health notice `eventId` of the model endpoints has just been recorded: earlier ones that still
 * wait on a push channel are not sent any more, those of before migration 0022 too. Each says all that
 * is so (S§5.7), and without this an "is down" could arrive after the "is back" (P2-H7). The caller
 * holds the transaction that recorded it.
 */
export function replaceWaitingHealth(db: Database, eventId: number): void {
  const { delivery, channel } = schema;
  const push = db.orm.select({ id: channel.id }).from(channel).where(ne(channel.type, 'in_app'));
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: REPLACED_AT })
    .where(
      and(
        eq(delivery.state, 'pending'),
        lt(delivery.nextAttemptAt, REPLACED_AT),
        inArray(delivery.channelId, push),
        sql`${delivery.eventId} in (
          select old.id from notification_event e
          join notification_event old on old.profile_id = e.profile_id and old.id < e.id
            and old.kind = 'system' and (old.key like 'llm-outage:%' or old.key like 'llm-endpoint:%')
          where e.id = ${eventId})`,
      ),
    )
    .run();
}

/**
 * The price alert `eventId` has just been recorded: on each push channel it goes to, an earlier alert
 * of the watch at the same price that still waits there is not sent any more. Without this a channel
 * that was refused for days would get every one of them at once when it is back (P2-S21b). The caller
 * holds the transaction that recorded it.
 */
export function replaceWaiting(db: Database, eventId: number): void {
  const { delivery, channel } = schema;
  const itsChannels = db.orm
    .select({ id: channel.id })
    .from(channel)
    .innerJoin(delivery, eq(delivery.channelId, channel.id))
    .where(and(eq(delivery.eventId, eventId), ne(channel.type, 'in_app')));
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: REPLACED_AT })
    .where(
      and(
        eq(delivery.state, 'pending'),
        lt(delivery.nextAttemptAt, WITHDRAWN_AT),
        inArray(delivery.channelId, itsChannels),
        sql`${delivery.eventId} in (
          select old.id from notification_event e
          join price_observation p on p.id = e.observation_id
          join notification_event old on old.watch_id = e.watch_id and old.kind = e.kind and old.id < e.id
          join price_observation q on q.id = old.observation_id
            and q.effective = p.effective and q.currency = p.currency
          where e.id = ${eventId} and e.kind = 'price_drop')`,
      ),
    )
    .run();
}

/**
 * The person no longer wants the alerts of the watch about this listing (they marked it as a wrong
 * match, or stopped following it), or of the whole watch (`listingId` null: archived). Those that no
 * push channel has accepted yet are not sent any more (P2-S32). The app keeps them: its own copy is no
 * push. One that a push channel has accepted goes on to the others. Where a withdrawn alert had taken
 * the place of an older one at the same price about another listing (`replaceWaiting`), the newest of
 * those is due again. The caller holds the transaction of the person's act.
 */
export function withdrawWaiting(
  db: Database,
  of: { readonly watchId: number; readonly listingId: number | null; readonly now: string },
): void {
  const { delivery, channel } = schema;
  const push = db.orm.select({ id: channel.id }).from(channel).where(ne(channel.type, 'in_app'));
  const waiting = (at: SQL) =>
    and(eq(delivery.state, 'pending'), at, inArray(delivery.channelId, push));
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: WITHDRAWN_AT })
    .where(
      and(
        waiting(lt(delivery.nextAttemptAt, PARKED_AT)),
        sql`${delivery.eventId} in (
          select e.id from notification_event e where e.watch_id = ${of.watchId}
            and (${of.listingId} is null or e.listing_id = ${of.listingId})
            and not exists (select 1 from delivery a join channel c on c.id = a.channel_id
              where a.event_id = e.id and a.state = 'accepted' and c.type <> 'in_app'))`,
      ),
    )
    .run();
  if (of.listingId === null) return;
  db.orm
    .update(delivery)
    .set({ nextAttemptAt: of.now })
    .where(
      and(
        waiting(eq(delivery.nextAttemptAt, REPLACED_AT)),
        sql`${delivery.eventId} in (
          select old.id from notification_event old
          join price_observation q on q.id = old.observation_id
          where old.watch_id = ${of.watchId} and old.listing_id <> ${of.listingId}
            and not exists (select 1 from delivery d
              join notification_event e on e.id = d.event_id
              join price_observation p on p.id = e.observation_id
              where d.channel_id = ${delivery.channelId} and e.watch_id = old.watch_id
                and e.kind = old.kind and e.id > old.id
                and p.effective = q.effective and p.currency = q.currency
                and d.next_attempt_at is not ${WITHDRAWN_AT}))`,
      ),
    )
    .run();
}
