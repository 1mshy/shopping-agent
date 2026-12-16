// The fix round on the review of PR 77 (P2-H1), the ladder's part: the mutants that survived it.
// - The joined text parts beside a tool call are a candidate of their own: two parts that read as
//   no value alone can give one together.
// - A text part beside a call that is too long to read, or that holds a value the number rule
//   refuses, is a conflict.
// - A batch of no ids checks its name as any ask does.
// - An inert group is decided exactly as before when the JSON parse is skipped for a group that
//   cannot be a number (extract.ts `maskInert`).
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  askStructuredBatch,
  EXTRACT_LIMITS,
  extractJson,
  type StructuredCallRequest,
  toolCall,
  type WireReply,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import { CC_TOOL } from './helpers.ts';

const text = (t: string) => ({ type: 'text' as const, text: t });

/** Asks on the forced tool rung; every call gets the same reply. */
async function onTool(reply: WireReply, schema: z.ZodType = z.object({ price: z.number() })) {
  const requests: StructuredCallRequest[] = [];
  const out = await askStructured({
    name: 'x',
    schema,
    wire: 'chat_completions',
    capabilities: CC_TOOL,
    system: [],
    messages: [],
    call: async (request) => {
      requests.push(request);
      return { ok: true as const, reply };
    },
  });
  return { out, requests };
}

describe('a text beside the tool call', () => {
  it('two parts that give a value only joined are a conflict: "Price: [" and "19.99]"', async () => {
    // Alone, neither part reads as a value; joined, they read as [19.99].
    expect(extractJson('Price: [')).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(extractJson('19.99]')).toMatchObject({ ok: false, reason: 'ambiguous' });
    expect(extractJson('Price: [19.99]')).toEqual({ ok: true, value: [19.99] });
    const reply = fakeReply([
      text('Price: ['),
      text('19.99]'),
      toolCall('1', 'x', '{"price":19.99}'),
    ]);
    const { out, requests } = await onTool(reply);
    expect(requests).toHaveLength(2);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    // The same two parts as plain prose stay fine.
    const prose = fakeReply([
      text('Price: '),
      text('as asked.'),
      toolCall('1', 'x', '{"price":1}'),
    ]);
    expect((await onTool(prose)).out).toMatchObject({ ok: true, value: { price: 1 } });
  });

  it('a part too long to read is a conflict', async () => {
    const long = text(`Note: ${'a'.repeat(EXTRACT_LIMITS.maxChars)}`);
    expect(extractJson(long.text)).toEqual({ ok: false, reason: 'too_large' });
    const { out, requests } = await onTool(fakeReply([long, toolCall('1', 'x', '{"price":1}')]));
    expect(requests).toHaveLength(2);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
  });

  it('a part whose value the number rule refuses is a conflict', async () => {
    const refused = text('{"price": 1.0000000000000001}');
    expect(extractJson(refused.text)).toEqual({ ok: false, reason: 'inexact_number' });
    const { out, requests } = await onTool(fakeReply([refused, toolCall('1', 'x', '{"price":1}')]));
    expect(requests).toHaveLength(2);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
  });
});

describe('a batch of no ids', () => {
  it('checks the name as any ask does, and makes no call', async () => {
    let calls = 0;
    const ask = (name: string) =>
      askStructuredBatch({
        name,
        batch: { item: z.object({ id: z.string() }), idKey: 'id', ids: [] },
        wire: 'chat_completions',
        capabilities: CC_TOOL,
        system: [],
        messages: [],
        call: async () => {
          calls += 1;
          throw new Error('no call is made');
        },
      });
    await expect(ask('not a name')).rejects.toThrow(RangeError);
    await expect(ask('x'.repeat(65))).rejects.toThrow(RangeError);
    await expect(ask('verdicts')).resolves.toMatchObject({ complete: true, items: [] });
    expect(calls).toBe(0);
  });
});

describe('an inert group, when the parse is skipped for a group that cannot be a number', () => {
  it.each([
    ['[1e5]', false],
    ['[ 1e5]', false],
    ['[\t-2E3 ]', false],
    ['[0e0]', false],
    ['[e5]', true],
    ['[x1e5]', true],
    ['[1e5 x]', true],
    ['[- 1e5]', true],
    ['[+1e5]', true],
    ['[2m]', true],
  ])('%j inert: %s', (group, inert) => {
    // With a preamble an inert group is blanked, so the JSON value after it is read.
    const read = extractJson(`See ${group}. {"a": 1}`);
    expect(read.ok, group).toBe(inert);
  });
});

describe('the number rule, counted by a scan', () => {
  /** The rule as it was written before (regular expressions; quadratic on long zero runs). */
  function oracle(token: string): boolean {
    const digits = (token.replace('-', '').split(/[eE]/)[0] ?? '')
      .replace('.', '')
      .replace(/^0+/, '')
      .replace(/0+$/, '');
    const n = Math.abs(Number(token));
    return (
      digits.length <= 15 &&
      Number.isFinite(n) &&
      n <= Number.MAX_SAFE_INTEGER &&
      (digits === '' || n >= 2.2250738585072014e-308)
    );
  }

  /** xorshift32: the same tokens on every machine. */
  function rng(seed: number) {
    let s = seed >>> 0 || 1;
    return (n: number) => {
      s ^= s << 13;
      s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5;
      s >>>= 0;
      return s % n;
    };
  }

  it('agrees with the rule as it was written on 20,000 random number literals', () => {
    const r = rng(77);
    const digits = (n: number, zeroish: boolean) =>
      Array.from({ length: n }, () => (zeroish && r(2) === 0 ? '0' : String(r(10)))).join('');
    const disagree: string[] = [];
    for (let k = 0; k < 20_000; k++) {
      const zeroish = r(2) === 0;
      const int = r(4) === 0 ? '0' : `${1 + r(9)}${digits(r(20), zeroish)}`;
      const frac = r(2) === 0 ? '' : `.${digits(1 + r(20), zeroish)}`;
      const exp =
        r(3) === 0 ? '' : `${r(2) ? 'e' : 'E'}${['', '+', '-'][r(3)]}${digits(1 + r(3), false)}`;
      const token = `${r(2) ? '-' : ''}${int}${frac}${exp}`;
      const read = extractJson(`[${token}]`);
      const ok = read.ok;
      if (ok !== oracle(token)) disagree.push(token);
      if (!ok) expect(read, token).toEqual({ ok: false, reason: 'inexact_number' });
    }
    expect(disagree).toEqual([]);
  });
});
