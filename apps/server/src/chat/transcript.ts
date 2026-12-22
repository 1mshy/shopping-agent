// What a chat run is given of the conversation (S§5.7 "Chat run"): the newest stored messages, the
// person's as typed and the assistant's with their placeholders unfilled, so a later turn holds the
// ids but no old price. Never a tool result.
import type { Message, UserMessage } from '@agentic-dasher/llm';
import type { StoredMessage } from './store.ts';

export const TRANSCRIPT_MESSAGES = 20;
export const TRANSCRIPT_MAX_BYTES = 12 * 1024;

/**
 * The newest messages, whole: at most 20 of them and 12 KiB of text, the oldest left out first, and
 * beginning at one the person wrote. The newest, which the run answers, is always there. `head` (the
 * prompt's own user message) opens the first of them.
 */
export function transcriptOf(messages: readonly StoredMessage[], head: UserMessage): Message[] {
  let from = messages.length - 1;
  let bytes = Buffer.byteLength(messages.at(-1)?.text ?? '', 'utf8');
  while (from > 0 && messages.length - from < TRANSCRIPT_MESSAGES) {
    bytes += Buffer.byteLength(messages[from - 1]?.text ?? '', 'utf8');
    if (bytes > TRANSCRIPT_MAX_BYTES) break;
    from -= 1;
  }
  const kept = messages.slice(from);
  const first = kept.findIndex((m) => m.author === 'user');
  return kept.slice(first).map((m, i): Message => {
    const text = { type: 'text', text: m.text } as const;
    if (i === 0) return { role: 'user', content: [...head.content, text] };
    return { role: m.author, content: [text] };
  });
}
