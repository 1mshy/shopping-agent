// Test data for the chat: replies, cards, and a stand-in for the server whose every answer the test
// gives when it chooses, so that what overlaps is ordered by the test and not by a timer.
import type {
  ChatCardListing,
  ChatPriced,
  ChatProposalAnswer,
  ChatProposalCard,
  ChatSegment,
  ConversationMessage,
  ConversationResponse,
  ConversationSearch,
  MinorUnitCurrency,
} from '@agentic-dasher/shared';
import { ApiFailure } from '../http.ts';
import type { ChatDeps } from './deps.ts';

export const TEN = '2026-12-22T10:00:00.000Z';
export const ELEVEN = '2026-12-22T11:00:00.000Z';
/** Times as given, so that a test names them without a locale. */
export const asGiven = (iso: string | null | undefined) => iso ?? '';

export function priced(over: Partial<ChatPriced> = {}): ChatPriced {
  return {
    listingId: 57,
    title: 'Widget Pro',
    host: 'shop.example',
    kept: true,
    read: {
      price: { amountMinor: 90_000, currency: 'CAD' },
      readAt: TEN,
      availability: 'in',
      condition: 'new',
    },
    judged: {
      searchId: 3,
      relation: 'exact',
      apart: null,
      titleCondition: null,
      sameRead: true,
    },
    now: { gone: false },
    ...over,
  };
}

export const price = (over: Partial<ChatPriced> = {}): ChatSegment => ({
  kind: 'price',
  ...priced(over),
});
export const words = (text: string): ChatSegment => ({ kind: 'text', text });

type Assistant = Extract<ConversationMessage, { author: 'assistant' }>;
type User = Extract<ConversationMessage, { author: 'user' }>;

export const asked = (id: number, over: Partial<User> = {}): User => ({
  id,
  seq: id,
  createdAt: TEN,
  author: 'user',
  text: `question ${id}`,
  reply: 'stored',
  ...over,
});
export const answered = (id: number, over: Partial<Assistant> = {}): Assistant => ({
  id,
  seq: id,
  createdAt: TEN,
  author: 'assistant',
  segments: [words(`answer ${id}`)],
  ending: null,
  refs: { searchRunIds: [], proposalIds: [] },
  searches: [],
  ...over,
});
export const searched = (
  id: number,
  over: Partial<ConversationSearch> = {},
): ConversationSearch => ({
  ...{ id, query: 'Acme ZX100', wording: 'person', status: 'completed', foundNone: false },
  ...over,
});
/** An answer whose run started these. */
export const searching = (id: number, ...searches: ConversationSearch[]): Assistant =>
  answered(id, { refs: { searchRunIds: searches.map((s) => s.id), proposalIds: [] }, searches });
export const conversation = (
  messages: readonly ConversationMessage[] = [],
  over: Partial<ConversationResponse> = {},
): ConversationResponse => ({ id: 1, messages, proposals: [], run: null, ...over });

export const HELD = {
  paused: false,
  targetPrice: null,
  dropBasisPoints: 500,
  restock: false,
} as const;

export const cardListing = (over: Partial<ChatCardListing> = {}): ChatCardListing => ({
  listingId: 57,
  host: 'shop.example',
  title: 'Widget Pro',
  variant: null,
  currency: 'CAD',
  gone: false,
  ...over,
});

type Change = NonNullable<ChatProposalCard['change']>;
export type CreateChange = Extract<Change, { kind: 'create_watch' }>;
export type UpdateChange = Extract<Change, { kind: 'update_watch' }>;

export const createChange = (over: Partial<CreateChange> = {}): CreateChange => ({
  kind: 'create_watch',
  targetPrice: 'none',
  wouldStore: HELD,
  asks: null,
  listing: cardListing(),
  watchThere: null,
  followedBy: [],
  ...over,
});
export const updateChange = (over: Partial<UpdateChange> = {}): UpdateChange => ({
  kind: 'update_watch',
  watchId: 4,
  suggested: { paused: true, targetPrice: 'keep' },
  wouldStore: { ...HELD, paused: true },
  asks: null,
  before: HELD,
  now: { ...HELD, status: 'active', name: null, listings: [cardListing()] },
  ...over,
});

/** What a watch made with a target price holds beside it: no default drop rule. */
const WITH_TARGET = { paused: false, dropBasisPoints: null, restock: false } as const;
/** A suggestion that asks the person for a target price, in this currency. */
export const asking = (currency: MinorUnitCurrency = 'CAD'): CreateChange =>
  createChange({ targetPrice: 'ask', asks: { currency, holds: WITH_TARGET } });
/**
 * The same of a watch that holds a target price already, or none and the default drop rule. A target
 * price leaves every other rule of a watch as it is, so the two choices differ in the target alone.
 */
export const askingUpdate = (present: number | null = 90_000): UpdateChange => {
  const held =
    present === null
      ? HELD
      : { ...WITH_TARGET, targetPrice: { amountMinor: present, currency: 'CAD' as const } };
  const { targetPrice: _, ...holds } = held;
  return updateChange({
    suggested: { paused: null, targetPrice: 'ask' },
    before: held,
    wouldStore: held,
    asks: { currency: 'CAD', holds },
    now: { ...held, status: 'active', name: null, listings: [cardListing()] },
  });
};

export const card = (over: Partial<ChatProposalCard> = {}): ChatProposalCard => ({
  id: 8,
  message: 'Nothing has changed yet: confirm this or dismiss it.',
  applied: null,
  refusalCode: null,
  state: 'pending',
  createdAt: TEN,
  expiresAt: ELEVEN,
  decidedAt: null,
  wouldRefuse: null,
  stale: false,
  change: createChange(),
  ...over,
});

export const doorAnswer = (over: Partial<ChatProposalAnswer> = {}): ChatProposalAnswer => ({
  id: 8,
  message: 'The watch was added.',
  applied: { watchId: 4, created: true, targetPriceStored: null, target: { price: null } },
  refusalCode: null,
  result: 'applied',
  ...over,
});

export const refusal = (status: number, code: string, more: object = {}) =>
  new ApiFailure(status, code, code, undefined, null, { code, message: code, ...more });

/** Lets every answer given so far reach the code that waits for it. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface Call {
  readonly line: string;
  readonly body: unknown;
  readonly answer: (value: unknown) => Promise<void>;
  readonly refuse: (error: unknown) => Promise<void>;
}

export class FakeServer {
  /** Every request sent, in order; each waits until the test answers it. */
  readonly calls: Call[] = [];
  readonly streams: {
    readonly path: string;
    closed: boolean;
    readonly send: (event: string, data: unknown) => Promise<void>;
    readonly fail: (closed: boolean) => Promise<void>;
  }[] = [];
  status = 204;
  nowMs = 0;
  /** What the person was asked, and what they answer. */
  readonly asked: string[] = [];
  yes = true;

  readonly deps: ChatDeps = {
    request: ((method: string, path: string, body?: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        this.calls.push({
          line: `${method} ${path}`,
          body,
          answer: (value) => {
            resolve(value);
            return settle();
          },
          refuse: (error) => {
            reject(error);
            return settle();
          },
        });
      })) as ChatDeps['request'],
    openStream: (path, _kinds, onMessage, onError) => {
      const stream = {
        path,
        closed: false,
        // Delivered even after a close, as a message already on its way would be.
        send: (event: string, data: unknown) => {
          onMessage({
            event,
            id: '1',
            data: typeof data === 'string' ? data : JSON.stringify(data),
          });
          return settle();
        },
        fail: (closed: boolean) => {
          onError(closed);
          return settle();
        },
      };
      this.streams.push(stream);
      return {
        close: () => {
          stream.closed = true;
        },
      };
    },
    streamStatus: async () => this.status,
    now: () => this.nowMs,
    ask: (question) => {
      this.asked.push(question);
      return this.yes;
    },
  };

  /** The newest request. */
  last(): Call {
    const call = this.calls.at(-1);
    if (call === undefined) throw new Error('no request was sent');
    return call;
  }

  lines(): string[] {
    return this.calls.map((call) => call.line);
  }

  stream() {
    const stream = this.streams.at(-1);
    if (stream === undefined) throw new Error('no stream was opened');
    return stream;
  }
}
