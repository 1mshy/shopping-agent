// The batched ask end to end (S§5.6 batched judge, S§5.7): one verdict per id, the repair spent on
// a wrong count, the salvage of a cut answer, wrappers both ways.
import type { LlmWire } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { askStructuredBatch, type Message, toolCall, wireFailure } from '../../src/index.ts';
import { fakeReply } from '../../src/testing.ts';
import {
  CC_JSON_SCHEMA,
  CC_TOOL,
  EVERY_RUNG,
  harness,
  MSG_TOOL_AUTO,
  step,
  TEXT_ONLY,
} from './helpers.ts';

const Verdict = z.object({ id: z.string(), verdict: z.enum(['exact', 'substitute', 'different']) });
const IDS = ['a', 'b', 'c'];
const v = (id: string, verdict = 'exact') => ({ id, verdict });
const MESSAGES: readonly Message[] = [
  { role: 'user', content: [{ type: 'text', text: 'Judge listings a, b and c.' }] },
];

function judge(
  h: ReturnType<typeof harness>,
  capabilities: Parameters<typeof harness>[1],
  wire: LlmWire = 'chat_completions',
  ids = IDS,
) {
  return askStructuredBatch({
    name: 'verdicts',
    batch: { item: Verdict, idKey: 'id', ids },
    wire,
    capabilities,
    system: [],
    messages: MESSAGES,
    call: h.call,
  });
}

const wrapped = (items: unknown[]) => JSON.stringify({ items });

describe('askStructuredBatch', () => {
  it('returns one item per id, in the order asked, on every rung', async () => {
    for (const r of EVERY_RUNG) {
      const items = [v('c'), v('a'), v('b', 'different')];
      const json = r.rung === 'text' ? JSON.stringify(items) : wrapped(items);
      const reply =
        r.rung === 'tool' ? fakeReply([toolCall('t1', 'verdicts', json)]) : fakeReply(json);
      const h = harness([step(reply)], r.capabilities, r.wire);
      const out = await judge(h, r.capabilities, r.wire);
      expect({ label: r.label, out }).toMatchObject({
        label: r.label,
        out: {
          complete: true,
          items: [v('a'), v('b', 'different'), v('c')],
          missingIds: [],
          miss: null,
        },
      });
    }
  });

  it('spends the repair on a bare []', async () => {
    const h = harness(
      [step(fakeReply(wrapped([]))), step(fakeReply(wrapped([v('a'), v('b'), v('c')])))],
      CC_JSON_SCHEMA,
    );
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({ complete: true, repaired: true, miss: null });
    const last = h.requests()[1]?.messages.at(-1);
    const repair = last?.role === 'user' ? (last.content[0]?.text ?? '') : '';
    expect(repair).toContain('0 of the 3');
    expect(repair).toContain('"a", "b", "c"');
  });

  it('spends the repair on a short count, and keeps the first answer for what the repair lacks', async () => {
    const h = harness(
      [
        step(fakeReply(wrapped([v('a'), v('b')]))),
        step(fakeReply(wrapped([v('c', 'substitute')]))),
      ],
      CC_JSON_SCHEMA,
    );
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({
      complete: true,
      repaired: true,
      items: [v('a'), v('b'), v('c', 'substitute')],
    });
  });

  it('lets the repaired answer stand over the first for the same id', async () => {
    const h = harness(
      [
        step(fakeReply(wrapped([v('a'), v('b')]))),
        step(fakeReply(wrapped([v('a', 'different'), v('c')]))),
      ],
      CC_JSON_SCHEMA,
    );
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out.items).toEqual([v('a', 'different'), v('b'), v('c')]);
  });

  it('returns what it has when the repair is short too: partial, missing ids, no third call', async () => {
    const h = harness(
      [
        step(fakeReply(wrapped([v('a')]))),
        step(fakeReply(wrapped([v('a')]))),
        step(fakeReply('[]')),
      ],
      CC_JSON_SCHEMA,
    );
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({
      complete: false,
      items: [v('a')],
      missingIds: ['b', 'c'],
      miss: { kind: 'invalid', problem: 'batch' },
    });
    expect(h.fake.calls).toHaveLength(2);
  });

  it('reports an unknown id without a repair when every id is there', async () => {
    const h = harness([step(fakeReply(wrapped([v('a'), v('b'), v('c'), v('x')])))], CC_JSON_SCHEMA);
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({ complete: true, repaired: false });
    expect(out.issues).toEqual([expect.objectContaining({ kind: 'unknown_id', id: 'x' })]);
  });

  it('repairs a conflicting duplicate: neither copy stands until the repair', async () => {
    const first = wrapped([v('a'), v('b'), v('b', 'different'), v('c')]);
    const h = harness(
      [step(fakeReply(first)), step(fakeReply(wrapped([v('b', 'substitute')])))],
      CC_JSON_SCHEMA,
    );
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({ complete: true, repaired: true });
    expect(out.items[1]).toEqual(v('b', 'substitute'));
    expect(JSON.stringify(h.requests()[1]?.messages.at(-1))).toContain('more than once');
  });

  it('repairs an invalid item, naming its path', async () => {
    const first = wrapped([v('a'), v('b', 'maybe'), v('c')]);
    const h = harness([step(fakeReply(first)), step(fakeReply(wrapped([v('b')])))], CC_JSON_SCHEMA);
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({ complete: true, repaired: true });
    expect(JSON.stringify(h.requests()[1]?.messages.at(-1))).toContain('items[1].verdict');
  });

  it('takes a wrapper object on the text rung and a bare array on a wrapped rung', async () => {
    const h1 = harness(
      [step(fakeReply(`Verdicts: {"verdicts": ${JSON.stringify([v('a'), v('b'), v('c')])}}`))],
      TEXT_ONLY,
    );
    expect(await judge(h1, TEXT_ONLY)).toMatchObject({ complete: true, repaired: false });
    const h2 = harness([step(fakeReply(JSON.stringify([v('a'), v('b'), v('c')])))], CC_JSON_SCHEMA);
    expect(await judge(h2, CC_JSON_SCHEMA)).toMatchObject({ complete: true, repaired: false });
  });

  it('salvages a text answer cut at the output cap: partial, no repair', async () => {
    const cut = fakeReply('[{"id":"a","verdict":"exact"},{"id":"b","verd', {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    });
    const h = harness([step(cut), step(fakeReply('[]'))], TEXT_ONLY);
    const out = await judge(h, TEXT_ONLY);
    expect(out).toMatchObject({
      complete: false,
      items: [v('a')],
      missingIds: ['b', 'c'],
      miss: { kind: 'truncated', limit: 'max_output_tokens' },
      repaired: false,
    });
    expect(h.fake.calls).toHaveLength(1);
  });

  it('salvages tool arguments cut at the output cap', async () => {
    const raw = '{"items":[{"id":"a","verdict":"exact"},{"id":"b","verdict":"different"},{"id":"c"';
    const cut = fakeReply([toolCall('t1', 'verdicts', raw)], {
      stop: { kind: 'truncated', limit: 'max_output_tokens' },
    });
    const h = harness([step(cut)], CC_TOOL);
    const out = await judge(h, CC_TOOL);
    expect(out).toMatchObject({
      complete: false,
      items: [v('a'), v('b', 'different')],
      missingIds: ['c'],
    });
  });

  it('keeps the first answer when the repair call produces no reply', async () => {
    const failure = wireFailure('rate_limited', { status: 429 });
    const h = harness([step(fakeReply(wrapped([v('a')]))), { failure }], CC_JSON_SCHEMA);
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({
      complete: false,
      items: [v('a')],
      missingIds: ['b', 'c'],
      repaired: true,
    });
    if (out.miss?.kind !== 'no_reply') throw new Error('expected no_reply');
    expect(out.miss.reason).toBe(failure);
  });

  it('returns a refusal with nothing, and makes no repair', async () => {
    const refusal = fakeReply('', { stop: { kind: 'refusal', category: null, explanation: 'no' } });
    const h = harness([step(refusal)], CC_JSON_SCHEMA);
    const out = await judge(h, CC_JSON_SCHEMA);
    expect(out).toMatchObject({
      complete: false,
      items: [],
      missingIds: IDS,
      miss: { kind: 'refusal' },
    });
  });

  it('checks the auto tool call was made before reading items', async () => {
    const h = harness(
      [
        step(fakeReply(JSON.stringify([v('a'), v('b'), v('c')]))),
        step(fakeReply([toolCall('t', 'verdicts', wrapped([v('a'), v('b'), v('c')]))])),
      ],
      MSG_TOOL_AUTO,
      'anthropic_messages',
    );
    const out = await judge(h, MSG_TOOL_AUTO, 'anthropic_messages');
    expect(out).toMatchObject({ complete: true, repaired: true });
  });

  it('refuses an item schema a strict rung cannot carry, before any call', async () => {
    const h = harness([], CC_JSON_SCHEMA);
    const out = await askStructuredBatch({
      name: 'verdicts',
      batch: {
        item: z.object({ id: z.string(), why: z.string().optional() }),
        idKey: 'id',
        ids: IDS,
      },
      wire: 'chat_completions',
      capabilities: CC_JSON_SCHEMA,
      system: [],
      messages: MESSAGES,
      call: h.call,
    });
    expect(out).toMatchObject({ complete: false, items: [], miss: { kind: 'schema_unsupported' } });
    expect(h.fake.calls).toHaveLength(0);
  });
});
