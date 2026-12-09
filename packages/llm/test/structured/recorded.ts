// The recorded exchanges of evals/wire as neutral replies, for the ladder's tests. The adapters are
// not in main yet, so this folds the recorded SSE itself, as little as these tests need: text, tool
// calls, the stop reason and usage. It is a test reader, not an adapter.
import { readFileSync } from 'node:fs';
import {
  type AssistantPart,
  type StopOutcome,
  toolCall,
  type Usage,
  type WireFailure,
  type WireReply,
  wireFailure,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';

type Obj = Record<string, unknown>;
const FIXTURES = new URL('../../../../evals/wire/fixtures/', import.meta.url);

export interface Recorded {
  /** The request body as recorded. */
  readonly body: Obj;
  readonly outcome: { readonly reply: WireReply } | { readonly failure: WireFailure };
}

const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null ? (v as Obj) : {});
const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);

function dataEvents(raw: string): Obj[] {
  return raw
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter((d) => d !== '[DONE]')
    .map((d) => obj(JSON.parse(d)));
}

function usage(input: number | null, output: number | null): Usage {
  return {
    'gen_ai.usage.input_tokens': input,
    'gen_ai.usage.cache_read.input_tokens': null,
    'gen_ai.usage.cache_write.input_tokens': null,
    'gen_ai.usage.output_tokens': output,
    'gen_ai.usage.reasoning.output_tokens': null,
  };
}

function messagesReply(events: Obj[]): WireReply {
  const blocks: { kind: string; id: string; name: string; text: string }[] = [];
  let stopReason = '';
  let u = usage(null, null);
  for (const e of events) {
    if (e.type === 'content_block_start') {
      const b = obj(e.content_block);
      blocks.push({
        kind: String(b.type),
        id: String(b.id ?? ''),
        name: String(b.name ?? ''),
        text: '',
      });
    } else if (e.type === 'content_block_delta') {
      const d = obj(e.delta);
      const block = blocks[Number(e.index)];
      if (block !== undefined) block.text += String(d.text ?? d.partial_json ?? '');
    } else if (e.type === 'message_delta') {
      stopReason = String(obj(e.delta).stop_reason);
      const mu = obj(e.usage);
      u = usage(num(mu.input_tokens), num(mu.output_tokens));
    }
  }
  const content: AssistantPart[] = blocks.map((b) =>
    b.kind === 'tool_use' ? toolCall(b.id, b.name, b.text) : { type: 'text', text: b.text },
  );
  const stop: StopOutcome =
    stopReason === 'max_tokens'
      ? { kind: 'truncated', limit: 'max_output_tokens' }
      : { kind: stopReason === 'tool_use' ? 'tool_use' : 'end_turn' };
  return fakeReply(content, { stop, usage: u, finishReasons: [stopReason] });
}

function chatReply(events: Obj[]): WireReply {
  let text = '';
  const calls: { id: string; name: string; args: string }[] = [];
  let finish = '';
  let u = usage(null, null);
  for (const e of events) {
    const choice = obj((e.choices as unknown[] | undefined)?.[0]);
    const delta = obj(choice.delta);
    if (typeof delta.content === 'string') text += delta.content;
    for (const tc of (delta.tool_calls as unknown[] | undefined) ?? []) {
      const t = obj(tc);
      const fn = obj(t.function);
      const i = Number(t.index);
      calls[i] ??= { id: '', name: '', args: '' };
      const call = calls[i];
      if (typeof t.id === 'string') call.id = t.id;
      if (typeof fn.name === 'string') call.name = fn.name;
      if (typeof fn.arguments === 'string') call.args += fn.arguments;
    }
    if (typeof choice.finish_reason === 'string') finish = choice.finish_reason;
    if (e.usage !== undefined) {
      const cu = obj(e.usage);
      u = usage(num(cu.prompt_tokens), num(cu.completion_tokens));
    }
  }
  const content: AssistantPart[] = [
    ...(text === '' ? [] : [{ type: 'text', text } as const]),
    ...calls.map((c) => toolCall(c.id, c.name, c.args)),
  ];
  const stop: StopOutcome =
    finish === 'length'
      ? { kind: 'truncated', limit: 'max_output_tokens' }
      : { kind: calls.length > 0 ? 'tool_use' : 'end_turn' };
  return fakeReply(content, { stop, usage: u, finishReasons: [finish] });
}

/** One recorded exchange: `anthropic/…` on the Messages wire, `anthropic-compat/…` on Chat Completions. */
export function recorded(path: string): Recorded {
  const file = obj(JSON.parse(readFileSync(new URL(path, FIXTURES), 'utf8')));
  const request = obj(file.request);
  const response = obj(file.response);
  const raw = ((response.chunks as { utf8: string }[] | undefined) ?? [])
    .map((c) => c.utf8)
    .join('');
  const status = Number(response.status);
  if (status !== 200) {
    const error = obj(obj(JSON.parse(raw)).error);
    return {
      body: obj(request.body),
      outcome: {
        failure: wireFailure('bad_request', {
          status,
          providerErrorType: typeof error.type === 'string' ? error.type : null,
          message: typeof error.message === 'string' ? error.message : null,
        }),
      },
    };
  }
  const events = dataEvents(raw);
  const reply = path.startsWith('anthropic/') ? messagesReply(events) : chatReply(events);
  return { body: obj(request.body), outcome: { reply } };
}
