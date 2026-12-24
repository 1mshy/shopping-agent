// What a chat run is given of the conversation (S§5.7 "Chat run"): the newest stored messages, the
// person's as typed and the assistant's with their placeholders unfilled, so a later turn holds the
// ids but no old price; and before each answer the read tools' calls it rests on, short (carried.ts).
import type { Message, UserMessage } from '@agentic-dasher/llm';
import { CARRIED_MAX_BYTES, CARRIED_MORE_BYTES, type Carried } from './carried-fit.ts';
import type { StoredMessage } from './store.ts';

export const TRANSCRIPT_MESSAGES = 20;
export const TRANSCRIPT_MAX_BYTES = 12 * 1024;

const bytesOf = (text: string) => Buffer.byteLength(text, 'utf8');

/**
 * The calls that go along, of these messages: never more than 20 KiB, which `carriedBy` has cut them
 * to already. Were they more, the oldest would go first, an answer's all together, and never a word
 * of the answer or of the person's for them: it then stands as one whose run's payloads were trimmed.
 */
function fitting(messages: readonly StoredMessage[], carried: Carried): Carried {
  const fit = new Map<number, readonly Message[]>();
  let bytes = 0;
  for (const { id } of [...messages].reverse()) {
    const calls = carried.get(id);
    if (calls === undefined) continue;
    bytes += bytesOf(JSON.stringify(calls));
    if (bytes > CARRIED_MAX_BYTES + CARRIED_MORE_BYTES) break;
    fit.set(id, calls);
  }
  return fit;
}

/**
 * The newest messages, whole: at most 20 of them and 12 KiB of text, the oldest left out first, and
 * beginning at one the person wrote. The newest message, which the run answers, is always there.
 */
export function newestOf(messages: readonly StoredMessage[]): readonly StoredMessage[] {
  let from = messages.length - 1;
  let text = bytesOf(messages.at(-1)?.text ?? '');
  while (from > 0 && messages.length - from < TRANSCRIPT_MESSAGES) {
    text += bytesOf(messages[from - 1]?.text ?? '');
    if (text > TRANSCRIPT_MAX_BYTES) break;
    from -= 1;
  }
  const newest = messages.slice(from);
  return newest.slice(newest.findIndex((m) => m.author === 'user'));
}

/**
 * The newest messages, and before each answer the calls it carries. `head` (the prompt's own user
 * message) opens the first of them; `notes` (code's, carried.ts and untold.ts) stand before the words
 * of the newest.
 */
export function transcriptOf(
  messages: readonly StoredMessage[],
  head: UserMessage,
  carried: Carried,
  notes: readonly string[] = [],
): Message[] {
  const kept = newestOf(messages);
  const calls = fitting(kept, carried);
  return kept.flatMap((m, i): Message[] => {
    const said = { type: 'text', text: m.text } as const;
    if (i === 0) return [{ role: 'user', content: [...head.content, said] }];
    if (notes.length > 0 && i === kept.length - 1) {
      return [
        {
          role: 'user',
          content: [...notes.map((text) => ({ type: 'text', text }) as const), said],
        },
      ];
    }
    return [...(calls.get(m.id) ?? []), { role: m.author, content: [said] }];
  });
}
