// Text the harness cuts to a length (S§5.7 "Errors", S§5.15): scrubbed of the endpoint's key before
// the cut, so a key across the cut leaves nothing, and cut on a code-point boundary, so what is kept
// is always well-formed.
import { EndpointKey, toolCall, type WireAdapter } from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { cutText, defineTool, foldRun, refusal, runAgent } from '../src/index.ts';
import { agentOptions, drive, endpointFor, eventsOf, useFakeClock, withKey } from './helpers.ts';

beforeEach(useFakeClock);
afterEach(() => {
  vi.useRealTimers();
});

const SECRET = 'sk-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const SMILE = '😀';

describe('cutText', () => {
  it('keeps text within the cap as it is', () => {
    expect(cutText('short', 10)).toBe('short');
    expect(cutText('', 10)).toBe('');
  });

  it('never leaves half of a surrogate pair at the cut', () => {
    const text = `${'x'.repeat(9)}${SMILE}tail`;
    const out = cutText(text, 10);
    expect(out).toBe('x'.repeat(9));
    expect(out.isWellFormed()).toBe(true);
    expect(cutText(text, 11)).toBe(`${'x'.repeat(9)}${SMILE}`);
  });

  it('makes text that came in with a lone surrogate well formed', () => {
    expect(cutText('a\uD800b', 10).isWellFormed()).toBe(true);
  });

  it('scrubs the key before it cuts, wherever the key falls against the cut', () => {
    const key = new EndpointKey(SECRET);
    for (let before = 0; before <= 60; before++) {
      const out = cutText(`${'x'.repeat(before)}${SECRET}${'y'.repeat(100)}`, 50, key);
      expect(out.length).toBeLessThanOrEqual(50);
      for (let i = 0; i + 3 <= SECRET.length; i++) {
        if (out.includes(SECRET.slice(i, i + 3)) && before < 50) {
          // No run of three of the key's characters survives where the key started before the cut.
          expect.fail(`key run ${SECRET.slice(i, i + 3)} kept with ${before} characters before`);
        }
      }
    }
  });

  it('scrubs a long text that holds many copies of the key', () => {
    const key = new EndpointKey(SECRET);
    const text = `${SECRET} `.repeat(500);
    const out = cutText(text, 500, key);
    expect(out).toBe('[REDACTED] '.repeat(500).slice(0, 500));
  });
});

describe('cuts in the harness', () => {
  it('cuts an adapter error on a code-point boundary', async () => {
    // "the adapter threw: " is 19 characters: the smile straddles character 500.
    const throwing: WireAdapter = {
      wire: 'chat_completions',
      call: () => Promise.reject(new Error(`${'x'.repeat(480)}${SMILE}${'z'.repeat(50)}`)),
    };
    const endpoint = { ...endpointFor(new FakeAdapter()), adapter: throwing };
    const result = await drive(runAgent(agentOptions(endpoint)));
    const message = eventsOf(result.events, 'model_call')[0]?.failure?.message ?? '';
    expect(message.length).toBeLessThanOrEqual(500);
    expect(message.isWellFormed()).toBe(true);
  });

  it('leaves nothing of a key that an adapter error holds across the cut', async () => {
    const throwing: WireAdapter = {
      wire: 'chat_completions',
      call: () => Promise.reject(new Error(`${'x'.repeat(476)}${SECRET}`)),
    };
    const endpoint = withKey({ ...endpointFor(new FakeAdapter()), adapter: throwing }, SECRET);
    const result = await drive(runAgent(agentOptions(endpoint)));
    const message = eventsOf(result.events, 'model_call')[0]?.failure?.message ?? '';
    expect(message).not.toContain('sk-');
  });

  it('scrubs a tool error before it cuts it, so a key across the cut leaves nothing', async () => {
    const thrower = defineTool({
      definition: {
        name: 'boom',
        description: 'x',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({}),
      execute: () => {
        // 495 characters, then the key: only "sk-AB" would be left by a cut made first.
        throw new Error(`${'x'.repeat(495)}${SECRET}`);
      },
    });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('b1', 'boom', '{}')]) },
      { reply: fakeReply('done') },
    ]);
    const endpoint = withKey(endpointFor(fake), SECRET);
    const result = await drive(runAgent(agentOptions(endpoint, { tools: [thrower] })));
    const content = result.toolCalls[0]?.content ?? '';
    expect(content).not.toContain('sk-A');
    expect(JSON.stringify(fake.calls[1]?.request.messages)).not.toContain('sk-A');
  });

  it('cuts a tool error on a code-point boundary', async () => {
    const thrower = defineTool({
      definition: {
        name: 'boom',
        description: 'x',
        inputSchema: { type: 'object' },
        strict: false,
      },
      schema: z.object({}),
      execute: () => {
        throw new Error(`${'x'.repeat(499)}${SMILE}`);
      },
    });
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('b1', 'boom', '{}')]) },
      { reply: fakeReply('done') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake), { tools: [thrower] })));
    const message: string = JSON.parse(result.toolCalls[0]?.content ?? '{}').message;
    expect(message).toBe('x'.repeat(499));
    expect(message.isWellFormed()).toBe(true);
  });

  it('cuts what a refusal saw, and a quoted name, on a code-point boundary', async () => {
    const saw = refusal('code', `${'x'.repeat(498)}${SMILE}${'y'.repeat(10)}`, 'Try again.');
    expect(saw.whatTheEngineSaw.isWellFormed()).toBe(true);
    expect(saw.whatTheEngineSaw.length).toBeLessThanOrEqual(500);
    const fake = new FakeAdapter([
      { reply: fakeReply([toolCall('u1', `${'n'.repeat(79)}${SMILE}more`, '{}')]) },
      { reply: fakeReply('ok') },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const r = result.toolCalls[0]?.refusal;
    expect(r?.code).toBe('unknown_tool');
    expect(r?.whatTheEngineSaw.isWellFormed()).toBe(true);
  });

  it('folds provider strings cut to their columns on a code-point boundary', async () => {
    const fake = new FakeAdapter([
      { reply: fakeReply('done', { responseModel: `${'m'.repeat(199)}${SMILE}` }) },
    ]);
    const result = await drive(runAgent(agentOptions(endpointFor(fake))));
    const { steps } = foldRun(result.events, { runId: 1, profileId: 1, stepId: (i) => i + 1 });
    const model =
      steps[0]?.['gen_ai.operation.name'] === 'chat' ? steps[0]['gen_ai.response.model'] : null;
    expect(model).toBe('m'.repeat(199));
  });
});
