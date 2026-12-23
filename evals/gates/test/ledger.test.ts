import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CapReached, handCost, openLedger, worstCost } from '../lib/ledger.ts';
import { asksOf, createTap, type Fetch } from '../lib/tap.ts';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dasher-gates-test-'));
  file = join(dir, 'spend.jsonl');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const lines = () =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as { t: string; nanos: number });

describe('the drill card', () => {
  const usage = { input: 1_846, cacheWrite: 0, cacheRead: 0, output: 171, thinking: 40 };
  it('prices a recorded call as worked out by hand', () => {
    expect(handCost(usage)).toBe(270_100);
    expect(handCost({ ...usage, cacheWrite: 1_000, cacheRead: 2_000 })).toBe(
      270_100 + 125_000 + 20_000,
    );
  });
  it('says nothing of a prompt past its limit, cached tokens counted', () => {
    expect(handCost({ ...usage, input: 1, cacheRead: 99_999 })).not.toBeNull();
    expect(handCost({ ...usage, input: 2, cacheRead: 99_999 })).toBeNull();
  });
  it('bounds a request by its bytes and its output cap, and refuses one without a cap', () => {
    const body = JSON.stringify({ max_tokens: 10, text: 'é' });
    expect(worstCost(body)).toBe((Buffer.byteLength(body) + 1_000) * 125 + 5_000);
    expect(() => worstCost('{}')).toThrow('no max_tokens');
  });
});

describe('the ledger', () => {
  it('holds what was reserved until it is settled, over invocations', () => {
    const first = openLedger(file, null, 100);
    const a = first.reserve(40, 'a');
    first.reserve(30, 'b');
    first.settle(a, 5);
    expect(first.spentNanos()).toBe(35);
    const second = openLedger(file, null, 100);
    expect([second.spentNanos(), second.leftNanos()]).toEqual([35, 65]);
    // A new id: settling it leaves b's reservation booked.
    second.settle(second.reserve(65, 'c'), 1);
    expect(openLedger(file, null, 100).spentNanos()).toBe(36);
  });

  it('refuses what could pass the cap, and writes nothing for it', () => {
    const ledger = openLedger(file, null, 100);
    ledger.reserve(60, 'a');
    expect(ledger.refused()).toBe(false);
    expect(() => ledger.reserve(41, 'b')).toThrow(CapReached);
    expect([ledger.refused(), lines().length]).toEqual([true, 1]);
    ledger.reserve(40, 'b');
    expect(ledger.leftNanos()).toBe(0);
  });

  it.each([
    ['half a line', '{"t":"reserve","id":1,"unit":"a","nanos":5}'],
    ['a line that is no JSON', '{"t":"res\n'],
    ['a settlement of nothing', '{"t":"settle","id":7,"nanos":0}\n'],
    ['an amount below zero', '{"t":"reserve","id":1,"unit":"a","nanos":-5}\n'],
  ])('does not open on %s', (_what, text) => {
    writeFileSync(file, text);
    expect(() => openLedger(file, null)).toThrow('its cap is a new one');
  });
});

const KEY = 'sk-test-0123456789abcdef';
const URL_ = 'https://provider.example/v1/messages';
const body = (more: object = {}) =>
  JSON.stringify({
    model: 'claude-haiku-5-5',
    max_tokens: 100,
    messages: [{ role: 'user', content: `my key is ${KEY}` }],
    ...more,
  });
const event = (data: object) => `data: ${JSON.stringify(data)}\n\n`;
const START = event({
  type: 'message_start',
  message: { id: 'msg_1', usage: { input_tokens: 10, output_tokens: 1 } },
});
const REST =
  event({ type: 'content_block_start', content_block: { type: 'thinking' } }) +
  event({
    type: 'message_delta',
    delta: { stop_reason: 'end_turn' },
    usage: { output_tokens: 9, output_tokens_details: { thinking_tokens: 4 } },
  }) +
  event({ type: 'message_stop' });
/** A reply in pieces that split its lines anywhere. */
const replying =
  (text: string, seen?: () => void): Fetch =>
  async () => {
    seen?.();
    const bytes = new TextEncoder().encode(text);
    return new Response(
      new ReadableStream({
        start(controller) {
          for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7));
          controller.close();
        },
      }),
    );
  };
const tapOn = (fetch: Fetch, cap = 500_000_000) => {
  const ledger = openLedger(file, KEY, cap);
  const clean = (text: string) => text.replaceAll(KEY, '[REDACTED]');
  return { ledger, tap: createTap({ ledger, clean, fetch }) };
};
const post = (more: object = {}) => ({ method: 'POST', body: body(more) });

describe('the tap', () => {
  it('writes the line before the request leaves, and settles at the cost by hand', async () => {
    let before = -1;
    const { ledger, tap } = tapOn(
      replying(START + REST, () => {
        before = lines().length;
      }),
    );
    const heard: string[] = [];
    tap.hear = (moment) => heard.push(moment);
    const response = await tap.fetch(URL_, post());
    expect([before, ledger.spentNanos()]).toEqual([1, worstCost(body())]);
    expect(await response.text()).toBe(START + REST);
    expect(ledger.spentNanos()).toBe(10 * 100 + 9 * 500);
    expect(tap.calls[0]).toMatchObject({
      ended: 'whole',
      nanos: 10 * 100 + 9 * 500,
      responseId: 'msg_1',
      stopReason: 'end_turn',
      thought: true,
      usage: { input: 10, output: 9, cacheRead: 0, cacheWrite: 0, thinking: 4 },
    });
    expect(heard).toEqual(['left', 'first_bytes']);
    expect(JSON.stringify(tap.calls)).not.toContain(KEY);
  });

  it('hears a reply that came in one piece as whole', async () => {
    const { tap } = tapOn(async () => new Response(START + REST));
    const heard: string[] = [];
    tap.hear = (moment, call) => heard.push(`${moment} ${call.ended}`);
    await (await tap.fetch(URL_, post())).text();
    expect(heard).toEqual(['left open', 'first_bytes whole']);
    expect(tap.calls[0]?.address).toBe('provider.example/v1/messages');
  });

  it('sees a thinking block whose tokens are not stated', async () => {
    const thinking = REST.replace('"output_tokens_details":{"thinking_tokens":4}', '"more":0');
    const said = async (text: string) => {
      const { tap } = tapOn(replying(text));
      await (await tap.fetch(URL_, post())).text();
      return [tap.calls[0]?.thought, tap.calls[0]?.usage?.thinking];
    };
    expect(await said(START + thinking)).toEqual([true, null]);
    expect(await said(START + thinking.replace('"thinking"', '"text"'))).toEqual([false, null]);
  });

  it('leaves a request that was cut, refused or never answered booked at its most', async () => {
    const cut = tapOn(replying(START));
    await (await cut.tap.fetch(URL_, post())).text();
    expect(cut.tap.calls[0]?.ended).toBe('cut');
    const refused = tapOn(async () => new Response('{}', { status: 529 }));
    await refused.tap.fetch(URL_, post());
    const dead = tapOn(async () => {
      throw new Error('no route');
    });
    await expect(dead.tap.fetch(URL_, post())).rejects.toThrow('no route');
    expect([refused, dead].map((t) => t.tap.calls[0]?.ended)).toEqual(['failed', 'failed']);
    expect(openLedger(file, KEY).spentNanos()).toBe(3 * worstCost(body()));
  });

  it('sends nothing past the cap, to another path, or for a model with no price', async () => {
    let sent = 0;
    const fetch = replying(START + REST, () => {
      sent += 1;
    });
    await expect(tapOn(fetch, 1_000).tap.fetch(URL_, post())).rejects.toThrow(CapReached);
    const { tap } = tapOn(fetch);
    await expect(tap.fetch(`${URL_}/batches`, post())).rejects.toThrow('/v1/messages only');
    await expect(tap.fetch(URL_, post({ model: 'another' }))).rejects.toThrow('no price');
    expect([sent, tap.calls.length]).toEqual([0, 0]);
  });

  it('refuses to write a line that holds the key', () => {
    const ledger = openLedger(file, KEY);
    expect(() => ledger.reserve(1, KEY)).toThrow('holds the model key');
    appendFileSync(file, '');
    expect(readFileSync(file, 'utf8')).toBe('');
  });

  it('tells the steps apart by what they ask for', () => {
    const asking = (required: string[]) => ({
      output_config: { format: { schema: { required } } },
    });
    expect(asksOf(asking(['intent', 'queries']))).toBe('interpret');
    expect(asksOf(asking(['items']))).toBe('judge');
    expect(asksOf({ tools: [{}, {}] })).toBe('chat');
    expect(asksOf({ tools: [{}] })).toBe('other');
  });
});
