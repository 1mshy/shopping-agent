// The chat run (S§5.7 "Chat run"): one message of the person's, answered through the harness's loop
// with the seven tools (tools/index.ts), recorded as the search's model steps are.
//
// - The person's message is stored before anything else happens (S§2.9), and every run ends by
//   storing one assistant message: the model's reply once it passes the check (reply.ts), else a
//   fixed sentence (sentences.ts). A reply that does not pass is written once more, told by which
//   rules (repair.ts). The caller is answered at once and waits for none of it.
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
  type ToolCallRecord,
} from '@agentic-dasher/agent';
import { type Database, schema } from '@agentic-dasher/db';
import { textOf } from '@agentic-dasher/llm';
import type { BudgetKind, ChatEnding, RunBudget } from '@agentic-dasher/shared';
import { and, eq, ne, sql } from 'drizzle-orm';
import type { RunDetail } from '../runs/store.ts';
import { briefly } from '../runs/tx.ts';
import { nodeTimers, type Timers } from '../scheduler/time.ts';
import { errorName } from '../search/log.ts';
import { carriedBy, resultsOf, watchesNote } from './carried.ts';
import type { Carried, CarriedCut } from './carried-fit.ts';
import { affordableTranscript, type ChatCall, outputLimit } from './first-call.ts';
import { withoutRefused } from './left-out.ts';
import { withCountRead } from './own-count.ts';
import { NO_PINS, pinsOf, type ReplyPins, type ShownResult, shownTo } from './pins.ts';
import { RunProgress } from './progress.ts';
import { rewritten, type SentBack, sendBackWords } from './repair.ts';
import { knownIds, partsOf, type ReplyFault, replyFault, replyFaults, storable } from './reply.ts';
import { type ChatScope, type ChatServices, newRunCounts } from './scope.ts';
import { withoutTotal } from './search-total.ts';
import { endingOf, leftOutEnding, sentenceFor } from './sentences.ts';
import {
  askedOf,
  countsOf,
  lastWriting,
  pickedByChat,
  searchHandles,
  startedIn,
  unnamedOf,
} from './slots.ts';
import type { ChatStore, StoredMessage } from './store.ts';
import { storedReads } from './stored.ts';
import { createChatTools } from './tools/index.ts';
import { newestOf } from './transcript.ts';
import { untoldBy } from './untold.ts';
import { showsNothing } from './visible.ts';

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
/**
 * Thinking counts as output on the Messages wire: at 2,048 two of ten summaries of a long conversation
 * were cut, 1,557 and 1,699 of their tokens thinking.
 */
export const CHAT_CALL = { effort: 'low', maxOutputTokens: 4_096 } as const;
/**
 * The limit of a run whose first call half of the money does not cover at that one, or whose endpoint is
 * known to write less (`outputLimit`): two calls' output is held at once, at USD 5 a million tokens four
 * fifths of the 0.05.
 */
export const CHAT_LEAST_OUTPUT_TOKENS = 2_048;
/** While the database is locked, storing the reply is tried again this often... */
export const SAVE_PAUSE_MS = 1_000;
/** ...this many times; the message then stands unanswered. */
export const SAVE_RETRIES = 30;
/** How long a shutdown waits for the runs it cancelled to store their replies. */
export const STOP_WAIT_MS = 2_000;

export interface ChatLogRecord {
  readonly level: 'info' | 'warn' | 'error';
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

/**
 * Why code ends a run that hits a budget before the model has replied once. What the harness would do
 * is ask without the tools, and be answered from nothing. For money: the call with the tools was not
 * made, or it was and failed. `deadline` and `budget`: another budget was over by then.
 */
type CodeStop = 'too_dear' | 'model_failed' | 'deadline' | 'budget';
/**
 * How such a run is recorded: the status of a run that hit a budget (packages/shared vocab.ts), or of
 * one whose model failed, and `stopped` in its detail, which tells it from the others.
 */
const CODE_STOPS = {
  too_dear: { status: 'completed', stopped: 'too_dear_to_ask' },
  model_failed: { status: 'failed', stopped: 'first_call_failed' },
  deadline: { status: 'completed', stopped: 'no_reply_in_budget' },
  budget: { status: 'completed', stopped: 'no_reply_in_budget' },
} as const satisfies Record<CodeStop, object>;

interface Active {
  readonly profileId: number;
  readonly conversationId: number;
  /** The person's message it answers. */
  readonly answers: number;
  readonly progress: RunProgress;
  readonly cancel: AbortController;
  /** What the signal's firing says when the person did not ask for it: a shutdown, or code (below). */
  stoppedAs: 'cancelled' | 'server_stopped' | CodeStop;
  /** The person asked it to stop while its message was not stored: `keep` then stores that. */
  stoppedByPerson: boolean;
  /** What the model's reply is pinned to, once it passed the check; null until then. */
  pins: ReplyPins | null;
  readonly refs: { readonly searchRunIds: number[]; readonly proposalIds: number[] };
  /** Its record; null when the model was never to be asked. */
  recorder: RunRecorder | null;
  done: Promise<void>;
}
export type ActiveRun = Pick<Active, 'conversationId' | 'answers' | 'progress'>;

export type PostResult =
  | { readonly ok: true; readonly message: Extract<StoredMessage, { author: 'user' }> }
  /** `conversationId`: the profile's conversation in which the answer in progress is. */
  | { readonly ok: false; readonly code: 'answering'; readonly conversationId: number }
  | { readonly ok: false; readonly code: 'stopping' | 'not_found' | 'invalid_text' };

/** What a run came to: the model's checked reply, or the ending the app's sentence is for. */
type Answer = { readonly reply: string } | { readonly ending: ChatEnding };

export type ChatRuns = ReturnType<typeof createChatRuns>;

function stopOf(budget: BudgetKind, sent: boolean): CodeStop {
  if (budget === 'spend') return sent ? 'model_failed' : 'too_dear';
  return budget === 'deadline' ? 'deadline' : 'budget';
}

export function createChatRuns(deps: ChatRunsDeps) {
  const { db, chat, search } = deps;
  const timers = deps.timers ?? nodeTimers;
  const log =
    deps.log ??
    ((record: ChatLogRecord) => {
      const say = record.level === 'info' ? console.info : console.warn;
      say(`chat: ${JSON.stringify(record)}`);
    });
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

  /** Adds a word to the ended run's record, beside what the harness wrote. */
  function note(
    run: Active,
    what: keyof RunDetail & ('reply_left_out' | 'reply_changed' | 'stopped'),
    why: string,
  ): void {
    const { conversationId } = run;
    const runId = runIdOf(run);
    if (runId === null) return;
    const row = schema.run;
    let noted = 0;
    try {
      noted = briefly(db, () =>
        db.orm
          .update(row)
          .set({
            detail: sql`json_set(coalesce(${row.detail}, '{}'), ${`$.${what}`}, ${why})`,
          })
          .where(and(eq(row.id, runId), ne(row.status, 'running')))
          .run(),
      ).changes;
    } catch {
      // Best effort: the log record below says that it is missing.
    }
    if (noted === 0) log({ level: 'warn', event: 'run_not_noted', conversationId, runId });
  }

  /** The run's record says that its reply was left out, and why. */
  function noteLeftOut(run: Active, rule: ReplyFault | 'nothing_visible'): void {
    const { conversationId } = run;
    log({ level: 'warn', event: 'reply_left_out', conversationId, runId: runIdOf(run), rule });
    note(run, 'reply_left_out', rule);
  }

  /**
   * Logs which earlier calls the model is given less of, or nothing: by run and step, each once, no
   * word of them. Less of them is the ordinary way of a long conversation; none of them is a warning.
   */
  function noteCut(
    conversationId: number,
    { shortened, stubs, dropped }: CarriedCut,
    carried: Carried,
    kept: readonly { readonly callId: string }[],
  ): void {
    const here = new Set(kept.map((m) => m.callId));
    const all = [...carried.values()].flat();
    const unpaid = all.flatMap((m) =>
      m.role === 'tool_result' && !here.has(m.callId) ? [m.callId.replace('kept_', '')] : [],
    );
    const paid = (ids: readonly string[]) => ids.filter((id) => !unpaid.includes(id));
    const lost = { shortened: paid(shortened), stubs: paid(stubs), dropped, unpaid };
    if (Object.values(lost).every((ids) => ids.length === 0)) return;
    const level = dropped.length + unpaid.length > 0 ? 'warn' : 'info';
    log({ level, event: 'carried_cut', conversationId, sent: kept.length, ...lost });
  }

  /** Runs the loop. */
  async function answered(run: Active): Promise<Answer> {
    const { profileId, conversationId, progress, cancel } = run;
    const ended = (ending: ChatEnding): Answer => ({
      ending: ending === 'cancelled' ? run.stoppedAs : ending,
    });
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
    const shown: ShownResult[] = [];
    const services = servicesOf(run, () => current);
    const tools = createChatTools({
      services,
      scope: {
        profileId,
        market,
        userMessages,
        now: deps.now,
        signal: cancel.signal,
        counts: newRunCounts(),
        shown,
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
    const most: ChatCall = {
      type: 'chat',
      budget: CHAT_BUDGET,
      perCallMs: CHAT_PER_CALL_MS,
      ...(deps.clock ? { clock: deps.clock } : {}),
      endpoint,
      promptVersion: prompt.promptVersion,
      system: prompt.system,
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
    };
    // What the answers the model is given were written from, short.
    const earlier = messages.flatMap((m) => (m.author === 'assistant' ? [m.text] : []));
    const untold = untoldBy(services, profileId);
    const before = startedIn(messages);
    const { calls: carried, cut } = carriedBy(
      db,
      newestOf(messages),
      (searchId) => searchHandles(search.get(searchId), userMessages, before.get(searchId)),
      untold,
    );
    const changed = watchesNote(db, messages, () => services.watches.list(profileId));
    const told = [messages, head, carried, changed, untold] as const;
    const maxOutputTokens = await outputLimit(most, CHAT_LEAST_OUTPUT_TOKENS, ...told);
    const call: ChatCall = { ...most, maxOutputTokens };
    const given = await affordableTranscript(call, ...told);
    const kept = resultsOf(given);
    noteCut(conversationId, cut, carried, kept);
    /** Whether the search is one this conversation started, which `get_listing` need not name. */
    const isOurs = (id: number) => before.has(id) || run.refs.searchRunIds.includes(id);
    const started = () => new Set([...before.keys(), ...run.refs.searchRunIds]);
    /** The queries of those that can be named, kept as they are judged. */
    const queries = new Map<number, string>();
    const knownBy = (results: readonly ToolCallRecord[]) =>
      knownIds([...kept, ...results], earlier, {
        asked: (id) => {
          const query = isOurs(id) ? askedOf(search.get(id), userMessages) : null;
          if (query !== null) queries.set(id, query);
          return query !== null;
        },
        counted: (id) => isOurs(id) && countsOf(search.get(id)) !== null,
      });
    let sent = false;
    let heard = false;
    let stop = null as CodeStop | null;
    let repair = null as SentBack | null;
    const onEvent = (event: RunEvent) => {
      // The harness knows of the signal only, so its end would say `cancelled`: nobody did.
      recorder.onEvent(
        event.type === 'run_ended' && stop !== null
          ? { ...event, status: CODE_STOPS[stop].status }
          : event,
      );
      if (event.type === 'step_started') sent = true;
      if (event.type === 'model_call' && event.reply !== null) heard = true;
      // No call without the tools before the model has replied once (`CodeStop`): only a budget can
      // force a finish by then.
      if (event.type !== 'forced_finish' || heard || cancel.signal.aborted) return;
      if (event.reason.kind !== 'budget') return;
      stop = stopOf(event.reason.budget, sent);
      run.stoppedAs = stop;
      cancel.abort();
    };
    const { outcome, toolCalls } = await runAgent<null>({
      ...call,
      messages: given,
      sendBack(written, results) {
        // As the check reads it: a true count of the searches is no number. Told so, the repair says
        // nothing of one that may stand.
        const text = withCountRead(storable(textOf(written.content)), started());
        const known = knownBy(results);
        if (replyFault(text, known) === null) return null;
        const asked = [...queries].map(([id, query]) => {
          const typedBefore = before.get(id) ?? userMessages.length;
          return { id, query, chosen: pickedByChat(query, userMessages, typedBefore) };
        });
        const unnamed = unnamedOf(known, isOurs);
        const broken = { ...replyFaults(text, known), text, known, asked, unnamed };
        const words = sendBackWords(broken);
        repair = { words, asked };
        return words;
      },
      signal: cancel.signal,
      onEvent,
    });
    if (stop !== null) note(run, 'stopped', CODE_STOPS[stop].stopped);
    if (outcome.kind === 'refusal') return ended('refused');
    if (outcome.kind === 'finisher') return ended(endingOf(outcome.reason));
    // No other writing follows, so a search that may not be named gets fixed words here.
    const known = knownBy(toolCalls);
    const ours = started();
    const read = (text: string) => withCountRead(text, ours);
    const judge = (text: string) => lastWriting(text, known, isOurs, read);
    const faultsOf = (text: string) => replyFaults(text, known).faults;
    const { reply, fault, searchTotal, refusedSentence } = rewritten(
      textOf(outcome.reply.content),
      repair,
      withoutRefused(withoutTotal(judge), { judge, read, started: ours, faultsOf }),
    );
    if (showsNothing(reply)) {
      noteLeftOut(run, 'nothing_visible');
      return ended('no_answer');
    }
    if (fault === null) {
      const pins = messages.map((m) => (m.author === 'assistant' ? m.pins : null));
      const seen = shownTo(shown, toolCalls);
      run.pins = pinsOf(partsOf(reply), seen, pins, services, profileId);
      if (refusedSentence) note(run, 'reply_changed', 'refused_sentence');
      else if (searchTotal) note(run, 'reply_changed', 'search_total');
      return { reply };
    }
    noteLeftOut(run, fault);
    return ended(leftOutEnding(fault));
  }

  /**
   * Stores the message the run ends in and ends the run, in one tick. This is the one place that
   * decides between the answer and a cancel: whichever came first. One taken before the write, also
   * while the write waits for the database, has its own sentence stored in the answer's place; after
   * it there is no run left to stop (`cancel`). The ending stored is the one decided here, and the
   * text is made from it, so the two cannot differ.
   */
  async function keep(run: Active, answer: Answer): Promise<void> {
    const { profileId, conversationId, refs } = run;
    /** `lost`: what became of a finished reply that is not in the message, for the run's record. */
    const end = (messageId: number | null, lost: 'cancelled' | 'deleted' | 'not_stored' | null) => {
      active.delete(profileId);
      run.progress.end(messageId);
      if (lost !== null && run.pins !== null) note(run, 'reply_left_out', lost);
    };
    let plain = false;
    for (let tries = 0; ; tries++) {
      // Whatever was wrong with the first, the person is still told that there is no answer.
      const made = plain
        ? { runId: null, refs: { searchRunIds: [], proposalIds: [] } }
        : { runId: runIdOf(run), refs };
      const last: Answer = run.stoppedByPerson
        ? { ending: 'cancelled' }
        : plain
          ? { ending: 'crashed' }
          : answer;
      const said =
        'reply' in last
          ? { text: last.reply, ending: null, pins: run.pins ?? NO_PINS }
          : // A fixed sentence names nothing.
            { text: sentenceFor(last.ending, made.refs), ending: last.ending, pins: NO_PINS };
      let kept: ReturnType<ChatStore['appendAssistant']>;
      try {
        kept = chat.appendAssistant(profileId, conversationId, { ...made, ...said });
      } catch (error) {
        const busy = error instanceof RunStoreBusyError;
        if (busy && tries < SAVE_RETRIES) {
          await pause(SAVE_PAUSE_MS);
          continue;
        }
        log({ level: 'error', event: 'reply_not_stored', conversationId, error: errorName(error) });
        if (busy || plain) return end(null, 'not_stored');
        plain = true;
        continue;
      }
      if (typeof kept === 'string') {
        // Deleted while the run went on.
        log({ level: 'warn', event: 'reply_not_kept', conversationId, code: kept });
        return end(null, kept === 'not_found' ? 'deleted' : 'not_stored');
      }
      return end(kept.id, run.stoppedByPerson ? 'cancelled' : plain ? 'not_stored' : null);
    }
  }

  async function go(run: Active): Promise<void> {
    let answer: Answer;
    try {
      answer = await answered(run);
    } catch (error) {
      const { conversationId } = run;
      log({ level: 'error', event: 'run_crashed', conversationId, error: errorName(error) });
      answer = { ending: 'crashed' };
    }
    await keep(run, answer);
  }

  return {
    /**
     * Stores the person's message, then starts the run that answers it. `answering`: a run of the
     * profile's is in progress, and nothing was stored. Throws RunStoreBusyError, with nothing
     * stored, when the database is locked.
     */
    post(profileId: number, conversationId: number, text: string): PostResult {
      if (stopping) return { ok: false, code: 'stopping' };
      const current = active.get(profileId);
      if (current !== undefined) {
        return { ok: false, code: 'answering', conversationId: current.conversationId };
      }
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
        stoppedAs: 'cancelled',
        stoppedByPerson: false,
        pins: null,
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
     * Stops the run that answers this message: true says that the message stored for it will be the
     * cancelled one (`keep`), whatever the model still answers. False when it is not in progress
     * there, its message stored included, so a cancel that comes late stops no later answer. Asking
     * twice is asking once.
     */
    cancel(profileId: number, conversationId: number, answers: number): boolean {
      const run = active.get(profileId);
      if (run?.conversationId !== conversationId || run.answers !== answers) return false;
      run.stoppedByPerson = true;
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
        if (!run.cancel.signal.aborted) run.stoppedAs = 'server_stopped';
        run.cancel.abort();
      }
      await Promise.race([Promise.all(runs.map((r) => r.done)), pause(STOP_WAIT_MS)]);
      for (const run of active.values()) run.progress.stop();
    },
  };
}
