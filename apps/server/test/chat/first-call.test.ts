// What a run is sent, and how long a reply it may write, where its money is short (first-call.ts): the
// facts that carried calls are given last (P2-8d-f18) take nothing from the list of ids beside them. The
// list was made before them, so it is read without them, by both that choose by it. Who started each
// search (P2-8d-f27) is said on top of both, and goes before them.
import {
  type Message,
  type ToolResultMessage,
  toolCall,
  type UserMessage,
} from '@agentic-dasher/llm';
import { FakeAdapter } from '@agentic-dasher/llm/testing';
import { expect, it } from 'vitest';
import type { Carried } from '../../src/chat/carried-fit.ts';
import { affordableTranscript, type ChatCall, outputLimit } from '../../src/chat/first-call.ts';
import type { Along } from '../../src/chat/starters.ts';
import type { StoredMessage } from '../../src/chat/store.ts';
import type { Untold } from '../../src/chat/untold.ts';
import { agentOptions, budget, endpointFor } from '../runs/harness.ts';

const said = { createdAt: '2026-12-08T12:00:00.000Z' };
const asked = { ...said, author: 'user', runId: null, refs: null } as const;
const refs = { searchRunIds: [], proposalIds: [] };
const messages: StoredMessage[] = [
  { ...asked, id: 1, seq: 1, text: 'look at it' },
  {
    ...said,
    author: 'assistant',
    id: 2,
    seq: 2,
    text: 'That.',
    runId: 1,
    refs,
    pins: null,
    ending: null,
  },
  { ...asked, id: 3, seq: 3, text: 'and?' },
];
const head: UserMessage = { role: 'user', content: [] };
const look = (facts: object): Message[] => [
  { role: 'assistant', content: [toolCall('c1', 'get_listing', '{"listing_id":1}')] },
  {
    ...{ role: 'tool_result', callId: 'c1', name: 'get_listing', isError: false },
    content: JSON.stringify({ listing_id: 1, ...facts }),
  },
];
const without: Carried = new Map([[2, look({})]]);
const FACTS = 'f'.repeat(3_000);
const calls: Carried = Object.assign(new Map([[2, look({ FACTS })]]), { withoutFacts: without });

/** A list of ids that has these words of the searches, by the calls it is read from. */
const listed = (words: (carried: Carried) => string): Untold =>
  Object.assign(() => 'the ids alone', {
    withSearches: (_: readonly StoredMessage[], carried: Carried) => words(carried),
  });
const callWith = (amountNanos: number): ChatCall => {
  const { messages: _, ...call } = agentOptions(endpointFor(new FakeAdapter([])));
  const money = budget({ maxSpend: { amountNanos, currency: 'USD' } });
  return { ...call, finisher: () => null, budget: money };
};

/** Says who started each search beside the calls as they are, and in the list. */
const MAKER = 'm'.repeat(3_000);
const marked = ({ calls, list }: Along): Along => ({
  calls: new Map(
    [...calls].map(([id, all]) => [
      id,
      all.map((m) => (isResult(m) ? { ...m, content: `${m.content}${MAKER}` } : m)),
    ]),
  ),
  list: `marked ${list}`,
});

const isResult = (m: Message): m is ToolResultMessage => m.role === 'tool_result';
/** What was sent of who started each search, of the facts, and the list. */
const sentOf = (sent: readonly Message[]) => {
  const newest = sent.at(-1);
  const parts = newest?.role === 'user' ? newest.content : [];
  const texts = parts.map((p) => (p.type === 'text' ? p.text.split(':')[0] : ''));
  const results = sent.filter(isResult).map(({ content }) => {
    const what = content.includes(FACTS) ? 'facts' : 'record';
    return content.includes(MAKER) ? `${what} and makers` : what;
  });
  return `${results} | ${texts}`;
};

it('the output limit is chosen on the list that is sent, which is made without the facts given last', async () => {
  // With the facts counted the list has less room. Here it is long without them.
  const long = 'l'.repeat(40_000);
  const list = listed((carried) => (carried === without ? long : 'short'));
  const other = listed((carried) => (carried === without ? 'short' : long));
  const limits: string[] = [];
  for (let nanos = 5_000_000; nanos <= 200_000_000; nanos += 5_000_000) {
    const of = (untold: Untold) =>
      outputLimit(callWith(nanos), 100, messages, head, calls, null, untold);
    limits.push(`${await of(list)} ${await of(other)}`);
  }
  // By what is sent: the short list never has the lower limit where the long one has the higher.
  expect(new Set(limits)).toEqual(new Set(['100 100', '100 1000', '1000 1000']));
});

it('where money is short who started each search goes first, then the facts given last, and the words on searches stay whole till then', async () => {
  const list = listed(
    (carried) => `${carried === without ? 'made without' : 'made with'}: ${'l'.repeat(3_000)}`,
  );
  const seen: string[] = [];
  for (let nanos = 40_000_000; nanos >= 1_000_000; nanos -= 20_000) {
    const call = callWith(nanos);
    const sent = await affordableTranscript(call, messages, head, calls, null, list, marked);
    const what = sentOf(sent.messages);
    // The list it says it sent is the one that was.
    expect(what).toContain(`${sent.list?.split(':')[0] ?? ' '}`);
    if (seen.at(-1) !== what) seen.push(what);
  }
  expect(seen.slice(0, 4)).toEqual([
    'facts and makers | marked made without,and?',
    'facts | made without,and?',
    'record | made without,and?',
    'record | the ids alone,and?',
  ]);
});
