// The chat's conversations over HTTP (S§5.7 "Chat run"): a Hono sub-app that app.ts mounts under
// /api, behind the session guard and CSRF as every protected route. The routes, their shapes and
// their statuses are listed in packages/shared chat-conversation.ts.
//
// The profile is the session's. Another profile's conversation and one that never existed are the
// same 404. A refusal is a code and a fixed sentence; a database that was locked is 503 `busy`, with
// nothing saved and no state guessed.
import { RunStoreBusyError } from '@agentic-dasher/agent';
import { type Database, DEFAULT_PROFILE_ID } from '@agentic-dasher/db';
import {
  type AnswerInProgress,
  CancelAnswerBody,
  type CancelAnswerResponse,
  type ConversationError,
  type ConversationMessage,
  type ConversationPage,
  type ConversationResponse,
  type ConversationSearch,
  type CreateConversationResponse,
  EventCursor,
  NoFieldsBody,
  PostMessageBody,
  type PostMessageResponse,
  SearchListQuery,
} from '@agentic-dasher/shared';
import { type Context, Hono } from 'hono';
import { jsonBody } from '../auth/http.ts';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { openStream, type StreamLimits } from '../search/stream/stream.ts';
import type { ChatRuns } from './run.ts';
import { type SegmentReads, segmentsOf, shownProposal } from './segments.ts';
import { pointed } from './slots.ts';
import type { ChatStore, StoredMessage } from './store.ts';
import { storedReads } from './stored.ts';
import { showsNothing } from './visible.ts';
import { Typed } from './wording.ts';

/** Open streams per profile; one more is refused 429. */
export const CHAT_STREAMS_PER_PROFILE = 16;
const LIST_LIMIT = 20;
const PREVIEW_MAX = 80;

export interface ConversationRoutesDeps {
  readonly db: Database;
  readonly chat: ChatStore;
  readonly runs: ChatRuns;
  readonly search: SegmentReads['search'];
  readonly watches: SegmentReads['watches'];
  /** The profile of the request's session; v1 has one (S§1.2). */
  readonly profileId?: (c: Context) => number;
  readonly timers?: Timers;
  /** A monotonic clock, ms (`performance.now` by default): the streams' waits read it. */
  readonly monotonic?: () => number;
  readonly streamLimits?: Partial<StreamLimits>;
}

const REFUSALS = {
  invalid: [400, 'The request is not valid.'],
  not_found: [404, 'No such conversation.'],
  applying: [409, 'A change from this conversation is being made. Try again shortly.'],
  busy: [503, 'The server is busy; try again.'],
  too_many_streams: [429, 'Too many open streams; close one and try again.'],
} as const satisfies Record<
  Exclude<ConversationError['error']['code'], 'answering'>,
  readonly [number, string]
>;

function refuse(c: Context, code: keyof typeof REFUSALS) {
  const [status, message] = REFUSALS[code];
  return c.json({ error: { code, message } } satisfies ConversationError, status);
}

/** The conversation named is of the session's profile: `runs` keeps one run for each. */
function refuseAnswering(c: Context, conversationId: number) {
  const message = 'An answer is still being written. Wait for it, or stop it.';
  return c.json(
    { error: { code: 'answering', message, conversationId } } satisfies ConversationError,
    409,
  );
}

/** The start of a message on one line. */
function previewOf(text: string | null): string | null {
  if (text === null) return null;
  const line = [...text.replace(/\s+/g, ' ').trim()];
  return line.length <= PREVIEW_MAX ? line.join('') : `${line.slice(0, PREVIEW_MAX).join('')}…`;
}

export function createConversationRoutes(deps: ConversationRoutesDeps) {
  const { chat, runs } = deps;
  const profileOf = deps.profileId ?? (() => DEFAULT_PROFILE_ID);
  const reads: SegmentReads = {
    stored: storedReads(deps.db),
    search: deps.search,
    watches: deps.watches,
  };
  const streams = new Map<number, number>();

  /** The path's id; 0, which no conversation has, when it is not one. */
  const idOf = (c: Context) => EventCursor.safeParse(c.req.param('id')).data ?? 0;
  const running = (profileId: number, id: number): AnswerInProgress | null => {
    const run = runs.inProgress(profileId, id);
    return run === null ? null : { answers: run.answers };
  };

  /**
   * By the answer that started them, the searches of a conversation, each with whose wording it has:
   * asked of the messages before that answer, so that a name the person repeats later changes nothing.
   */
  function searchesOf(
    profileId: number,
    messages: readonly StoredMessage[],
    searchIds: readonly number[],
  ): ReadonlyMap<number, readonly ConversationSearch[]> {
    const started = new Map<number, readonly ConversationSearch[]>();
    if (searchIds.length === 0) return started;
    const rows = reads.stored.searches(profileId, searchIds);
    const typed = new Typed();
    for (const m of messages) {
      if (m.author === 'user') {
        typed.add(m.text);
        continue;
      }
      const its = m.refs.searchRunIds.flatMap((searchId): ConversationSearch[] => {
        const row = rows.get(searchId);
        if (row === undefined) return [];
        return [{ id: searchId, ...row, wording: typed.wordingOf(row.query ?? '') }];
      });
      started.set(m.id, its);
    }
    return started;
  }

  function read(profileId: number, id: number): ConversationResponse | null {
    const messages = chat.messages(profileId, id);
    const proposals = chat.proposalsOf(profileId, id);
    if (messages === null || proposals === null) return null;
    const run = running(profileId, id);
    const replies = messages.filter((m) => m.author === 'assistant');
    const searchIds = replies.flatMap((m) => m.refs.searchRunIds);
    const filled = segmentsOf(reads, profileId, proposals, replies, searchIds);
    const started = searchesOf(profileId, messages, searchIds);
    const segments = new Map(
      replies.map((m, i) => {
        const upTo = replies.slice(0, i + 1);
        const ids = upTo.flatMap((r) => r.refs.searchRunIds);
        const listed = upTo.flatMap((r) => started.get(r.id) ?? []);
        const isListed =
          ids.length > 0 && listed.filter((s) => s.query !== null).length === ids.length;
        const isBelow = m.refs.searchRunIds.length > 0;
        return [m.id, isListed ? pointed(filled[i] ?? [], ids, isBelow) : (filled[i] ?? [])];
      }),
    );
    const shown = (m: StoredMessage, i: number): ConversationMessage => {
      const { seq, createdAt } = m;
      const said = { id: m.id, seq, createdAt };
      if (m.author === 'assistant') {
        const { ending, refs } = m;
        const searches = started.get(m.id) ?? [];
        const its = { segments: segments.get(m.id) ?? [], ending, refs, searches };
        return { ...said, author: 'assistant', ...its };
      }
      const answered = messages[i + 1]?.author === 'assistant';
      const reply = answered ? 'stored' : run?.answers === m.id ? 'running' : 'none';
      return { ...said, author: 'user', text: m.text, reply };
    };
    return { id, messages: messages.map(shown), proposals: proposals.map(shownProposal), run };
  }

  return new Hono()
    .onError((error, c) => {
      if (error instanceof RunStoreBusyError) return refuse(c, 'busy');
      throw error;
    })
    .post('/chat/conversations', async (c) => {
      if (!NoFieldsBody.safeParse(await jsonBody(c)).success) return refuse(c, 'invalid');
      const conversationId = chat.createConversation(profileOf(c));
      return c.json({ conversationId } satisfies CreateConversationResponse, 201);
    })
    .get('/chat/conversations', (c) => {
      const query = SearchListQuery.safeParse(c.req.query());
      if (!query.success) return refuse(c, 'invalid');
      const { limit = LIST_LIMIT, before } = query.data;
      const rows = chat.conversations(profileOf(c), limit + 1, before);
      const items = rows.slice(0, limit).map(({ id, createdAt, firstText }) => ({
        id,
        createdAt,
        preview: previewOf(firstText),
      }));
      const next = rows.length > limit ? (items.at(-1)?.id ?? null) : null;
      return c.json({ items, next } satisfies ConversationPage);
    })
    .get('/chat/conversations/:id', (c) => {
      const view = read(profileOf(c), idOf(c));
      return view === null ? refuse(c, 'not_found') : c.json(view);
    })
    .delete('/chat/conversations/:id', (c) => {
      const [profileId, id] = [profileOf(c), idOf(c)];
      const became = chat.deleteConversation(profileId, id);
      if (became !== 'deleted') return refuse(c, became);
      // Only now: a delete that was refused stops nothing.
      const run = runs.inProgress(profileId, id);
      if (run !== null) runs.cancel(profileId, id, run.answers);
      return c.body(null, 204);
    })
    .post('/chat/conversations/:id/messages', async (c) => {
      const body = PostMessageBody.safeParse(await jsonBody(c));
      if (!body.success || showsNothing(body.data.text)) return refuse(c, 'invalid');
      const posted = runs.post(profileOf(c), idOf(c), body.data.text);
      if (!posted.ok) {
        if (posted.code === 'answering') return refuseAnswering(c, posted.conversationId);
        const { code } = posted;
        return refuse(c, code === 'stopping' ? 'busy' : code === 'invalid_text' ? 'invalid' : code);
      }
      const { id, seq, text, createdAt } = posted.message;
      const message = { id, seq, createdAt, author: 'user', text, reply: 'running' } as const;
      return c.json({ message, run: { answers: id } } satisfies PostMessageResponse, 201);
    })
    .post('/chat/conversations/:id/cancel', async (c) => {
      const body = CancelAnswerBody.safeParse(await jsonBody(c));
      if (!body.success) return refuse(c, 'invalid');
      const [profileId, id] = [profileOf(c), idOf(c)];
      if (chat.messages(profileId, id) === null) return refuse(c, 'not_found');
      const ok = runs.cancel(profileId, id, body.data.answers);
      return c.json({ ok } satisfies CancelAnswerResponse);
    })
    .get('/chat/conversations/:id/events', (c) => {
      const [profileId, id] = [profileOf(c), idOf(c)];
      if (chat.messages(profileId, id) === null) return refuse(c, 'not_found');
      // Nothing to follow: an EventSource stops on a 204 rather than reconnect.
      const run = runs.inProgress(profileId, id);
      if (run === null) return c.body(null, 204);
      const open = streams.get(profileId) ?? 0;
      if (open >= CHAT_STREAMS_PER_PROFILE) return refuse(c, 'too_many_streams');
      const headers = {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
        'X-Content-Type-Options': 'nosniff',
      };
      // Hono answers a HEAD with this handler and drops the body without cancelling it.
      if (c.req.method === 'HEAD') return c.body(null, 200, headers);
      const body = openStream(run.progress, {
        timers: deps.timers ?? nodeTimers,
        monotonic: deps.monotonic ?? (() => performance.now()),
        // A client's last id may be of an earlier run, and a snapshot is whole: always the newest.
        afterSeq: 0,
        ...(deps.streamLimits ? { limits: deps.streamLimits } : {}),
        onClose: () => streams.set(profileId, (streams.get(profileId) ?? 1) - 1),
      });
      streams.set(profileId, open + 1);
      return c.body(body, 200, headers);
    });
}

export type ConversationRoutes = ReturnType<typeof createConversationRoutes>;
