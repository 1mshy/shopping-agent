// What the person reads when a run ends without a reply of the model's (S§5.7 "Chat run"): one fixed
// sentence for each way it can end, stored as the assistant's message. They hold no figure and no
// brace, so they read as a checked reply does.
import type { FinishReason } from '@agentic-dasher/agent';
import type { MessageRefs } from './store.ts';

export const SENTENCES = {
  no_endpoint: 'No AI model is set up for the chat. Add one in Settings, then ask again.',
  no_tools:
    'The AI model set up for the chat cannot use tools, which the chat needs. Choose another in Settings.',
  breaker_open: 'The AI model is not answering at the moment. Please ask again in a few minutes.',
  model_failed: 'The AI model could not be reached or gave an error. Please ask again.',
  refused: 'The AI model declined to answer this.',
  no_answer: 'The AI model gave no usable answer. Please ask again in other words.',
  figures:
    'There was an answer, but it held figures or references that could not be checked, so it was left out.',
  deadline: 'This took too long and was stopped before there was an answer.',
  budget:
    'This needed more work than one answer may use, so it was stopped. Try a smaller question.',
  cancelled: 'You stopped this answer.',
  server_stopped: 'The server stopped before there was an answer. Please ask again.',
  crashed: 'Something went wrong on the server, so there is no answer. Please ask again.',
} as const;
export type Ending = keyof typeof SENTENCES;

const SHOWN = 'What was searched or proposed before that is kept with this message.';

/** The ending's sentence, and that the run left something, when it did. */
export function sentenceFor(ending: Ending, refs: MessageRefs): string {
  const left = refs.searchRunIds.length + refs.proposalIds.length > 0;
  return left ? `${SENTENCES[ending]} ${SHOWN}` : SENTENCES[ending];
}

/** How a run the model did not answer ended. A cancel is the caller's to name: it knows whose. */
export function endingOf(reason: FinishReason): Ending {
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
