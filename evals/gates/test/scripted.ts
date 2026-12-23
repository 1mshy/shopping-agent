// The live drills' code on a scripted server: what the tests run in place of the provider.
import { CARD_PRICES } from '../lib/live.ts';
import {
  answerTo,
  MODEL,
  type ModelServer,
  SCRIPTED_KEY,
  type ScriptedReply,
  startModelServer,
} from '../lib/model-server.ts';
import { asksOf } from '../lib/tap.ts';

/** Thinks on the search's steps, caches the chat's prefix, and cuts a reply given 16 tokens. */
export function soundModel(): (body: unknown) => ScriptedReply {
  let chats = 0;
  return (body) => {
    const asks = asksOf(body);
    const slow = { headersAfterMs: 150, restAfterMs: 150 };
    if ((body as { max_tokens: number }).max_tokens === 16) {
      return { text: '', stop: 'max_tokens', thinkingTokens: 16, outputTokens: 16 };
    }
    if (asks === 'chat') {
      chats += 1;
      const cache = chats === 1 ? { cacheWrite: 1_800 } : { cacheRead: 1_800 };
      return { text: 'You watch nothing yet.', outputTokens: 12, ...cache, ...slow };
    }
    if (asks === 'other') return { text: 'ready' };
    return {
      text: answerTo(body),
      thinkingTokens: 5,
      inputTokens: 1_846,
      outputTokens: 171,
      ...slow,
    };
  };
}

/** What the person last wrote, of a chat's request; a tool's result is not theirs. */
export function lastAsked(body: unknown): string {
  type Part = { readonly type: string; readonly text?: string };
  const { messages } = body as { messages: { role: string; content: string | Part[] }[] };
  const texts = messages
    .filter((m) => m.role === 'user')
    .map((m) =>
      typeof m.content === 'string'
        ? m.content
        : (m.content.findLast((p) => p.type === 'text')?.text ?? ''),
    );
  return texts.findLast((t) => t !== '') ?? '';
}

export async function scripted(script: (body: unknown) => ScriptedReply = soundModel()): Promise<{
  readonly server: ModelServer;
  readonly endpoint: {
    readonly baseUrl: string;
    readonly model: string;
    readonly keyText: string;
    readonly prices: typeof CARD_PRICES;
  };
}> {
  const server = await startModelServer(script);
  const { baseUrl } = server;
  return {
    server,
    endpoint: { baseUrl, model: MODEL, keyText: SCRIPTED_KEY, prices: CARD_PRICES },
  };
}
