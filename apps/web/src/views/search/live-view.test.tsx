// @vitest-environment jsdom
// What a search's page says of a live view it cannot read, as an old page's is after an update (P2-W4),
// and of a cancel or a chip's pick that failed once the search is over.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cad, coverageRecord, message, plan, reading } from '../../search/fixtures.ts';
import type { SseMessage } from '../../search/live.ts';
import { t } from '../../strings.ts';
import { RunView } from './RunView.tsx';

const s = t.search;
const run = (status: string) => ({
  ...{ id: 12, status, input: 'Sony WH-1000XM5', market: null, intent: null, refines: null },
  ...{ coverage: null, result: null, createdAt: null, endedAt: null, cancelRequestedAt: null },
  origin: 'user',
});
let root: Root;
let status: string;
let reads: number;
/** What the server answers a press. */
let post: () => Promise<Response>;
let streams: { closed: boolean; send: (m: SseMessage) => void }[];

beforeEach(async () => {
  [status, reads, streams] = ['running', 0, []];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'EventSource',
    class {
      readonly #stream: (typeof streams)[number];
      readonly #heard = new Map<string, (e: unknown) => void>();
      constructor() {
        this.#stream = {
          closed: false,
          send: (m) => this.#heard.get(m.event)?.({ lastEventId: m.id, data: m.data }),
        };
        streams.push(this.#stream);
      }
      addEventListener(kind: string, on: (e: unknown) => void) {
        this.#heard.set(kind, on);
      }
      close() {
        this.#stream.closed = true;
      }
    },
  );
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method === 'POST') return post();
    reads += 1;
    return Response.json(run(status));
  });
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
  await act(async () =>
    root.render(<RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />),
  );
  await send(message(1, 'block', { blockId: 1, block: plan }));
  await send(message(2, 'block', { blockId: 2, block: reading('one.example.ca') }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const send = (m: SseMessage) => act(async () => streams.at(-1)?.send(m));
const progress = () => document.querySelector('[role="status"]')?.textContent;
const text = () => document.body.textContent ?? '';
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const press = (label: string) => act(async () => button(label)?.click());

/** What a newer server may send: a block with a field this page does not know. */
const unreadable = message(3, 'block', {
  blockId: 3,
  block: { ...reading('two.example.ca'), ofANewerServer: 1 },
});
const end = (seq: number, more: object = {}) =>
  message(seq, 'end', { status: 'completed', coverage: coverageRecord, ...more });

it('says that this page could not read it, not that the search was interrupted', async () => {
  await send(unreadable);
  expect(text()).toContain(s.unreadable);
  expect(text().toLowerCase()).not.toContain('interrupted');
  expect(progress()).toBe(s.progressUnfollowed);
  // The read it knew of may be over since: not "reading…".
  expect(document.querySelector('ul.reads')?.textContent).toBe(
    `one.example.ca: ${s.readUnfollowed}`,
  );
  expect(button(s.followAgain)).toBeDefined();
});

it('still hears the end, and reads the search again then', async () => {
  await send(unreadable);
  expect([reads, streams.map((x) => x.closed)]).toEqual([2, [false]]);
  // Nothing else is taken from it, and nothing read for it.
  await send(message(4, 'block', { blockId: 4, block: reading('three.example.ca') }));
  expect([reads, text().includes('three.example.ca')]).toEqual([2, false]);
  status = 'completed';
  await send(end(5));
  expect([reads, streams.map((x) => x.closed)]).toEqual([3, [true]]);
  expect(progress()).toBe(s.progressEnded.completed);
});

it('an end it cannot read is an end', async () => {
  status = 'completed';
  await send(end(3, { ofANewerServer: 1 }));
  expect([reads, streams.map((x) => x.closed)]).toEqual([2, [true]]);
  expect(progress()).toBe(s.progressEnded.completed);
});

it('a search that is over, opened: its pages are loading until its log is here (P2-W4e)', async () => {
  const pages = () => document.querySelector('ul.reads')?.textContent;
  status = 'completed';
  await act(async () =>
    root.render(
      <RunView key="again" id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />,
    ),
  );
  await send(message(1, 'block', { blockId: 1, block: reading('one.example.ca') }));
  expect(progress()).toBe(s.progressEnded.completed);
  expect(pages()).toBe('one.example.ca: loading…');
  await send(end(2));
  expect(pages()).toBe('one.example.ca: not known: how it ended was not recorded');
});

it('follows again on one stream', async () => {
  await send(unreadable);
  await press(s.followAgain);
  expect(streams.map((x) => x.closed)).toEqual([true, false]);
  expect(text()).not.toContain(s.unreadable);
});

const refused = () => Promise.reject(new TypeError('no server'));
const alerts = () =>
  [...document.querySelectorAll('[role="alert"] .msg')].map((e) => e.textContent);

it('a cancel that failed is said until the search ends', async () => {
  post = refused;
  await press(s.cancel);
  expect(alerts()).toEqual([s.error.network]);
  status = 'completed';
  await send(end(3));
  expect(progress()).toBe(s.progressEnded.completed);
  expect(alerts()).toEqual([]);
});

it('and is not said at all when it fails after that', async () => {
  let fail = () => {};
  post = () =>
    new Promise((_resolve, reject) => {
      fail = () => reject(new TypeError('no server'));
    });
  await press(s.cancel);
  status = 'completed';
  await send(end(3));
  await act(async () => fail());
  expect(alerts()).toEqual([]);
});

it('a refused pick of the chip is said on the ended search', async () => {
  const option = (value: string, median: number) => ({
    ...{ value, offers: 2, stores: 2, median: cad(median) },
  });
  const chip = {
    ...{ type: 'clarify', attribute: 'Storage', attributeKey: 'storage', spreadBp: 2500 },
    ...{ options: [option('128 GB', 79_999), option('256 GB', 99_999)] },
    default: 'show_all_grouped',
  };
  await send(message(3, 'block', { blockId: 3, block: chip }));
  status = 'completed';
  await send(end(4));
  expect(progress()).toBe(s.progressEnded.completed);
  post = async () =>
    Response.json({ error: { code: 'market_changed', message: 'no' } }, { status: 409 });
  await press('256 GB');
  expect(alerts()).toEqual([s.error.market_changed]);
});
