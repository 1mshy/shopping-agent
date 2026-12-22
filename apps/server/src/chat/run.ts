// The chat run (S§5.7 "Chat run"): one message of the person's, answered through the harness's loop
// with the seven tools (tools/index.ts), recorded as the search's model steps are.
//
// - The person's message is stored before anything else happens (S§2.9), and every run ends by
//   storing one assistant message: the model's reply once it passes the check (reply.ts), else a
//   fixed sentence (sentences.ts). The caller is answered at once and waits for neither.
// - One run at a time per profile, held in this process. No client cancels one by leaving.
// - Scope comes from code: the profile, its market, the person's own messages, the clock, the
//   run's signal and its counts. What the run started and proposed is noted as the search service
//   and the proposal store answer the tools, never read from text.
// - A log record holds codes and ids: never a word of a reply, a title, a URL or a key.
import {
  CHAT_PROMPT,
  type Clock,
  type RunEndpoint,
  type RunEvent,
  type RunRecorder,
  type RunStore,
  RunStoreBusyError,
  recordRun,
  refusal,
  renderPrompt,
  runAgent,
  type Tool,
} from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import { textOf } from '@agentic-dasher/llm';
import type { RunBudget } from '@agentic-dasher/shared';
import { and, eq, ne, sql } from 'drizzle-orm';
import { briefly } from '../runs/tx.ts';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { errorName } from '../search/log.ts';
import { RunProgress } from './progress.ts';
import { knownIds, type ReplyFault, replyFault, storable } from './reply.ts';
import { type ChatScope, type ChatServices, newRunCounts } from './scope.ts';
import { type Ending, endingOf, leftOutEnding, sentenceFor } from './sentences.ts';
import type { ChatStore, MessageRefs, StoredMessage } from './store.ts';
import { storedReads } from './stored.ts';
import { createChatTools } from './tools/index.ts';
import { transcriptOf } from './transcript.ts';

/** S§5.7's run-type table. The searches a run starts have budgets of their own. */
export const CHAT_BUDGET = {
  maxTurns: 8,
  deadlineMs: 90_000,
  maxInputTokens: 120_000,
  maxSpend: { amountNanos: 50_000_000, currency: 'USD' },
} as const satisfies RunBudget;
/** One model call with its retries, so one that hangs cannot use up the run. */
export const CHAT_PER_CALL_MS = 30_000;
/** The harness bounds a result, not the calls of a reply: this bounds what one turn can add. */
export const MAX_TOOL_CALLS = 16;
/** Thinking counts as output on the Messages wire. */
export const CHAT_CALL = { effort: 'low', maxOutputTokens: 2_048 } as const;
/** While the database is locked, storing the reply is tried again this often... */
export const SAVE_PAUSE_MS = 1_000;
/** ...this many times; the message then stands unanswered. */
export const SAVE_RETRIES = 30;
/** How long a shutdown waits for the runs it cancelled to store their replies. */
export const STOP_WAIT_MS = 2_000;

export interface ChatLogRecord {
  readonly level: 'warn' | 'error';
  readonly event: string;
  readonly conversationId: number;
  readonly [key: string]: unknown;
}

export interface ChatRunsDeps {
  readonly db: Database;
  readonly now: () => number;
  readonly chat: ChatStore;
  readonly runStore: RunStore;
  readonly search: ChatServices['search'];
  readonly watches: ChatServices['watches'];
  readonly market: () => ChatScope['market'];
  /** What serves the `chat` role (the endpoint service's), or why nothing does; asked each run. */
  readonly endpointFor: () => RunEndpoint | 'key_unreadable' | null;
  readonly timers?: Timers;
  /** The harness's clock; the system's by default. */
  readonly clock?: Clock;
  readonly log?: (record: ChatLogRecord) => void;
}

interface Active {
  readonly profileId: number;
  readonly conversationId: number;
  /** The person's message it answers. */
  readonly answers: number;
  readonly progress: RunProgress;
  readonly cancel: AbortController;
  /** Who cancelled it, or what: `too_dear`, this service itself (see `answered`). */
  cancelled: 'cancelled' | 'server_stopped' | 'too_dear';
  readonly refs: { readonly searchRunIds: number[]; readonly proposalIds: number[] };
  /** Its record; null when the model was never to be asked. */
  recorder: RunRecorder | null;
  done: Promise<void>;
}
export type ActiveRun = Pick<Active, 'conversationId' | 'answers' | 'progress'>;

export type PostResult =
  | { readonly ok: true; readonly message: Extract<StoredMessage, { author: 'user' }> }
  | { readonly ok: false; readonly code: 'answering' | 'stopping' | 'not_found' | 'invalid_text' };

export type ChatRuns = ReturnType<typeof createChatRuns>;

export function createChatRuns(deps: ChatRunsDeps) {
  const { db, chat, search } = deps;
  const timers = deps.timers ?? nodeTimers;
  const log =
    deps.log ?? ((record: ChatLogRecord) => console.warn(`chat: ${JSON.stringify(record)}`));
  const stored = storedReads(db);
  /** By profile. */
  const active = new Map<number, Active>();
  let stopping = false;

  const pause = (ms: number) => new Promise<void>((resolve) => timers.setTimeout(resolve, ms));

  /** The run's id once its row is written (S§4.4). */
  const runIdOf = (run: Active) => run.recorder?.runId ?? null;

  /** The tools' services, noting what they start and propose, and on which tool of the progress. */
  function servicesOf(run: Active, at: () => number): ChatServices {
    const { profileId, conversationId, refs, progress } = run;
    return {
      stored,
      timers,
      watches: deps.watches,
      search: {
        start(request) {
          const started = search.start(request);
          if (started.ok) {
            refs.searchRunIds.push(started.searchRunId);
            progress.tool({ searchRunId: started.searchRunId }, at());
          }
          return started;
        },
        cancel: (id) => search.cancel(id),
        get: (id) => search.get(id),
        settled: (id) => search.settled(id),
      },
      proposals: {
        add(proposal) {
          const runId = runIdOf(run);
          const id = chat.proposalsFor({ profileId, conversationId, runId }).add(proposal);
          refs.proposalIds.push(id);
          progress.tool({ proposalId: id }, at());
          return id;
        },
      },
      onError: (error, context) =>
        log({
          level: 'error',
          event: 'tool_error',
          conversationId,
          context,
          error: errorName(error),
        }),
    };
  }

  /** The run's record says that its reply was left out, and why, beside what the harness wrote. */
  function noteLeftOut(run: Active, rule: ReplyFault): void {
    const { conversationId } = run;
    const runId = runIdOf(run);
    log({ level: 'warn', event: 'reply_left_out', conversationId, runId, rule });
    if (runId === null) return;
    const row = schema.run;
    let noted = 0;
    try {
      noted = briefly(db, () =>
        db.orm
          .update(row)
          .set({
            detail: sql`json_set(coalesce(${row.detail}, '{}'), '$.reply_left_out', ${rule})`,
          })
          .where(and(eq(row.id, runId), ne(row.status, 'running')))
          .run(),
      ).changes;
    } catch {
      // Best effort: the log record above says it.
    }
    if (noted === 0) log({ level: 'warn', event: 'run_not_noted', conversationId, runId });
  }

  /** Runs the loop; the text to store. */
  async function answered(run: Active): Promise<string> {
    const { profileId, conversationId, progress, cancel } = run;
    const ended = (ending: Ending) =>
      sentenceFor(ending === 'cancelled' ? run.cancelled : ending, run.refs);
    const endpoint = deps.endpointFor();
    if (endpoint === null) return ended('no_endpoint');
    if (endpoint === 'key_unreadable') return ended(endpoint);
    const { capabilities, key } = endpoint.endpoint;
    if (capabilities.supportsTools === 'no') return ended('no_tools');
    const messages = chat.messages(profileId, conversationId);
    const userMessages = chat.userMessagesOf(profileId, conversationId);
    if (messages === null || userMessages === null) return ended('cancelled');

    const recorder = recordRun({
      store: deps.runStore,
      profileId,
      secrets: [key],
      onStoreError: ({ operation, error }) =>
        log({
          level: 'warn',
          event: 'run_store_error',
          conversationId,
          operation,
          error: errorName(error),
        }),
    });
    run.recorder = recorder;
    const market = deps.market();
    // Searches and proposals are made only by tools that run alone, so the last tool started is it.
    let current = 0;
    const tools = createChatTools({
      services: servicesOf(run, () => current),
      scope: {
        profileId,
        market,
        userMessages,
        now: deps.now,
        signal: cancel.signal,
        counts: newRunCounts(),
      },
      strict: capabilities.supportsStrictMode === 'yes',
    }).map(
      (tool): Tool => ({
        ...tool,
        async execute(args, context) {
          const at = progress.tool({ name: tool.definition.name });
          current = at;
          const out = await tool.execute(args, context);
          const refused = typeof out !== 'string' && out.isError;
          progress.tool({ state: refused ? 'refused' : 'done' }, at);
          return out;
        },
      }),
    );
    const prompt = renderPrompt(CHAT_PROMPT, {
      market: market === null ? 'not set yet' : JSON.stringify(market),
    });
    const [head] = prompt.messages;
    if (head === undefined) throw new Error('the chat prompt has no user message');
    let calls = 0;
    let asked = false;
    const onEvent = (event: RunEvent) => {
      recorder.onEvent(event);
      if (event.type === 'step_started') asked = true;
      // The run's money does not cover its first call with the tools. What the harness would do is
      // answer without them, from nothing: stopped instead, before that call, with a sentence.
      const { type } = event;
      if (type !== 'forced_finish' || asked || cancel.signal.aborted) return;
      if (event.reason.kind !== 'budget' || event.reason.budget !== 'spend') return;
      run.cancelled = 'too_dear';
      cancel.abort();
    };
    const { outcome, toolCalls } = await runAgent<null>({
      type: 'chat',
      budget: CHAT_BUDGET,
      perCallMs: CHAT_PER_CALL_MS,
      signal: cancel.signal,
      ...(deps.clock ? { clock: deps.clock } : {}),
      onEvent,
      endpoint,
      promptVersion: prompt.promptVersion,
      system: prompt.system,
      messages: transcriptOf(messages, head),
      tools,
      ...CHAT_CALL,
      cachePrefix: true,
      beforeToolCall: () => {
        calls += 1;
        if (calls <= MAX_TOOL_CALLS) return null;
        const saw = 'a further tool call in a run that has made all it may; it was not run';
        return refusal('tool_call_limit', saw, 'Answer from the results you have.');
      },
      finisher: () => null,
    });
    if (outcome.kind === 'refusal') return ended('refused');
    if (outcome.kind === 'finisher') return ended(endingOf(outcome.reason));
    // Checked as it is stored: storing takes characters out, which may be what hid a number.
    const reply = storable(textOf(outcome.reply.content));
    const earlier = messages.flatMap((m) => (m.author === 'assistant' ? [m.text] : []));
    const fault = replyFault(reply, knownIds(toolCalls, earlier));
    if (fault === null) return reply;
    noteLeftOut(run, fault);
    return ended(leftOutEnding(fault));
  }

  /** Stores the reply: its message's id, or null when there is nowhere to keep it. */
  async function keep(run: Active, answer: string): Promise<number | null> {
    const { profileId, conversationId } = run;
    let reply: Parameters<ChatStore['appendAssistant']>[2] = {
      text: answer,
      runId: runIdOf(run),
      refs: run.refs,
    };
    let plain = false;
    for (let tries = 0; ; tries++) {
      try {
        const kept = chat.appendAssistant(profileId, conversationId, reply);
        if (typeof kept !== 'string') return kept.id;
        // Deleted while the run went on.
        log({ level: 'warn', event: 'reply_not_kept', conversationId, code: kept });
        return null;
      } catch (error) {
        const busy = error instanceof RunStoreBusyError;
        if (busy && tries < SAVE_RETRIES) {
          await pause(SAVE_PAUSE_MS);
          continue;
        }
        log({ level: 'error', event: 'reply_not_stored', conversationId, error: errorName(error) });
        if (busy || plain) return null;
        // Whatever was wrong with it, the person is still told that there is no answer.
        plain = true;
        const refs: MessageRefs = { searchRunIds: [], proposalIds: [] };
        reply = { text: sentenceFor('crashed', refs), runId: null, refs };
      }
    }
  }

  async function go(run: Active): Promise<void> {
    let answer: string;
    try {
      answer = await answered(run);
    } catch (error) {
      const { conversationId } = run;
      log({ level: 'error', event: 'run_crashed', conversationId, error: errorName(error) });
      answer = sentenceFor('crashed', run.refs);
    }
    const messageId = await keep(run, answer);
    active.delete(run.profileId);
    run.progress.end(messageId);
  }

  return {
    /**
     * Stores the person's message, then starts the run that answers it. `answering`: a run of the
     * profile's is in progress, and nothing was stored. Throws RunStoreBusyError, with nothing
     * stored, when the database is locked.
     */
    post(profileId: number, conversationId: number, text: string): PostResult {
      if (stopping) return { ok: false, code: 'stopping' };
      if (active.has(profileId)) return { ok: false, code: 'answering' };
      const message = chat.appendUser(profileId, conversationId, text);
      if (typeof message === 'string') return { ok: false, code: message };
      if (message.author !== 'user')
        throw new Error('the person’s message was stored as another’s');
      const run: Active = {
        profileId,
        conversationId,
        answers: message.id,
        progress: new RunProgress(message.id),
        cancel: new AbortController(),
        cancelled: 'cancelled',
        refs: { searchRunIds: [], proposalIds: [] },
        recorder: null,
        done: Promise.resolve(),
      };
      active.set(profileId, run);
      run.done = go(run);
      return { ok: true, message };
    },

    /** The run in progress in the profile's conversation. */
    inProgress(profileId: number, conversationId: number): ActiveRun | null {
      const run = active.get(profileId);
      return run?.conversationId === conversationId ? run : null;
    },

    /**
     * Asks the run that answers this message to stop; false when it is not in progress there, so a
     * cancel that comes late stops no later answer. Asking twice is asking once.
     */
    cancel(profileId: number, conversationId: number, answers: number): boolean {
      const run = active.get(profileId);
      if (run?.conversationId !== conversationId || run.answers !== answers) return false;
      run.cancel.abort();
      return true;
    },

    /** Resolves once the profile has no run in progress (tests). */
    settled: (profileId: number): Promise<void> => active.get(profileId)?.done ?? Promise.resolve(),

    /** Shutdown: cancels the runs, and waits a little for their replies to be stored. */
    async stop(): Promise<void> {
      stopping = true;
      const runs = [...active.values()];
      for (const run of runs) {
        if (!run.cancel.signal.aborted) run.cancelled = 'server_stopped';
        run.cancel.abort();
      }
      await Promise.race([Promise.all(runs.map((r) => r.done)), pause(STOP_WAIT_MS)]);
      for (const run of active.values()) run.progress.stop();
    },
  };
}
