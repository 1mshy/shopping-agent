// Shared by the tests of the chat run and its routes: the chat tools' harness (the real search and
// watch services on scripted sources), the real chat store and run store, and a scripted model on
// the same fake clock, so a run's deadlines and a search's pass together. Nothing reaches a network.
import type { EndpointBreaker, RunEndpoint } from '@agentic-dasher/agent';
import { schema } from '@agentic-dasher/db';
import {
  toolCall,
  type WireAdapter,
  type WireEndpoint,
  type WireFailureKind,
  type WireReply,
  type WireRequest,
  type WireResult,
  wireFailure,
} from '@agentic-dasher/llm';
import { fakeReply } from '@agentic-dasher/llm/testing';
import {
  type ConversationResponse,
  type EndpointCapabilities,
  type EndpointPrices,
  type PostMessageResponse,
  UNKNOWN_CAPABILITIES,
} from '@agentic-dasher/shared';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { createConversationRoutes } from '../../src/chat/conversation-routes.ts';
import { pinsOf, type ReplyPins } from '../../src/chat/pins.ts';
import { partsOf } from '../../src/chat/reply.ts';
import { type ChatLogRecord, type ChatRuns, createChatRuns } from '../../src/chat/run.ts';
import { createChatStore } from '../../src/chat/store.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { createSqliteRunStore } from '../../src/runs/index.ts';
import { clockOf } from '../../src/search/model/steps.ts';
import { A, Chat } from './harness.ts';

/** Claude Haiku 5.5's list prices (evals/wire/README.md), in nano-units per million tokens. */
export const PRICES: EndpointPrices = {
  currency: 'USD',
  standard: {
    inputNanosPerMTok: 100_000_000,
    outputNanosPerMTok: 500_000_000,
    cacheReadNanosPerMTok: 10_000_000,
    cacheWriteNanosPerMTok: 125_000_000,
  },
  longPrompt: null,
};

/** One answer of the scripted model. */
export type Step = (request: WireRequest) => WireResult | Promise<WireResult>;

export function says(text: string, more: Partial<WireReply> = {}): Step {
  return () => ({ ok: true, reply: fakeReply(text, more) });
}
export type Call = readonly [name: string, args: object];
export function asks(calls: readonly Call[], more: Partial<WireReply> = {}): Step {
  // A model sends no text at all for a call without arguments: Claude Haiku 5.5 always did.
  const raw = (args: object) => (Object.keys(args).length === 0 ? '' : JSON.stringify(args));
  const parts = calls.map(([name, args], i) => toolCall(`c${i}`, name, raw(args)));
  return () => ({ ok: true, reply: fakeReply(parts, more) });
}
export function fails(kind: WireFailureKind): Step {
  return () => ({ ok: false, failure: wireFailure(kind) });
}
export const throws: Step = () => {
  throw new Error('the adapter broke');
};

export class Talk extends Chat {
  /** Every request the model was sent, as sent. */
  readonly requests: WireRequest[] = [];
  readonly steps: Step[] = [];
  readonly breaker = { open: false, told: [] as string[] };
  readonly logs: ChatLogRecord[] = [];
  capabilities: Partial<EndpointCapabilities> = {};
  endpoint: boolean | 'key_unreadable' = true;
  prices: EndpointPrices | null = PRICES;
  readonly clock = clockOf(this.world.clock.now, this.world.timers);
  readonly store = createChatStore({ db: this.db, now: this.world.clock.now });
  readonly runStore = createSqliteRunStore({
    db: this.db,
    now: this.world.clock.now,
    timers: this.world.timers,
  });
  readonly runs = this.process();
  readonly routes = this.routesOn(this.runs);

  /** The run service as a process that starts now has it. */
  process(): ChatRuns {
    return createChatRuns({
      db: this.db,
      now: this.world.clock.now,
      timers: this.world.timers,
      clock: this.clock,
      chat: this.store,
      runStore: this.runStore,
      search: this.search,
      watches: this.watches,
      market: () => this.market,
      endpointFor: () =>
        this.endpoint === true ? this.served() : this.endpoint === false ? null : this.endpoint,
      log: (record) => this.logs.push(record),
    });
  }

  routesOn(runs: ChatRuns) {
    return createConversationRoutes({
      db: this.db,
      chat: this.store,
      runs,
      search: this.search,
      watches: this.watches,
      profileId: (c) => Number(c.req.header('x-profile') ?? A),
      timers: this.world.timers,
      monotonic: this.world.clock.now,
    });
  }

  protected served(): RunEndpoint {
    const breaker: EndpointBreaker = {
      isOpen: () => this.breaker.open,
      recordSuccess: () => {
        this.breaker.told.push('success');
      },
      recordFailure: (kind) => {
        this.breaker.told.push(kind);
      },
    };
    const adapter: WireAdapter = {
      wire: 'chat_completions',
      call: async (_endpoint: WireEndpoint, request) => {
        const { signal, ...rest } = request;
        this.requests.push({ ...structuredClone(rest), signal });
        const step = this.steps.shift();
        if (step === undefined) throw new Error('the script is over');
        return step(request);
      },
    };
    const capabilities = { ...UNKNOWN_CAPABILITIES, ...this.capabilities };
    return {
      adapter,
      endpoint: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'scripted', key: null, capabilities },
      role: 'chat',
      prices: this.prices,
      breaker,
    };
  }

  /** A step that never answers until it is cancelled or its deadline passes. */
  readonly hangs: Step = async ({ signal, deadlineAt }) => {
    await this.clock.sleep(deadlineAt - this.clock.now(), signal);
    return { ok: false, failure: wireFailure(signal.aborted ? 'aborted' : 'timeout') };
  };

  async request(method: string, path: string, body?: unknown, profileId = A): Promise<Response> {
    // Mounted, as app.ts mounts it.
    return new Hono().route('/', this.routes).request(`/chat/conversations${path}`, {
      method,
      headers: { 'x-profile': String(profileId), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  async open(profileId = A): Promise<number> {
    const res = await this.request('POST', '', {}, profileId);
    return ((await res.json()) as { conversationId: number }).conversationId;
  }

  async post(id: number, text: string): Promise<PostMessageResponse> {
    const res = await this.request('POST', `/${id}/messages`, { text });
    if (res.status !== 201) throw new Error(`post answered ${res.status}`);
    return (await res.json()) as PostMessageResponse;
  }

  /** Asks the answer to a message to stop: the one in progress there by default. */
  cancel(id: number, answers = this.runs.inProgress(A, id)?.answers ?? 999): Promise<Response> {
    return this.request('POST', `/${id}/cancel`, { answers });
  }

  /** Lets fake time pass until the profile has no run in progress. */
  async settle(profileId = A): Promise<void> {
    let over = false;
    void this.runs.settled(profileId).then(() => {
      over = true;
    });
    for (let i = 0; !over; i++) {
      if (i > 2_000) throw new Error('the run did not end');
      await this.world.advance(250);
    }
  }

  /** Posts and waits for the reply; the conversation as read then. */
  async ask(id: number, text: string, ...steps: Step[]): Promise<ConversationResponse> {
    this.steps.push(...steps);
    await this.post(id, text);
    await this.settle();
    return this.read(id);
  }

  async read(id: number): Promise<ConversationResponse> {
    const res = await this.request('GET', `/${id}`);
    if (res.status !== 200) throw new Error(`read answered ${res.status}`);
    return (await res.json()) as ConversationResponse;
  }

  /** What a reply of this text is pinned to when no tool of its run showed what it names. */
  pinsNow(text: string): ReplyPins {
    const { search, watches } = this;
    const none = { rows: [], watched: [], headlines: [] };
    return pinsOf(partsOf(text), none, [], { stored: storedReads(this.db), search, watches }, A);
  }

  /** A read of the listing as the sweep writes one (no `origin`); the observation's id. */
  swept(
    listingId: number,
    read: Partial<typeof schema.priceObservation.$inferInsert> & { readonly effective: number },
  ): number {
    const o = schema.priceObservation;
    const row = this.db.orm
      .select()
      .from(o)
      .where(eq(o.listingId, listingId))
      .orderBy(asc(o.id))
      .get();
    if (row === undefined) throw new Error('no read to copy');
    const { id: _, ...copy } = row;
    const observedAt = new Date(this.world.clock.ms).toISOString();
    const values = { ...copy, sticker: read.effective, observedAt, origin: null, ...read };
    return this.db.orm.insert(o).values(values).returning({ id: o.id }).get().id;
  }

  /** Stores a question and this answer to it, pinned as a run would pin it now. */
  answered(id: number, text: string): void {
    this.store.appendUser(A, id, 'hi');
    const refs = { searchRunIds: [], proposalIds: [] };
    const pins = this.pinsNow(text);
    this.store.appendAssistant(A, id, { text, runId: null, refs, pins, ending: null });
  }

  /** The stored texts of a conversation, in order. */
  texts(id: number): string[] {
    return (this.store.messages(A, id) ?? []).map((m) => m.text);
  }

  runRows() {
    return this.db.orm.select().from(schema.run).orderBy(asc(schema.run.id)).all();
  }

  searchRows() {
    return this.db.orm.select().from(schema.searchRun).orderBy(asc(schema.searchRun.id)).all();
  }

  /** The results of the run's own calls in a request, parsed: not those carried from earlier turns. */
  // biome-ignore lint/suspicious/noExplicitAny: parsed tool results, read freely by the tests
  results(request: number): any[] {
    return (this.requests[request]?.messages ?? []).flatMap((m) =>
      m.role === 'tool_result' && !m.callId.startsWith('kept_') ? [JSON.parse(m.content)] : [],
    );
  }

  override dispose(): void {
    this.runStore.close();
    super.dispose();
  }
}

/** The assistant's message a conversation ends with. */
export function lastReply(view: ConversationResponse) {
  const last = view.messages.at(-1);
  if (last?.author !== 'assistant') throw new Error('the last message is no reply');
  return last;
}
/** Its words, each reference as `<kind>`. */
export const wordsOf = (view: ConversationResponse) =>
  lastReply(view)
    .segments.map((s) => (s.kind === 'text' ? s.text : `<${s.kind}>`))
    .join('');
