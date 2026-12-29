// The live drills' units of work, each on an install of its own (world.ts) whose shops and search
// engine are scripted and whose model endpoint is the one given: the real provider when the
// orchestrator runs them, a scripted server in the tests. A unit does one thing and records it; what
// the records show is judged in adapter-checks.ts and cancel-checks.ts.
import { setTimeout as sleep } from 'node:timers/promises';
import { createConversationRoutes } from '../../../apps/server/src/chat/conversation-routes.ts';
import { createChatRuns } from '../../../apps/server/src/chat/run.ts';
import { createChatStore } from '../../../apps/server/src/chat/store.ts';
import { createSqliteRunStore } from '../../../apps/server/src/runs/index.ts';
import { createSearchRoutes } from '../../../apps/server/src/search/routes.ts';
import {
  recordRun,
  renderPrompt,
  SEARCH_INTERPRET_PROMPT,
  startRun,
  systemClock,
} from '../../../packages/agent/src/index.ts';
import { DEFAULT_PROFILE_ID, schema } from '../../../packages/db/src/index.ts';
import { askStructured, EndpointKey } from '../../../packages/llm/src/index.ts';
import {
  type ConversationResponse,
  type EndpointPrices,
  PlannerOutput,
} from '../../../packages/shared/src/index.ts';
import { createClock, steadyTime } from './clock.ts';
import { CARD, type Ledger } from './ledger.ts';
import { ASKED } from './model-server.ts';
import { EXACT_URL, UNDECIDED_URL } from './outage.ts';
import { createShops, startEngine } from './shops.ts';
import {
  addressOf,
  clockUs,
  createTap,
  type Fetch,
  type Moment,
  type Tap,
  type WireCall,
} from './tap.ts';
import { type DrillRole, openWorld, type SearchShot, type World } from './world.ts';
import { type ReadRun, readStoredRun, type Written, writtenOf } from './written.ts';

const ROLES: readonly DrillRole[] = ['planner', 'judge', 'chat'];

/** A price record as the endpoint service stores one, from the drill's card. */
export const CARD_PRICES: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: CARD.input * 1_000_000,
    outputNanosPerMTok: CARD.output * 1_000_000,
    cacheReadNanosPerMTok: CARD.cacheRead * 1_000_000,
    cacheWriteNanosPerMTok: CARD.cacheWrite * 1_000_000,
  },
  longPrompt: null,
};

/** One attempt of a model step as the run's record holds it. */
export interface AttemptShot {
  /** The stop outcome of its reply, or the kind of its failure. */
  readonly ended: string;
  readonly replied: boolean;
  readonly responseId: string | null;
  readonly costNanos: number | null;
  readonly costSource: string;
  readonly currency: string | null;
  readonly reasoningTokens: number | null;
}
export interface StepShot {
  readonly role: string | null;
  readonly runType: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly finishReasons: readonly string[];
  /** The step's own columns. */
  readonly costNanos: number | null;
  readonly reasoningTokens: number | null;
  readonly attempts: readonly AttemptShot[];
}

interface Base {
  readonly key: string;
  readonly at: string;
  /** The endpoint asked, host and path (tap.ts `addressOf`). */
  readonly address: string;
  readonly calls: readonly WireCall[];
  readonly steps: readonly StepShot[];
  /** Failures in a row each endpoint's breaker holds at the end. */
  readonly breakerFailures: Readonly<Record<string, number>>;
}
export interface SearchUnit extends Base {
  readonly kind: 'search';
  readonly search: SearchShot;
}
export interface TruncationUnit extends Base {
  readonly kind: 'truncation';
  readonly maxOutputTokens: number;
  /** The ladder's typed outcome: `truncated:max_output_tokens`. */
  readonly outcome: string;
}
export interface ChatUnit extends Base {
  readonly kind: 'chat';
  readonly messages: readonly {
    readonly asked: string;
    readonly reply: string | null;
    /** The calls of `calls` sent while it was answered. */
    readonly firstCall: number;
    readonly callsEnd: number;
    /** What the model wrote (written.ts); absent in a record made before it was kept. */
    readonly written?: Written;
  }[];
}
/** Where a cancel is meant to land; what it did hit is read from the records. */
export interface CancelPlan {
  readonly step: 'interpret' | 'judge' | 'chat';
  readonly when: 'before_headers' | 'mid_stream';
}
export interface CancelUnit extends Base {
  readonly kind: 'cancel';
  readonly plan: CancelPlan;
  /** Null when the step's request never left, so nothing was cancelled. */
  readonly cancel: {
    /** The time of day, by the clock that the product's steps are timed on (clock.ts). */
    readonly at: string;
    /** The same moment by the clock the requests' ends are kept on; absent in an older record. */
    readonly clockUs?: number;
    /** Requests that had left; every later one is a request after the cancel. */
    readonly callsBefore: number;
    readonly headersHadCome: boolean;
    /** How far the step's latest request was as the cancel was sent. */
    readonly stepReply: WireCall['ended'];
    readonly answered: unknown;
    /** From the cancel to the run's end. */
    readonly endedAfterMs: number;
  } | null;
  /** Steps in the record and requests sent, counted again a while after the end. */
  readonly settledMs: number;
  readonly runStatus: string | null;
  readonly search: SearchShot | null;
  readonly shopsRead: readonly string[];
  readonly reply: string | null;
  /**
   * What is stored of the model's words in a chat trial; null in a search's, and where its last call
   * had no reply. No check reads it.
   */
  readonly written?: Written | null;
}
export type UnitRecord = SearchUnit | TruncationUnit | ChatUnit | CancelUnit;

export interface SetupRecord {
  readonly kind: 'setup';
  readonly key: string;
  readonly at: string;
  readonly address: string;
  readonly model: string;
  readonly prices: readonly { readonly role: string; readonly prices: EndpointPrices | null }[];
  readonly calls: readonly WireCall[];
}

export interface SessionOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly keyText: string;
  readonly ledger: Ledger;
  readonly fetch?: Fetch;
  /** Null: the service's probe reads the public price lists. The tests give the prices by hand. */
  readonly prices: EndpointPrices | null;
  /** How long after a cancelled run's end its record is read again. */
  readonly settleMs?: number;
  /** For the tests: the trials whose cancel the product answers with ok and does nothing about. */
  readonly deafTo?: (trial: string) => boolean;
  /** For the tests: the trials whose model adapter is never told of the cancel. */
  readonly untold?: (trial: string) => boolean;
  /** For the tests: a cancelled model call answers at once, and its request is cut this much later. */
  readonly cutLateMs?: number;
  /** For the tests, with `cutLateMs`: a second request of the call leaves, and is cut in time. */
  readonly twice?: boolean;
  /** For the tests: a search's deadline, in place of its 40 s. */
  readonly searchDeadlineMs?: number;
  /** For the tests: how a chat's stored run is read (written.ts). */
  readonly readRun?: ReadRun;
}

export type Session = Awaited<ReturnType<typeof openSession>>;

/** Probes and saves the three endpoints once; each unit then starts from a copy of that install. */
export async function openSession(options: SessionOptions) {
  const { ledger } = options;
  const key = new EndpointKey(options.keyText);
  const clean = (text: string) => key.scrub(text);
  const address = clean(addressOf(options.baseUrl));
  const tap = createTap({
    ledger,
    clean,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const engine = await startEngine([
    { url: EXACT_URL, title: ASKED },
    { url: UNDECIDED_URL, title: `Case for ${ASKED}` },
  ]);
  const settleMs = options.settleMs ?? 3_000;
  const readRun = options.readRun ?? readStoredRun;
  const shops = () =>
    createShops({
      [EXACT_URL]: { title: ASKED, brand: 'Acme', mpn: 'ZX100', price: '250.00' },
      [UNDECIDED_URL]: { title: `Case for ${ASKED}`, brand: 'Acme', mpn: 'ZX100', price: '40.00' },
    });
  // The machine's own time, with no offset, and not set back within a trial.
  const open = (from?: World, trial = '') =>
    openWorld({
      clock: createClock(0, steadyTime()),
      shops: shops(),
      searxngUrl: engine.url,
      endpoint: { baseUrl: options.baseUrl, model: options.model, key: options.keyText },
      llm: { fetch: tap.fetch, prefill: options.prices === null },
      broken: {
        untold: options.untold?.(trial) === true,
        ...(options.cutLateMs === undefined ? {} : { cutLateMs: options.cutLateMs }),
        twice: options.twice === true,
        ...(options.searchDeadlineMs === undefined
          ? {}
          : { searchDeadlineMs: options.searchDeadlineMs }),
      },
      ...(from === undefined ? {} : { from }),
    });
  const template = await open();
  try {
    const ids = await template.saveEndpoints(ROLES);
    if (options.prices !== null) {
      for (const id of ids) template.llm.editRecord(id, { prices: options.prices });
    }
  } catch (error) {
    await template.close();
    await engine.close();
    throw error;
  }
  const setup: SetupRecord = {
    kind: 'setup',
    key: 'setup',
    at: new Date().toISOString(),
    address,
    model: options.model,
    prices: ROLES.map((role) => ({ role, prices: template.served(role)?.prices ?? null })),
    calls: [...tap.calls],
  };

  /** Runs one unit on a fresh install; the requests it sent and the steps it recorded with it. */
  async function unit<T extends object>(
    name: string,
    work: (world: World, sent: () => readonly WireCall[]) => Promise<T>,
  ): Promise<T & Base> {
    const world = await open(template, name);
    const from = tap.calls.length;
    const sent = () => tap.calls.slice(from);
    tap.unit = name;
    try {
      const at = new Date().toISOString();
      const made = await work(world, sent);
      return {
        ...made,
        key: name,
        at,
        address,
        // As they are now: one still open can end while a later unit runs.
        calls: structuredClone(sent()),
        steps: stepsOf(world),
        breakerFailures: Object.fromEntries(
          world.db.orm
            .select()
            .from(schema.llmEndpoint)
            .all()
            .map((e) => [e.role, e.consecutiveFailures ?? 0]),
        ),
      };
    } finally {
      tap.hear = null;
      await world.close();
    }
  }

  return {
    tap: tap as Tap,
    setup,
    clean,

    search: (name: string): Promise<SearchUnit> =>
      unit(name, async (world) => ({
        kind: 'search',
        search: await world.search(ASKED, name),
      })),

    /** The interpret step's own prompt and schema, with too few output tokens to answer in. */
    truncation: (name: string, maxOutputTokens: number): Promise<TruncationUnit> =>
      unit(name, async (world) => {
        const endpoint = world.served('planner');
        if (endpoint === null) throw new Error('no planner endpoint');
        const store = createSqliteRunStore({ db: world.db, now: world.now });
        try {
          const recorder = recordRun({
            store,
            profileId: DEFAULT_PROFILE_ID,
            secrets: [endpoint.endpoint.key],
            onStoreError: ({ error }) => {
              throw error;
            },
          });
          const run = startRun({
            type: 'fast_search',
            budget: {
              maxTurns: 6,
              deadlineMs: 40_000,
              maxInputTokens: 30_000,
              maxSpend: { amountNanos: 30_000_000, currency: 'USD' },
            },
            perCallMs: 20_000,
            onEvent: (event) => recorder.onEvent(event),
          });
          const prompt = SEARCH_INTERPRET_PROMPT;
          const { system, messages } = renderPrompt(prompt, {
            text: ASKED,
            country: world.market().country,
            language: world.market().language,
          });
          const answer = await askStructured({
            name: 'search_intent',
            wire: endpoint.adapter.wire,
            capabilities: endpoint.endpoint.capabilities,
            system,
            messages,
            schema: PlannerOutput,
            call: async (request) => {
              const result = await run.call({
                endpoint,
                promptVersion: prompt.version,
                ...request,
                effort: 'low',
                maxOutputTokens,
              });
              return result.kind === 'reply'
                ? { ok: true, reply: result.reply }
                : { ok: false, reason: result.kind };
            },
          });
          run.end('completed');
          const outcome = answer.ok
            ? 'answered'
            : answer.miss.kind === 'truncated'
              ? `truncated:${answer.miss.limit}`
              : answer.miss.kind;
          return { kind: 'truncation', maxOutputTokens, outcome };
        } finally {
          store.close();
        }
      }),

    /** One conversation, its messages one after the other. */
    chat: (name: string, asked: readonly string[]): Promise<ChatUnit> =>
      unit(name, async (world, sent) => {
        const talk = await openTalk(world);
        try {
          const messages: ChatUnit['messages'][number][] = [];
          for (const text of asked) {
            const firstCall = sent().length;
            await talk.post(text);
            await talk.settled();
            messages.push({
              asked: text,
              reply: await talk.lastReply(),
              firstCall,
              callsEnd: sent().length,
              written: talk.written(readRun),
            });
          }
          return { kind: 'chat', messages };
        } finally {
          await talk.close();
        }
      }),

    cancel: (name: string, plan: CancelPlan, beforeHeadersMs = 100): Promise<CancelUnit> =>
      unit(name, async (world, sent) => {
        const deaf = options.deafTo?.(name) === true;
        const talk = plan.step === 'chat' ? await openTalk(world, deaf) : null;
        const { db, now, runtime } = world;
        const ignoring = { cancel: () => ({ ok: true, status: 'running' }) as const };
        const routes = deaf
          ? createSearchRoutes({ db, search: { ...runtime.search, ...ignoring }, now })
          : world.routes;
        let searchRunId = 0;
        let since = 0;
        const stop = async (call: WireCall) => {
          since = performance.now();
          const before = {
            at: new Date(now()).toISOString(),
            clockUs: clockUs(),
            callsBefore: sent().length,
            headersHadCome: call.headersAt !== null,
            stepReply: sent().findLast((c) => c.asks === plan.step)?.ended ?? call.ended,
          };
          const response =
            talk === null
              ? await routes.request(`/search/${searchRunId}/cancel`, { method: 'POST' })
              : await talk.cancel();
          return { ...before, answered: (await response.json()) as unknown };
        };
        const asked: ReturnType<typeof stop>[] = [];
        // On the step's first request leaving, or on the first bytes of its reply: the trial does
        // not depend on how fast the model is.
        const on: Moment = plan.when === 'before_headers' ? 'left' : 'first_bytes';
        tap.hear = (moment, call) => {
          if (moment !== on || call.asks !== plan.step || asked.length > 0) return;
          const wait = plan.when === 'before_headers' ? sleep(beforeHeadersMs) : null;
          asked.push(wait === null ? stop(call) : wait.then(() => stop(call)));
        };
        try {
          let search: SearchShot | null = null;
          if (talk === null) {
            search = await world.search(ASKED, name, (id) => {
              searchRunId = id;
            });
          } else {
            await talk.post('What am I watching at the moment?');
            await talk.settled();
          }
          const ended = performance.now();
          const landed = (await asked[0]) ?? null;
          await sleep(settleMs);
          const runs = world.db.orm.select().from(schema.run).all();
          const written = talk?.written(readRun) ?? null;
          return {
            kind: 'cancel',
            plan,
            cancel: landed === null ? null : { ...landed, endedAfterMs: Math.round(ended - since) },
            settledMs: settleMs,
            runStatus: runs.at(-1)?.status ?? null,
            search,
            shopsRead: search === null ? [] : [...new Set(world.shopsAsked())],
            reply: talk === null ? null : await talk.lastReply(),
            written: written?.noText === 'no_reply' ? null : written,
          };
        } finally {
          await talk?.close();
        }
      }),

    async close(): Promise<void> {
      await template.close();
      await engine.close();
    },
  };
}

/** The chat as index.ts composes it, over its routes. */
async function openTalk(world: World, deaf = false) {
  const { db, now, runtime, watches, market } = world;
  const chat = createChatStore({ db, now });
  const runStore = createSqliteRunStore({ db, now });
  const search = runtime.search;
  const runs = createChatRuns({
    db,
    now,
    chat,
    runStore,
    search,
    watches,
    market,
    clock: { now, sleep: systemClock.sleep },
    endpointFor: () => world.served('chat'),
  });
  const heard = deaf ? { ...runs, cancel: () => true } : runs;
  const routes = createConversationRoutes({ db, chat, runs: heard, search, watches });
  const send = (path: string, body: object) =>
    routes.request(`/chat/conversations${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const opened = await send('', {});
  const { conversationId } = (await opened.json()) as { conversationId: number };
  let answers = 0;
  return {
    async post(text: string): Promise<void> {
      const response = await send(`/${conversationId}/messages`, { text });
      if (response.status !== 201) throw new Error(`the message was answered ${response.status}`);
      answers = ((await response.json()) as { run: { answers: number } }).run.answers;
    },
    settled: () => runs.settled(DEFAULT_PROFILE_ID),
    cancel: () => send(`/${conversationId}/cancel`, { answers }),
    /** The words of the last reply, a reference as its kind: nothing is read of what fills one. */
    async lastReply(): Promise<string | null> {
      const response = await routes.request(`/chat/conversations/${conversationId}`);
      const last = ((await response.json()) as ConversationResponse).messages.at(-1);
      if (last?.author !== 'assistant') return null;
      return last.segments.map((s) => (s.kind === 'text' ? s.text : `<${s.kind}>`)).join('');
    },
    /** What the model wrote for the last message. */
    written: (read: ReadRun): Written =>
      writtenOf(chat.messages(DEFAULT_PROFILE_ID, conversationId)?.at(-1), (id) => read(db, id)),
    async close(): Promise<void> {
      await runs.stop();
      runStore.close();
    },
  };
}

interface StoredAttempt {
  readonly reply: {
    readonly stop: { readonly kind: string };
    readonly responseId: string | null;
    readonly usage: Readonly<Record<string, number | null>>;
  } | null;
  readonly failure: { readonly kind: string } | null;
  readonly cost: {
    readonly source: string;
    readonly amountNanos?: number;
    readonly currency?: string;
  };
}

/** Every model step this install recorded, of the searches and the chat alike, in order. */
function stepsOf(world: World): StepShot[] {
  const runs = new Map(
    world.db.orm
      .select()
      .from(schema.run)
      .all()
      .map((r) => [r.id, r.type]),
  );
  return world.db.orm
    .select()
    .from(schema.runStep)
    .all()
    .filter((s) => s.operationName === 'chat')
    .sort((a, b) => a.id - b.id)
    .map((s) => ({
      role: s.role,
      runType: runs.get(s.runId) ?? '?',
      startedAt: s.startedAt,
      endedAt: s.endedAt,
      finishReasons: s.finishReasons ?? [],
      costNanos: s.costNanos,
      reasoningTokens: s.reasoningOutputTokens,
      attempts: ((s.payload as { attempts?: StoredAttempt[] } | null)?.attempts ?? []).map((a) => ({
        ended: a.reply?.stop.kind ?? a.failure?.kind ?? 'unknown',
        replied: a.reply !== null,
        responseId: a.reply?.responseId ?? null,
        costNanos: a.cost.amountNanos ?? null,
        costSource: a.cost.source,
        currency: a.cost.currency ?? null,
        reasoningTokens: a.reply?.usage['gen_ai.usage.reasoning.output_tokens'] ?? null,
      })),
    }));
}
