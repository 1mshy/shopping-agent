// What a chat run is given of the conversation (S§5.7 "Chat run"): the newest stored messages, the
// person's as typed and the assistant's with their placeholders unfilled, so a later turn holds the
// ids but no old price; and before each answer the read tools' calls it rests on, short (carried.ts).
import type { Message, UserMessage } from '@agentic-dasher/llm';
import { CARRIED_MAX_BYTES } from './carried.ts';
import type { StoredMessage } from './store.ts';

export const TRANSCRIPT_MESSAGES = 20;
export const TRANSCRIPT_MAX_BYTES = 12 * 1024;

const bytesOf = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * The newest messages, whole: at most 20 of them, 12 KiB of text and 16 KiB of what they carry, the
 * oldest left out first, and beginning at one the person wrote. An answer and its carried calls are
 * left out together. The newest message, which the run answers, is always there. `head` (the prompt's
 * own user message) opens the first of them.
 */
export function transcriptOf(
  messages: readonly StoredMessage[],
  head: UserMessage,
  carried: ReadonlyMap<number, readonly Message[]>,
): Message[] {
  let from = messages.length - 1;
  let text = bytesOf(messages.at(-1)?.text ?? '');
  let calls = 0;
  while (from > 0 && messages.length - from < TRANSCRIPT_MESSAGES) {
    const next = messages[from - 1];
    const with_ = next && carried.get(next.id);
    text += bytesOf(next?.text ?? '');
    calls += with_ === undefined ? 0 : bytesOf(JSON.stringify(with_));
    if (text > TRANSCRIPT_MAX_BYTES || calls > CARRIED_MAX_BYTES) break;
    from -= 1;
  }
  const kept = messages.slice(from);
  const first = kept.findIndex((m) => m.author === 'user');
  return kept.slice(first).flatMap((m, i): Message[] => {
    const said = { type: 'text', text: m.text } as const;
    if (i === 0) return [{ role: 'user', content: [...head.content, said] }];
    return [...(carried.get(m.id) ?? []), { role: m.author, content: [said] }];
  });
}
