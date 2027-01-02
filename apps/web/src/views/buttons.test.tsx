// @vitest-environment jsdom
// The app's buttons as the keyboard and a screen reader meet them (S§5.12 "Buttons", P2-W5): each says
// what it acts on, keeps the focus while its request runs and sends one request only, and hands the
// focus on where it goes away with its result.
import type { WatchDetail, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListController } from '../chat/list.ts';
import { ProposalController } from '../chat/proposal.ts';
import type { EndpointView } from '../llm/endpoints.ts';
import { FilesController } from '../review/files.ts';
import { sheet } from '../review/fixtures.ts';
import { candidate, message } from '../search/fixtures.ts';
import type { SseMessage } from '../search/live.ts';
import { t } from '../strings.ts';
import { Button } from '../ui.tsx';
import { AlertsView } from './Alerts.tsx';
import type { Channel } from './Channels.tsx';
import { ConversationList } from './chat/ConversationList.tsx';
import { ProposalCard } from './chat/ProposalCard.tsx';
import { FileList } from './review/FileList.tsx';
import { SettingsView } from './Settings.tsx';
import { RunView } from './search/RunView.tsx';
import { WatchDetailView } from './WatchDetail.tsx';
import { WatchesView } from './Watches.tsx';

const AT = '2026-11-20T09:30:00.000Z';
let root: Root;
/** What each request is answered, by method and path; a function is asked at each. */
let answers: Record<string, unknown>;
let asked: string[];
/** The next answers wait until they are let go. */
let gate: Promise<void> | null;
let send: (m: SseMessage) => void;

async function request(method: string, path: string): Promise<Response> {
  asked.push(`${method} ${path}`);
  const held = gate;
  await held;
  const given = answers[`${method} ${path}`];
  const answer = typeof given === 'function' ? given() : given;
  if (answer === undefined) {
    return Response.json({ error: { code: 'x', message: 'refused' } }, { status: 500 });
  }
  return Response.json(answer);
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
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
  answers = {};
  asked = [];
  gate = null;
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    request(init.method ?? 'GET', url.replace('/api', '')),
  );
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

const show = (view: ReactNode) => act(async () => root.render(view));
const buttons = () => [...document.querySelectorAll('button')];
const nameOf = (b: Element) => b.getAttribute('aria-label') ?? b.textContent ?? '';
const named = (name: string) => {
  const found = buttons().filter((b) => nameOf(b) === name);
  if (found.length !== 1) {
    throw new Error(`${found.length} buttons “${name}” among ${buttons().map(nameOf).join(' | ')}`);
  }
  return found[0] as HTMLButtonElement;
};
/** As the keyboard does it: the focus is there first. */
const press = (name: string) =>
  act(async () => {
    named(name).focus();
    named(name).click();
  });
/** Holds the answers from now on, until the function given back is called. */
function wait() {
  let letGo = () => {};
  gate = new Promise((resolve) => {
    letGo = resolve;
  });
  return () =>
    act(async () => {
      gate = null;
      letGo();
    });
}
const focused = () => document.activeElement;
const sent = (method: string) => asked.filter((a) => a.startsWith(`${method} `));
const said = () =>
  [...document.querySelectorAll('[role="status"], [role="alert"]')]
    .map((e) => e.textContent)
    .filter((text) => text !== '');

/** Each has a name of its own on the page, which begins with its visible words (WCAG 2.5.3). */
function expectTold() {
  const names = buttons().map(nameOf);
  expect(names.filter((n, i) => names.indexOf(n) !== i)).toEqual([]);
  for (const b of buttons()) expect(nameOf(b).startsWith(b.textContent ?? '?')).toBe(true);
}
/** Pressed twice while its answer is waited for: one request, and the focus stays on it. */
async function expectHeld(name: string, method: string) {
  const before = sent(method).length;
  const letGo = wait();
  await press(name);
  const b = focused() as HTMLButtonElement;
  expect(b.tagName).toBe('BUTTON');
  // A browser takes the focus from a button that is `disabled`; jsdom leaves it there.
  expect(b.disabled).toBe(false);
  expect(b.getAttribute('aria-disabled')).toBe('true');
  await act(async () => b.click());
  expect(sent(method)).toHaveLength(before + 1);
  expect(focused()).toBe(b);
  return letGo;
}

const channel = (id: number, name: string): Channel => ({
  ...{ id, name, type: 'ntfy', enabled: true, removedAt: null, hasSecret: false, refused: null },
  config: { serverUrl: 'https://ntfy.example.org', topic: 'deals' },
});
const endpoint = (id: number, model: string, disabledAt: string | null = null) =>
  ({
    ...{ id, name: 'Anthropic (Claude) for judging matches', role: 'judge', model, disabledAt },
    ...{ wire: 'anthropic_messages', baseUrl: 'https://api.example.com', keyState: 'set' },
    ...{ breakerOpenUntil: null, consecutiveFailures: 0, prices: null, recordMeta: null },
    ...{ capabilities: { contextLength: null, maxOutputTokens: null }, updatedAt: AT },
    createdAt: AT,
  }) as unknown as EndpointView;
const ONE = 'Anthropic (Claude) for judging matches, model-one';

describe('on the settings page', () => {
  beforeEach(async () => {
    const robots = { key: 'fetch.robots', value: 'observe', isSet: true, source: 'default' };
    answers['GET /settings'] = { settings: [robots] };
    answers['GET /channels'] = { channels: [channel(1, 'Phone'), channel(2, 'Tablet')] };
    answers['GET /llm/endpoints'] = {
      endpoints: [endpoint(1, 'model-one'), endpoint(2, 'model-two', AT)],
    };
    await show(<SettingsView onChangeMarket={() => {}} />);
  });

  it('every button says which channel or model it acts on, also in an open form', async () => {
    expectTold();
    expect(buttons().filter((b) => b.textContent === 'Test')).toHaveLength(2);
    named('Test: Phone');
    await press('Edit channel: Phone');
    await press('Edit channel: Tablet');
    await press('Add channel');
    await press(`Edit capabilities and prices: ${ONE}`);
    await press(`Enter the key again: ${ONE}`);
    expectTold();
  });

  it('a test keeps the focus and is sent once', async () => {
    const outcome = { attempt: { kind: 'accepted' }, errorClass: null };
    answers['POST /channels/2/test'] = { outcome };
    const letGo = await expectHeld('Test: Tablet', 'POST');
    await letGo();
    expect(focused()).toBe(named('Test: Tablet'));
    expect(focused()?.hasAttribute('aria-disabled')).toBe(false);
    expect(said()).toContain('Test: accepted');
  });

  it('a switch keeps the focus under its new name', async () => {
    answers['POST /channels/1/disable'] = { channel: { ...channel(1, 'Phone'), enabled: false } };
    await press('Disable: Phone');
    expect(focused()).toBe(named('Enable: Phone'));
  });

  it('a removed channel is told, and its heading has the focus', async () => {
    answers['DELETE /channels/1'] = { channel: { ...channel(1, 'Phone'), removedAt: AT } };
    await press('Remove: Phone');
    expect(focused()?.textContent).toBe(t.channelsTitle);
    expect(said()).toContain('“Phone” was removed.');
  });

  it('but not once the person has gone on to something else', async () => {
    answers['DELETE /channels/1'] = { channel: { ...channel(1, 'Phone'), removedAt: AT } };
    const letGo = wait();
    await press('Remove: Phone');
    await act(async () => named('Test: Tablet').focus());
    await letGo();
    expect(buttons().map(nameOf)).not.toContain('Remove: Phone');
    expect(focused()).toBe(named('Test: Tablet'));
  });

  it('nor where the press gave the button no focus, as a mouse in Safari', async () => {
    answers['DELETE /channels/1'] = { channel: { ...channel(1, 'Phone'), removedAt: AT } };
    await act(async () => named('Remove: Phone').click());
    expect(buttons().map(nameOf)).not.toContain('Remove: Phone');
    expect(focused()).toBe(document.body);
  });

  it('a form has the focus when it opens, and gives it back to its button', async () => {
    answers['PATCH /channels/1'] = { channel: channel(1, 'Phone') };
    await press('Edit channel: Phone');
    expect(focused()?.tagName).toBe('FORM');
    expect(focused()?.getAttribute('aria-label')).toBe('Edit channel: Phone');
    await press('Cancel: Phone');
    expect(focused()).toBe(named('Edit channel: Phone'));
    await press('Edit channel: Phone');
    const letGo = await expectHeld('Save: Phone', 'PATCH');
    await letGo();
    expect(document.querySelector('form.channel-form')).toBeNull();
    expect(focused()).toBe(named('Edit channel: Phone'));
  });

  it('a form that was refused keeps the focus on its Save', async () => {
    await press('Edit channel: Phone');
    await press('Save: Phone');
    expect(said()).toContain('refused');
    expect(focused()).toBe(named('Save: Phone'));
  });

  it('a setting that is saved, and so has nothing more to save, keeps it too', async () => {
    const select = document.querySelector('select') as HTMLSelectElement;
    await act(async () => {
      select.value = 'strict';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    answers['PUT /settings/fetch.robots'] = {
      setting: { key: 'fetch.robots', value: 'strict', isSet: true, source: 'database' },
    };
    const name = `Save: ${t.robotsMode}`;
    await press(name);
    expect(sent('PUT')).toHaveLength(1);
    expect(focused()).toBe(named(name));
    expect(named(name).disabled).toBe(false);
    await press(name);
    expect(sent('PUT')).toHaveLength(1);
  });

  it('a removed model is told, and a saved key goes back to the button of its form', async () => {
    answers['DELETE /llm/endpoints/1'] = {};
    await press(`Enter the key again: ${ONE}`);
    const field = document.querySelector('#llm-rekey-1') as HTMLInputElement;
    field.value = 'a-made-up-key';
    answers['PATCH /llm/endpoints/1'] = {
      ...{ endpoint: endpoint(1, 'model-one'), applied: true },
      probe: { ok: true, prices: { incomplete: false } },
    };
    await press(`Save the key and test: ${ONE}`);
    expect(document.querySelector('#llm-rekey-1')).toBeNull();
    expect(focused()).toBe(named(`Enter the key again: ${ONE}`));
    await press(`Remove it: ${ONE}`);
    expect(focused()?.textContent).toBe(t.llm.sectionTitle);
    expect(said()).toContain(t.llm.removed);
  });

  it('the form that adds a model has the focus when it opens, and gives it back', async () => {
    await press('Add a model');
    expect(focused()?.getAttribute('aria-label')).toBe('Add a model');
    expect(focused()?.contains(document.querySelector('.llm-form'))).toBe(true);
    await press('Cancel: Add a model');
    expect(focused()).toBe(named('Add a model'));
  });
});

const cad = (amountMinor: number) => ({ amountMinor, currency: 'CAD' as const });
const listing = (listingId: number, over: Partial<WatchListingView> = {}) =>
  ({
    ...{ listingId, role: 'tracked', addedBy: 'user', title: 'Widget' },
    url: `https://shop.example.ca/products/w-${listingId}`,
    ...{ storeHost: 'shop.example.ca', trustTier: 'known', trustReasons: [] },
    ...{ condition: 'new', conditionUnknown: false, alerts: { can: true }, currency: 'CAD' },
    price: { effective: cad(9_000), sticker: cad(9_000), observedAt: AT, observationId: 1 },
    ...{ freshness: 'current', otherCurrencyRead: null, availability: 'in' },
    ...{ availabilityAt: AT, lastObservedAt: AT, lastReadAt: AT, consecutiveErrors: 0 },
    ...{ lastError: null, nextCheckAt: null, variant: null, gone: null, goneRun: null },
    ...{ blocked: false, product: null, dropNotTold: null },
    ...over,
  }) as WatchListingView;
const watch = (over: Partial<WatchView> = {}) =>
  ({
    ...{ id: 7, kind: 'query', input: 'Widget', market: 'CA', currency: 'CAD', status: 'active' },
    rules: { targetPrice: null, dropBasisPoints: 500, restock: false },
    ...{ targetCurrencyMismatch: false, cooldownSeconds: 43_200, alerts: { can: true } },
    ...{ noShopReadable: false, createdAt: AT, pausedAt: null, archivedAt: null },
    ...{ restockEnabledAt: null, reference: null, lookup: null },
    counts: { tracked: 1, candidate: 0, excluded: 0 },
    lastAlerts: { price_drop: null, restock: null },
    ...over,
  }) as WatchView;

describe('on a watch’s own page', () => {
  const now = (w: WatchView, ...listings: WatchListingView[]) => {
    answers['GET /watches/7'] = { watch: w, listings } satisfies WatchDetail;
  };
  const open = (w: WatchView, ...listings: WatchListingView[]) => {
    now(w, ...listings);
    return show(<WatchDetailView id={7} onBack={() => {}} />);
  };
  const HERE = 'Widget, shop.example.ca';

  it('every button of a listing says which one', async () => {
    const red = {
      key: 'r',
      label: 'Red',
      chosenBy: 'link',
      choices: [{ key: 'b', label: 'Blue' }],
    };
    await open(
      watch(),
      listing(1, { variant: red as never, title: 'Lamp' }),
      listing(2, { storeHost: 'other.example.ca', role: 'candidate' }),
      // Two of one store with one title: the path tells them apart, as their cards do.
      listing(3),
      listing(4, { blocked: true }),
    );
    expectTold();
    named('Track this variant: Lamp, Red, shop.example.ca');
    named('Follow: Widget, other.example.ca');
    named('Stop following: Widget, shop.example.ca/products/w-3');
    named('Read it again: Widget, shop.example.ca/products/w-4');
  });

  it.each([
    ['Stop following', 'exclude', listing(3), listing(3, { role: 'excluded', alerts: null })],
    ['Follow', 'track', listing(3, { role: 'candidate' }), listing(3)],
    ['Read it again', 'unblock', listing(3, { blocked: true }), listing(3)],
    [
      t.product.take,
      'product',
      listing(3, {
        lastError: 'other_id_here',
        product: { now: '900', refused: '700', taken: null, ended: null },
      }),
      listing(3),
    ],
  ])('“%s” goes with its answer: the focus is on its listing', async (words, path, was, is) => {
    await open(watch(), was);
    answers[`POST /watches/7/listings/3/${path}`] = { changed: true };
    const letGo = await expectHeld(`${words}: ${HERE}`, 'POST');
    now(watch(), is);
    await letGo();
    expect(buttons().map((b) => b.textContent)).not.toContain(words);
    expect(focused()?.tagName).toBe('H3');
    expect(focused()?.textContent).toBe('Widget');
  });

  it('a button whose press failed has the focus still', async () => {
    await open(watch(), listing(3));
    await press(`Stop following: ${HERE}`);
    expect(said()).toContain('refused');
    expect(focused()).toBe(named(`Stop following: ${HERE}`));
  });

  it('"Pause" turns into "Resume" under the focus; "Archive" hands it to the heading', async () => {
    await open(watch());
    answers['PATCH /watches/7'] = {};
    const letGo = await expectHeld('Pause', 'PATCH');
    now(watch({ status: 'paused' }));
    await letGo();
    expect(focused()).toBe(named('Resume'));
    answers['DELETE /watches/7'] = {};
    now(watch({ status: 'archived' }));
    await press('Archive');
    expect(buttons().map((b) => b.textContent)).not.toContain('Archive');
    expect(focused()?.tagName).toBe('H1');
  });

  it('"Check now" and the Save of the rules keep it', async () => {
    await open(watch());
    answers['POST /refresh'] = { watch: { state: 'not_due', nextCheckAt: AT } };
    answers['PATCH /watches/7'] = { watch: watch() };
    await (await expectHeld('Check now', 'POST'))();
    expect(focused()).toBe(named('Check now'));
    await (await expectHeld('Save', 'PATCH'))();
    expect(focused()).toBe(named('Save'));
  });
});

describe('in the lists', () => {
  it('"Open" says which watch', async () => {
    answers['GET /watches'] = { watches: [watch(), watch({ id: 8, input: 'Gadget' })] };
    await show(<WatchesView onOpen={() => {}} onMarketNotSet={() => {}} />);
    expectTold();
    named('Open: Gadget');
  });

  it('"Load more" loads a page once; with the last one the line in its place has the focus', async () => {
    const item = (eventId: number) => ({
      ...{ eventId, kind: 'system', title: `Notice ${eventId}`, body: '', url: null },
      ...{ createdAt: AT, inApp: 'accepted' },
    });
    answers['GET /notifications'] = { items: [item(9)], next: 9 };
    answers['GET /notifications?before=9'] = { items: [item(8)], next: 8 };
    answers['GET /notifications?before=8'] = { items: [item(7)], next: null };
    await show(<AlertsView />);
    await (await expectHeld('Load more', 'GET'))();
    expect(document.querySelectorAll('article')).toHaveLength(2);
    expect(focused()).toBe(named('Load more'));
    await press('Load more');
    expect(document.querySelectorAll('article')).toHaveLength(3);
    expect(focused()?.textContent).toBe(t.allLoaded);
  });

  it('a list that had one page only says nothing of it', async () => {
    answers['GET /notifications'] = { items: [], next: null };
    await show(<AlertsView />);
    expect(document.body.textContent).not.toContain(t.allLoaded);
  });

  it('a deleted conversation gives the focus to the heading of the list', async () => {
    const item = (id: number) => ({ id, createdAt: AT, preview: `talk ${id}` });
    answers['GET /chat/conversations'] = { items: [item(1), item(2)], next: null };
    answers['DELETE /chat/conversations/1'] = {};
    const ask = async (method: string, path: string) => (await request(method, path)).json();
    const controller = new ListController({ request: ask, ask: () => true } as never);
    await show(<ConversationList controller={controller} onOpen={() => {}} />);
    expectTold();
    await (await expectHeld('Delete the conversation: talk 1', 'DELETE'))();
    expect(focused()?.textContent).toBe(t.chat.listTitle);
  });

  it('a file to label that is deleted or set aside does too', async () => {
    const { pairs: _, ...rest } = sheet();
    const entry = (id: string) => ({
      ...{ ...rest, id, run: { ...rest.run, id: `run-${id}` }, reviewedAt: null },
    });
    const list = (...damaged: string[]) => ({
      ...{ entries: [entry('a'), entry('b')], damaged, unreadable: [] },
    });
    answers['GET /review/files'] = list('c', 'd');
    answers['DELETE /review/files/c'] = { setAside: 'folder' };
    const ask = async (method: string, path: string) => (await request(method, path)).json();
    const controller = new FilesController({ request: ask, ask: () => true } as never, () => {});
    await show(<FileList controller={controller} onOpen={() => {}} onBack={() => {}} />);
    expectTold();
    const letGo = await expectHeld('Move it out of the list: c', 'DELETE');
    answers['GET /review/files'] = list('d');
    await letGo();
    expect(focused()?.tagName).toBe('H2');
  });
});

describe('in a search and in the chat', () => {
  const RUN = {
    ...{ id: 12, status: 'running', input: 'Widget', market: null, intent: null, coverage: null },
    ...{ result: null, createdAt: null, endedAt: null, cancelRequestedAt: null, refines: null },
    origin: 'user',
  };
  const openRun = async () => {
    answers['GET /search/12'] = RUN;
    await show(<RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />);
  };

  it('"Watch this" says which offer, and keeps the focus', async () => {
    await openRun();
    await act(async () => {
      send(message(1, 'block', { blockId: 1, block: candidate(1, 'one.example.ca', 39_999) }));
      send(message(2, 'block', { blockId: 2, block: candidate(2, 'two.example.ca', 41_999) }));
    });
    expectTold();
    const name = `Watch this: ${candidate(2, 'x', 1).title}, two.example.ca`;
    answers['POST /watches'] = { created: true };
    await (await expectHeld(name, 'POST'))();
    expect(focused()).toBe(named(name));
  });

  it('"Cancel search" keeps the focus until the result takes its place', async () => {
    await openRun();
    answers['POST /search/12/cancel'] = { searchRunId: 12, status: 'cancelled' };
    const letGo = await expectHeld('Cancel search', 'POST');
    expect(focused()?.textContent).toBe('Cancelling…');
    answers['GET /search/12'] = { ...RUN, status: 'cancelled' };
    await letGo();
    expect(focused()?.textContent).toBe(t.search.resultsTitle);
  });

  it('"Read the search again" goes once it was read: the heading has the focus', async () => {
    answers['GET /search/12'] = undefined;
    await show(<RunView id={12} onOpen={() => {}} onBack={() => {}} onMarketNotSet={() => {}} />);
    answers['GET /search/12'] = RUN;
    await press('Read the search again');
    expect(buttons().map(nameOf)).not.toContain('Read the search again');
    expect(focused()?.textContent).toBe('Search #12: Widget');
  });

  it('the buttons of a suggestion’s card say which suggestion', async () => {
    const card = {
      ...{ id: 5, state: 'pending', change: null, wouldRefuse: null, expiresAt: AT },
      ...{ kind: 'create_watch', message: null, applied: null },
    };
    answers['GET /chat/proposals/5'] = card;
    answers['GET /chat/proposals/6'] = { ...card, id: 6 };
    const ask = async (method: string, path: string) => (await request(method, path)).json();
    const controllers = [5, 6].map((id) => new ProposalController(id, { request: ask } as never));
    await show(
      controllers.map((c, i) => (
        <ProposalCard key={c.id} controller={c} name={`Suggestion ${'AB'[i]}`} />
      )),
    );
    expect(buttons().length).toBeGreaterThan(1);
    expectTold();
    named('Dismiss: Suggestion B');
  });
});

describe('a button of a form', () => {
  it('that is closed sends nothing, by a press or by Enter in a field, which presses it', async () => {
    const submitted = vi.fn((e: { preventDefault(): void }) => e.preventDefault());
    const form = (closed: boolean) => (
      <form onSubmit={submitted}>
        <input />
        <Button type="submit" closed={closed}>
          Save
        </Button>
      </form>
    );
    await show(form(true));
    await press('Save');
    expect(submitted).not.toHaveBeenCalled();
    await show(form(false));
    await press('Save');
    expect(submitted).toHaveBeenCalledTimes(1);
  });
});
