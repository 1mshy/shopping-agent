// @vitest-environment jsdom
// The app's buttons as the keyboard and a screen reader meet them (S§5.12 "Buttons", P2-W5): each says
// what it acts on, keeps the focus while its request runs and sends one request only, and hands the
// focus on where it goes away with its result. Every button that sends something is in the table at
// the end.
import type { WatchDetail, WatchListingView, WatchView } from '@agentic-dasher/shared';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationController } from '../chat/conversation.ts';
import { BROWSER_DEPS } from '../chat/deps.ts';
import { answered, asking, card, conversation, asked as question } from '../chat/fixtures.ts';
import { ListController } from '../chat/list.ts';
import { ProposalController } from '../chat/proposal.ts';
import type { EndpointView } from '../llm/endpoints.ts';
import { FilesController } from '../review/files.ts';
import { sheet } from '../review/fixtures.ts';
import { candidate, coverageRecord, message } from '../search/fixtures.ts';
import type { SseMessage } from '../search/live.ts';
import { t } from '../strings.ts';
import { Button, formatTime } from '../ui.tsx';
import { AlertsView } from './Alerts.tsx';
import { type Channel, ChannelForm, ChannelRow } from './Channels.tsx';
import { ConversationList, StartButton } from './chat/ConversationList.tsx';
import { ConversationView } from './chat/ConversationView.tsx';
import { ProposalCard } from './chat/ProposalCard.tsx';
import { Login, Setup } from './Gate.tsx';
import { LocaleStep } from './Locale.tsx';
import { EndpointList } from './llm/EndpointList.tsx';
import { LlmStep } from './llm/LlmStep.tsx';
import { FileList } from './review/FileList.tsx';
import { SettingsView } from './Settings.tsx';
import { RunView } from './search/RunView.tsx';
import { SearchView } from './search/SearchView.tsx';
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
/** How far the browser's clock has been put on. */
let passed: number;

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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  answers = {};
  asked = [];
  gate = null;
  passed = 0;
  const clock = performance.now.bind(performance);
  vi.spyOn(performance, 'now').mockImplementation(() => clock() + passed);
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
  vi.restoreAllMocks();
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
const pressAtOnce = (name: string) =>
  act(async () => {
    named(name).focus();
    named(name).click();
  });
/** A press of its own, half a second after all that was before. */
function press(name: string) {
  passed += 500;
  return pressAtOnce(name);
}
async function fill(selector: string, value: string) {
  const field = document.querySelector(selector) as HTMLInputElement;
  await act(async () => {
    // Past React's own setter, which would take the value for one it knows.
    const own = Object.getPrototypeOf(field);
    Object.getOwnPropertyDescriptor(own, 'value')?.set?.call(field, value);
    for (const kind of ['input', 'change']) field.dispatchEvent(new Event(kind, { bubbles: true }));
  });
}
/** What a person does elsewhere on the page; a click on plain text, or a Tab out, drops the focus. */
const GOES_ON: readonly [string, () => void][] = [
  ['a click on plain text', () => happen(new Event('pointerdown', { bubbles: true }), true)],
  ['the wheel', () => happen(new Event('wheel', { bubbles: true }))],
  ['a finger', () => happen(new Event('touchmove', { bubbles: true }))],
  ['Tab', () => happen(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }), true)],
  ['Page Down', () => happen(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }))],
];
function happen(e: Event, drops = false) {
  (document.activeElement ?? document.body).dispatchEvent(e);
  if (drops) (document.activeElement as HTMLElement).blur();
}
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

  it.each(GOES_ON)('nor after %s', async (_what, goOn) => {
    answers['DELETE /channels/1'] = { channel: { ...channel(1, 'Phone'), removedAt: AT } };
    const letGo = wait();
    await press('Remove: Phone');
    await act(async () => goOn());
    await letGo();
    expect(buttons().map(nameOf)).not.toContain('Remove: Phone');
    expect(focused()).toBe(document.body);
  });

  it('the second removal is announced though it reads as the first did', async () => {
    answers['GET /channels'] = { channels: [channel(1, 'Phone'), channel(2, 'Phone')] };
    await show(<SettingsView key="two" onChangeMarket={() => {}} />);
    const line = (text: string) =>
      [...document.querySelectorAll('[role="status"] p')].find((p) => p.textContent === text);
    const AS_KIND = 'Phone, ntfy, ntfy.example.org';
    answers['DELETE /channels/1'] = { channel: { ...channel(1, 'Phone'), removedAt: AT } };
    answers['DELETE /channels/2'] = { channel: { ...channel(2, 'Phone'), removedAt: AT } };
    passed += 500;
    await act(async () =>
      buttons()
        .find((b) => nameOf(b) === `Remove: ${AS_KIND}`)
        ?.click(),
    );
    const first = line('“Phone” was removed.');
    await press('Remove: Phone');
    expect(line('“Phone” was removed.')).toBeDefined();
    expect(line('“Phone” was removed.')).not.toBe(first);
    for (const id of [1, 2]) answers[`DELETE /llm/endpoints/${id}`] = {};
    await press(`Remove it: ${ONE}`);
    const model = line(t.llm.removed);
    await press('Remove it: Anthropic (Claude) for judging matches, model-two');
    expect(line(t.llm.removed)).toBeDefined();
    expect(line(t.llm.removed)).not.toBe(model);
  });

  it('two of one name are told apart by their kind or host, never by more of the address', async () => {
    const hook = { type: 'webhook', config: { url: 'https://hooks.example.org/made-up-secret' } };
    const other = { config: { serverUrl: 'https://push.example.net', topic: 'made-up-secret' } };
    answers['GET /channels'] = {
      channels: [
        channel(1, 'Phone'),
        { ...channel(2, 'Phone'), ...hook },
        { ...channel(3, 'Phone'), ...other },
        channel(4, 'Tablet'),
      ],
    };
    const at = (id: number, baseUrl: string) => ({ ...endpoint(id, 'm'), name: 'Local', baseUrl });
    answers['GET /llm/endpoints'] = {
      endpoints: [
        at(1, 'https://one.example/v1'),
        at(2, 'https://two.example/v1'),
        at(3, 'https://two.example/made-up-secret/v1'),
      ],
    };
    await show(<SettingsView key="alike" onChangeMarket={() => {}} />);
    // Two models that differ by the path alone read the same: it can hold a key.
    const tests = buttons().filter((b) => ['Test', 'Remove it'].includes(b.textContent ?? ''));
    expect(tests.map(nameOf)).toEqual([
      'Remove it: Local, m, one.example',
      'Remove it: Local, m, two.example',
      'Remove it: Local, m, two.example',
      'Test: Phone, ntfy, ntfy.example.org',
      'Test: Phone, webhook',
      'Test: Phone, ntfy, push.example.net',
      'Test: Tablet',
    ]);
    expect(buttons().map(nameOf).join()).not.toContain('made-up-secret');
  });

  it('what is in a channel’s form cannot be changed while it saves', async () => {
    const withSecret = { channels: [{ ...channel(1, 'Phone'), hasSecret: true }] };
    answers['GET /channels'] = withSecret;
    await show(<SettingsView key="form" onChangeMarket={() => {}} />);
    await press('Edit channel: Phone');
    const fields = () => [...document.querySelectorAll<HTMLInputElement>('.channel-form input')];
    const typed = () => fields().filter((f) => f.type !== 'checkbox');
    const box = () => fields().find((f) => f.type === 'checkbox') as HTMLInputElement;
    expect(typed()).toHaveLength(5);
    expect(typed().some((f) => f.readOnly)).toBe(false);
    const letGo = wait();
    await press('Save: Phone');
    expect(typed().every((f) => f.readOnly && !f.disabled)).toBe(true);
    await act(async () => box().click());
    expect([box().checked, box().disabled]).toEqual([false, false]);
    // Refused: all of it can be changed again.
    await letGo();
    expect(typed().some((f) => f.readOnly)).toBe(false);
    await act(async () => box().click());
    expect(box().checked).toBe(true);
  });

  it('a key cannot be typed while a request runs, and a model is saved once one was listed', async () => {
    await press('Add a model');
    await act(async () =>
      document.querySelector<HTMLInputElement>('input[name=llm-wire]')?.click(),
    );
    const save = () => named('Save and test');
    const key = () => document.querySelector('#llm-key') as HTMLInputElement;
    await fill('#llm-key', 'a-made-up-key');
    expect(save().getAttribute('aria-disabled')).toBe('true');
    await press('Save and test');
    expect(sent('POST')).toEqual([]);
    answers['POST /llm/models'] = { models: [{ id: 'a', displayName: 'A' }] };
    const letGo = wait();
    await press(t.llm.listModels);
    expect([key().readOnly, key().disabled]).toEqual([true, false]);
    await letGo();
    expect(key().readOnly).toBe(false);
    expect(save().hasAttribute('aria-disabled')).toBe(false);
    await press('Save and test');
    expect(sent('POST').at(-1)).toBe('POST /llm/endpoints');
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

  it.each(GOES_ON)('"Archive" leaves the focus and the window after %s', async (_what, goOn) => {
    await open(watch());
    answers['DELETE /watches/7'] = {};
    const letGo = wait();
    await press('Archive');
    now(watch({ status: 'archived' }));
    await act(async () => goOn());
    await letGo();
    expect(buttons().map((b) => b.textContent)).not.toContain('Archive');
    expect(focused()).toBe(document.body);
  });

  it('a button that went away takes no focus from the one the person went to', async () => {
    await open(watch(), listing(3));
    answers['POST /watches/7/listings/3/exclude'] = { changed: true };
    const letGo = wait();
    await press(`Stop following: ${HERE}`);
    await act(async () => named(`History: ${HERE}`).focus());
    now(watch(), listing(3, { role: 'excluded', alerts: null }));
    await letGo();
    expect(focused()).toBe(named(`History: ${HERE}`));
  });

  it('a button that its answer switches off hands the focus on, as one that goes away', async () => {
    await open(watch());
    answers['POST /refresh'] = { watch: { state: 'not_due', nextCheckAt: AT } };
    // Archived meanwhile on another page.
    now(watch({ status: 'archived' }));
    await press('Check now');
    expect(named('Check now').disabled).toBe(true);
    expect(focused()?.tagName).toBe('H1');
  });

  it('of an archived watch a listing’s buttons are off, all but its history', async () => {
    const red = {
      key: 'r',
      label: 'Red',
      chosenBy: 'link',
      choices: [{ key: 'b', label: 'Blue' }],
    };
    await open(
      watch({ status: 'archived' }),
      listing(1, { title: 'Lamp', variant: red as never }),
      listing(2, { role: 'candidate' }),
      listing(3, { blocked: true }),
    );
    const on = [...document.querySelectorAll<HTMLButtonElement>('article button')].filter(
      (b) => !b.disabled,
    );
    expect(on.map((b) => b.textContent)).toEqual(['History', 'History', 'History']);
  });

  it('the second of a double press does not undo the first, and a later one is a press', async () => {
    await open(watch());
    answers['PATCH /watches/7'] = {};
    now(watch({ status: 'paused' }));
    await press('Pause');
    passed += 300;
    await pressAtOnce('Resume');
    expect(sent('PATCH')).toHaveLength(1);
    // Nothing tells that it waits: it is over before a person has read the answer.
    expect(named('Resume').hasAttribute('aria-disabled')).toBe(false);
    passed += 200;
    await pressAtOnce('Resume');
    expect(sent('PATCH')).toHaveLength(2);
  });

  it('after a failure too, and a press left out does not make the wait longer', async () => {
    await open(watch());
    await press('Pause');
    expect(said()).toContain('refused');
    passed += 400;
    await pressAtOnce('Pause');
    expect(sent('PATCH')).toHaveLength(1);
    passed += 100;
    await pressAtOnce('Pause');
    expect(sent('PATCH')).toHaveLength(2);
  });

  it('and another button can be pressed at once', async () => {
    await open(watch());
    answers['PATCH /watches/7'] = {};
    answers['POST /refresh'] = { watch: { state: 'not_due', nextCheckAt: AT } };
    await press('Pause');
    await pressAtOnce('Check now');
    expect(asked.slice(-3)).toEqual(['GET /watches/7', 'POST /refresh', 'GET /watches/7']);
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

  it('but not where the person went on by a click on plain text', async () => {
    const item = (id: number) => ({ id, createdAt: AT, preview: `talk ${id}` });
    answers['GET /chat/conversations'] = { items: [item(1), item(2)], next: null };
    answers['DELETE /chat/conversations/1'] = {};
    await show(
      <ConversationList controller={new ListController(BROWSER_DEPS)} onOpen={() => {}} />,
    );
    const letGo = wait();
    await press('Delete the conversation: talk 1');
    await act(async () => GOES_ON[0]?.[1]());
    await letGo();
    expect(buttons().map(nameOf)).not.toContain('Delete the conversation: talk 1');
    expect(focused()).toBe(document.body);
  });

  it('conversations that begin alike, or are empty, are told apart by when they began', async () => {
    const item = (id: number, preview: string | null) => ({
      ...{ id, preview, createdAt: `2026-11-${10 + id}T09:30:00.000Z` },
    });
    answers['GET /chat/conversations'] = {
      items: [item(1, 'hello'), item(2, 'hello'), item(3, null), item(4, null), item(5, 'lamp')],
      next: null,
    };
    await show(
      <ConversationList controller={new ListController(BROWSER_DEPS)} onOpen={() => {}} />,
    );
    expectTold();
    const day = formatTime('2026-11-12T09:30:00.000Z');
    named(`hello, ${day}`);
    named(`Delete the conversation: hello, ${day}`);
    named('Delete the conversation: lamp');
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

  it('a suggestion that is done takes the focus, but not after a click on plain text', async () => {
    const done = { id: 8, result: 'dismissed', message: 'done', applied: null, refusalCode: null };
    for (const goOn of [false, true]) {
      answers['GET /chat/proposals/8'] = card();
      answers['POST /chat/proposals/8/dismiss'] = done;
      const controller = new ProposalController(8, BROWSER_DEPS);
      await show(<ProposalCard key={String(goOn)} controller={controller} name="Suggestion A" />);
      const letGo = wait();
      await press('Dismiss: Suggestion A');
      if (goOn) await act(async () => GOES_ON[0]?.[1]());
      await letGo();
      expect(focused()?.tagName).toBe(goOn ? 'BODY' : 'ARTICLE');
    }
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

describe('a key that is held down', () => {
  it.each(['Enter', ' '])('presses once: “%s”', async (key) => {
    await show(<Button>Test</Button>);
    const down = (repeat: boolean, k = key) => {
      const e = new KeyboardEvent('keydown', { key: k, repeat, bubbles: true, cancelable: true });
      named('Test').dispatchEvent(e);
      // The browser presses the button unless this is so.
      return e.defaultPrevented;
    };
    expect([down(false), down(true), down(true, 'Tab')]).toEqual([false, true, false]);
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
    // The one before was no request, but looked like one to the button.
    await press('Save');
    expect(submitted).toHaveBeenCalledTimes(1);
  });
});

describe('every button that sends something sends it once, pressed again while it waits', () => {
  const no = () => {};
  const RUN = {
    ...{ id: 12, status: 'running', input: 'Widget', market: null, intent: null, coverage: null },
    ...{ result: null, createdAt: null, endedAt: null, cancelRequestedAt: null, refines: null },
    origin: 'user',
  };
  const priced = {
    ...endpoint(1, 'model-one'),
    prices: {
      currency: 'USD',
      standard: { input: 1000, output: 2000, cacheRead: null, cacheWrite: null },
      longPrompt: null,
    },
    recordMeta: { prices: { incomplete: true, note: null }, lastProbe: null },
  };
  const robots = { key: 'fetch.robots', value: 'observe', isSet: true, source: 'default' };
  const wire = (n: number) =>
    act(async () =>
      document.querySelectorAll<HTMLInputElement>('input[name=llm-wire]')[n]?.click(),
    );
  const chat = (over: object, ...messages: never[]) => {
    answers['GET /chat/conversations/1'] = conversation(messages, over as never);
    return show(
      <ConversationView
        controller={new ConversationController(1, BROWSER_DEPS)}
        onOpen={no}
        onBack={no}
        newConversation={null}
      />,
    );
  };
  const proposal = (given: unknown) => {
    answers['GET /chat/proposals/8'] = given;
    const controller = new ProposalController(8, BROWSER_DEPS);
    return show(<ProposalCard controller={controller} name="Suggestion A" />);
  };
  const run = () => <RunView id={12} onOpen={no} onBack={no} onMarketNotSet={no} />;
  const median = { amountMinor: 1000, currency: 'CAD' };
  const chip = {
    ...{ type: 'clarify', ask: true, attribute: 'colour', spreadBp: 500 },
    options: [
      { value: 'Red', offers: 2, stores: 2, median },
      { value: 'Blue', offers: 2, stores: 2, median },
    ],
  };

  /** Draws each view, in a state in which its buttons can be pressed; and what each then sends. */
  const VIEWS: readonly [string, () => Promise<unknown>, Record<string, string>][] = [
    [
      'the settings',
      async () => {
        answers['GET /settings'] = { settings: [robots] };
        answers['GET /channels'] = { channels: [] };
        answers['GET /llm/endpoints'] = { endpoints: [] };
        await show(<SettingsView onChangeMarket={no} />);
        await fill('#robots-mode', 'strict');
        await fill('#current-password', 'made-up');
        await fill('#new-password', 'made-up-password-1');
        await fill('#confirm-password', 'made-up-password-1');
      },
      {
        [`Save: ${t.robotsMode}`]: 'PUT /settings/fetch.robots',
        'Change password': 'POST /auth/password',
      },
    ],
    [
      'a channel and its form, and the form that adds one',
      async () => {
        await show(
          <>
            <ChannelForm changed={no} />
            <ChannelRow channel={channel(1, 'Phone')} name="Phone" changed={no} />
          </>,
        );
        await press('Add channel');
        await press('Edit channel: Phone');
        await fill('.card.channel-form input[name=name]', 'New');
        await fill('.card.channel-form input[name=url]', 'https://h.example/x');
      },
      {
        'Save: the new channel': 'POST /channels',
        'Test: Phone': 'POST /channels/1/test',
        'Disable: Phone': 'POST /channels/1/disable',
        'Remove: Phone': 'DELETE /channels/1',
        'Save: Phone': 'PATCH /channels/1',
      },
    ],
    [
      'a model and its forms, and the form that adds one',
      async () => {
        answers['GET /llm/endpoints'] = { endpoints: [priced] };
        await show(<EndpointList />);
        await press('Add a model');
        await wire(1);
        await fill('#llm-base-url', 'https://x.example/v1');
        await fill('#llm-model-id', 'm');
        await press(`Enter the key again: ${ONE}`);
        await fill('#llm-rekey-1', 'made-up');
        await press(`Edit capabilities and prices: ${ONE}`);
        await fill('#llm-record-1-maxOutputTokens', '5');
      },
      {
        [`Switch off: ${ONE}`]: 'POST /llm/endpoints/1/disable',
        [`Test again: ${ONE}`]: 'POST /llm/endpoints/1/probe',
        [`Confirm these prices: ${ONE}`]: 'PUT /llm/endpoints/1/record',
        [`Remove it: ${ONE}`]: 'DELETE /llm/endpoints/1',
        [`Save the key and test: ${ONE}`]: 'PATCH /llm/endpoints/1',
        [`Save: ${ONE}`]: 'PUT /llm/endpoints/1/record',
        'Save and test': 'POST /llm/endpoints',
      },
    ],
    [
      'the wizard’s model step',
      async () => {
        await show(<LlmStep onDone={no} />);
        await wire(0);
        await fill('#llm-key', 'made-up');
        answers['POST /llm/models'] = { models: [{ id: 'a', displayName: 'A' }] };
        await press(t.llm.listModels);
      },
      {
        [t.llm.listModels]: 'POST /llm/models',
        'Save and test': 'POST /llm/endpoints',
        [t.llm.skip]: 'PUT /settings/setup.llmStepDone',
      },
    ],
    [
      'the wizard’s model step with a model to mend',
      async () => {
        await show(<LlmStep onDone={no} />);
        await wire(1);
        await fill('#llm-base-url', 'https://x.example/v1');
        await fill('#llm-model-id', 'm');
        let id = 0;
        answers['POST /llm/endpoints'] = () => {
          id += 1;
          return {
            endpoint: {
              ...endpoint(id, `model-${id}`, AT),
              name: 'Local',
              wire: 'chat_completions',
            },
            probe: { ok: false, reason: 'auth', detail: null },
          };
        };
        await press('Save and test');
      },
      {
        'Try again: Local, model-1': 'POST /llm/endpoints/1/probe',
        'Remove it: Local, model-1': 'DELETE /llm/endpoints/1',
        'Try again: Local, model-2': 'POST /llm/endpoints/2/probe',
        'Remove it: Local, model-2': 'DELETE /llm/endpoints/2',
        [t.llm.skip]: 'PUT /settings/setup.llmStepDone',
      },
    ],
    [
      'a watch',
      async () => {
        const choices = [{ key: 'b', label: 'Blue' }];
        answers['GET /watches/7'] = {
          watch: watch(),
          listings: [
            listing(1, {
              title: 'Lamp',
              variant: { key: 'r', label: 'Red', chosenBy: 'link', choices } as never,
            }),
            listing(2, { title: 'Two', role: 'candidate' }),
            listing(3, {
              ...{ title: 'Three', lastError: 'other_id_here' },
              product: { now: '900', refused: '700', taken: null, ended: null },
            }),
            listing(4, { title: 'Four', blocked: true }),
          ],
        };
        await show(<WatchDetailView id={7} onBack={no} />);
        await fill('#variant-1', 'b');
      },
      {
        'Check now': 'POST /refresh',
        Pause: 'PATCH /watches/7',
        Archive: 'DELETE /watches/7',
        Save: 'PATCH /watches/7',
        'Track this variant: Lamp, Red, shop.example.ca': 'POST /watches/7/listings/1/variant',
        'Stop following: Lamp, Red, shop.example.ca': 'POST /watches/7/listings/1/exclude',
        'Wrong match: Lamp, Red, shop.example.ca': 'POST /watches/7/listings/1/wrong-match',
        'Stop following: Two, shop.example.ca': 'POST /watches/7/listings/2/exclude',
        'Follow: Two, shop.example.ca': 'POST /watches/7/listings/2/track',
        'Wrong match: Two, shop.example.ca': 'POST /watches/7/listings/2/wrong-match',
        [`${t.product.take}: Three, shop.example.ca`]: 'POST /watches/7/listings/3/product',
        'Stop following: Three, shop.example.ca': 'POST /watches/7/listings/3/exclude',
        'Wrong match: Three, shop.example.ca': 'POST /watches/7/listings/3/wrong-match',
        'Stop following: Four, shop.example.ca': 'POST /watches/7/listings/4/exclude',
        'Wrong match: Four, shop.example.ca': 'POST /watches/7/listings/4/wrong-match',
        'Read it again: Four, shop.example.ca': 'POST /watches/7/listings/4/unblock',
      },
    ],
    [
      'the watches',
      async () => {
        answers['GET /watches'] = { watches: [] };
        await show(<WatchesView onOpen={no} onMarketNotSet={no} />);
        await fill('form input', 'Widget');
      },
      { Watch: 'POST /watches' },
    ],
    [
      'the alerts',
      async () => {
        answers['GET /notifications'] = { items: [], next: 9 };
        await show(<AlertsView />);
      },
      { 'Load more': 'GET /notifications?before=9' },
    ],
    [
      'the searches',
      async () => {
        answers['GET /search'] = { items: [], next: 9 };
        await show(<SearchView onOpen={no} onMarketNotSet={no} />);
        await fill('form input', 'Widget');
      },
      { Search: 'POST /search', 'Load more': 'GET /search?before=9' },
    ],
    [
      'a search going on',
      async () => {
        answers['GET /search/12'] = RUN;
        await show(run());
        const block = candidate(1, 'one.example.ca', 39_999);
        await act(async () => send(message(1, 'block', { blockId: 1, block })));
      },
      {
        'Cancel search': 'POST /search/12/cancel',
        [`Watch this: ${candidate(1, 'x', 1).title}, one.example.ca`]: 'POST /watches',
      },
    ],
    [
      'a search that asks back',
      async () => {
        const result = {
          ...{ kind: 'ranked', groups: [], apart: [], headline: null, noHeadline: null },
          ...{ rulesOnly: true, clarify: chip },
        };
        const ended = { status: 'completed', coverage: coverageRecord };
        answers['GET /search/12'] = { ...RUN, ...ended, result };
        await show(run());
        await act(async () => {
          send(message(1, 'block', { blockId: 1, block: chip }));
          send(message(2, 'end', ended));
        });
      },
      { Red: 'POST /search/12/refine', Blue: 'POST /search/12/refine' },
    ],
    [
      'the conversations',
      async () => {
        const item = (id: number) => ({ id, createdAt: AT, preview: `talk ${id}` });
        answers['GET /chat/conversations'] = { items: [item(1)], next: 1 };
        const controller = new ListController(BROWSER_DEPS);
        await show(<ConversationList controller={controller} onOpen={no} />);
      },
      {
        [t.chat.start]: 'POST /chat/conversations',
        'Delete the conversation: talk 1': 'DELETE /chat/conversations/1',
        'Load more': 'GET /chat/conversations?before=1',
      },
    ],
    [
      'the start of a conversation',
      () => show(<StartButton controller={new ListController(BROWSER_DEPS)} onOpen={no} />),
      { [t.chat.start]: 'POST /chat/conversations' },
    ],
    [
      'a conversation',
      async () => {
        await chat({}, question(1) as never, answered(2) as never);
        await fill('textarea', 'hello');
      },
      { [t.chat.send]: 'POST /chat/conversations/1/messages' },
    ],
    [
      'a conversation that is being answered',
      () => chat({ run: { answers: 1, state: 'running' } }, question(1) as never),
      { [t.chat.stop]: 'POST /chat/conversations/1/cancel' },
    ],
    [
      'a suggestion',
      () => proposal(card()),
      {
        'Confirm: Suggestion A': 'POST /chat/proposals/8/confirm',
        'Dismiss: Suggestion A': 'POST /chat/proposals/8/dismiss',
      },
    ],
    [
      'a suggestion that asks for a target',
      () => proposal(card({ change: asking() })),
      { 'Dismiss: Suggestion A': 'POST /chat/proposals/8/dismiss' },
    ],
    [
      'the files to label',
      async () => {
        const { pairs: _, ...rest } = sheet();
        const entry = { ...rest, id: 'a', reviewedAt: null };
        answers['GET /review/files'] = { entries: [entry], damaged: ['c'], unreadable: [] };
        const controller = new FilesController(BROWSER_DEPS as never, no);
        await show(<FileList controller={controller} onOpen={no} onBack={no} />);
      },
      {
        [`Delete ${sheet().run.id}`]: 'DELETE /review/files/a',
        'Move it out of the list: c': 'DELETE /review/files/c',
      },
    ],
    [
      'the first password',
      async () => {
        await show(<Setup onDone={no} />);
        await fill('#pw', 'a-made-up-password-1');
        await fill('#pw2', 'a-made-up-password-1');
      },
      { [t.setupSubmit]: 'POST /auth/setup' },
    ],
    [
      'the sign-in',
      async () => {
        await show(<Login onDone={no} notice={null} />);
        await fill('#pw', 'made-up');
      },
      { [t.loginSubmit]: 'POST /auth/login' },
    ],
    [
      'the market',
      async () => {
        answers['GET /settings'] = { settings: [] };
        await show(<LocaleStep onDone={no} />);
        await fill('#country', 'CA');
        await fill('#currency', 'CAD');
        await fill('#language', 'en');
      },
      { [t.localeSubmit]: 'PUT /settings/market.country' },
    ],
  ];

  it.each(VIEWS)('%s', async (_view, draw, sends) => {
    const found: Record<string, string> = {};
    await draw();
    const count = buttons().length;
    for (let i = 0; i < count; i++) {
      await show(null);
      await draw();
      const pressed = buttons()[i] as HTMLButtonElement;
      const name = nameOf(pressed);
      asked = [];
      passed += 500;
      const letGo = wait();
      await act(async () => pressed.click());
      await act(async () => pressed.click());
      const requests = asked.filter((a) => !a.startsWith('GET ') || a.includes('before='));
      if (requests.length > 0) found[name] = requests.join(' and ');
      await show(null);
      await letGo();
    }
    expect(found).toEqual(sends);
  });
});
