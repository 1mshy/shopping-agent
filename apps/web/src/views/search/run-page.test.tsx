// @vitest-environment jsdom
// What a search's own page says it is (P2-8d-f10): a link in the chat leads here by the search's number.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '../../strings.ts';
import { RunView } from './RunView.tsx';

let root: Root;
let answer: (status: number, body: object) => void;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener() {}
      close() {}
    },
  );
  vi.stubGlobal(
    'fetch',
    () =>
      new Promise<Response>((resolve) => {
        answer = (status, body) => resolve(new Response(JSON.stringify(body), { status }));
      }),
  );
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const heading = () => document.querySelector('h1')?.textContent ?? null;
const open = () =>
  act(async () =>
    root.render(<RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />),
  );
const run = (input: string | null) => ({
  ...{ id: 12, status: 'completed', input, market: null, intent: null, coverage: null },
  ...{ result: null, createdAt: null, endedAt: null, cancelRequestedAt: null, origin: 'user' },
  refines: null,
});

it('is headed by its number, with what was searched for once that is read', async () => {
  await open();
  expect(heading()).toBe('Search #12');
  await act(async () => answer(200, run('Acme ZX100')));
  expect(heading()).toBe('Search #12: Acme ZX100');
});

it('is headed by its number alone where no text was kept', async () => {
  await open();
  await act(async () => answer(200, run(null)));
  expect(heading()).toBe('Search #12');
});

it('names nothing where there is no such search, or it is another profile’s', async () => {
  await open();
  await act(async () => answer(404, { error: { code: 'not_found', message: 'No such search.' } }));
  expect(heading()).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(t.search.error.not_found);
});
