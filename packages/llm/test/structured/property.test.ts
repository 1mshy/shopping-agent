// Property tests, seeded so a failure reproduces: random valid values of a few schemas rendered in
// the reply shape of every rung come back exactly; random corruptions never come back as a value
// that fails the schema.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { askStructured, type Message, toolCall, type WireReply } from '../../src/index.ts';
import type { FakeStep } from '../../src/testing.ts';
import { fakeReply } from '../../src/testing.ts';
import { EVERY_RUNG, harness } from './helpers.ts';

/** mulberry32: a small seeded generator. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)] as T;
  return { next, int, pick };
}
type Rng = ReturnType<typeof rng>;

const CHARS = [
  'a',
  'Z',
  '0',
  ' ',
  '"',
  '\\',
  '{',
  '}',
  '[',
  ']',
  ',',
  ':',
  '`',
  '\n',
  'é',
  '😀',
  '/',
];
const str = (r: Rng) => Array.from({ length: r.int(0, 12) }, () => r.pick(CHARS)).join('');
const num = (r: Rng) => (r.next() < 0.5 ? r.int(-1e6, 1e6) : (r.next() - 0.5) * 1e6) + 0;

const SCHEMAS = [
  {
    name: 'listing',
    schema: z.object({
      name: z.string(),
      count: z.int(),
      tags: z.array(z.enum(['new', 'used', 'refurb'])),
      note: z.string().nullable(),
      price: z.number(),
    }),
    gen: (r: Rng) => ({
      name: str(r),
      count: r.int(-1000, 1000) + 0,
      tags: Array.from({ length: r.int(0, 3) }, () => r.pick(['new', 'used', 'refurb'] as const)),
      note: r.next() < 0.5 ? null : str(r),
      price: num(r),
    }),
  },
  {
    name: 'verdicts',
    schema: z.array(z.object({ id: z.string(), ok: z.boolean() })),
    gen: (r: Rng) =>
      Array.from({ length: r.int(0, 5) }, () => ({ id: str(r), ok: r.next() < 0.5 })),
  },
  {
    name: 'nested',
    schema: z.object({
      a: z.object({ b: z.object({ c: z.number(), d: z.array(z.int()) }) }),
      flag: z.boolean(),
    }),
    gen: (r: Rng) => ({
      a: { b: { c: num(r), d: Array.from({ length: r.int(0, 4) }, () => r.int(-50, 50) + 0) } },
      flag: r.next() < 0.5,
    }),
  },
] as const;

const MESSAGES: readonly Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Go.' }] }];

/** The text a rung's reply carries for a value: wrapped where the rung wraps a non-object root. */
function render(r: Rng, rung: string, value: unknown): string {
  const wrapped = rung !== 'text' && Array.isArray(value) ? { items: value } : value;
  const json = r.next() < 0.5 ? JSON.stringify(wrapped) : JSON.stringify(wrapped, null, 2);
  if (rung !== 'text') return json;
  switch (r.int(0, 3)) {
    case 0:
      return json;
    case 1:
      return `\`\`\`json\n${json}\n\`\`\``;
    case 2:
      return `Here is the answer:\n${json}\nThat is all.`;
    default:
      return `Sure.\n\n\`\`\`\n${json}\n\`\`\`\nAnything else?`;
  }
}

function replyOf(rung: string, text: string, name: string, stop?: WireReply['stop']): WireReply {
  const overrides = stop === undefined ? {} : { stop };
  return rung === 'tool'
    ? fakeReply([toolCall('c1', name, text)], overrides)
    : fakeReply(text, overrides);
}

function corrupt(r: Rng, text: string): string {
  const at = r.int(0, Math.max(0, text.length - 1));
  switch (r.int(0, 5)) {
    case 0:
      return text.slice(0, at) + text.slice(at + 1);
    case 1:
      return (
        text.slice(0, at) +
        r.pick(['{', '}', '[', ']', '"', ',', ':', '0', 'a', '\\', 'null']) +
        text.slice(at)
      );
    case 2:
      return text.slice(0, at);
    case 3:
      return text.replace(/"[^"\\]*"/, r.pick(['1', 'null', '[]', '{}', 'true']));
    case 4:
      return text.replace(/-?\d+(\.\d+)?(e[+-]?\d+)?/, r.pick(['"1"', 'null', '1.5', '[]']));
    default:
      return r.pick(['', 'no', '[]', '{}', '{"items":{}}', '{"value":[]}', 'null']);
  }
}

describe('property: the ladder returns exactly the value sent, on every rung', () => {
  it('for random valid values (seeded)', async () => {
    const r = rng(20261208);
    for (let i = 0; i < 400; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const value = s.gen(r);
      const text = render(r, rung.rung, value);
      const h = harness(
        [{ reply: replyOf(rung.rung, text, s.name) }],
        rung.capabilities,
        rung.wire,
      );
      const out = await askStructured({
        name: s.name,
        schema: s.schema as z.ZodType,
        wire: rung.wire,
        capabilities: rung.capabilities,
        system: [],
        messages: MESSAGES,
        call: h.call,
      });
      expect({ i, rung: rung.label, text, out }).toMatchObject({
        i,
        out: { ok: true, value, repaired: false },
      });
    }
  });
});

describe('property: a corrupted reply never comes back as a value that fails the schema', () => {
  it('for random corruptions of both replies (seeded)', async () => {
    const r = rng(7);
    let returned = 0;
    for (let i = 0; i < 600; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const steps: FakeStep[] = [0, 1].map(() => {
        const text = corrupt(r, render(r, rung.rung, s.gen(r)));
        const stop =
          r.next() < 0.1 ? ({ kind: 'truncated', limit: 'max_output_tokens' } as const) : undefined;
        return { reply: replyOf(rung.rung, text, s.name, stop) };
      });
      const h = harness(steps, rung.capabilities, rung.wire);
      const out = await askStructured({
        name: s.name,
        schema: s.schema as z.ZodType,
        wire: rung.wire,
        capabilities: rung.capabilities,
        system: [],
        messages: MESSAGES,
        call: h.call,
      });
      expect(h.fake.calls.length).toBeLessThanOrEqual(2);
      if (out.ok) {
        returned++;
        expect({ i, ok: s.schema.safeParse(out.value).success }).toEqual({ i, ok: true });
      }
    }
    // Some corruptions leave a valid value (a deleted space); the property must have been exercised.
    expect(returned).toBeGreaterThan(0);
  });
});
