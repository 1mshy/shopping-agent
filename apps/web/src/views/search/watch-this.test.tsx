// @vitest-environment jsdom
// "Watch this" on the results board: what it is answered stands at the row it was pressed at, not at
// the top of a page that is longer than the window.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { candidate, message } from '../../search/fixtures.ts';
import type { SseMessage } from '../../search/live.ts';
import { t } from '../../strings.ts';
import { RunView } from './RunView.tsx';

const RUN = {
  ...{ id: 12, status: 'running', input: 'Sony WH-1000XM5', market: null, intent: null },
  ...{ coverage: null, result: null, createdAt: null, endedAt: null, cancelRequestedAt: null },
  ...{ origin: 'user', refines: null },
};
let root: Root;
let send: (m: SseMessage) => void;
/** What `POST /watches` answers. */
let answer: () => Response | Promise<Response>;
const marketNotSet = vi.fn();
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'EventSource',
    class {
      constructor() {
        const heard = new Map<string, (e: unknown) => void>();
        this.addEventListener = (kind, on) => heard.set(kind, on);
        send = (m) => heard.get(m.event)?.({ lastEventId: m.id, data: m.data });
      }
      addEventListener: (kind: string, on: (e: unknown) => void) => void;
      close() {}
    },
  );
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    init.method === 'POST' ? answer() : Response.json(RUN),
  );
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
  await act(async () =>
    root.render(
      <RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={marketNotSet} />,
    ),
  );
  await act(async () => {
    send(message(1, 'block', { blockId: 1, block: candidate(1, 'one.example.ca', 39_999) }));
    send(message(2, 'block', { blockId: 2, block: candidate(2, 'two.example.ca', 41_999) }));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  marketNotSet.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const row = (host: string) =>
  [...document.querySelectorAll('article')].find((a) => a.textContent?.includes(host));
const press = (host: string) =>
  act(async () => {
    const button = [...(row(host)?.querySelectorAll('button') ?? [])].find(
      (b) => b.textContent === t.search.watch,
    );
    button?.click();
  });
const said = (kind: 'status' | 'alert') =>
  [...document.querySelectorAll(`article [role="${kind}"]`)].map((e) => e.textContent);

const added = () => Response.json({ created: true }, { status: 201 });
/** The next answer waits until it is let go. */
function held(given: () => Response) {
  let letGo = () => {};
  const over = new Promise<void>((resolve) => {
    letGo = resolve;
  });
  answer = () => over.then(given);
  return () => act(async () => letGo());
}

it('is answered at its own row, in a live region that was there before', async () => {
  expect(said('status')).toEqual(['', '']);
  answer = added;
  await press('two.example.ca');
  expect(said('status')).toEqual(['', t.search.watchAdded]);
  // Once only on the page.
  expect(document.body.textContent?.split(t.search.watchAdded)).toHaveLength(2);
});

it('leaves the answer of every other row where it is while a press waits, and after', async () => {
  answer = added;
  await press('one.example.ca');
  const letGo = held(added);
  await press('two.example.ca');
  // Row one losing its line would move row two's button from under the finger.
  expect(said('status')).toEqual([t.search.watchAdded, '']);
  await letGo();
  expect(said('status')).toEqual([t.search.watchAdded, t.search.watchAdded]);
});

it('takes its own old answer away at a new press, and keeps its room for the rows below', async () => {
  // jsdom has no layout: a region that says something is 55.2 px high.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement,
  ) {
    return { height: this.textContent === '' ? 0 : 55.2 } as DOMRect;
  });
  const room = () => document.querySelector<HTMLElement>('article .answer')?.style.minHeight;
  answer = added;
  await press('one.example.ca');
  expect(room()).toBe('0px');
  const letGo = held(() => Response.json({ created: false }));
  // No double press: that one is left out.
  const later = performance.now() + 500;
  vi.spyOn(performance, 'now').mockReturnValue(later);
  await press('one.example.ca');
  expect(said('status')).toEqual(['', '']);
  expect(room()).toBe('55.2px');
  await letGo();
  expect(said('status')).toEqual([t.search.watchExists, '']);
  expect(room()).toBe('0px');
});

it('leaves a refused cancel’s words above the rows where they are', async () => {
  answer = () => Response.json({ error: { code: 'x', message: 'x' } }, { status: 500 });
  await act(async () =>
    [...document.querySelectorAll('button')]
      .find((b) => b.textContent === t.search.cancel)
      ?.click(),
  );
  const above = () => document.querySelectorAll('.msg.error').length;
  expect(above()).toBe(1);
  answer = added;
  await press('two.example.ca');
  expect(above()).toBe(1);
});

it('opens the market step where no market is set, and only then', async () => {
  answer = added;
  await press('one.example.ca');
  expect(marketNotSet).not.toHaveBeenCalled();
  answer = () =>
    Response.json({ error: { code: 'market_not_set', message: 'no market' } }, { status: 409 });
  await press('two.example.ca');
  expect(marketNotSet).toHaveBeenCalledTimes(1);
  expect(said('alert')).toEqual(['', t.marketNotSet]);
});

it('is refused at its own row too, in the server’s words', async () => {
  answer = () =>
    Response.json({ error: { code: 'invalid', message: 'not a web address' } }, { status: 400 });
  await press('two.example.ca');
  expect(said('alert')).toEqual(['', 'not a web address']);
  expect(said('status')).toEqual(['', '']);
});
