// @vitest-environment jsdom
// What a search's own page says it is (P2-8d-f10): a link in the chat leads here by the search's number.
// It has no layout: that a long heading is broken over lines is the stylesheet's word here.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '../../strings.ts';
import { RunView } from './RunView.tsx';

// Vitest gives an empty text for a stylesheet. Not imported by a literal: the types of the web know no
// Node.
const disk = 'node:fs';
const { readFileSync } = (await import(disk)) as {
  readonly readFileSync: (path: string, encoding: 'utf8') => string;
};
const sheet = '../../styles.css';
const CSS = readFileSync(decodeURIComponent(new URL(sheet, import.meta.url).pathname), 'utf8');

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
const run = (input: string | null, refines: number | null = null) => ({
  ...{ id: 12, status: 'completed', input, market: null, intent: null, coverage: null },
  ...{ result: null, createdAt: null, endedAt: null, cancelRequestedAt: null, origin: 'user' },
  refines,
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

it('leads to the search it was narrowed from, by that one’s number (P2-8d-f11)', async () => {
  await open();
  await act(async () => answer(200, run('Acme ZX100', 3)));
  const link = document.querySelector('a');
  expect(link?.outerHTML).toBe('<a href="#/search/3">search #3</a>');
  expect(link?.closest('p')?.textContent).toBe('finished · Narrowed from search #3');
});

it('breaks a heading that is one long link over lines, whole (P2-8d-f11)', async () => {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.body.append(style);
  const link = `https://shop.example/${'a-long-name-'.repeat(20)}`;
  await open();
  await act(async () => answer(200, run(link)));
  const h1 = document.querySelector('h1') as HTMLElement;
  expect(h1.textContent).toBe(`Search #12: ${link}`);
  const is = getComputedStyle(h1);
  expect(is.getPropertyValue('overflow-wrap')).toBe('anywhere');
  // Nothing of it is cut off.
  for (const cut of ['hidden', 'ellipsis', 'nowrap']) {
    expect([is.overflow, is.textOverflow, is.whiteSpace]).not.toContain(cut);
  }
});

it('names nothing where there is no such search, or it is another profile’s', async () => {
  await open();
  await act(async () => answer(404, { error: { code: 'not_found', message: 'No such search.' } }));
  expect(heading()).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(t.search.error.not_found);
});
