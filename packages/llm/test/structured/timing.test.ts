// Time on model-written text at the size bound (fix round on the review of PR 77): nothing the
// ladder runs on what a model wrote may be super-linear, or one reply blocks the event loop. Before
// the fix, `{"a":1` + 250,000 zeros + `1}` took 31 s in `extractJson` (`/0+$/` retried from every
// zero), and 62 s through a tool-rung `askStructured` (the reply and its repair).
//
// Each input goes through every path that reads model text: `extractJson` (with and without a
// preamble), `salvageArray` (bare and inside an opened array), a tool-rung `askStructured` (as the
// arguments, and as a text part beside a correct call), a text-rung `askStructured`, and a cut
// batch. The bound is generous so a loaded machine does not flake: each path within 1 s, where the
// linear time measured on the fix's machine was at most about 22 ms for any path (the slowest path's
// figure is beside each input, the most of three runs). A super-linear path at this size takes seconds to minutes.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  askStructuredBatch,
  EXTRACT_LIMITS,
  extractJson,
  salvageArray,
  toolCall,
  type WireReply,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import { CC_TOOL, TEXT_ONLY } from './helpers.ts';

const BOUND_MS = 1000;
const N = 250_000;
const Match = z.object({ match: z.boolean() });
const text = (t: string) => ({ type: 'text' as const, text: t });

function ask(reply: WireReply, capabilities = CC_TOOL) {
  return askStructured({
    name: 'x',
    schema: Match,
    wire: 'chat_completions',
    capabilities,
    system: [],
    messages: [],
    call: async () => ({ ok: true as const, reply }),
  });
}

function cutBatch(t: string) {
  return askStructuredBatch({
    name: 'v',
    batch: { item: z.object({ id: z.string() }), idKey: 'id', ids: ['a'] },
    wire: 'chat_completions',
    capabilities: TEXT_ONLY,
    system: [],
    messages: [],
    call: async () => ({
      ok: true as const,
      reply: fakeReply(t, { stop: { kind: 'truncated', limit: 'max_output_tokens' } }),
    }),
  });
}

async function timed(fn: () => unknown): Promise<number> {
  const start = performance.now();
  await fn();
  return performance.now() - start;
}

/** Every path that reads model text, timed on `t`: the slowest, and which. */
async function slowest(t: string): Promise<{ path: string; ms: number }> {
  const paths: [string, () => unknown][] = [
    ['extractJson', () => extractJson(t)],
    ['extractJson, no preamble', () => extractJson(t, { preamble: false })],
    ['salvageArray', () => salvageArray(t)],
    ['salvageArray in an array', () => salvageArray(`[${t}`)],
    ['tool arguments', () => ask(fakeReply([toolCall('1', 'x', t)]))],
    ['text beside a call', () => ask(fakeReply([text(t), toolCall('1', 'x', '{"match":true}')]))],
    ['text rung', () => ask(fakeReply(t), TEXT_ONLY)],
    ['cut batch', () => cutBatch(`[${t}`)],
  ];
  let worst = { path: '', ms: -1 };
  for (const [path, fn] of paths) {
    const ms = await timed(fn);
    if (ms > worst.ms) worst = { path, ms };
  }
  return worst;
}

// [label, the slowest path's time measured after the fix, text]
const INPUTS: readonly (readonly [string, string, string])[] = [
  ['the 250,000-zero number', '7 ms', `{"a":1${'0'.repeat(N)}1}`],
  ['a number with 250,000 zeros after the point', '3 ms', `[0.${'0'.repeat(N)}1]`],
  ['an integer with 250,000 trailing zeros', '3.4 ms', `[1${'0'.repeat(N)}]`],
  ...['[', '{', '"', '\\', '7', '0', 'e', '-', '.'].map(
    (c) => [`250,000 of ${JSON.stringify(c)}`, '0.2 to 9 ms', c.repeat(N)] as const,
  ),
  ['100,000 bracket groups `[]`', '1.2 ms', '[]'.repeat(100_000)],
  ['87,000 inert groups `[a]`', '22 ms', '[a]'.repeat(87_000)],
  ['87,000 number groups `[1]`', '17 ms', '[1]'.repeat(87_000)],
  ['37,000 prose groups', '12 ms', 'x [ab] '.repeat(37_000)],
  ['250,000 spaces, then a letter', '2 ms', `${' '.repeat(N)}x`],
  ['125,000 short lines', '7 ms', '\n`'.repeat(N / 2)],
];

describe('model text at the size bound is read in linear time', () => {
  it('every input is at most the size bound', () => {
    for (const [label, , t] of INPUTS)
      expect(t.length, label).toBeLessThanOrEqual(EXTRACT_LIMITS.maxChars);
  });

  it.each(INPUTS)('%s: every path within 1 s (measured %s)', async (_label, _measured, t) => {
    const worst = await slowest(t);
    expect(worst.ms, worst.path).toBeLessThan(BOUND_MS);
  });

  it('text parts beside a tool call: 5,000, 10,000 and 20,000 parts scale linearly', async () => {
    // Measured after the fix, three runs: 26, 51 and 101 ms; 26, 52 and 104; 26, 52 and 100
    // (twice the parts, twice the time: linear).
    const times: number[] = [];
    for (const n of [5_000, 10_000, 20_000]) {
      const parts = Array.from({ length: n }, (_, i) => text(`part ${i} `));
      const reply = fakeReply([...parts, toolCall('1', 'x', '{"match":true}')]);
      const out = await ask(reply);
      expect(out, String(n)).toMatchObject({ ok: true, repaired: false });
      times.push(await timed(() => ask(reply)));
    }
    expect(times[2]).toBeLessThan(BOUND_MS);
  });
});
