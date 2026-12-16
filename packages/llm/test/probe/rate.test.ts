// Step 2's `outputTokensPerSecond` is a measurement or null. A figure stands only over a usable
// interval: at least 16 output tokens by the provider's own usage, streamed over at least 250 ms
// from the first content (or reasoning) delta to the last one (two deltas at distinct times, so
// an end held back after the last delta does not count), on the adapters' monotonic clock
// (`performance.now()`). The live run that showed the defect reported 96,773.8
// tokens per second for a 16-token reply whose chunks arrived together.
import { describe, expect, it } from 'vitest';
import {
  EndpointKey,
  type ProbeResult,
  probeEndpoint,
  type WireReply,
  wireFailure,
} from '../../src/index.ts';
import { rate } from '../../src/probe/common.ts';
import { fakeReply } from '../../src/testing.ts';
import {
  chatServer,
  compatRoute,
  lastUserText,
  MODEL,
  messagesRoute,
  type Reply,
  recorded,
  routed,
  type Seen,
} from './helpers.ts';

const KEY = 'test-key-not-a-real-key-0123456789';

function ok(r: ProbeResult) {
  if (!r.ok) throw new Error(`the probe failed: ${r.reason} ${r.message}`);
  return r;
}

const isCount = (req: Seen) =>
  req.method === 'POST' && req.body !== null && lastUserText(req.body).startsWith('Count');

type Count = Reply | ((req: Seen) => Reply);
const answer = (count: Count, rest: (req: Seen) => Reply) => (req: Seen) =>
  isCount(req) ? (typeof count === 'function' ? count(req) : count) : rest(req);

/** The figure step 2 left, on the Messages wire, its count request answered by `count`. */
async function messagesRate(count: Count): Promise<number | null> {
  const r = ok(
    await probeEndpoint({
      wire: 'anthropic_messages',
      baseUrl: 'https://api.anthropic.com/v1',
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch: routed(answer(count, messagesRoute)),
      prefill: false,
    }),
  );
  // Step 2 read a reply: the null below is the rule's, not a failed request.
  expect(r.steps[1]?.exchanges[0]?.outcome).toBe('reply');
  expect(r.steps[1]?.flags.outputTokensPerSecond).toBe(r.capabilities.outputTokensPerSecond);
  return r.capabilities.outputTokensPerSecond;
}

/** The same on the Chat Completions wire (a loopback server, as recorded.test.ts does). */
async function chatRate(
  count: Count,
  rest: (req: Seen) => Reply = compatRoute,
): Promise<number | null> {
  const r = ok(
    await probeEndpoint({
      wire: 'chat_completions',
      baseUrl: 'http://127.0.0.1:8/v1',
      model: MODEL,
      key: new EndpointKey(KEY),
      fetch: routed(answer(count, rest)),
      prefill: false,
    }),
  );
  expect(r.steps[1]?.exchanges[0]?.outcome).toBe('reply');
  expect(r.steps[1]?.flags.outputTokensPerSecond).toBe(r.capabilities.outputTokensPerSecond);
  return r.capabilities.outputTokensPerSecond;
}

const text = (c: string | Uint8Array | undefined) =>
  typeof c === 'string' ? c : new TextDecoder().decode(c);

/** Haiku 5.5's recorded 16-token Messages stream, cut into chunks at event boundaries. */
function messagesStream(): { head: string; second: string; tail: string } {
  const chunks = recorded('anthropic', 'messages-stream-max-tokens').chunks ?? [];
  expect(chunks).toHaveLength(2);
  const [first, rest] = [text(chunks[0]), text(chunks[1])];
  const cut = rest.indexOf('\n\n') + 2;
  // The first chunk holds message_start and the first delta; the second, the second delta first.
  expect(first).toContain('"text":"1 2 3 4 "');
  expect(rest.slice(0, cut)).toContain('"text":"5 6 7 8 "');
  return { head: first, second: rest.slice(0, cut), tail: rest.slice(cut) };
}

/**
 * 16 tokens with the last delta 300 ms after the first: 53.3 per second, slower only by the
 * machine's delays.
 */
const PACED_MS = 300;
const expectPaced = (tps: number | null) => {
  expect(tps).not.toBeNull();
  // Within +2% (a timer firing a few ms early) and -50% (a loaded machine) of 16 / 0.3 s.
  expect(tps).toBeGreaterThanOrEqual(16 / ((2 * PACED_MS) / 1000));
  expect(tps).toBeLessThanOrEqual((16 / (PACED_MS / 1000)) * 1.02);
};

describe('the rate on the Messages wire', () => {
  it('is null for chunks that arrive together', async () => {
    const { head, second, tail } = messagesStream();
    const headers = { 'content-type': 'text/event-stream' };
    // The recording's two chunks back to back, and the whole stream in one chunk.
    expect(await messagesRate(recorded('anthropic', 'messages-stream-max-tokens'))).toBeNull();
    expect(await messagesRate({ headers, chunks: [head + second + tail] })).toBeNull();
  });

  it('is null at the pace Haiku 5.5 was recorded at (two chunks 47 ms apart)', async () => {
    expect(
      await messagesRate(recorded('anthropic', 'messages-stream-max-tokens', true)),
    ).toBeNull();
  });

  it('is measured from a paced stream', async () => {
    const { head, second, tail } = messagesStream();
    const tps = await messagesRate({
      headers: { 'content-type': 'text/event-stream' },
      chunks: [head, second, tail],
      delaysMs: [0, PACED_MS, 0],
    });
    expectPaced(tps);
  });
});

describe('the rate on the Chat Completions wire', () => {
  it('is null for chunks that arrive together', async () => {
    expect(await chatRate(recorded('anthropic-compat', 'stream-max-tokens'))).toBeNull();
    const chunks = recorded('anthropic-compat', 'stream-max-tokens').chunks ?? [];
    expect(await chatRate({ chunks: [chunks.map(text).join('')] })).toBeNull();
  });

  it('is null at the pace the compatibility endpoint was recorded at', async () => {
    expect(await chatRate(recorded('anthropic-compat', 'stream-max-tokens', true))).toBeNull();
  });

  it('is measured from a paced stream', async () => {
    // Chunks: the role and "1 2 3 4 ", then "5 6 7 8 ", then the finish with usage and [DONE].
    const tps = await chatRate({
      ...recorded('anthropic-compat', 'stream-max-tokens'),
      delaysMs: [0, PACED_MS, 0],
    });
    expectPaced(tps);
  });

  it('is null without the usage that counts the tokens, however paced', async () => {
    // The synthetic server's chunks: the role, "1 2 3 4 5 6 7 8 ", the finish, [DONE]; no usage.
    const server = chatServer({ model: MODEL, reasoning: null, usageInStream: false });
    const tps = await chatRate((req) => ({ ...server(req), delaysMs: [0, 0, 200, 200] }), server);
    expect(tps).toBeNull();
  });
});

describe('the rule, on a reply', () => {
  /**
   * A reply whose adapter-computed figure is the live run's, to show it is not taken as is, and
   * whose end comes a second after its last delta, to show the end is not used.
   */
  const reply = (
    output: number | null,
    lastTokenMs: number | undefined,
    firstTokenMs: number | null,
  ): { ok: true; reply: WireReply } => {
    const base = fakeReply('1 2 3 4 5 6 7 8 ');
    const timing = {
      durationMs: (lastTokenMs ?? 0) + 1000,
      firstTokenMs,
      outputTokensPerSecond: 96_773.8,
      ...(lastTokenMs === undefined ? {} : { lastTokenMs }),
    };
    return {
      ok: true,
      reply: { ...base, usage: { ...base.usage, 'gen_ai.usage.output_tokens': output }, timing },
    };
  };

  it('measures 16 tokens over 250 ms or more', () => {
    expect(rate(reply(16, 500, 250))).toBe(64);
    expect(rate(reply(16, 1250, 250))).toBe(16);
    expect(rate(reply(40, 2000, 0))).toBe(20);
  });

  it('is null below 250 ms, at zero, or for a negative interval', () => {
    expect(rate(reply(16, 499, 250))).toBeNull();
    expect(rate(reply(16, 250.2, 250))).toBeNull();
    expect(rate(reply(16, 250, 250))).toBeNull();
    expect(rate(reply(16, 200, 250))).toBeNull();
    expect(rate(reply(16, Number.NaN, 250))).toBeNull();
    expect(rate(reply(16, Number.POSITIVE_INFINITY, 250))).toBeNull();
  });

  it('is null below 16 output tokens, or without the usage that counts them', () => {
    expect(rate(reply(15, 5000, 250))).toBeNull();
    expect(rate(reply(2, 5000, 250))).toBeNull();
    expect(rate(reply(0, 5000, 250))).toBeNull();
    expect(rate(reply(null, 5000, 250))).toBeNull();
    expect(rate(reply(16.5, 5000, 250))).toBeNull();
  });

  it('is null for a reply that was not streamed, with no last delta, and for a failure', () => {
    expect(rate(reply(16, 5000, null))).toBeNull();
    expect(rate(reply(16, undefined, 250))).toBeNull();
    expect(rate({ ok: false, failure: wireFailure('server_error', { status: 500 }) })).toBeNull();
  });
});
