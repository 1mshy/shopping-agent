// Property tests, seeded so a failure reproduces. What is returned is what the model answered, or
// nothing:
// - random valid values rendered as the three readable shapes (whole text; one fence with
//   bracket-free prose around it; bracket-free prose around the value), or as tool arguments,
//   come back exactly;
// - every other rendering (an echoed example before or after, a draft, stray brackets in prose,
//   two fences, a broken answer beside a valid echo, a value inside a string, another wrapper) is a
//   miss, and after a clean repair the repair's value comes back;
// - random corruptions never come back as a value that fails the schema;
// - a batch returns exactly what its answers said, per id, by rules written out here apart from
//   the implementation (rule E for the repair).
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
/** At most 8 significant digits: well inside rule C. */
const num = (r: Rng) => (r.next() < 0.5 ? r.int(-1e6, 1e6) : r.int(-1e8, 1e8) / 100) + 0;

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
const F = '```';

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

/** Prose with no bracket and no fence line. */
const WORDS = ['Here', 'is', 'the', 'answer:', 'I', 'checked.', '"quoted', "it's", 'fine.', '—'];
const MORE = ['`code`', '<b>', '1.', '*', 'colon:', 'é', 'Done', '(see', 'below)'];
const prose = (r: Rng) =>
  Array.from({ length: r.int(0, 6) }, () => r.pick([...WORDS, ...MORE])).join(r.pick([' ', '\n']));

/** The value as JSON: an array root bare or in `{"items": …}` (always wrapped as tool arguments). */
function payload(r: Rng, value: unknown, tool: boolean): string {
  const wrap = Array.isArray(value) && (tool || r.next() < 0.5);
  return JSON.stringify(wrap ? { items: value } : value, null, r.next() < 0.5 ? 2 : undefined);
}

/** One of the three readable shapes (rules A1 to A3). */
function readable(r: Rng, json: string): string {
  switch (r.int(0, 2)) {
    case 0:
      return json;
    case 1:
      return `${prose(r)}\n${F}${r.pick(['json', '', 'JSON'])}\n${json}\n${F}\n${prose(r)}`;
    default:
      return `${prose(r)} ${json} ${prose(r)}`;
  }
}

const STRAY = ['The listing "cable [2m" fits.', 'Use {curly braces.', 'See [1].', 'a ] b', 'x } y'];

/** A text that holds the model's answer `json` but is no single answer by the rules. */
function unreadable(r: Rng, json: string, other: string, value: unknown): string {
  const fence = (x: string) => `${F}json\n${x}\n${F}`;
  const broken = r.pick([
    json.slice(0, -1),
    `${json.slice(0, -1)},${json.slice(-1)}`,
    `${json.slice(0, -1)}${json.endsWith('}') ? ']' : '}'}`,
  ]);
  const kinds = [
    () => `Format: ${other}\nAnswer: ${json}`,
    () => `${json}\nFor example: ${other}`,
    () => `Draft: ${other}\nFinal:\n${fence(json)}`,
    () => `${r.pick(STRAY)}\n${json}`,
    () => `${json}\n${r.pick(STRAY)}`,
    () => `${r.pick(STRAY)}\n${fence(json)}`,
    () => `${fence(r.next() < 0.5 ? json : other)}\nand\n${fence(json)}`,
    () => `Format: ${other}\nAnswer: ${broken}`,
    () => `${broken}`,
    () => JSON.stringify(json),
    ...(Array.isArray(value)
      ? [() => JSON.stringify({ items: value, n: 1 }), () => JSON.stringify({ results: value })]
      : []),
  ];
  return r.pick(kinds)();
}

function replyOf(rung: string, text: string, name: string, stop?: WireReply['stop']): WireReply {
  const overrides = stop === undefined ? {} : { stop };
  return rung === 'tool'
    ? fakeReply([toolCall('c1', name, text)], overrides)
    : fakeReply(text, overrides);
}

async function run(
  steps: FakeStep[],
  s: (typeof SCHEMAS)[number],
  rung: (typeof EVERY_RUNG)[number],
) {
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
  return { out, calls: h.fake.calls.length };
}

describe('property: what is returned is what the model answered, or nothing', () => {
  it('a value in a readable shape comes back exactly (seeded)', async () => {
    const r = rng(20261208);
    for (let i = 0; i < 500; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const value = s.gen(r);
      const json = payload(r, value, rung.rung === 'tool');
      const text = rung.rung === 'tool' ? json : readable(r, json);
      const { out } = await run([{ reply: replyOf(rung.rung, text, s.name) }], s, rung);
      expect({ i, rung: rung.label, text, out }).toMatchObject({
        i,
        out: { ok: true, value, repaired: false },
      });
    }
  });

  it('any other rendering is a miss; the clean repair comes back exactly (seeded)', async () => {
    const r = rng(42);
    for (let i = 0; i < 600; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const tool = rung.rung === 'tool';
      const value = s.gen(r);
      let other = s.gen(r);
      while (canon(other) === canon(value)) other = s.gen(r);
      const json = payload(r, value, tool);
      const otherJson = payload(r, other, tool);
      let first: WireReply;
      if (tool) {
        const two = [toolCall('c1', s.name, json), toolCall('c2', s.name, otherJson)];
        first = r.pick([
          fakeReply(two),
          fakeReply([toolCall('c1', s.name, json.slice(0, -1))]),
          ...(Array.isArray(value)
            ? [fakeReply([toolCall('c1', s.name, JSON.stringify({ items: value, n: 1 }))])]
            : []),
        ]);
      } else {
        first = fakeReply(unreadable(r, json, otherJson, value));
      }
      const second = s.gen(r);
      const clean = replyOf(rung.rung, payload(r, second, tool), s.name);
      const { out, calls } = await run([{ reply: first }, { reply: clean }], s, rung);
      expect({ i, rung: rung.label, first: first.content, out }).toMatchObject({
        i,
        out: { ok: true, value: second, repaired: true },
      });
      expect(calls).toBe(2);
    }
  });
});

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

describe('property: a corrupted reply never comes back as a value that fails the schema', () => {
  it('for random corruptions of both replies (seeded)', async () => {
    const r = rng(7);
    let returned = 0;
    for (let i = 0; i < 600; i++) {
      const s = r.pick(SCHEMAS);
      const rung = r.pick(EVERY_RUNG);
      const tool = rung.rung === 'tool';
      const steps: FakeStep[] = [0, 1].map(() => {
        const json = payload(r, s.gen(r), tool);
        const text = corrupt(r, tool ? json : readable(r, json));
        const stop =
          r.next() < 0.1 ? ({ kind: 'truncated', limit: 'max_output_tokens' } as const) : undefined;
        return { reply: replyOf(rung.rung, text, s.name, stop) };
      });
      const { out, calls } = await run(steps, s, rung);
      expect(calls).toBeLessThanOrEqual(2);
      if (out.ok) {
        returned++;
        expect({ i, ok: s.schema.safeParse(out.value).success }).toEqual({ i, ok: true });
      }
    }
    expect(returned).toBeGreaterThan(0);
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

type Form = 'bare' | 'wrap' | 'prose' | 'decoy-before' | 'decoy-after';
/** Whether a form, complete, is read; and whether a cut of it salvages its elements. */
const READ: Record<Form, boolean> = {
  bare: true,
  wrap: true,
  prose: true,
  'decoy-before': false,
  'decoy-after': false,
};
const SALVAGED: Record<Form, boolean> = {
  bare: true,
  wrap: true,
  prose: false,
  'decoy-before': false,
  'decoy-after': true,
};

/** The array text in a form, where each element starts, and where the array's content ends. */
function arrayText(form: Form, els: readonly Raw[], decoy: readonly Raw[]) {
  const parts = els.map((e) => JSON.stringify(e));
  const d = JSON.stringify(decoy);
  const head = {
    bare: '[',
    wrap: '{"items":[',
    prose: 'Verdicts follow:\n[',
    'decoy-before': `{"notes":${d},"items":[`,
    'decoy-after': '{"items":[',
  }[form];
  const tail = {
    bare: ']',
    wrap: ']}',
    prose: ']',
    'decoy-before': ']}',
    'decoy-after': `],"notes":${d}}`,
  }[form];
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
    for (let i = 0; i < 700; i++) {
      const rung = r.pick(EVERY_RUNG);
      const tool = rung.rung === 'tool';
      const pool = [...POOL];
      const ids = Array.from(
        { length: r.int(1, 5) },
        () => pool.splice(r.int(0, pool.length - 1), 1)[0] as string,
      );
      const els1 = answer(r, ids);
      const decoy = ids.map((id) => ({ id, ok: true, note: 'decoy' }));
      const forms: Form[] = tool
        ? ['bare', 'wrap', 'decoy-before', 'decoy-after']
        : ['bare', 'wrap', 'prose', 'decoy-before', 'decoy-after'];
      const form1 = r.pick(forms.filter((f) => !(tool && f === 'bare')));
      const a1 = arrayText(form1, els1, decoy);
      const truncate = r.next() < 0.25;
      let text1 = a1.text;
      let seen1: Raw[] | null = READ[form1] ? els1 : null;
      if (truncate) {
        const k = r.int(0, els1.length);
        const start = a1.starts[k];
        const partial = a1.parts[k] ?? '';
        text1 =
          start === undefined
            ? a1.text.slice(0, a1.end)
            : a1.text.slice(0, start) + partial.slice(0, r.int(0, partial.length - 1));
        seen1 = SALVAGED[form1] ? els1.slice(0, k) : [];
      }
      const s1 = statusOf(seen1 ?? [], ids);
      const standing = ids.filter((id) => typeof s1.get(id) === 'object');
      const needed = ids.filter((id) => !standing.includes(id));
      const repaired = !truncate && (seen1 === null || needed.length > 0);
      // The repair answers every id, or only those asked for.
      const els2 = answer(r, r.next() < 0.5 ? ids : needed);
      const form2: Form = tool ? 'wrap' : r.pick(['bare', 'wrap'] as const);
      const a2 = arrayText(form2, els2, decoy);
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

      // Rule E, written out: an id that stands keeps its item unless the repair gives it
      // differently (then neither stands); a needed id takes the repair's valid item.
      const s2 = statusOf(els2, ids);
      const final = new Map<string, unknown>();
      for (const id of ids) {
        const one = s1.get(id);
        const two = repaired ? s2.get(id) : undefined;
        if (typeof one === 'object') {
          if (two === undefined || (typeof two === 'object' && two.raw === one.raw)) {
            final.set(id, one.value);
          } else conflicts++;
        } else if (typeof two === 'object') final.set(id, two.value);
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

      // The repair names the ids still needed, and never one that stands.
      if (repaired && seen1 !== null) {
        const sent = JSON.stringify(h.requests()[1]?.messages.slice(MESSAGES.length + 1));
        const named = (id: string) =>
          sent.includes(JSON.stringify(JSON.stringify(id)).slice(1, -1));
        for (const id of needed)
          expect({ i, id, named: named(id) }).toEqual({ i, id, named: true });
        for (const id of standing) {
          expect({ i, id, named: named(id) }).toEqual({ i, id, named: false });
        }
      }

      // items, missingIds, complete, miss and issues never contradict one another.
      const stands = new Set(out.items.map((x) => x.id));
      expect(ids.filter((id) => !stands.has(id))).toEqual(out.missingIds);
      expect(out.complete).toBe(out.missingIds.length === 0);
      expect(out.miss === null).toBe(out.complete);
      for (const issue of out.issues) {
        // A first-answer issue may be cured by the repair; a repair issue or a conflict never is.
        const decisive =
          issue.kind === 'conflicting_answers' ||
          ((issue.kind === 'duplicate_id' || issue.kind === 'invalid_item') &&
            (issue.answer === 'repair' || !out.repaired));
        if (decisive && issue.id !== null && ids.includes(issue.id)) {
          expect({ i, issue, stands: stands.has(issue.id) }).toMatchObject({ stands: false });
        }
      }
    }
    expect(repairs).toBeGreaterThan(80);
    expect(cuts).toBeGreaterThan(80);
    expect(conflicts).toBeGreaterThan(10);
  });
});
