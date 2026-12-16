// Hardening of the ladder after the review of its last fix rounds (PRs 69 and 71). The ladder's one
// rule: what is returned is what the model answered, or nothing; and it never throws on what a
// model wrote.
// - A-1: model-written structure of any depth, width or length never makes the ladder reject;
//   tool arguments too deep or too long are a miss, checked on the raw text before anything
//   recursive touches them.
// - A-2: a number literal whose value is an integer beyond 2^53 - 1 is invalid however written.
// - A-3: on a tool rung, a call to another tool, or a text part that reads as a different JSON
//   value, beside the call is a miss (`ambiguous`).
// - A-4: a bracket group that parses as JSON is never inert prose.
// - A-6: a batch of no ids makes no call.
// - The reviewer's reading paths and batch cases, and the mutants that survived its run.
import type { LlmWire } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  askStructured,
  askStructuredBatch,
  EXTRACT_LIMITS,
  exportSchema,
  extractJson,
  type Message,
  type StructuredCallRequest,
  salvageArray,
  toolCall,
  type WireReply,
} from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import { CC_TOOL, EVERY_RUNG, MSG_TOOL_FORCED, replyFor, TEXT_ONLY } from './helpers.ts';

type Scripted = WireReply | { readonly fail: string };

/** An injected call that answers from a script and keeps what it was asked. */
function scripted(replies: readonly Scripted[]) {
  const requests: StructuredCallRequest[] = [];
  let k = 0;
  const call = async (request: StructuredCallRequest) => {
    requests.push(request);
    const r = replies[k++];
    if (r === undefined) throw new Error('the script has no more replies');
    if ('fail' in r) return { ok: false as const, reason: r.fail };
    return { ok: true as const, reply: r };
  };
  return { call, requests };
}

const Match = z.object({ match: z.boolean() });
const Verdict = z.object({ id: z.string(), match: z.boolean() });
const cut = (text: string): WireReply =>
  fakeReply(text, { stop: { kind: 'truncated', limit: 'max_output_tokens' } });
const text = (t: string) => ({ type: 'text' as const, text: t });

async function one(
  replies: readonly Scripted[],
  capabilities = TEXT_ONLY,
  schema: z.ZodType = Match,
  wire: LlmWire = 'chat_completions',
) {
  const s = scripted(replies);
  const out = await askStructured({
    name: 'x',
    schema,
    wire,
    capabilities,
    system: [],
    messages: [],
    call: s.call,
  });
  return { out, requests: s.requests };
}

async function batch(
  ids: readonly string[],
  replies: readonly Scripted[],
  capabilities = TEXT_ONLY,
) {
  const s = scripted(replies);
  const out = await askStructuredBatch({
    name: 'v',
    batch: { item: Verdict, idKey: 'id', ids },
    wire: 'chat_completions',
    capabilities,
    system: [],
    messages: [],
    call: s.call,
  });
  return { out, requests: s.requests };
}

const nest = (n: number) => `${'['.repeat(n)}${']'.repeat(n)}`;

describe('A-1: deeply nested tool arguments', () => {
  const deep = (depth: number) => `{"match":true,"x":${nest(depth)}}`;

  for (const depth of [100, 5000, 50_000]) {
    it(`are a miss, repaired once, at depth ${depth}: one value`, async () => {
      const { out, requests } = await one(
        [
          fakeReply([toolCall('1', 'x', deep(depth))]),
          fakeReply([toolCall('2', 'x', '{"match":false}')]),
        ],
        CC_TOOL,
      );
      expect(out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
      expect(requests).toHaveLength(2);
    });

    it(`are a miss, repaired once, at depth ${depth}: a batch`, async () => {
      const raw = `{"items":[{"id":"a","match":true,"x":${nest(depth)}}]}`;
      const { out } = await batch(
        ['a'],
        [
          fakeReply([toolCall('1', 'v', raw)]),
          fakeReply([toolCall('2', 'v', '{"items":[{"id":"a","match":false}]}')]),
        ],
        CC_TOOL,
      );
      expect(out).toMatchObject({
        complete: true,
        items: [{ id: 'a', match: false }],
        repaired: true,
      });
    });
  }

  it('are read up to the extractor depth (64 levels in all) and refused one level deeper', async () => {
    // The arguments object is one level; "x" holds 63 more: 64 in all.
    const at = await one([fakeReply([toolCall('1', 'x', deep(63))])], CC_TOOL);
    expect(at.out).toMatchObject({ ok: true, value: { match: true }, repaired: false });
    const over = await one(
      [fakeReply([toolCall('1', 'x', deep(64))]), fakeReply([toolCall('2', 'x', deep(64))])],
      CC_TOOL,
    );
    expect(over.out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'not_json' } });
  });

  it('a second call nested too deep is refused, even when the first is fine', async () => {
    const { out } = await one(
      [
        fakeReply([toolCall('1', 'x', '{"match":true}'), toolCall('2', 'x', deep(5000))]),
        fakeReply([toolCall('3', 'x', '{"match":false}')]),
      ],
      CC_TOOL,
    );
    expect(out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
  });

  it('arguments longer than the extractor bound are a miss (the size bound holds)', async () => {
    const long = `{"match":true,"pad":"${'x'.repeat(EXTRACT_LIMITS.maxChars)}"}`;
    const { out } = await one(
      [fakeReply([toolCall('1', 'x', long)]), fakeReply([toolCall('2', 'x', '{"match":false}')])],
      CC_TOOL,
    );
    expect(out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
  });
});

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
  return { int, pick };
}

describe('A-1 property: hostile replies never make the ladder reject', () => {
  /** Deep, wide and long texts, closed and unclosed, bare and in the wrapper the ladder asks for. */
  function hostile(r: ReturnType<typeof rng>): string {
    const depth = r.int(65, 60_000);
    const width = r.int(1_000, 140_000);
    const shapes = [
      () => nest(depth),
      () => '['.repeat(depth),
      () => `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`,
      () => `{"match":true,"x":${nest(depth)}}`,
      () => `{"items":[{"id":"a","match":true,"x":${nest(depth)}}]}`,
      () => `{"items":[${nest(depth)}`,
      () => `[${'1,'.repeat(width)}1]`,
      () => `{"items":[${'{"id":"a","match":true},'.repeat(width / 10)}{"id":"a","match":true}]}`,
      () => `{"match":"${'x'.repeat(r.int(EXTRACT_LIMITS.maxChars - 10, 400_000))}"}`,
      () => `Here: ${'['.repeat(depth)}`,
      () => `\`\`\`json\n${nest(depth)}\n\`\`\``,
      () => `{"match":true,${'"k":1,'.repeat(width)}"z":0}`,
    ];
    return r.pick(shapes)();
  }

  for (const target of EVERY_RUNG) {
    it(`on the ${target.label} rung: one value and a batch, whole and cut`, async () => {
      const r = rng(0x5eed + target.label.length * 7919);
      for (let n = 0; n < 6; n++) {
        const json = hostile(r);
        for (const truncated of [false, true]) {
          const over = truncated
            ? { stop: { kind: 'truncated', limit: 'max_output_tokens' } as const }
            : {};
          const single = scripted([
            replyFor(target.rung, json, 'x', over),
            replyFor(target.rung, json, 'x', over),
          ]);
          const a = await askStructured({
            name: 'x',
            schema: Match,
            wire: target.wire,
            capabilities: target.capabilities,
            system: [],
            messages: [],
            call: single.call,
          });
          if (a.ok) expect(Match.safeParse(a.value).success).toBe(true);
          const many = scripted([
            replyFor(target.rung, json, 'v', over),
            replyFor(target.rung, json, 'v', over),
          ]);
          const b = await askStructuredBatch({
            name: 'v',
            batch: { item: Verdict, idKey: 'id', ids: ['a', 'b'] },
            wire: target.wire,
            capabilities: target.capabilities,
            system: [],
            messages: [],
            call: many.call,
          });
          for (const item of b.items) expect(Verdict.safeParse(item).success).toBe(true);
        }
      }
    }, 120_000);
  }
});

describe('A-2: integers beyond 2^53 - 1 are invalid however they are written', () => {
  const refused = [
    '{"n": 12345678901234500000}',
    '{"n": 100000000000000000000}',
    '{"n": 1e20}',
    '{"n": 123456789012345e10}',
    '{"n": -1e16}',
    '{"n": 9.1e15}',
    '{"n": 900719925474100e1}',
    '{"n": 1e300}',
  ];
  const kept = [
    '{"n": 900719925474099e1}',
    '{"n": -900719925474099e1}',
    '{"n": 900719925474099}',
    '{"n": 1e15}',
    '{"n": 0.1}',
    '{"n": -0}',
    '{"n": 1.5e-300}',
  ];

  it.each(refused)('%s is inexact', (json) => {
    expect(extractJson(json)).toEqual({ ok: false, reason: 'inexact_number' });
  });

  it.each(kept)('%s is read', (json) => {
    expect(extractJson(json)).toEqual({ ok: true, value: JSON.parse(json) });
  });

  it('holds on the text rung, in tool arguments and in a salvaged batch', async () => {
    const N = z.object({ n: z.number() });
    const t = await one([fakeReply('{"n": 1e20}'), fakeReply('{"n": 1}')], TEXT_ONLY, N);
    expect(t.out).toMatchObject({ ok: true, value: { n: 1 }, repaired: true });
    const tool = await one(
      [
        fakeReply([toolCall('1', 'x', '{"n": 12345678901234500000}')]),
        fakeReply([toolCall('2', 'x', '{"n":2}')]),
      ],
      CC_TOOL,
      N,
    );
    expect(tool.out).toMatchObject({ ok: true, value: { n: 2 }, repaired: true });
    expect(salvageArray('[{"id":"a","n":1e20},{"id"')).toEqual([]);
    expect(salvageArray('[{"id":"a","n":1e15},{"id"')).toEqual([{ id: 'a', n: 1e15 }]);
  });
});

describe('A-3: a conflicting answer beside the tool call', () => {
  it('a text part holding another JSON value makes it a miss', async () => {
    const conflict = fakeReply([text('{"match": false}'), toolCall('1', 'x', '{"match":true}')]);
    const { out } = await one([conflict, conflict], CC_TOOL);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    const repaired = await one(
      [conflict, fakeReply([toolCall('2', 'x', '{"match":false}')])],
      CC_TOOL,
    );
    expect(repaired.out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
  });

  it('so does a JSON value at the end of prose, a fence, or split over two text parts', async () => {
    for (const parts of [
      [text('My verdict: {"match": false}')],
      [text('```json\n{"match": false}\n```')],
      [text('Verdict: '), text('{"match": false}')],
      // Each part on its own: the joined text reads as no value, the first part does.
      [text('{"match": false}'), text('Done.')],
      [text('{"match": true, "match": true}')],
    ]) {
      const reply = fakeReply([...parts, toolCall('1', 'x', '{"match":true}')]);
      const { out } = await one([reply, reply], CC_TOOL);
      expect(out, JSON.stringify(parts)).toMatchObject({
        ok: false,
        miss: { kind: 'invalid', problem: 'ambiguous' },
      });
    }
  });

  it('a text value alike to the arguments (keys in any order) is no conflict', async () => {
    const reply = fakeReply([
      text('{"y": 1, "match": true}'),
      toolCall('1', 'x', '{"match":true,"y":1}'),
    ]);
    const { out } = await one([reply], CC_TOOL);
    expect(out).toMatchObject({ ok: true, value: { match: true }, repaired: false });
  });

  it('plain prose beside the call stays fine', async () => {
    for (const prose of [
      "I'll record the verdict.",
      'Checked [x] the listing; it is the same kettle.',
      'The cable [2m] matches.',
    ]) {
      const { out } = await one(
        [fakeReply([text(prose), toolCall('1', 'x', '{"match":true}')])],
        CC_TOOL,
      );
      expect(out, prose).toMatchObject({ ok: true, value: { match: true }, repaired: false });
    }
  });

  it('a call to another tool beside it makes it a miss; that call alone is no answer', async () => {
    const both = fakeReply([
      toolCall('1', 'y', '{"match":false}'),
      toolCall('2', 'x', '{"match":true}'),
    ]);
    const { out, requests } = await one([both, both], CC_TOOL);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    // The repair answers both calls, under their own ids.
    const results = (requests[1]?.messages ?? []).filter(
      (m): m is Extract<Message, { role: 'tool_result' }> => m.role === 'tool_result',
    );
    expect(results.map((m) => [m.callId, m.name])).toEqual([
      ['1', 'y'],
      ['2', 'x'],
    ]);
    const alone = await one([fakeReply([toolCall('1', 'y', '{"match":true}')]), both], CC_TOOL);
    expect(alone.out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    const first = await one(
      [
        fakeReply([toolCall('1', 'y', '{"match":true}')]),
        fakeReply([toolCall('2', 'x', '{"match":false}')]),
      ],
      CC_TOOL,
    );
    expect(first.out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
  });

  it('holds on the Anthropic wire and for a batch', async () => {
    const reply = fakeReply([text('{"match": false}'), toolCall('1', 'x', '{"match":true}')]);
    const msg = await one([reply, reply], MSG_TOOL_FORCED, Match, 'anthropic_messages');
    expect(msg.out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    const items = '{"items":[{"id":"a","match":true}]}';
    const b = fakeReply([text('[{"id":"a","match":false}]'), toolCall('1', 'v', items)]);
    const { out } = await batch(['a'], [b, b], CC_TOOL);
    expect(out).toMatchObject({ complete: false, missingIds: ['a'] });
    expect(out.miss).toMatchObject({ kind: 'invalid', problem: 'ambiguous' });
  });
});

describe('A-4: a bracket group that parses as JSON is never inert', () => {
  it.each([
    'Scores [1e5] and then {"match": false}',
    'Note [0e0]: {"match": true}',
    'See [-2E+3] then {"match": true}',
  ])('%s is a miss', (t) => {
    expect(extractJson(t)).toEqual({ ok: false, reason: 'ambiguous' });
  });

  it.each([
    ['- [x] done\n{"match": false}', { match: false }],
    ['Cable [2m] {"match": true}', { match: true }],
    ['It is [not a match].\n{"match": true}', { match: true }],
  ])('%s keeps its inert group', (t, value) => {
    expect(extractJson(t)).toEqual({ ok: true, value });
  });
});

describe('A-6: a batch of no ids', () => {
  it('returns the complete, empty result and makes no call', async () => {
    const { out, requests } = await batch([], []);
    expect(requests).toHaveLength(0);
    expect(out).toMatchObject({
      items: [],
      complete: true,
      missingIds: [],
      issues: [],
      miss: null,
      repaired: false,
      usage: [],
    });
  });
});

describe("the reviewer's reading paths (text rung), carried into the suite", () => {
  // [text, what the first reply comes to: the value read, or null for a miss repaired]
  const cases: readonly (readonly [string, string, unknown])[] = [
    ['prose, JSON, prose', 'Sure.\n{"match": true}\nHope this helps!', null],
    ['a checked box, then JSON', '- [x] done\n{"match": false}', { match: false }],
    [
      'a verdict in prose, then JSON (the stated limit)',
      'It is [not a match].\n{"match": true}',
      { match: true },
    ],
    ['two fences', '```json\n{"match": true}\n```\n```json\n{"match": false}\n```', null],
    ['an example, then the answer', 'Example: {"match": true}\nAnswer: {"match": false}', null],
    ['a cut answer, then another', '{"match": tr\n{"match": false}', null],
    ['a JSON string of JSON', '"{\\"match\\": true}"', null],
    ['a key twice, deep', '{"match": true, "x": {"a": 1, "a": 2}}', null],
    ['a key twice, at the top', '{"match": true, "match": false}', null],
    ['a key twice, one escaped', '{"match": true, "\\u006datch": false}', null],
    ['only __proto__', '{"__proto__": {"match": true}}', null],
    [
      '__proto__ beside the answer',
      '{"__proto__": {"match": false}, "match": true}',
      { match: true },
    ],
    ['a string for a boolean', '{"match": "true"}', null],
    ['a trailing comma', '{"match": true,}', null],
    ['a comment', '{"match": true /* c */}', null],
    ['a byte-order mark', '﻿{"match": true}', { match: true }],
    ['a zero-width space before', '​{"match": true}', { match: true }],
    ['a zero-width space inside', '{"match"​: true}', null],
    ['a CRLF fence after prose', 'Here:\r\n```json\r\n{"match": true}\r\n```\r\n', { match: true }],
    ['whitespace only', '   \n\t ', null],
    ['a fence in a string', '{"note": "```", "match": true}', { match: true }],
    ['a tilde fence', '~~~\n{"match": true}\n~~~', { match: true }],
    ['an unclosed fence', '```json\n{"match": true}', null],
    ['a closing fence with trailing spaces', 'x\n```json\n{"match": true}\n```  ', { match: true }],
    ['an inner object', 'Result: {"result": {"match": true}}', null],
    ['an array for an object', '[{"match": true}]', null],
    ['a no-break space before', ' {"match": true}', { match: true }],
    ['a line separator before', ' {"match": true}', { match: true }],
  ];
  it.each(cases)('%s', async (_label, t, value) => {
    const { out } = await one([fakeReply(t), fakeReply('{"match": false}')]);
    if (value === null)
      expect(out).toMatchObject({ ok: true, value: { match: false }, repaired: true });
    else expect(out).toMatchObject({ ok: true, value, repaired: false });
  });
});

describe("the reviewer's batch cases, carried into the suite", () => {
  const J = (x: unknown) => fakeReply(JSON.stringify(x));

  it('a repeat alike stands once; a repeat that differs stands as neither', async () => {
    const alike = await batch(
      ['a', 'b'],
      [
        J([
          { id: 'a', match: true },
          { id: 'a', match: true },
          { id: 'b', match: false },
        ]),
      ],
    );
    expect(alike.out).toMatchObject({ complete: true, repaired: false });
    const differs = await batch(
      ['a'],
      [
        J([
          { id: 'a', match: true },
          { id: 'a', match: false },
        ]),
        J([{ id: 'a', match: false }]),
      ],
    );
    expect(differs.out).toMatchObject({ complete: true, items: [{ id: 'a', match: false }] });
  });

  it('ids are matched exactly: case, spaces and numbers are not the id asked', async () => {
    const cased = await batch(
      ['a'],
      [
        J([
          { id: 'A', match: true },
          { id: 'a ', match: true },
        ]),
        J([]),
      ],
    );
    expect(cased.out).toMatchObject({ complete: false, missingIds: ['a'] });
    const numbered = await batch(
      ['1'],
      [J([{ id: 1, match: true }]), J([{ id: '1', match: false }])],
    );
    expect(numbered.out).toMatchObject({ complete: true, items: [{ id: '1', match: false }] });
  });

  it('the repair: a standing id flipped or made invalid withdraws both; one given alike stays', async () => {
    const flipped = await batch(
      ['a', 'b'],
      [
        J([{ id: 'a', match: true }]),
        J([
          { id: 'b', match: true },
          { id: 'a', match: false },
        ]),
      ],
    );
    expect(flipped.out).toMatchObject({ complete: false, missingIds: ['a'] });
    const invalid = await batch(
      ['a', 'b'],
      [
        J([{ id: 'a', match: true }]),
        J([
          { id: 'b', match: true },
          { id: 'a', match: 'yes' },
        ]),
      ],
    );
    expect(invalid.out).toMatchObject({ complete: false, missingIds: ['a'] });
    const keyOrder = await batch(
      ['a', 'b'],
      [
        J([{ id: 'a', match: true }]),
        J([
          { id: 'b', match: true },
          { match: true, id: 'a' },
        ]),
      ],
    );
    expect(keyOrder.out).toMatchObject({ complete: true });
    const extraKey = await batch(
      ['a', 'b'],
      [
        J([{ id: 'a', match: true }]),
        J([
          { id: 'b', match: true },
          { id: 'a', match: true, note: 'x' },
        ]),
      ],
    );
    expect(extraKey.out).toMatchObject({ complete: false, missingIds: ['a'] });
  });

  it('a wrapper with another key is not the batch; an object root is not an array', async () => {
    const wrapper = await batch(['a'], [J({ items: [{ id: 'a', match: true }], note: 1 }), J([])]);
    expect(wrapper.out).toMatchObject({ complete: false, repaired: true });
    const object = await batch(['a'], [J({ id: 'a', match: true }), J({ id: 'a', match: true })]);
    expect(object.out).toMatchObject({ complete: false, missingIds: ['a'] });
  });

  it('200 ids are asked and named; 201, or an id asked twice, is a caller bug', async () => {
    const ids = Array.from({ length: 200 }, (_, k) => `id-${k}`);
    const full = await batch(ids, [J([]), J(ids.map((id) => ({ id, match: true })))]);
    expect(full.out.complete).toBe(true);
    await expect(batch(['a', 'a'], [])).rejects.toThrow(RangeError);
    await expect(
      batch(
        Array.from({ length: 201 }, (_, k) => `${k}`),
        [],
      ),
    ).rejects.toThrow(RangeError);
  });

  it('a cut repair after a valid first answer keeps what stood and what the cut kept', async () => {
    const { out } = await batch(
      ['a', 'b'],
      [J([{ id: 'a', match: true }]), cut('[{"id":"b","match":true},{"id":"a","match":fal')],
    );
    expect(out).toMatchObject({ complete: true });
  });

  it('a cut answer giving the wrapper key twice gives nothing', async () => {
    const { out } = await batch(
      ['a', 'b'],
      [cut('{"items":[{"id":"a","match":true}],"items":[{"id":"b","match":false}')],
    );
    expect(out).toMatchObject({ complete: false, items: [] });
  });

  it('the stated limit: a cut that falls in a courtesy line after the closed array reads as complete, the same text uncut is a miss', async () => {
    const body = JSON.stringify([
      { id: 'a', match: true },
      { id: 'b', match: true },
    ]);
    const cutOne = await batch(['a', 'b'], [cut(`${body}\nThanks, let me`)]);
    expect(cutOne.out).toMatchObject({ complete: true });
    const uncut = await batch(['a', 'b'], [fakeReply(`${body}\nThanks, let me know.`), J([])]);
    expect(uncut.out).toMatchObject({ complete: false, repaired: true });
  });
});

describe('surviving mutants of the review, closed', () => {
  it('salvage refuses an element one level deeper than a full parse allows', () => {
    // A bare array is one level, so an element 63 deep makes 64 in all: a full parse reads it.
    expect(extractJson(`[${nest(63)}]`).ok).toBe(true);
    expect(salvageArray(`[${nest(63)},{"id"`)).toHaveLength(1);
    // One more level: a full parse refuses it, and so does the salvage.
    expect(extractJson(`[${nest(64)}]`)).toEqual({ ok: false, reason: 'too_deep' });
    expect(salvageArray(`[${nest(64)},{"id"`)).toEqual([]);
    // In the wrapper, the wrapper and the array are two levels.
    expect(salvageArray(`{"items":[${nest(62)},{"id"`)).toHaveLength(1);
    expect(salvageArray(`{"items":[${nest(63)},{"id"`)).toEqual([]);
  });

  it('salvage gives nothing for a raw control character, even in the element the cut fell in', () => {
    expect(salvageArray('[{"id":"a","match":true},{"id":"b\u0001')).toEqual([]);
    expect(salvageArray('[{"id":"a\u0001","match":true},{"id":"b"')).toEqual([]);
    expect(salvageArray('[{"id":"a","match":true},{"id":"b')).toEqual([{ id: 'a', match: true }]);
  });

  it('the number and duplicate-key rule holds on every tool call, not only the first', async () => {
    const twice = fakeReply([
      toolCall('1', 'x', '{"match":true}'),
      toolCall('2', 'x', '{"match":false,"match":true}'),
    ]);
    const { out } = await one([twice, twice], CC_TOOL);
    expect(out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'ambiguous' } });
    const number = fakeReply([
      toolCall('1', 'x', '{"match":true,"n":1}'),
      toolCall('2', 'x', '{"match":true,"n":1.0000000000000001}'),
    ]);
    const n = await one([number, number], CC_TOOL);
    expect(n.out).toMatchObject({ ok: false, miss: { kind: 'invalid', problem: 'not_json' } });
  });

  it('a union with a non-object branch allows no preamble', async () => {
    const Either = z.union([z.object({ a: z.string() }), z.string()]);
    const sent = exportSchema(Either, { strict: false, wrap: true });
    expect(sent.ok && sent.sent.preamble).toBe(false);
    const Objects = z.union([z.object({ a: z.string() }), z.object({ b: z.number() })]);
    const both = exportSchema(Objects, { strict: false, wrap: true });
    expect(both.ok && both.sent.preamble).toBe(true);
    const prose = await one(
      [fakeReply('Here it is: {"a": "x"}'), fakeReply('"y"')],
      TEXT_ONLY,
      Either,
    );
    expect(prose.out).toMatchObject({ ok: true, value: 'y', repaired: true });
    const whole = await one([fakeReply('{"a": "x"}')], TEXT_ONLY, Either);
    expect(whole.out).toMatchObject({ ok: true, value: { a: 'x' }, repaired: false });
  });

  it('a text-rung reply with stray tool calls is answered with a user repair message', async () => {
    const { requests } = await one([
      fakeReply([text('nope'), toolCall('1', 'x', '{"match":true}')]),
      fakeReply('{"match": true}'),
    ]);
    const messages = requests[1]?.messages ?? [];
    expect(messages.map((m) => m.role)).toEqual(['assistant', 'tool_result', 'user']);
  });
});
