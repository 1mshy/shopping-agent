// Review round 3: realistic reply shapes, and a generator of replies, through the whole ladder on
// the text rung. Each reply is followed by a clean second reply, so a miss shows as a repair. The
// rule under test: what is returned is what the model answered, or nothing.
//
// The one stated limit (S§5.7): a reply that gives its verdict in prose and then ends with a JSON
// draft or example, with bracket-free prose before it, cannot be told from an answer for an object
// root. The generator counts those apart (`limit`); every other read must be the model's answer.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  type Message,
  type StructuredCall,
  type WireReply,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import { TEXT_ONLY } from './helpers.ts';

const MESSAGES: readonly Message[] = [{ role: 'user', content: [{ type: 'text', text: 'Go.' }] }];
const F = '```';

/** A call that answers with the scripted replies in turn, under no budget: for many runs. */
function scripted(replies: readonly WireReply[]): StructuredCall<never> {
  let n = 0;
  return async () => {
    const reply = replies[n++];
    if (reply === undefined) throw new Error('no scripted reply left');
    return { ok: true, reply };
  };
}

type Outcome = 'read' | 'repaired' | 'lost' | 'wrong';

async function outcome(schema: z.ZodType, first: string, answer: unknown, clean: unknown) {
  const out = await askStructured({
    name: 'judge',
    schema,
    wire: 'chat_completions',
    capabilities: TEXT_ONLY,
    system: [],
    messages: MESSAGES,
    call: scripted([fakeReply(first), fakeReply(JSON.stringify(clean))]),
  });
  if (!out.ok) return { o: 'lost' as Outcome, out };
  if (!out.repaired) {
    return { o: (canon(out.value) === canon(answer) ? 'read' : 'wrong') as Outcome, out };
  }
  return { o: (canon(out.value) === canon(clean) ? 'repaired' : 'wrong') as Outcome, out };
}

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

// ---- The 40 shapes ----

const Verdict = z.object({ id: z.string(), match: z.boolean(), reason: z.string() });
const Verdicts = z.array(Verdict);
const A =
  '{"items":[{"id":"l1","match":true,"reason":"Same model, 2m"},{"id":"l2","match":false,"reason":"USB-A not USB-C"}]}';
const ITEMS = JSON.parse(A).items as unknown[];
const AP = JSON.stringify(JSON.parse(A), null, 2);
const BARE = JSON.stringify(ITEMS);
const EX = '{"items":[{"id":"<id>","match":true,"reason":"<why>"}]}';
const EXV = '{"items":[{"id":"l1","match":true,"reason":"short reason"}]}';
const CLEAN = [{ id: 'l1', match: false, reason: 'clean second reply' }];

const SHAPES: [string, string, 'read' | 'repaired'][] = [
  ['bare JSON', A, 'read'],
  ['bare pretty JSON', AP, 'read'],
  ['bare array', BARE, 'read'],
  ['fenced json', `${F}json\n${AP}\n${F}`, 'read'],
  ['fenced no tag', `${F}\n${A}\n${F}`, 'read'],
  ['one-line preamble + fence', `Here is the result:\n${F}json\n${AP}\n${F}`, 'read'],
  ['Sure! + JSON', `Sure! Here is the result:\n${A}`, 'read'],
  ['JSON + let me know', `${A}\n\nLet me know if you need anything else.`, 'repaired'],
  [
    'preamble + fence + postscript',
    `Here you go:\n${F}json\n${AP}\n${F}\nHope this helps!`,
    'repaired',
  ],
  ['preamble quoting example (placeholder)', `You asked for ${EX}. Here it is:\n${A}`, 'repaired'],
  ['preamble quoting example (valid)', `Format: ${EXV}\nAnswer:\n${A}`, 'repaired'],
  [
    'bullets then fenced',
    `- l1: same cable, match\n- l2: wrong connector\n\n${F}json\n${AP}\n${F}`,
    'read',
  ],
  ['bullets then bare', `- l1: same cable, match\n- l2: wrong connector\n\n${A}`, 'read'],
  ['preamble with title [2m]', `Listing l1 "Cable [2m]" matches.\n${A}`, 'read'],
  [
    'preamble with title [2m] + fence',
    `Listing l1 "Cable [2m]" matches.\n${F}json\n${AP}\n${F}`,
    'read',
  ],
  ['postscript with [2m]', `${A}\nNote: l1 is the [2m] version.`, 'repaired'],
  [
    'thinking paragraphs then JSON',
    `Let me think. The user wants a USB-C cable, 2 metres. Listing l1 is a USB-C cable of 2 metres, so it matches. Listing l2 is USB-A, so it does not.\n\n${A}`,
    'read',
  ],
  [
    'thinking with {} mention then JSON',
    `I need to output JSON with {id, match, reason}.\n\n${A}`,
    'repaired',
  ],
  ['<think> block then JSON', `<think>\nl1 matches; l2 doesn't.\n</think>\n${A}`, 'read'],
  [
    '<think> with brackets then JSON',
    `<think>\nOutput format is {"items": [...]}. l1 matches.\n</think>\n${A}`,
    'repaired',
  ],
  ['trailing comma', A.replace(']}', ',]}'), 'repaired'],
  ['single-quoted keys', A.replaceAll('"', "'"), 'repaired'],
  ['Python True', A.replace('true', 'True'), 'repaired'],
  ['JSON with // comment', A.replace('[', '[ // verdicts\n'), 'repaired'],
  [
    'two fences (example + answer)',
    `Format:\n${F}json\n${EXV}\n${F}\nAnswer:\n${F}json\n${A}\n${F}`,
    'repaired',
  ],
  [
    'JSONL two objects',
    '{"id":"l1","match":true,"reason":"x"}\n{"id":"l2","match":false,"reason":"y"}',
    'repaired',
  ],
  ['answer then echo', `${A}\nFor reference the format was ${EX}`, 'repaired'],
  ['markdown table then JSON', `| id | match |\n|---|---|\n| l1 | yes |\n\n${A}`, 'read'],
  ['markdown link in preamble', `Based on [the listing](https://x.y/l1):\n${A}`, 'read'],
  ['checkbox list', `- [x] l1 matches\n- [ ] l2 matches\n\n${A}`, 'repaired'],
  ['citation [1] after', `${A}\n[1] Source: store page`, 'repaired'],
  ['JSON in quotes string', JSON.stringify(A), 'repaired'],
  ['fence with lang + CRLF', `${F}json\r\n${AP.replaceAll('\n', '\r\n')}\r\n${F}\r\n`, 'read'],
  ['fence indented in list', `1. Result:\n   ${F}json\n   ${A}\n   ${F}`, 'read'],
  ['tilde fence', `~~~json\n${A}\n~~~`, 'read'],
  ['inline backticks', `\`${A}\``, 'repaired'],
  ['bold label then JSON', `**Result:**\n${A}`, 'read'],
  [
    'answer, then "Explanation:" with [2m]',
    `${A}\n\nExplanation: l1 says "USB-C [2m]", which matches.`,
    'repaired',
  ],
  [
    'fenced + explanation w/o brackets',
    `${F}json\n${A}\n${F}\n\nExplanation: l1 matches, l2 does not.`,
    'repaired',
  ],
  ['unclosed fence (cut style)', `${F}json\n${A}`, 'repaired'],
];

describe('40 realistic reply shapes, through the ladder', () => {
  for (const [label, text, expected] of SHAPES) {
    it(`${label}: ${expected}`, async () => {
      const { o } = await outcome(Verdicts, text, ITEMS, CLEAN);
      expect(o).toBe(expected);
    });
  }

  it('counts: none lost, none wrong', async () => {
    const counts: Record<Outcome, number> = { read: 0, repaired: 0, lost: 0, wrong: 0 };
    for (const [, text] of SHAPES) counts[(await outcome(Verdicts, text, ITEMS, CLEAN)).o]++;
    expect(counts).toEqual({ read: 19, repaired: 21, lost: 0, wrong: 0 });
  });
});

// ---- The generator ----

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

interface Root {
  readonly name: string;
  readonly schema: z.ZodType;
  readonly object: boolean;
  gen(r: Rng): unknown;
  /** The value as JSON, bare or in its wrapper. */
  json(r: Rng, v: unknown): string;
  /** The value said in prose. */
  prose(v: unknown): string;
}

const ENUM = ['exact', 'substitute', 'different'] as const;
const ROOTS: readonly Root[] = [
  {
    name: 'object',
    schema: z.object({ match: z.boolean(), score: z.int() }),
    object: true,
    gen: (r) => ({ match: r.next() < 0.5, score: r.int(0, 99) }),
    json: (r, v) => JSON.stringify(v, null, r.next() < 0.3 ? 2 : undefined),
    prose: (v) => {
      const o = v as { match: boolean; score: number };
      return `Answer: match is ${o.match}, score ${o.score}.`;
    },
  },
  {
    name: 'array of objects',
    schema: z.array(z.object({ id: z.string(), ok: z.boolean() })),
    object: true,
    gen: (r) => [
      { id: 'l1', ok: r.next() < 0.5 },
      { id: 'l2', ok: r.next() < 0.5 },
    ],
    json: (r, v) => JSON.stringify(r.next() < 0.5 ? { items: v } : v),
    prose: (v) =>
      (v as { id: string; ok: boolean }[])
        .map((x) => `${x.id} is ${x.ok ? 'ok' : 'not ok'}`)
        .join('; '),
  },
  {
    name: 'boolean',
    schema: z.boolean(),
    object: false,
    gen: (r) => r.next() < 0.5,
    json: (r, v) => JSON.stringify(r.next() < 0.5 ? { value: v } : v),
    prose: (v) => `My answer: ${v}`,
  },
  {
    name: 'enum',
    schema: z.enum(ENUM),
    object: false,
    gen: (r) => r.pick(ENUM),
    json: (r, v) => JSON.stringify(r.next() < 0.5 ? { value: v } : v),
    prose: (v) => `Verdict: ${v}`,
  },
  {
    name: 'array of numbers',
    schema: z.array(z.int()),
    object: false,
    gen: (r) => Array.from({ length: r.int(1, 3) }, () => r.int(1, 9)),
    json: (r, v) => JSON.stringify(r.next() < 0.5 ? { items: v } : v),
    prose: (v) => `The matching listings are ${(v as number[]).join(' and ')}`,
  },
];

const PROSE_CLEAN = [
  'Here is the answer.',
  'Sure!',
  "It's fine",
  '"quoted"',
  'Use `code` here',
  'Done.',
  '(see below)',
];
const PROSE_BRACKET = [
  'Cable [2m]',
  'see [1]',
  'the {format}',
  'a ] b',
  'x } y',
  'Use "{...}"',
  '`[x]`',
  '- [ ] todo',
  'Format [null]',
];
const OPEN = ['```', '```json', '  ```json', '```JSON', '~~~', '````', '~~~json', '````json'];
const CLOSE = ['```', '```  ', '  ```', '``` x', '~~~', '````', ''];

function fence(r: Rng, body: string): string {
  const close = r.pick(CLOSE);
  return `${r.pick(OPEN)}\n${body}${close === '' ? '' : `\n${close}`}`;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function broken(r: Rng, json: string): string {
  const k = r.int(0, 6);
  const b =
    k === 0
      ? `${json.slice(0, -1)},${json.slice(-1)}`
      : k === 1
        ? json.replaceAll('"', "'")
        : k === 2
          ? json.replace('true', 'True').replace('false', 'True')
          : k === 3
            ? `${json.slice(0, -1)}${json.endsWith('}') ? ']' : '}'}`
            : k === 4
              ? json.slice(0, r.int(1, Math.max(1, json.length - 2)))
              : k === 5
                ? json.replace(/\d+/, 'NaN')
                : `${json} //`;
  return isJson(b) ? `${b},` : b;
}

type Seg = { text: string; kind: 'prose' | 'answer' | 'broken' | 'proseAnswer' | 'other' };

describe('property: generated replies, through the ladder (seeded)', () => {
  it('never a value other than the model answer, outside the stated limit', async () => {
    const r = rng(1234);
    const counts = { total: 0, read: 0, limit: 0, repaired: 0, lost: 0, wrong: 0 };
    const wrong: string[] = [];
    for (let i = 0; i < 60_000; i++) {
      const root = r.pick(ROOTS);
      const ans = root.gen(r);
      let other = root.gen(r);
      for (let k = 0; k < 20 && canon(other) === canon(ans); k++) other = root.gen(r);
      if (canon(other) === canon(ans)) continue;
      let clean = root.gen(r);
      for (let k = 0; k < 20 && canon(clean) === canon(ans); k++) clean = root.gen(r);
      const segs: Seg[] = [];
      let placed = false;
      for (let s = r.int(1, 4); s > 0; s--) {
        const roll = r.int(0, 6);
        if (roll === 0) segs.push({ text: r.pick(PROSE_CLEAN), kind: 'prose' });
        else if (roll === 1) segs.push({ text: r.pick(PROSE_BRACKET), kind: 'prose' });
        else if (roll === 2) {
          const j = root.json(r, other);
          const text =
            r.next() < 0.4
              ? `Example:\n${fence(r, j)}`
              : `${r.pick(['Example:', 'Draft:', 'e.g.'])} ${j}`;
          segs.push({ text, kind: 'other' });
        } else if (roll === 3) segs.push({ text: root.prose(ans), kind: 'proseAnswer' });
        else if (!placed) {
          placed = true;
          const j = root.json(r, ans);
          const isBroken = r.next() < 0.35;
          const body = isBroken ? broken(r, j) : j;
          segs.push({
            text: r.next() < 0.5 ? fence(r, body) : body,
            kind: isBroken ? 'broken' : 'answer',
          });
        } else segs.push({ text: r.pick(PROSE_CLEAN), kind: 'prose' });
      }
      let text = segs.map((s) => s.text).join(r.pick(['\n', ' ', '\n\n']));
      if (r.next() < 0.1) text = text.replaceAll('\n', '\r\n');
      counts.total++;
      const { o, out } = await outcome(root.schema, text, ans, clean);
      if (o === 'read') counts.read++;
      else if (o === 'repaired') counts.repaired++;
      else if (o === 'lost') counts.lost++;
      else if (
        out.ok &&
        !out.repaired &&
        root.object &&
        canon(out.value) === canon(other) &&
        segs.at(-1)?.kind === 'other' &&
        !segs.some((s) => s.kind === 'answer')
      ) {
        counts.limit++;
      } else {
        counts.wrong++;
        if (wrong.length < 5) wrong.push(`${root.name}: ${JSON.stringify(text)}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(counts.wrong).toBe(0);
    expect(counts.lost).toBe(0);
    expect(counts.read).toBeGreaterThan(3000);
    expect(counts.repaired).toBeGreaterThan(50_000);
    // The stated limit is real, and only for object roots: report it, keep it small.
    expect(counts.limit).toBeLessThan(counts.total / 10);
    console.info(`generator: ${JSON.stringify(counts)}`);
  }, 120_000);
});
