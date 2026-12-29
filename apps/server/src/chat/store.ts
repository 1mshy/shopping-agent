// What a chat stores (S§4.2, S§5.7 "Chat tools"; migration 0015): conversations, their messages, and
// the watch changes proposed in them. This file is the only code that reads or writes those tables.
//
// - Each function takes the profile id from code (the session), and answers another profile's
//   conversation or proposal exactly as one that does not exist.
// - A message is never changed. `appendUser` is the only writer of a `user` row, and
//   `userMessagesOf`, which reads only those rows, is the only maker of `UserMessages`: the words
//   that let a tool search for a host name or a barcode are the person's.
// - No proposal is kept with the amount of a target price: `WatchProposal` drops it. The one the
//   person typed is in the outcome, as the watch then held it.
// - A proposal is claimed at most once. The confirm route claims it, applies it (apply.ts), and
//   says how that ended. One left without an end is `interrupted`, since the change may have been
//   made, and is never tried again.
// - A state that time brings (`expired`, `interrupted`) is stored before it is reported, by a read
//   too, so a clock set back never makes a proposal claimable again once it was shown as over.
//
// Each write is one `briefly` transaction: it waits at most 250 ms for the write lock, then throws
// RunStoreBusyError with nothing written, and the caller may try again. `proposal` and
// `proposalsOf` write, and so may throw it, only when time has ended a proposal they read.
import { type Database, schema } from '@agentic-dasher/db';
import { CHAT_ENDINGS, type ChatEnding, Id, Money } from '@agentic-dasher/shared';
import { and, asc, desc, eq, gte, inArray, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import { briefly } from '../runs/tx.ts';
import { iso } from '../scheduler/time.ts';
import type { Applied } from './apply.ts';
import { ReplyPins } from './pins.ts';
import { type ProposalStore, ProposalsFull, WatchProposal } from './proposals.ts';

/** How long a proposal can be confirmed. */
export const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1_000;
/** A confirmation that has not said how it ended for longer than this never will. */
export const APPLYING_MS = 2 * 60 * 1_000;
/** Proposals of one profile that may wait for the person at once. */
export const MAX_PENDING_PROPOSALS = 20;
/** The longest texts, in characters (code points), as the table's CHECK has them. */
export const USER_TEXT_MAX = 8_000;
export const ASSISTANT_TEXT_MAX = 16_384;

declare const readFromUserRows: unique symbol;
/**
 * Every message the person wrote in a conversation, in order, as typed. Only `userMessagesOf` makes
 * one (the tests have a helper of their own), so model text cannot be passed as the person's.
 */
export type UserMessages = readonly string[] & { readonly [readFromUserRows]: true };

/** The ids of what a run started and proposed, by which a screen reads the rows as they are now. */
const MessageRefs = z.strictObject({
  searchRunIds: z.array(Id).readonly(),
  proposalIds: z.array(Id).readonly(),
});
export type MessageRefs = z.infer<typeof MessageRefs>;
/** As a row is read: a key this version does not know, a later one's, is passed over. */
const StoredRefs = z.object(MessageRefs.shape);
const StoredEnding = z.enum(CHAT_ENDINGS).nullable();

interface Said {
  readonly id: number;
  /** From 1, rising by 1 within the conversation. */
  readonly seq: number;
  readonly text: string;
  readonly createdAt: string;
}
export type StoredMessage =
  | (Said & { readonly author: 'user'; readonly runId: null; readonly refs: null })
  | (Said & {
      readonly author: 'assistant';
      /** Null when its run could not be stored (S§4.4). */
      readonly runId: number | null;
      readonly refs: MessageRefs;
      /** What it was written from; null on one stored before that was kept, or not readable. */
      readonly pins: ReplyPins | null;
      /**
       * Null: the text is the model's. A code: the app's sentence for it. `not_recorded`: stored
       * before that was kept, or as a code this version does not know.
       */
      readonly ending: ChatEnding | 'not_recorded' | null;
    });
type Appended = StoredMessage | 'not_found' | 'invalid_text';

export type ProposalState = (typeof schema.chatProposal.$inferSelect)['state'];

const ProposalOutcome = z.union([
  /**
   * As `Applied` has them: `created` is false when the watch was there already. `target`: the target
   * price the watch held once this was done, null in it for none; absent in one stored before that
   * was recorded.
   */
  z.strictObject({
    watchId: Id,
    created: z.boolean(),
    targetPriceStored: z.boolean().nullable(),
    target: z.strictObject({ price: Money.nullable() }).optional(),
  }),
  z.strictObject({ refusalCode: z.string() }),
]);
export type ProposalOutcome = z.infer<typeof ProposalOutcome>;

export interface StoredProposal {
  readonly id: number;
  readonly conversationId: number;
  /** Null when its run had no stored row as it was made. */
  readonly runId: number | null;
  /** Null when what is stored is no longer a proposal this version reads. */
  readonly proposal: WatchProposal | null;
  /** What the row says, once what time ended is stored: see `endedBy`. */
  readonly state: ProposalState;
  readonly createdAt: string;
  readonly expiresAt: string;
  /** When it was stored in a state it never leaves; null before that. */
  readonly decidedAt: string | null;
  /** Set once applied or refused. */
  readonly outcome: ProposalOutcome | null;
}

export type Claim =
  | { readonly claimed: true; readonly proposal: WatchProposal }
  | { readonly claimed: false; readonly state: Exclude<ProposalState, 'pending'> | 'not_found' };

type ProposalRow = typeof schema.chatProposal.$inferSelect;

/** What the row proposes, or null when that is not a proposal for its own profile. */
function proposalOf(row: ProposalRow): WatchProposal | null {
  const parsed = WatchProposal.safeParse(row.proposal);
  return parsed.success && parsed.data.profileId === row.profileId ? parsed.data : null;
}

/**
 * The state that time, or JSON no longer readable, has ended the row in and it does not say yet.
 * A claim more than 2 minutes in the future was made before the clock was set back: how long ago
 * cannot be told, so it is `interrupted` too, or its row would be stuck until the clock caught up.
 * Not so for one of `held`, the claims this process is applying: those are not left behind.
 */
function endedBy(
  row: ProposalRow,
  now: number,
  held: ReadonlySet<number>,
): 'expired' | 'interrupted' | null {
  if (row.state === 'pending') {
    return now > Date.parse(row.expiresAt) || proposalOf(row) === null ? 'expired' : null;
  }
  if (row.state === 'applying' && row.claimedAt !== null) {
    const since = now - Date.parse(row.claimedAt);
    return since > APPLYING_MS || (since < -APPLYING_MS && !held.has(row.id))
      ? 'interrupted'
      : null;
  }
  return null;
}

function shownProposal(row: ProposalRow): StoredProposal {
  const { id, conversationId, runId, state, createdAt, expiresAt, decidedAt } = row;
  return {
    id,
    conversationId,
    runId,
    proposal: proposalOf(row),
    state,
    createdAt,
    expiresAt,
    decidedAt,
    outcome: ProposalOutcome.safeParse(row.outcome).data ?? null,
  };
}

function shownMessage(row: typeof schema.chatMessage.$inferSelect): StoredMessage {
  const { id, seq, text, createdAt, runId } = row;
  const said = { id, seq, text, createdAt };
  if (row.author === 'user') return { ...said, author: 'user', runId: null, refs: null };
  // Each read apart, so that one of a later shape loses only itself.
  const kept = (row.refs ?? {}) as Readonly<Record<string, unknown>>;
  const ending = StoredEnding.safeParse(kept.ending);
  const refs = StoredRefs.safeParse(kept).data ?? { searchRunIds: [], proposalIds: [] };
  return {
    ...said,
    author: 'assistant',
    runId,
    refs,
    pins: ReplyPins.safeParse(kept.pins).data ?? null,
    ending: ending.success ? ending.data : 'not_recorded',
  };
}

const WRONG_PIN = 'chat message pins: a row that is not what the pin says';

/** SQLite's length() stops at a NUL, so the table refuses a text that holds one. */
function fits(text: string, min: number, max: number): boolean {
  const { length } = [...text];
  return length >= min && length <= max && !text.includes('\0');
}

export type ChatStore = ReturnType<typeof createChatStore>;

export function createChatStore(deps: {
  readonly db: Database;
  /** Epoch milliseconds. */
  readonly now: () => number;
}) {
  const { db } = deps;
  const conversation = schema.chatConversation;
  const message = schema.chatMessage;
  const proposal = schema.chatProposal;
  /** What this process claimed and has not finished or released; empty after a restart. */
  const held = new Set<number>();

  function owns(profileId: number, conversationId: number): boolean {
    const own = and(eq(conversation.id, conversationId), eq(conversation.profileId, profileId));
    return db.orm.select({ id: conversation.id }).from(conversation).where(own).get() !== undefined;
  }

  function append(
    profileId: number,
    conversationId: number,
    values: Pick<typeof message.$inferInsert, 'author' | 'text' | 'runId' | 'refs'>,
  ): StoredMessage {
    const seq = sql`(select coalesce(max(m.seq), 0) + 1 from chat_message m
      where m.conversation_id = ${conversationId})`;
    const createdAt = iso(deps.now());
    return shownMessage(
      db.orm
        .insert(message)
        .values({ profileId, conversationId, seq, createdAt, ...values })
        .returning()
        .get(),
    );
  }

  /**
   * Throws unless every search named is the profile's and a chat's, and every proposal named is of
   * this conversation and of this run or of none. Not that this run started the search: a search
   * has no link to a chat run, so one that another run started passes.
   */
  function checkRefs(
    profileId: number,
    conversationId: number,
    runId: number | null,
    refs: MessageRefs,
  ): void {
    const search = schema.searchRun;
    const searches = db.orm
      .select({ id: search.id })
      .from(search)
      .where(
        and(
          inArray(search.id, [...refs.searchRunIds]),
          eq(search.profileId, profileId),
          eq(search.origin, 'chat'),
        ),
      )
      .all();
    const proposals = db.orm
      .select({ id: proposal.id })
      .from(proposal)
      .where(
        and(
          inArray(proposal.id, [...refs.proposalIds]),
          eq(proposal.conversationId, conversationId),
          // One made before its run had a row names none.
          or(isNull(proposal.runId), sql`${proposal.runId} is ${runId}`),
        ),
      )
      .all();
    if (
      searches.length !== new Set(refs.searchRunIds).size ||
      proposals.length !== new Set(refs.proposalIds).size
    ) {
      throw new Error('chat message refs: a search or proposal that cannot be this run’s');
    }
  }

  /**
   * Throws unless every row the pins name is what they say: each search the profile's, and each
   * observation a read of the listing it is pinned to.
   */
  function checkPins(profileId: number, { listings, headlines }: ReplyPins): void {
    const all = [...listings, ...headlines.flatMap(({ offer }) => offer ?? [])];
    const reads = new Map<number, number>();
    const madeBy = ({ judged, alsoJudged = [] }: (typeof all)[number]) => [
      ...(judged === null ? [] : [judged]),
      ...alsoJudged,
    ];
    for (const pin of all) {
      const { listingId, observationId } = pin;
      for (const id of [observationId, ...madeBy(pin).map((j) => j.observationId)]) {
        if (id === null) continue;
        if ((reads.get(id) ?? listingId) !== listingId) throw new Error(WRONG_PIN);
        reads.set(id, listingId);
      }
    }
    const search = schema.searchRun;
    const o = schema.priceObservation;
    const searchIds = new Set([
      ...headlines.map((h) => h.searchId),
      ...all.flatMap(madeBy).map((j) => j.searchId),
    ]);
    const searches = db.orm
      .select({ id: search.id })
      .from(search)
      .where(and(inArray(search.id, [...searchIds]), eq(search.profileId, profileId)))
      .all();
    const stored = db.orm
      .select({ id: o.id, listingId: o.listingId })
      .from(o)
      .where(inArray(o.id, [...reads.keys()]))
      .all();
    if (
      searches.length !== searchIds.size ||
      stored.length !== reads.size ||
      stored.some((r) => reads.get(r.id) !== r.listingId)
    ) {
      throw new Error(WRONG_PIN);
    }
  }

  const ownProposal = (profileId: number, id: number) =>
    and(eq(proposal.id, id), eq(proposal.profileId, profileId));

  /**
   * Moves a row to a state it never leaves, and answers the row as it then is; the table's trigger
   * refuses any other move. The time is never before the row's own times, though the clock was set
   * back.
   */
  function decide(
    id: number,
    state: Exclude<ProposalState, 'pending' | 'applying'>,
    now: number,
    outcome: ProposalOutcome | null = null,
  ): ProposalRow {
    const { createdAt, claimedAt } = proposal;
    const decidedAt = sql`max(${iso(now)}, ${createdAt}, coalesce(${claimedAt}, ${createdAt}))`;
    const [row] = db.orm
      .update(proposal)
      .set({ state, decidedAt, outcome })
      .where(eq(proposal.id, id))
      .returning()
      .all();
    if (row === undefined) throw new Error('a proposal to decide is gone');
    return row;
  }

  const rowsOf = (where: SQL | undefined) =>
    db.orm.select().from(proposal).where(where).orderBy(asc(proposal.id)).all();

  /** Inside a write: the rows as they are now, with what time or their JSON ended stored. */
  function touched(where: SQL | undefined, now: number): StoredProposal[] {
    return rowsOf(where).map((row) => {
      const ended = endedBy(row, now, held);
      return shownProposal(ended === null ? row : decide(row.id, ended, now));
    });
  }

  /**
   * For a read: the same answer, with no write, so no wait for the lock, unless there is something
   * to store. Throws RunStoreBusyError rather than answer a state it could not store.
   */
  function reported(where: SQL | undefined): StoredProposal[] {
    const now = deps.now();
    const rows = rowsOf(where);
    if (rows.every((row) => endedBy(row, now, held) === null)) return rows.map(shownProposal);
    return briefly(db, () => touched(where, now));
  }

  return {
    /** A new conversation of the profile's; its id is never used again. */
    createConversation(profileId: number): number {
      const createdAt = iso(deps.now());
      return briefly(
        db,
        () =>
          db.orm
            .insert(conversation)
            .values({ profileId, createdAt })
            .returning({ id: conversation.id })
            .get().id,
      );
    },

    /**
     * Deletes the conversation; its messages and proposals go with it (the tables' ON DELETE
     * CASCADE, so in the same transaction). `applying`: nothing was deleted, since a proposal of it
     * is being applied and its outcome has yet to be recorded; the caller may try again. A claim
     * more than 2 minutes old by the clock is `interrupted` and does not hold it, nor does one as
     * far in the future that this process does not hold. Its runs' records and searches stay.
     */
    deleteConversation(
      profileId: number,
      conversationId: number,
    ): 'deleted' | 'not_found' | 'applying' {
      return briefly(db, () => {
        if (!owns(profileId, conversationId)) return 'not_found';
        const all = touched(eq(proposal.conversationId, conversationId), deps.now());
        if (all.some((p) => p.state === 'applying')) return 'applying';
        db.orm.delete(conversation).where(eq(conversation.id, conversationId)).run();
        return 'deleted';
      });
    },

    /** Keeps what the person typed: 1 to 8,000 characters. The only writer of a `user` row. */
    appendUser(profileId: number, conversationId: number, text: string): Appended {
      return briefly(db, () => {
        if (!owns(profileId, conversationId)) return 'not_found';
        if (!fits(text, 1, USER_TEXT_MAX)) return 'invalid_text';
        return append(profileId, conversationId, { author: 'user', text });
      });
    },

    /**
     * Keeps what a run answered, at most 16,384 characters, with the ids of what it started and
     * proposed, the rows it was written from and whose words it is. Ids that cannot be the run's
     * (`checkRefs`), or rows that are not what a pin says (`checkPins`), are the caller's bug:
     * throws, with nothing written.
     */
    appendAssistant(
      profileId: number,
      conversationId: number,
      reply: {
        readonly text: string;
        readonly runId: number | null;
        readonly refs: MessageRefs;
        /** Absent: what it was written from is not kept. */
        readonly pins?: ReplyPins;
        /** As `StoredMessage` has it. Absent: not recorded. */
        readonly ending?: ChatEnding | null;
      },
    ): Appended {
      const { text, runId, ending } = reply;
      const refs = MessageRefs.parse(reply.refs);
      const pins = reply.pins && ReplyPins.parse(reply.pins);
      return briefly(db, () => {
        if (!owns(profileId, conversationId)) return 'not_found';
        if (!fits(text, 0, ASSISTANT_TEXT_MAX)) return 'invalid_text';
        checkRefs(profileId, conversationId, runId, refs);
        if (pins !== undefined) checkPins(profileId, pins);
        const kept = {
          ...refs,
          ...(pins === undefined ? {} : { pins }),
          ...(ending === undefined ? {} : { ending }),
        };
        return append(profileId, conversationId, { author: 'assistant', text, runId, refs: kept });
      });
    },

    /**
     * The profile's conversations, newest first, at most `limit` and older than the id `before`,
     * each with the start of the first message the person wrote; null when there is none.
     */
    conversations(
      profileId: number,
      limit: number,
      before?: number,
    ): { readonly id: number; readonly createdAt: string; readonly firstText: string | null }[] {
      // The outer id by its table's name: drizzle writes a column of a one-table select bare.
      const firstText = sql<string | null>`(select substr(m.text, 1, 400) from chat_message m
        where m.conversation_id = chat_conversation.id and m.author = 'user' order by m.seq limit 1)`;
      const older = before === undefined ? undefined : lt(conversation.id, before);
      return db.orm
        .select({ id: conversation.id, createdAt: conversation.createdAt, firstText })
        .from(conversation)
        .where(and(eq(conversation.profileId, profileId), older))
        .orderBy(desc(conversation.id))
        .limit(limit)
        .all();
    },

    /** The conversation's messages in order; null when the profile has no such conversation. */
    messages(profileId: number, conversationId: number): StoredMessage[] | null {
      if (!owns(profileId, conversationId)) return null;
      return db.orm
        .select()
        .from(message)
        .where(eq(message.conversationId, conversationId))
        .orderBy(asc(message.seq))
        .all()
        .map(shownMessage);
    },

    /** The person's own words in the conversation, for `ChatScope.userMessages`; null as above. */
    userMessagesOf(profileId: number, conversationId: number): UserMessages | null {
      if (!owns(profileId, conversationId)) return null;
      const rows = db.orm
        .select({ text: message.text })
        .from(message)
        .where(and(eq(message.conversationId, conversationId), eq(message.author, 'user')))
        .orderBy(asc(message.seq))
        .all();
      return Object.freeze(rows.map((r) => r.text)) as UserMessages;
    },

    /** Where one run's tools keep what they propose, bound to its profile and conversation. */
    proposalsFor(run: {
      readonly profileId: number;
      readonly conversationId: number;
      /** Null while the run has no stored row. */
      readonly runId: number | null;
    }): ProposalStore {
      const { profileId, conversationId, runId } = run;
      return {
        add(proposed) {
          const kept = WatchProposal.parse(proposed);
          if (kept.profileId !== profileId) throw new Error('a proposal for another profile');
          return briefly(db, () => {
            if (!owns(profileId, conversationId)) throw new Error('no such conversation');
            const now = deps.now();
            // The state as a literal, as the partial index has it.
            const mine = and(eq(proposal.profileId, profileId), sql`${proposal.state} = 'pending'`);
            const waiting = touched(mine, now).filter((p) => p.state === 'pending');
            if (waiting.length >= MAX_PENDING_PROPOSALS) throw new ProposalsFull();
            return db.orm
              .insert(proposal)
              .values({
                profileId,
                conversationId,
                runId,
                proposal: kept,
                state: 'pending',
                createdAt: iso(now),
                expiresAt: iso(now + PROPOSAL_TTL_MS),
              })
              .returning({ id: proposal.id })
              .get().id;
          });
        },
      };
    },

    /**
     * Takes a proposal to apply it. One UPDATE both decides and marks it `applying`, so of two
     * confirmations one gets it; the other, and every later one, is told what the proposal is. The
     * claim is held by this process until `finish` answers or `release` is called: meanwhile a
     * clock set back does not make it look left behind (`endedBy`).
     */
    claim(profileId: number, id: number, now = deps.now()): Claim {
      const claim = briefly<Claim>(db, () => {
        const own = ownProposal(profileId, id);
        const [was] = touched(own, now);
        if (was === undefined) return { claimed: false, state: 'not_found' };
        const got = db.orm
          .update(proposal)
          .set({ state: 'applying', claimedAt: sql`max(${iso(now)}, ${proposal.createdAt})` })
          .where(and(own, eq(proposal.state, 'pending'), gte(proposal.expiresAt, iso(now))))
          .returning()
          .get();
        if (got !== undefined && was.proposal !== null) {
          return { claimed: true, proposal: was.proposal };
        }
        if (was.state === 'pending') throw new Error('a pending proposal was not claimed');
        return { claimed: false, state: was.state };
      });
      if (claim.claimed) held.add(id);
      return claim;
    },

    /** Whether this process is applying the proposal: it claimed it, and has not let go of it. */
    holds: (id: number): boolean => held.has(id),

    /**
     * Lets go of a claim whose outcome will not be recorded: what the clock says then decides, as
     * for a claim of a process that is gone.
     */
    release(id: number): void {
      held.delete(id);
    },

    /**
     * Records how a claimed proposal ended, and answers what it now is. Anything but `applied` or
     * `refused` means nothing was recorded: `interrupted` when that took more than 2 minutes, or
     * when another call stored that first (`endedBy`).
     */
    finish(profileId: number, id: number, applied: Applied): ProposalState | 'not_found' {
      const state = applied.ok ? 'applied' : 'refused';
      const outcome = applied.ok
        ? {
            watchId: applied.watch.id,
            created: applied.created,
            targetPriceStored: applied.targetPriceStored,
            target: { price: applied.targetPrice },
          }
        : { refusalCode: applied.refusal.code };
      const became = briefly(db, () => {
        const now = deps.now();
        const [was] = touched(ownProposal(profileId, id), now);
        if (was?.state !== 'applying') return was?.state ?? 'not_found';
        decide(id, state, now, outcome);
        return state;
      });
      held.delete(id);
      return became;
    },

    /** The person said no. Answers what the proposal now is: only a pending one is dismissed. */
    dismiss(profileId: number, id: number): Exclude<ProposalState, 'pending'> | 'not_found' {
      return briefly(db, () => {
        const now = deps.now();
        const [was] = touched(ownProposal(profileId, id), now);
        if (was === undefined) return 'not_found';
        if (was.state !== 'pending') return was.state;
        decide(id, 'dismissed', now);
        return 'dismissed';
      });
    },

    /** One proposal; null when the profile has none of that id. May have to write: `reported`. */
    proposal(profileId: number, id: number): StoredProposal | null {
      return reported(ownProposal(profileId, id))[0] ?? null;
    },

    /**
     * The conversation's proposals, oldest first; null when the profile has no such conversation.
     * May have to write: `reported`.
     */
    proposalsOf(profileId: number, conversationId: number): StoredProposal[] | null {
      if (!owns(profileId, conversationId)) return null;
      return reported(eq(proposal.conversationId, conversationId));
    },
  };
}
