// The test helpers of packages/llm are a subpath export (`@agentic-dasher/llm/testing`), kept out
// of the main entry. This imports both by package name from another workspace package, so the
// `exports` map is exercised as a consumer sees it.
import * as llm from '@agentic-dasher/llm';
import { FakeAdapter, fakeReply } from '@agentic-dasher/llm/testing';
import { UNKNOWN_CAPABILITIES } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';

describe('@agentic-dasher/llm/testing', () => {
  it('resolves by package name and serves a scripted reply', async () => {
    const fake = new FakeAdapter([{ reply: fakeReply('ready') }]);
    const result = await fake.call(
      {
        baseUrl: 'http://127.0.0.1:1/v1',
        model: 'm',
        key: null,
        capabilities: UNKNOWN_CAPABILITIES,
      },
      {
        system: [],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply: ready.' }] }],
        tools: [],
        toolChoice: { type: 'auto' },
        output: null,
        effort: 'low',
        maxOutputTokens: 16,
        cachePrefix: false,
        signal: new AbortController().signal,
        deadlineAt: Date.now() + 1000,
      },
    );
    expect(result.ok && llm.textOf(result.reply.content)).toBe('ready');
  });

  it('is not in the main entry', () => {
    expect('FakeAdapter' in llm).toBe(false);
    expect('fakeReply' in llm).toBe(false);
  });
});
