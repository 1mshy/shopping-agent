// The chat's confirmation door (S§5.7 "Chat tools", S§5.15 human-only doors): the one place where
// something a model asked for becomes a write, because a person says so. A Hono sub-app that app.ts
// mounts under /api, behind the session guard and CSRF as every protected route.
//
//   GET  /chat/proposals/:id           its card (card.ts)
//   POST /chat/proposals/:id/confirm   applies it, once
//   POST /chat/proposals/:id/dismiss   the person says no
//
// The profile is the session's; the request carries the proposal's id and, for a confirmation of one
// that asks for a target price, the person's answer: the amount they typed on the card, or null for
// its other choice. Any other body is `{}`. Another profile's proposal and an id that never existed
// are the same 404. The shapes are packages/shared's chat-api.ts, the sentences words.ts's.
//
// Whether the answer is one to what is asked now is read before the claim, in its tick: one that is
// not (none given, one given where nothing is asked, another currency) is a 400 that stores nothing
// and leaves the proposal to be confirmed.
//
// A confirmation then claims the proposal in the store and, only if it got it, applies it in the same
// tick (the watch is written before applyProposal's first await), so nothing in this process runs
// between the two. The outcome is then recorded: that is tried again while the database is busy, the
// claim and the apply never are. When the route cannot say what happened (the apply threw something
// that is no refusal, or its outcome could not be recorded) it records nothing and says so,
// `outcome_unknown`, then and to whoever asks again; the row becomes `interrupted` by the store's
// 2-minute rule.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { type Database, DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
import {
  type ChatApiError,
  type ChatApiErrorCode,
  type ChatProposalAnswer,
  type ChatProposalCard,
  ConfirmProposalBody,
  DecideProposalBody,
  EventCursor,
} from '@agentic-dasher/shared';
import { type Context, Hono } from 'hono';
import { jsonBody } from '../auth/http.ts';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { type Applied, applyProposal } from './apply.ts';
import { cardOf } from './card.ts';
import { type Answer, answers, askedNow, type WatchProposal } from './proposals.ts';
import type { ApplyServices } from './scope.ts';
import type { ChatStore, StoredProposal } from './store.ts';
import { storedReads } from './stored.ts';
import { answerOf, MAYBE_MADE } from './words.ts';

/**
 * How long after the claim the apply's signal fires: well inside the store's 2 minutes. What it
 * stops is a new watch's lookup, which for a page that is gone searches other stores; the watch is
 * saved by then and its lookup stays due, so the change is made.
 */
export const APPLY_MS = 60_000;
/** The wait before the outcome is recorded again after a busy database. */
export const FINISH_PAUSE_MS = 1_000;
/** Recording the outcome is given up this long after the claim. */
export const FINISH_GIVE_UP_MS = 100_000;

export interface ChatRoutesDeps {
  readonly db: Database;
  /** The process's one chat store: it knows the claims this process holds. */
  readonly chat: ChatStore;
  readonly watches: ApplyServices['watches'];
  /** The profile of the request's session; v1 has one (S§1.2). */
  readonly profileId?: (c: Context) => number;
  readonly timers?: Timers;
  /** A monotonic clock, ms (`performance.now` by default): the give-up is measured on it. */
  readonly monotonic?: () => number;
  /** Hears what the person is told of only as `outcome_unknown`, and a new watch's failed lookup. */
  readonly onError?: (error: unknown, context: string) => void;
}

const REFUSALS = {
  invalid: [400, 'The request is not valid.'],
  not_found: [404, 'No such proposal.'],
  busy: [503, 'The database is busy; try again.'],
} as const satisfies Record<ChatApiErrorCode, readonly [number, string]>;

function refuse(c: Context, code: ChatApiErrorCode) {
  const [status, message] = REFUSALS[code];
  return c.json({ error: { code, message } } satisfies ChatApiError, status);
}

export function createChatRoutes(deps: ChatRoutesDeps) {
  const { db, chat, watches, onError } = deps;
  const profileOf = deps.profileId ?? (() => DEFAULT_PROFILE_ID);
  const timers = deps.timers ?? nodeTimers;
  const monotonic = deps.monotonic ?? (() => performance.now());
  const stored = storedReads(db);
  const services: ApplyServices = { stored, watches, ...(onError ? { onError } : {}) };

  /** The path's id; 0, which no proposal has, when it is not one. */
  const idOf = (c: Context) => EventCursor.safeParse(c.req.param('id')).data ?? 0;

  const answer = (c: Context, p: StoredProposal | null) =>
    p === null ? refuse(c, 'not_found') : c.json(answerOf(p, chat.holds(p.id)));

  /** Runs `fn`; a store that could not get the database's lock did nothing, and answers 503. */
  function orBusy<T>(c: Context, fn: () => T) {
    try {
      return fn();
    } catch (error) {
      if (error instanceof RunStoreBusyError) return refuse(c, 'busy');
      throw error;
    }
  }

  async function record(profileId: number, id: number, applied: Applied, claimedAt: number) {
    for (;;) {
      try {
        return chat.finish(profileId, id, applied);
      } catch (error) {
        const giveUp = monotonic() - claimedAt >= FINISH_GIVE_UP_MS;
        if (!(error instanceof RunStoreBusyError) || giveUp) throw error;
      }
      await new Promise<void>((resolve) => timers.setTimeout(resolve, FINISH_PAUSE_MS));
    }
  }

  /**
   * Applies a proposal this request has just claimed, and answers it as it then is, or null when
   * that cannot be said. Its first step must stay synchronous up to `applyProposal`.
   */
  async function applyClaimed(
    profileId: number,
    id: number,
    proposal: WatchProposal,
    answer: Answer,
  ): Promise<StoredProposal | null> {
    const claimedAt = monotonic();
    const stop = new AbortController();
    const bound = timers.setTimeout(() => stop.abort(), APPLY_MS);
    try {
      const { signal } = stop;
      const applied = await applyProposal(services, profileId, proposal, { signal, answer });
      const state = await record(profileId, id, applied, claimedAt);
      if (state !== 'applied' && state !== 'refused') throw new Error(`it is ${state}`);
      return chat.proposal(profileId, id);
    } catch (error) {
      chat.release(id);
      onError?.(error, `chat proposal ${id}: outcome unknown`);
      return null;
    } finally {
      timers.clearTimeout(bound);
    }
  }

  return new Hono()
    .get('/chat/proposals/:id', (c) =>
      orBusy(c, () => {
        const p = chat.proposal(profileOf(c), idOf(c));
        if (p === null) return refuse(c, 'not_found');
        return c.json(
          cardOf({ db, stored, watches }, p, chat.holds(p.id)) satisfies ChatProposalCard,
        );
      }),
    )
    .post('/chat/proposals/:id/confirm', async (c) => {
      const body = ConfirmProposalBody.safeParse(await jsonBody(c));
      if (!body.success) return refuse(c, 'invalid');
      const { targetPrice: given } = body.data;
      const [profileId, id] = [profileOf(c), idOf(c)];
      const taken = orBusy(c, () => {
        // Only a pending one asks: of any other the person is told what it is, whatever they sent.
        const waiting = chat.proposal(profileId, id);
        if (waiting?.state === 'pending' && waiting.proposal !== null) {
          if (!answers(askedNow(services, waiting.proposal), given)) return refuse(c, 'invalid');
        }
        const claim = chat.claim(profileId, id);
        return claim.claimed
          ? applyClaimed(profileId, id, claim.proposal, given)
          : answer(c, chat.proposal(profileId, id));
      });
      if (!(taken instanceof Promise)) return taken;
      const p = await taken;
      if (p !== null) return answer(c, p);
      return c.json({
        id,
        result: 'outcome_unknown',
        message: MAYBE_MADE,
        applied: null,
        refusalCode: null,
      } satisfies ChatProposalAnswer);
    })
    .post('/chat/proposals/:id/dismiss', async (c) => {
      if (!DecideProposalBody.safeParse(await jsonBody(c)).success) return refuse(c, 'invalid');
      const [profileId, id] = [profileOf(c), idOf(c)];
      return orBusy(c, () => {
        chat.dismiss(profileId, id);
        return answer(c, chat.proposal(profileId, id));
      });
    });
}

export type ChatRoutes = ReturnType<typeof createChatRoutes>;
