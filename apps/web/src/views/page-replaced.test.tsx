// @vitest-environment jsdom
// A tab left open over an update (P2-W4): the page learns from the server's answers that another build
// is served, says so once, and leaves the reload to the person.
import { WEB_BUILD_HEADER } from '@agentic-dasher/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { App as AppView } from '../App.tsx';
import type {
  openEventStream as OpenEventStream,
  request as Request,
  streamStatus as StreamStatus,
} from '../http.ts';
import { t } from '../strings.ts';

const OWN = 'aaaaaaaaaaaaaaaa';
const NEWER = 'bbbbbbbbbbbbbbbb';
const OLDER = '9999999999999999';

/** What the server says its build is; null for no such header. */
let served: string | null;
/** The server is there. */
let up: boolean;
let signedIn: boolean;
/** What a HEAD is answered with. */
let status: number;
let asked: string[];
let sources: { onopen: () => void; onerror: () => void; readyState: number }[];
let root: Root;
let http: {
  request: typeof Request;
  openEventStream: typeof OpenEventStream;
  streamStatus: typeof StreamStatus;
};
let changes: string[];
let watching: MutationObserver;

async function open(own: string | null) {
  document.head.innerHTML = own === null ? '' : `<meta name="web-build" content="${own}">`;
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  // Each page load has modules of its own.
  vi.resetModules();
  const { App } = (await import('../App.tsx')) as { App: typeof AppView };
  http = await import('../http.ts');
  root = createRoot(place);
  await act(async () => root.render(<App />));
  changes = [];
  watching = new MutationObserver(() => changes.push(notice() ?? ''));
  watching.observe(region() as Element, { childList: true, subtree: true, characterData: true });
}
const region = () => document.querySelector('main > div:last-child > [role="status"]');
const notice = () => region()?.textContent || null;
const reload = () =>
  [...document.querySelectorAll('button')].filter((b) => b.textContent === t.pageReload);

const seen = (state: 'visible' | 'hidden') =>
  act(async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  });
const ask = () => act(async () => void (await http.request('GET', '/auth/status').catch(() => {})));

beforeEach(() => {
  served = OWN;
  up = true;
  signedIn = false;
  status = 200;
  asked = [];
  sources = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url}`);
    if (!up) throw new TypeError('no server');
    const headers = served === null ? undefined : { [WEB_BUILD_HEADER]: served };
    return init.method === 'HEAD'
      ? new Response(null, { status, headers })
      : Response.json({ passwordSet: true, signedIn, locale: true, llm: true }, { headers });
  });
  vi.stubGlobal(
    'EventSource',
    class {
      static CLOSED = 2;
      onopen = () => {};
      onerror = () => {};
      readyState = 0;
      constructor() {
        sources.push(this);
      }
      addEventListener() {}
      close() {}
    },
  );
});
afterEach(async () => {
  watching.disconnect();
  await act(async () => root.unmount());
  window.location.hash = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('says it at the first answer of the server’s new build, once, with a button', async () => {
  await open(OWN);
  expect([region()?.getAttribute('aria-live'), notice(), reload()]).toEqual(['polite', null, []]);
  served = NEWER;
  await ask();
  expect(notice()).toBe(t.pageReplaced);
  expect(reload()).toHaveLength(1);
  // The button is no part of what is announced, and comes after everything else on the page.
  expect(region()?.contains(reload()[0] ?? null)).toBe(false);
  expect([...document.querySelectorAll('button, input')].at(-1)).toBe(reload()[0]);
  for (let i = 0; i < 20; i++) await ask();
  await seen('visible');
  expect(changes).toEqual([t.pageReplaced]);
});

it('asks when the tab is looked at again, and not when it is left', async () => {
  await open(OWN);
  asked = [];
  served = NEWER;
  await seen('hidden');
  expect([asked, notice()]).toEqual([[], null]);
  await seen('visible');
  expect([asked, notice()]).toEqual([['HEAD /api/health'], t.pageReplaced]);
});

it('asks once a stream is open again after an error, and not when it opens first', async () => {
  await open(OWN);
  http.openEventStream(
    '/search/1/events',
    ['end'],
    () => {},
    () => {},
  );
  const [source] = sources;
  asked = [];
  served = NEWER;
  await act(async () => source?.onopen());
  expect(asked).toEqual([]);
  await act(async () => {
    source?.onerror();
    source?.onerror();
  });
  expect([asked, notice()]).toEqual([[], null]);
  await act(async () => source?.onopen());
  expect([asked, notice()]).toEqual([['HEAD /api/health'], t.pageReplaced]);
});

it('says nothing while the server is down, and what is so once it is back', async () => {
  await open(OWN);
  up = false;
  await seen('visible');
  await ask();
  expect(notice()).toBeNull();
  // The same build again: a restart is no update.
  up = true;
  await seen('visible');
  expect(notice()).toBeNull();
  up = false;
  await seen('visible');
  up = true;
  served = NEWER;
  await seen('visible');
  expect(notice()).toBe(t.pageReplaced);
});

it('says it of an older server too, and no longer when its own build is back', async () => {
  await open(OWN);
  served = OLDER;
  await ask();
  expect(notice()).toBe(t.pageReplaced);
  served = OWN;
  await ask();
  expect([notice(), reload()]).toEqual([null, []]);
});

it('an answer that names no build changes nothing', async () => {
  await open(OWN);
  for (const none of [null, '', '0.0.0-dev', 'x'.repeat(16)]) {
    served = none;
    await ask();
    expect(notice()).toBeNull();
  }
  served = NEWER;
  await ask();
  served = null;
  await ask();
  expect(notice()).toBe(t.pageReplaced);
});

it('says nothing on a page that has no name of its own (Vite’s, in development)', async () => {
  for (const own of [null, '', 'dev']) {
    await open(own);
    served = NEWER;
    await ask();
    await seen('visible');
    expect(notice()).toBeNull();
    await act(async () => root.unmount());
  }
  await open(OWN);
});

it('says nothing in 200 answers, looks and reconnects with the same build', async () => {
  await open(OWN);
  http.openEventStream(
    '/search/1/events',
    ['end'],
    () => {},
    () => {},
  );
  asked = [];
  for (let i = 0; i < 200; i++) {
    await ask();
    await seen('hidden');
    await seen('visible');
    await act(async () => {
      sources[0]?.onerror();
      sources[0]?.onopen();
    });
  }
  expect(asked.filter((line) => line.startsWith('HEAD'))).toHaveLength(400);
  expect([notice(), changes]).toEqual([null, []]);
});

it('asks once at a time', async () => {
  await open(OWN);
  asked = [];
  await act(async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    for (let i = 0; i < 5; i++) document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(asked).toHaveLength(1);
});

it.each([
  ['chat', './chat/ChatView.tsx', t.chat.loadFailed],
  ['review', './review/ReviewView.tsx', t.reviewLoadFailed],
])('asks when the code of a route could not be loaded (%s)', async (route, file, said) => {
  // The update comes as the code is asked for, so that no other answer names the new build.
  vi.doMock(file, () => {
    served = NEWER;
    throw new Error('no such file');
  });
  signedIn = true;
  window.location.hash = `#/${route}`;
  await open(OWN);
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(document.body.textContent).toContain(said);
    expect(notice()).toBe(t.pageReplaced);
  });
  expect(asked.at(-1)).toBe('HEAD /api/health');
  expect(asked.filter((line) => line.startsWith('HEAD'))).toHaveLength(1);
  vi.doUnmock(file);
});

it('hears the name in the answer that says why a stream was refused', async () => {
  await open(OWN);
  asked = [];
  served = NEWER;
  status = 429;
  await act(async () => expect(await http.streamStatus('/search/1/events')).toBe(429));
  expect([asked, notice()]).toEqual([['HEAD /api/search/1/events'], t.pageReplaced]);
});
