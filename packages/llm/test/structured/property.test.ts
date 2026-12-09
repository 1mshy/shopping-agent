// Property tests, seeded so a failure reproduces: random valid values of a few schemas rendered in
// the reply shape of every rung come back exactly; random corruptions never come back as a value
// that fails the schema; a reply with no single answer is never read; and a batch returns exactly
// what its answers said, per id, by rules written out here apart from the implementation.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  askStructuredBatch,
  type Message,
  toolCall,
  type WireReply,
} from '../../src/index.ts';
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

/** JSON with object keys sorted: likeness as the model sent it. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
  if (typeof v === 'object' && v !== null) {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}

/** A reply that holds no answer the ladder may take: unclosed, mis-closed, two that differ. */
function breaking(r: Rng, rung: string, json: string, other: string, name: string): WireReply {
  const last = json.trimEnd().length - 1;
  const closer = json[last] === '}' ? ']' : '}';
  const kind = r.int(0, rung === 'tool' ? 1 : 3);
  if (rung === 'tool' && kind === 1) {
    return fakeReply([toolCall('c1', name, json), toolCall('c2', name, other)]);
  }
  const text =
    kind === 0
      ? json.slice(0, last)
      : kind === 1
        ? `${json.slice(0, last)}${closer}`
        : kind === 2
          ? `${json}\nor perhaps\n${other}`
          : `${json.slice(0, last)}, "alt": ${other}`;
  return replyOf(rung, text, name);
}

describe('property: what is returned is what the model answered, or nothing', () => {
  it('a reply with no single answer is never read; the repair comes back exactly (seeded)', async () => {
    const r = rng(42);
    for (let i = 0; i < 500; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const wrap = (v: unknown) => (rung.rung !== 'text' && Array.isArray(v) ? { items: v } : v);
      const first = s.gen(r);
      let other = s.gen(r);
      while (canon(other) === canon(first)) other = s.gen(r);
      const second = s.gen(r);
      const bad = breaking(
        r,
        rung.rung,
        JSON.stringify(wrap(first)),
        JSON.stringify(wrap(other)),
        s.name,
      );
      const good = replyOf(rung.rung, render(r, rung.rung, second), s.name);
      const h = harness([{ reply: bad }, { reply: good }], rung.capabilities, rung.wire);
      const out = await askStructured({
        name: s.name,
        schema: s.schema as z.ZodType,
        wire: rung.wire,
        capabilities: rung.capabilities,
        system: [],
        messages: MESSAGES,
        call: h.call,
      });
      expect({ i, rung: rung.label, out }).toMatchObject({
        i,
        out: { ok: true, value: second, repaired: true },
      });
    }
  });
});

// ---- Batches ----

const Item = z.object({
  id: z.string(),
  ok: z.boolean(),
  note: z.string().transform((t) => t.length),
});
const POOL = ['a', 'b', 'c', '__proto__', 'constructor', 'toString', 'x"y', 'é'];
type Raw = Record<string, unknown>;

/** One answer's elements: per id omitted, valid, invalid, given twice alike or differently. */
function answer(r: Rng, ids: readonly string[]): Raw[] {
  const els: Raw[] = [];
  const valid = (id: string): Raw => ({ id, ok: r.next() < 0.5, note: str(r) });
  for (const id of ids) {
    const roll = r.next();
    if (roll < 0.2) continue;
    if (roll < 0.65) els.push(valid(id));
    else if (roll < 0.75) els.push({ id, ok: 'maybe', note: '' });
    else if (roll < 0.85) {
      const one = valid(id);
      els.push(one, { ...one });
    } else els.push(valid(id), valid(id));
  }
  if (r.next() < 0.2) els.push(valid(r.pick(['zz', 'hasOwnProperty'])));
  for (let i = els.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [els[i], els[j]] = [els[j] as Raw, els[i] as Raw];
  }
  return els;
}

type Status = Map<string, { raw: string; value: unknown } | 'bad'>;

/** The per-id reading of one answer, written out from the rules, not from the implementation. */
function statusOf(els: readonly Raw[], ids: readonly string[]): Status {
  const out: Status = new Map();
  for (const id of ids) {
    const mine = els.filter((e) => e.id === id);
    if (mine.length === 0) continue;
    const parsed = mine.map((e) => Item.safeParse(e));
    const raws = new Set(mine.map(canon));
    if (parsed.some((p) => !p.success) || raws.size > 1) out.set(id, 'bad');
    else out.set(id, { raw: canon(mine[0]), value: parsed[0]?.data });
  }
  return out;
}

/** The array text, and where each element starts, in the shape the rung reads. */
function arrayText(r: Rng, rung: string, els: readonly Raw[], decoy: readonly Raw[]) {
  const parts = els.map((e) => JSON.stringify(e));
  const decoyText = JSON.stringify(decoy);
  const where = rung === 'text' ? 0 : r.int(0, 2);
  const head =
    rung === 'text'
      ? 'Verdicts:\n['
      : where === 1
        ? `{"notes":${decoyText},"items":[`
        : '{"items":[';
  const tail = rung === 'text' ? ']' : where === 2 ? `],"notes":${decoyText}}` : ']}';
  const starts: number[] = [];
  let text = head;
  parts.forEach((p, i) => {
    if (i > 0) text += ',';
    starts.push(text.length);
    text += p;
  });
  return { text: text + tail, starts, parts, end: text.length };
}

describe('property: batches return exactly what the answers said, per id (seeded)', () => {
  it('through cuts, decoys, duplicates, transforms, prototype ids and disagreeing repairs', async () => {
    const r = rng(99);
    let repairs = 0;
    let cuts = 0;
    let conflicts = 0;
    for (let i = 0; i < 600; i++) {
      const rung = r.pick(EVERY_RUNG);
      const pool = [...POOL];
      const ids = Array.from(
        { length: r.int(1, 5) },
        () => pool.splice(r.int(0, pool.length - 1), 1)[0] as string,
      );
      const els1 = answer(r, ids);
      const els2 = answer(r, ids);
      const decoy = ids.map((id) => ({ id, ok: true, note: 'decoy' }));
      const a1 = arrayText(r, rung.rung, els1, decoy);
      const a2 = arrayText(r, rung.rung, els2, decoy);
      const truncate = r.next() < 0.25;
      let text1 = a1.text;
      let seen1 = els1;
      if (truncate) {
        const k = r.int(0, els1.length);
        const start = a1.starts[k];
        const partial = a1.parts[k] ?? '';
        text1 =
          start === undefined
            ? a1.text.slice(0, a1.end)
            : a1.text.slice(0, start) + partial.slice(0, r.int(0, partial.length - 1));
        seen1 = els1.slice(0, k);
      }
      const stop = truncate
        ? ({ kind: 'truncated', limit: 'max_output_tokens' } as const)
        : undefined;
      const h = harness(
        [
          { reply: replyOf(rung.rung, text1, 'verdicts', stop) },
          { reply: replyOf(rung.rung, a2.text, 'verdicts') },
        ],
        rung.capabilities,
        rung.wire,
      );
      const out = await askStructuredBatch({
        name: 'verdicts',
        batch: { item: Item, idKey: 'id', ids },
        wire: rung.wire,
        capabilities: rung.capabilities,
        system: [],
        messages: MESSAGES,
        call: h.call,
      });

      const s1 = statusOf(seen1, ids);
      const missing1 = ids.filter((id) => typeof s1.get(id) !== 'object');
      const repaired = !truncate && missing1.length > 0;
      const s2 = statusOf(els2, ids);
      const final = new Map<string, unknown>();
      for (const id of ids) {
        const one = s1.get(id);
        const two = repaired ? s2.get(id) : undefined;
        if (two === undefined) {
          if (typeof one === 'object') final.set(id, one.value);
        } else if (typeof two === 'object') {
          if (typeof one === 'object' && one.raw !== two.raw) conflicts++;
          else final.set(id, two.value);
        }
      }
      const items = ids.filter((id) => final.has(id)).map((id) => final.get(id));
      const missingIds = ids.filter((id) => !final.has(id));
      const label = { i, rung: rung.label, text1, text2: a2.text };
      expect({
        label,
        items: out.items,
        missingIds: out.missingIds,
        repaired: out.repaired,
      }).toEqual({ label, items, missingIds, repaired });
      expect(h.fake.calls).toHaveLength(repaired ? 2 : 1);
      if (repaired) repairs++;
      if (truncate) cuts++;

      // items, missingIds, complete, miss and issues never contradict one another.
      const standing = new Set(out.items.map((x) => x.id));
      expect(ids.filter((id) => !standing.has(id))).toEqual(out.missingIds);
      expect(out.complete).toBe(out.missingIds.length === 0);
      expect(out.miss === null).toBe(out.complete);
      for (const issue of out.issues) {
        const decisive =
          issue.kind === 'conflicting_answers' ||
          ((issue.kind === 'duplicate_id' || issue.kind === 'invalid_item') &&
            issue.answer === (out.repaired ? 'repair' : 'first'));
        if (decisive && issue.id !== null && ids.includes(issue.id)) {
          expect({ i, issue, stands: standing.has(issue.id) }).toMatchObject({ stands: false });
        }
      }
    }
    expect(repairs).toBeGreaterThan(50);
    expect(cuts).toBeGreaterThan(50);
    expect(conflicts).toBeGreaterThan(5);
  });
});
