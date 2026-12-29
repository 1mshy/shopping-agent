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
let answer: () => Response;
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
    root.render(<RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />),
  );
  await act(async () => {
    send(message(1, 'block', { blockId: 1, block: candidate(1, 'one.example.ca', 39_999) }));
    send(message(2, 'block', { blockId: 2, block: candidate(2, 'two.example.ca', 41_999) }));
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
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

it('is answered at its own row, in a live region that was there before', async () => {
  expect(said('status')).toEqual(['', '']);
  answer = () => Response.json({ created: true }, { status: 201 });
  await press('two.example.ca');
  expect(said('status')).toEqual(['', t.search.watchAdded]);
  // Once only, and the answer to the next press takes its place.
  expect(document.body.textContent?.split(t.search.watchAdded)).toHaveLength(2);
  answer = () => Response.json({ created: false });
  await press('one.example.ca');
  expect(said('status')).toEqual([t.search.watchExists, '']);
});

it('is refused at its own row too, in the server’s words', async () => {
  answer = () =>
    Response.json({ error: { code: 'invalid', message: 'not a web address' } }, { status: 400 });
  await press('two.example.ca');
  expect(said('alert')).toEqual(['', 'not a web address']);
  expect(said('status')).toEqual(['', '']);
});
