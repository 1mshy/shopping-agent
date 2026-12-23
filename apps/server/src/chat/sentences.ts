// What the person reads when a run ends without a reply of the model's (S§5.7 "Chat run"): one fixed
// sentence for each way it can end, stored as the assistant's message. They hold no figure and no
// brace, so they read as a checked reply does.
import type { FinishReason } from '@agentic-dasher/agent';
import type { ChatEnding } from '@agentic-dasher/shared';
import type { ReplyFault } from './reply.ts';
import type { MessageRefs } from './store.ts';

export const SENTENCES = {
  no_endpoint: 'No AI model is switched on for the chat. Set one up in Settings, then ask again.',
  key_unreadable:
    'The stored key of the AI model set up for the chat cannot be read. Enter the key again in Settings, then ask again.',
  no_tools:
    'The AI model set up for the chat cannot use tools, which the chat needs. Choose another in Settings.',
  too_dear:
    'With the AI model set up for the chat, this answer could cost more than one answer may spend, so it was not asked. Choose a model that costs less in Settings.',
  breaker_open: 'The AI model is not answering at the moment. Please ask again in a few minutes.',
  model_failed: 'The AI model could not be reached or gave an error. Please ask again.',
  refused: 'The AI model declined to answer this.',
  no_answer: 'The AI model gave no usable answer. Please ask again in other words.',
  figures:
    'There was an answer, but it held something that may be a figure or a reference and could not be checked, so it was left out.',
  price_touched:
    'There was an answer, but it wrote something directly against a price, which could change how the price reads, so it was left out.',
  malformed:
    'There was an answer, but part of it was not in the form that can be checked, so it was left out.',
  too_many:
    'There was an answer, but it referred to stored items more often than one answer may, so it was left out.',
  deadline: 'This took too long and was stopped before there was an answer.',
  budget:
    'This needed more work than one answer may use, so it was stopped. Try a smaller question.',
  cancelled: 'You stopped this answer.',
  server_stopped: 'The server stopped before there was an answer. Please ask again.',
  crashed: 'Something went wrong on the server, so there is no answer. Please ask again.',
} as const satisfies Record<ChatEnding, string>;

const SHOWN = 'What was searched or proposed before that is kept with this message.';

/** The ending's sentence, and that the run left something, when it did. */
export function sentenceFor(ending: ChatEnding, refs: MessageRefs): string {
  const left = refs.searchRunIds.length + refs.proposalIds.length > 0;
  return left ? `${SENTENCES[ending]} ${SHOWN}` : SENTENCES[ending];
}

/** What is said of a reply left out for this fault: no more than the rule found. */
export function leftOutEnding(fault: ReplyFault): ChatEnding {
  if (fault === 'brace') return 'malformed';
  if (fault === 'price_touched') return fault;
  return fault === 'too_many_references' ? 'too_many' : 'figures';
}

/** How a run the model did not answer ended. A cancel is the caller's to name: it knows whose. */
export function endingOf(reason: FinishReason): ChatEnding {
  switch (reason.kind) {
    case 'budget':
      return reason.budget === 'deadline' ? 'deadline' : 'budget';
    case 'breaker_open':
    case 'model_failed':
    case 'cancelled':
      return reason.kind;
    case 'refusal':
      return 'refused';
    default:
      return 'no_answer';
  }
}
