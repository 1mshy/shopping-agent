// How much of the conversation a chat run is given when its money is short (S§5.7 "Chat run"): who
// started each search is left out first (starters.ts), then the facts that the carried calls were given
// last (carried-more.ts), then what every search made of the named listings, then what was given in the
// carried calls' room of its own, then what older answers carry, then older messages, the oldest first,
// until the harness would send the first call with its tools.
//
// The harness is asked, not copied: a rehearsal runs its own loop on the same options, up to where
// it either sends that call or finds that the money does not cover it. What it reserves for a call,
// and what it keeps for a final one, is known there alone. A rehearsal reaches no model, is recorded
// nowhere, and has a breaker of its own: the endpoint's may let one trial call through (S§5.7
// "Endpoint service"), which a question about money must not use up.
import { type AgentOptions, runAgent } from '@agentic-dasher/agent';
import { type Message, type UserMessage, wireFailure } from '@agentic-dasher/llm';
import { type Carried, sayOlder } from './carried-fit.ts';
import type { Along } from './starters.ts';
import type { StoredMessage } from './store.ts';
import { newestOf, transcriptOf } from './transcript.ts';
import type { Untold } from './untold.ts';

/** What the run and its rehearsals have in common: all that decides whether a call fits. */
export type ChatCall = Omit<AgentOptions<null>, 'messages' | 'signal' | 'onEvent'>;

/** Whether the money covers a first call with the tools on these messages. */
async function firstCallFits(call: ChatCall, messages: readonly Message[]): Promise<boolean> {
  const over = new AbortController();
  let fits = true;
  await runAgent<null>({
    ...call,
    messages,
    endpoint: {
      ...call.endpoint,
      adapter: {
        wire: call.endpoint.adapter.wire,
        call: async () => ({ ok: false, failure: wireFailure('aborted') }),
      },
      breaker: { isOpen: () => false, recordSuccess() {}, recordFailure() {} },
    },
    signal: over.signal,
    onEvent(event) {
      if (event.type === 'forced_finish') {
        fits = !(event.reason.kind === 'budget' && event.reason.budget === 'spend');
      }
      if (event.type === 'forced_finish' || event.type === 'step_started') over.abort();
    },
  });
  return fits;
}

/**
 * What the oldest answer among those sent that carries calls carries, taken off; the first record that
 * is left says that the calls before it are not here.
 */
function lighter(sent: readonly Message[], messages: readonly StoredMessage[], carried: Carried) {
  const first = sent.find((m) => m.role === 'tool_result');
  if (first === undefined) return null;
  const oldest = messages.findIndex((m) => carried.get(m.id)?.includes(first));
  const newer = messages.slice(oldest + 1).map((m) => m.id);
  const left = [...carried].filter(([id]) => newer.includes(id));
  return new Map(left.map(([id, calls], i) => [id, i === 0 ? sayOlder(calls) : calls]));
}

/**
 * The list of ids beside all the calls. What these were given last of all took what the list had left, so
 * it is made as it was then.
 */
const listBeside = (messages: readonly StoredMessage[], carried: Carried, untold: Untold) =>
  untold.withSearches(newestOf(messages), carried.withoutFacts ?? carried);

/**
 * The output limit of the run: the call's own where half of the run's money covers the first call with
 * all that there is to send, else `least`. Half, for the later calls need the same room again: where it
 * is gone the harness forces a final answer, which is not sent back for repair, so a reply with a figure
 * in it, mended at `least`, was lost. So a higher limit takes nothing out of what is sent, and no
 * endpoint is too dear for it that is not too dear at `least`. An endpoint known to write less than the
 * call's own is asked for `least` as well.
 */
export async function outputLimit(
  call: ChatCall,
  least: number,
  messages: readonly StoredMessage[],
  head: UserMessage,
  carried: Carried,
  note: string | null,
  untold: Untold,
): Promise<number> {
  const known = call.endpoint.endpoint.capabilities.maxOutputTokens;
  if (known !== null && known < call.maxOutputTokens) return least;
  const { maxSpend } = call.budget;
  const amountNanos = Math.floor(maxSpend.amountNanos / 2);
  const half = { ...call, budget: { ...call.budget, maxSpend: { ...maxSpend, amountNanos } } };
  const notes = [note, listBeside(messages, carried, untold)];
  const whole = transcriptOf(
    messages,
    head,
    carried,
    notes.filter((n) => n !== null),
  );
  return (await firstCallFits(half, whole)) ? call.maxOutputTokens : least;
}

/**
 * The transcript to send, and the list of ids in it: `transcriptOf`'s while the first call fits, with who
 * started each search (`marked`). While it does not, less that, then less the facts that were given last
 * (`withoutFacts`), then less what the list of `untold` says of the searches of a named listing, then less
 * what has a room of its own, then less what the oldest answers carry, then less what `untold` says of the
 * ids that leaves, then less the oldest messages, beginning at one the person wrote: no word of the
 * conversation goes for a carried call. The message the run answers is always there, so when that alone
 * does not fit, the run itself finds it.
 */
export async function affordableTranscript(
  call: ChatCall,
  messages: readonly StoredMessage[],
  head: UserMessage,
  carried: Carried,
  note: string | null,
  untold: Untold,
  marked: (along: Along) => Along,
): Promise<{ readonly messages: Message[]; readonly list: string | null }> {
  let kept = messages;
  let calls: Carried = carried;
  let list = listBeside(kept, carried, untold);
  let plain = untold(newestOf(kept), calls);
  const transcript = (along: Along = { calls, list }) =>
    transcriptOf(
      kept,
      head,
      along.calls,
      [note, along.list].filter((n) => n !== null),
    );
  let sent = transcript();
  const whole = marked({ calls, list });
  if (whole.calls !== calls) {
    const told = transcript(whole);
    if (await firstCallFits(call, told)) return { messages: told, list: whole.list };
  }
  while (sent.length > 1 && !(await firstCallFits(call, sent))) {
    const less = calls.withoutMore ?? lighter(sent, kept, calls);
    if (calls.withoutFacts) calls = calls.withoutFacts;
    else if (list !== plain) list = plain;
    else if (less !== null) {
      calls = less;
      plain = untold(newestOf(kept), calls);
      list = plain;
    } else if (list !== null) {
      plain = null;
      list = null;
    } else kept = kept.slice(1 - sent.length);
    sent = transcript();
  }
  return { messages: sent, list };
}
