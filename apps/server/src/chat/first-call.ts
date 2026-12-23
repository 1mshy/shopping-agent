// How much of the conversation a chat run is given when its money is short (S§5.7 "Chat run"): older
// messages are left out, the oldest first, until the harness would send the first call with its
// tools.
//
// The harness is asked, not copied: a rehearsal runs its own loop on the same options, up to where
// it either sends that call or finds that the money does not cover it. What it reserves for a call,
// and what it keeps for a final one, is known there alone. A rehearsal reaches no model, is recorded
// nowhere, and has a breaker of its own: the endpoint's may let one trial call through (S§5.7
// "Endpoint service"), which a question about money must not use up.
import { type AgentOptions, runAgent } from '@agentic-dasher/agent';
import { type Message, type UserMessage, wireFailure } from '@agentic-dasher/llm';
import type { StoredMessage } from './store.ts';
import { transcriptOf } from './transcript.ts';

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
 * The transcript to send: `transcriptOf`'s, less the oldest messages while the first call does not
 * fit, beginning at one the person wrote. The message the run answers is always there, so when that
 * alone does not fit, the run itself finds it.
 */
export async function affordableTranscript(
  call: ChatCall,
  messages: readonly StoredMessage[],
  head: UserMessage,
): Promise<Message[]> {
  let sent = transcriptOf(messages, head);
  while (sent.length > 1 && !(await firstCallFits(call, sent))) {
    sent = transcriptOf(messages.slice(1 - sent.length), head);
  }
  return sent;
}
