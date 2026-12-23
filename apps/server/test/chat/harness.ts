// Shared by the chat tools' tests: the real search service (on the search harness's scripted
// sources) and the real watch service over one temporary SQLite file, two profiles, and a caller
// that puts every call through the harness's own check (`checkCall`), as the run loop does. Nothing
// here reaches a network: every request any part starts is recorded in `world.requests`, every
// discovery in `discovered`.
import { type BeforeToolCall, checkCall, type Tool } from '@agentic-dasher/agent';
import { type Database, openDatabase, schema } from '@agentic-dasher/db';
import type { ToolCallPart } from '@agentic-dasher/llm';
import type { ListingRead } from '@agentic-dasher/sources';
import { eq } from 'drizzle-orm';
import { type Applied, applyProposal } from '../../src/chat/apply.ts';
import type {
  ProposalStore,
  Answer as TargetAnswer,
  WatchProposal,
} from '../../src/chat/proposals.ts';
import { type ChatScope, type ChatServices, newRunCounts } from '../../src/chat/scope.ts';
import type { UserMessages } from '../../src/chat/store.ts';
import { storedReads } from '../../src/chat/stored.ts';
import { createChatTools } from '../../src/chat/tools/index.ts';
import { createWatchService, type WatchServiceDeps } from '../../src/watches/index.ts';
import { CA, hits, type ReadStep, World } from '../search/harness.ts';

export const A = 1;
export const B = 2;
export const ENGINE = 'searxng:duckduckgo';
export const urlOf = (host: string) => `https://${host}.example.ca/products/widget-pro`;

/** A page that shows a figure whose currency cannot be told (S§2.2): no amount is stored. */
export const NO_CURRENCY = {
  sticker: null,
  currency: 'unknown',
  candidates: [{ method: 'platform_json', confidence: 0.5, value: '95.00' }],
} as const satisfies Partial<ListingRead>;

export interface Answer {
  readonly isError: boolean;
  readonly text: string;
  // biome-ignore lint/suspicious/noExplicitAny: a parsed tool result, read freely by the tests
  readonly json: any;
}

/** The tests' own way to say what the person wrote; code gets it from the chat store only. */
export const saidByUser = (texts: readonly string[]) => texts as UserMessages;

/** Proposals in memory; ids start at 1. */
export class MemoryProposals implements ProposalStore {
  readonly all: WatchProposal[] = [];
  add(proposal: WatchProposal): number {
    return this.all.push(proposal);
  }
}

/**
 * Another connection to the same file that throws on any statement but a read, and notes it: a tool
 * turns a throw into a refusal, so a test must look at `writes`.
 */
export function readOnlyHandle(file: string): { db: Database; writes: string[] } {
  const db = openDatabase(file);
  const writes: string[] = [];
  const client = (
    db.orm as unknown as {
      $client: { prepare(s: string): { readonly: boolean }; exec(s: string): unknown };
    }
  ).$client;
  const refuse = (statement: string): never => {
    writes.push(statement);
    throw new Error('a write on the read-only handle');
  };
  const prepare = client.prepare.bind(client);
  client.prepare = (statement) => {
    const prepared = prepare(statement);
    return prepared.readonly ? prepared : refuse(statement);
  };
  client.exec = refuse;
  return { db, writes };
}

export class Chat {
  readonly world = new World();
  readonly discovered: string[] = [];
  readonly errors: string[] = [];
  readonly proposals = new MemoryProposals();
  sweeps = 0;
  market: ChatScope['market'] = { country: 'CA', currency: 'CAD', language: 'en' };
  readonly watches;
  readonly search;

  constructor(watchDeps: Partial<WatchServiceDeps> = {}) {
    this.db.orm.insert(schema.profile).values({ id: B }).run();
    this.search = this.world.build();
    this.watches = createWatchService({
      db: this.db,
      now: this.world.clock.now,
      market: () => this.market,
      discover: async ({ name }) => {
        this.discovered.push(name);
        return [];
      },
      onListingsDue: () => {
        this.sweeps += 1;
      },
      log: () => {},
      ...watchDeps,
    });
  }

  get db() {
    return this.world.db;
  }

  /** The tools of one run of `profileId`, whose person wrote `userMessages`. */
  tools(
    options: Partial<Omit<ChatScope, 'userMessages'>> & {
      userMessages?: readonly string[];
      services?: Partial<ChatServices>;
      strict?: boolean;
    } = {},
  ): ReadonlyMap<string, Tool> {
    const { services, strict = true, userMessages = [], ...scope } = options;
    const list = createChatTools({
      strict,
      services: {
        stored: storedReads(this.db),
        proposals: this.proposals,
        search: this.search,
        watches: this.watches,
        timers: this.world.timers,
        onError: (error) => this.errors.push(String(error)),
        ...services,
      },
      scope: {
        profileId: A,
        market: this.market,
        userMessages: saidByUser(userMessages),
        now: this.world.clock.now,
        signal: new AbortController().signal,
        counts: newRunCounts(),
        shown: [],
        ...scope,
      },
    });
    return new Map(list.map((t) => [t.definition.name, t]));
  }

  /** Calls a tool as the loop does: the check first, then the tool. */
  async call(
    name: string,
    args: Record<string, unknown>,
    options: Parameters<Chat['tools']>[0] & { signal?: AbortSignal; timeLeftMs?: number } = {},
    before?: BeforeToolCall,
  ): Promise<Answer> {
    const { timeLeftMs = 75_000, ...rest } = options;
    const part = {
      type: 'tool_call',
      id: 'c1',
      name,
      arguments: args,
      rawArguments: JSON.stringify(args),
      argumentsParsed: true,
    } as unknown as ToolCallPart;
    const verdict = checkCall(part, this.tools(rest), before);
    if (!verdict.ok) {
      return { isError: true, text: '', json: { ...verdict.refusal, unrun: true } };
    }
    const out = await verdict.tool.execute(verdict.args, {
      signal: new AbortController().signal,
      timeLeftMs,
      callId: 'c1',
    });
    const text = typeof out === 'string' ? out : out.content;
    return { isError: typeof out !== 'string' && out.isError, text, json: JSON.parse(text) };
  }

  /** What the confirm route will do: applies a proposal for `profileId`. */
  apply(
    proposal: WatchProposal | undefined = this.proposals.all.at(-1),
    profileId = A,
    signal = new AbortController().signal,
    /** What the person answered where a target price is asked for. */
    answer?: TargetAnswer,
  ): Promise<Applied> {
    if (proposal === undefined) throw new Error('nothing was proposed');
    const services = {
      stored: storedReads(this.db),
      watches: this.watches,
      onError: (error: unknown) => this.errors.push(String(error)),
    };
    return applyProposal(services, profileId, proposal, { signal, answer });
  }

  /** Scripts the web hits and page reads a search of `query` meets. */
  script(query: string, pages: Readonly<Record<string, ReadStep>>): void {
    const urls = Object.keys(pages);
    this.world.webAnswers.set(query, { outcome: { hits: hits(ENGINE, ...urls) } });
    for (const [url, step] of Object.entries(pages)) this.world.reads.set(url, [step]);
  }

  /** A finished search of `profileId` that read one page; the listing's id. */
  async found(
    read: Partial<ListingRead> = {},
    { profileId = A, url = urlOf('shop') }: { profileId?: number; url?: string } = {},
  ): Promise<number> {
    this.script('Widget Pro', { [url]: { read: { title: 'Widget Pro', ...read } } });
    const started = this.search.start({ input: 'Widget Pro', profileId, origin: 'user' });
    if (!started.ok) throw new Error(started.code);
    await this.world.finish(started.searchRunId);
    return this.listing(url).id;
  }

  listing(url: string) {
    const l = this.db.orm
      .select()
      .from(schema.listing)
      .where(eq(schema.listing.urlCanonical, url))
      .get();
    if (l === undefined) throw new Error(`no listing ${url}`);
    return l;
  }

  watchRows() {
    return this.db.orm.select().from(schema.watch).all();
  }

  dispose(): void {
    this.world.dispose();
  }
}

export { CA };
