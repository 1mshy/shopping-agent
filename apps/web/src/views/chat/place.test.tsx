// @vitest-environment jsdom
// Where the window stands, and what has the focus, when a conversation is come back to (P2-8d-f11,
// P2-8d-f12, P2-8d-f14, P2-8d-f15). jsdom has a history and a focus but no layout: how far the window is moved is
// told here by a stand-in, and seen in a browser alone.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationController } from '../../chat/conversation.ts';
import {
  answered,
  asked,
  card,
  conversation,
  FakeServer,
  price,
  updateChange,
} from '../../chat/fixtures.ts';
import { ConversationView } from './ConversationView.tsx';

let root: Root;
let moved: number[];
/** How high the page is, and what is told of it when that changes. */
let height: number;
const watching = new Set<() => void>();
/** How much of the page's growth came above the first of its parts. */
let above: number;
/** How high a part of the page is where it is not `PART`, by its id. */
const high = new Map<string, number>();
const PART = 400;
/** What a page is drawn of, from its top down: a box that holds others is only as high as they are. */
const drawn = (el: Element): Element[] =>
  el.matches('.chat, .chat > ul, .chat > section, .message')
    ? [...el.children].flatMap(drawn)
    : [el];
/** Where an element is in the window; a box that holds others is where they are. What stands inside a part is nowhere, as for jsdom everything is. */
function boxOf(el: Element): DOMRect {
  if (el === document.body) return new DOMRect(0, -window.scrollY, 600, height);
  let top = above - window.scrollY;
  const held = drawn(el);
  if (held[0] !== undefined && held[0] !== el) {
    const from = boxOf(held[0]).top;
    return new DOMRect(0, from, 600, boxOf(held.at(-1) as Element).bottom - from);
  }
  for (const part of [...document.querySelectorAll('.chat')].flatMap(drawn)) {
    const its = high.get(part.id) ?? PART;
    if (part === el) return new DOMRect(0, top, 600, its);
    top += its;
  }
  return new DOMRect();
}
/** The page grows to this height; while the window is held, this much of it above what is in sight. */
async function grow(to: number, up = 0) {
  const more = to - height;
  height = to;
  // The browser keeps in sight what is in sight, unless it is told not to: all that is new is above.
  if (page.style.getPropertyValue('overflow-anchor') !== 'none') {
    above += more;
    stand(window.scrollY + more);
  } else above += up;
  await act(async () => {
    for (const tell of [...watching]) tell();
  });
}
const page = document.documentElement;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  moved = [];
  vi.stubGlobal('scrollTo', (_x: number, y: number) => {
    moved.push(y);
    // No further than the page goes. A browser tells of it later, with the next frame.
    vi.stubGlobal('scrollY', Math.max(0, Math.min(y, height - window.innerHeight)));
    queueMicrotask(tellOfScroll);
  });
  height = 5000;
  above = 0;
  high.clear();
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxOf(this);
  });
  vi.spyOn(document.documentElement, 'scrollHeight', 'get').mockImplementation(() => height);
  watching.clear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      readonly tell: () => void;
      constructor(tell: () => void) {
        this.tell = tell;
      }
      observe() {
        watching.add(this.tell);
      }
      disconnect() {
        watching.delete(this.tell);
      }
    },
  );
  stand(0);
  // Each test begins at an entry of its own.
  visit('#/watches');
});
afterEach(async () => {
  await leave();
  expect(watching.size).toBe(0);
  expect(page.style.getPropertyValue('overflow-anchor')).toBe('');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const tellOfScroll = () => window.dispatchEvent(new Event('scroll'));
/** The window stands at `y`, and says so. */
function stand(y: number) {
  vi.stubGlobal('scrollY', y);
  tellOfScroll();
}
const leave = () => act(async () => root.unmount());

const refs = (...searchRunIds: number[]) => ({ refs: { searchRunIds, proposalIds: [] } });
/** Search 5 is named in both answers, and search 3 twice in the second. */
const SEARCHES = conversation([
  answered(2, refs(5, 6)),
  answered(4, { segments: [price(), price()], ...refs(5) }),
]);

/** The conversation's view as its route draws it, nothing read yet. */
async function open(id = 1, stored = SEARCHES) {
  const server = new FakeServer();
  const controller = new ConversationController(id, server.deps);
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
  await act(async () =>
    root.render(
      <ConversationView
        controller={controller}
        onOpen={() => {}}
        onBack={() => {}}
        newConversation={null}
      />,
    ),
  );
  const answer = () => act(async () => server.calls.at(-1)?.answer(stored));
  return {
    server,
    read: answer,
    readAgain: async () => {
      void controller.read();
      expect(server.calls).toHaveLength(2);
      await answer();
    },
  };
}
/** A new address is told of later, and by the same event as a journey: how many are still to be. */
let untold = 0;
window.addEventListener('popstate', () => {
  untold -= 1;
});
async function told() {
  while (untold > 0) await new Promise((resolve) => setTimeout(resolve));
}
const visit = (hash: string) => {
  if (window.location.hash !== hash) untold += 1;
  window.location.hash = hash;
};
async function travel(by: number) {
  await told();
  untold += 1;
  window.history.go(by);
  await told();
}

/** A visit of conversation 1 that is left at `y` for a search's page. */
async function leftAt(y: number) {
  visit('#/chat/1');
  await (await open()).read();
  stand(y);
  visit('#/search/2');
  await leave();
  stand(0);
}
/** Goes back to it from there, to a page that is this high once the conversation is read. */
async function back(high = 5000) {
  await travel(-1);
  height = high;
  const view = await open();
  await view.read();
  return view;
}
const linksTo = (href: string) => [...document.querySelectorAll<HTMLElement>(`a[href="${href}"]`)];

it('is where it was left, once the conversation is read and the page is long again', async () => {
  await leftAt(2730);
  expect(moved).toEqual([]);
  await travel(-1);
  const back = await open();
  // What the browser does with a page still short is not where the person was.
  stand(141);
  expect(moved).toEqual([]);
  await back.read();
  expect(moved).toEqual([2730]);
});

it('moves the window once, however often the conversation is read again', async () => {
  await leftAt(2730);
  await travel(-1);
  const back = await open();
  await back.read();
  stand(900);
  await back.readAgain();
  expect(moved).toEqual([2730]);
});

it('is the top where the same conversation is opened anew, and of each visit its own', async () => {
  await leftAt(2730);
  await leftAt(500);
  expect(moved).toEqual([]);
  await travel(-1);
  await (await open()).read();
  await leave();
  await travel(-2);
  await (await open()).read();
  expect(moved).toEqual([500, 2730]);
});

it('takes no place of the page gone to for its own', async () => {
  visit('#/chat/1');
  await (await open()).read();
  stand(2730);
  // The address is the next page's before this view is gone, and the browser may move the window.
  visit('#/search/2');
  await told();
  expect(window.history.state?.visit).toBeUndefined();
  stand(30);
  await leave();
  stand(60);
  await travel(-1);
  await (await open()).read();
  expect(moved).toEqual([2730]);
});

it('is put there again as cards read later make the page longer, until it is as high as it was', async () => {
  await leftAt(2730);
  await travel(-1);
  height = 3000;
  await (await open()).read();
  expect(moved).toEqual([2730]);
  await grow(4200);
  await grow(5000);
  expect(moved).toEqual([2730, 2730, 2730]);
  // An answer that comes in later moves nothing.
  await grow(6000);
  expect(moved).toHaveLength(3);
});

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown', 'click'])(
  'is the person’s again at once: %s',
  async (doing) => {
    await leftAt(2730);
    await travel(-1);
    height = 3000;
    await (await open()).read();
    window.dispatchEvent(new Event(doing));
    await grow(4200);
    expect(moved).toEqual([2730]);
  },
);

it('leaves the address, and what else the history holds of the visit, as they are', async () => {
  visit('#/chat/1');
  window.history.replaceState({ other: 1 }, '');
  await (await open()).read();
  expect(window.location.hash).toBe('#/chat/1');
  expect(window.history.state).toMatchObject({ other: 1 });
});

it('is anyone’s who moves the window, by whatever means', async () => {
  await leftAt(2730);
  await back(3000);
  stand(177);
  // That is where they were, though the page never became as high as it was.
  await travel(1);
  await leave();
  await back(3000);
  expect(moved).toEqual([2730, 177]);
});

it('is not taken back from one who moves the window just as the page grows', async () => {
  await leftAt(2730);
  await back(3000);
  // Moved, and not told of yet.
  vi.stubGlobal('scrollY', 177);
  await grow(4200);
  expect(moved).toEqual([2730]);
});

it.each([1, 40, 100])('is anyone’s who moves the window by no more than %i px', async (by) => {
  await leftAt(2730);
  await back(3000);
  const to = window.scrollY - by;
  stand(to);
  await grow(4200);
  // What was in sight stays so, and that is the place.
  await travel(1);
  await leave();
  await back(5000);
  expect(moved).toEqual([2730, to + 1200]);
});

it('is held for five seconds and no longer', async () => {
  await leftAt(2730);
  await travel(-1);
  height = 3000;
  const view = await open();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await view.read();
  vi.advanceTimersByTime(4_999);
  await grow(3100);
  expect(moved).toEqual([2730, 2730]);
  vi.advanceTimersByTime(1);
  await grow(4200);
  expect(moved).toHaveLength(2);
});

it('is held no more once the view is gone', async () => {
  let listening = 0;
  const counted = ['scroll', 'wheel', 'click'];
  const { addEventListener: add, removeEventListener: remove } = window;
  vi.spyOn(window, 'addEventListener').mockImplementation((...given: Parameters<typeof add>) => {
    if (counted.includes(given[0])) listening += 1;
    add.apply(window, given);
  });
  vi.spyOn(window, 'removeEventListener').mockImplementation(
    (...given: Parameters<typeof remove>) => {
      if (counted.includes(given[0])) listening -= 1;
      remove.apply(window, given);
    },
  );
  await leftAt(2730);
  await back(3000);
  expect(watching.size).toBe(1);
  await travel(1);
  await leave();
  expect([watching.size, listening]).toEqual([0, 0]);
  // Nor does an act on the next page count as one in this visit.
  stand(60);
  window.dispatchEvent(new Event('wheel'));
  await back();
  expect(moved).toEqual([2730, 2730]);
});

it('has no timer left once the view is gone', async () => {
  await leftAt(2730);
  await travel(-1);
  height = 3000;
  const view = await open();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await view.read();
  expect(vi.getTimerCount()).toBe(1);
  await leave();
  expect(vi.getTimerCount()).toBe(0);
});

it('stays the place it was when it is left again before the cards are read', async () => {
  await leftAt(2730);
  await back(3000);
  await travel(1);
  await leave();
  await back(3000);
  await grow(5000);
  expect(moved).toEqual([2730, 2730, 2730]);
});

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])(
  'stays so too where the browser’s own way Forward is a %s here',
  async (doing) => {
    await leftAt(2730);
    await back(3000);
    window.dispatchEvent(new Event(doing));
    await travel(1);
    await leave();
    await back(3000);
    await grow(5000);
    expect(moved).toEqual([2730, 2730, 2730]);
  },
);

it.each([null, 'pointerdown'])(
  'stays so though the browser moves the window for the next page while this one is still there: after %s',
  async (doing) => {
    await leftAt(2730);
    await back(3000);
    if (doing !== null) window.dispatchEvent(new Event(doing));
    await travel(1);
    stand(60);
    await leave();
    await back(3000);
    await grow(5000);
    expect(moved).toEqual([2730, 2730, 2730]);
  },
);

it('is where the window stands once something is clicked, also where that leads away at once', async () => {
  await leftAt(2730);
  await back(3000);
  const { scrollY } = window;
  expect(scrollY).toBeLessThan(2730);
  const button = document.querySelector('button');
  button?.addEventListener('click', () => visit('#/search/2'));
  button?.click();
  await leave();
  await back(5000);
  expect(moved).toEqual([2730, scrollY]);
});

it('is where the window stands five seconds after an act that did not move it', async () => {
  await leftAt(2730);
  await travel(-1);
  height = 3000;
  const view = await open();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await view.read();
  window.dispatchEvent(new Event('keydown'));
  vi.advanceTimersByTime(5_000);
  vi.useRealTimers();
  const { scrollY } = window;
  await travel(1);
  await leave();
  await back(5000);
  expect(moved).toEqual([2730, scrollY]);
});

it('is what the person had in sight, where cards read after an act push it down', async () => {
  await leftAt(2730);
  await back(3000);
  const { scrollY } = window;
  window.dispatchEvent(new Event('keydown'));
  await grow(4200);
  await travel(1);
  await leave();
  await back(5000);
  expect(moved).toEqual([2730, scrollY + 1200]);
});

/** Back in a visit left at 2730 while an answer is written. Its Stop goes with it, and the row is then this far down. */
async function answering(row: number) {
  await leftAt(2730);
  await travel(-1);
  height = 3000;
  const running = conversation([...SEARCHES.messages, asked(5, { reply: 'running' })], {
    run: { answers: 5 },
  });
  const view = await open(1, running);
  await view.read();
  const held = document.querySelector('.chat > .actions') as HTMLElement;
  expect(held.textContent).toContain('Stop');
  held.getBoundingClientRect = () => new DOMRect(0, row, 600, 0);
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  return {
    focus,
    end: () => act(async () => view.server.stream().send('end', { messageId: 6 })),
  };
}

it.each([
  ['below', window.innerHeight],
  ['above', -1],
])('is not lost to an answer that ends while its Stop is %s the window', async (_where, row) => {
  const { focus, end } = await answering(row);
  await end();
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(document.body);
  await grow(4200);
  expect(moved).toEqual([2730, 2730]);
});

it.each([
  ['lower', window.innerHeight - 1],
  ['upper', 0],
])(
  'gives way to the message box where the answer’s Stop was in the window: %s edge',
  async (_edge, row) => {
    const { focus, end } = await answering(row);
    await end();
    expect(document.activeElement).toBe(document.querySelector('textarea'));
    // The browser brings into sight what has the focus, unless it is told not to.
    expect(focus.mock.calls).toEqual([[]]);
  },
);

it('leaves the focus with what has it when an answer ends, though its Stop was in the window', async () => {
  const { focus, end } = await answering(0);
  const button = document.querySelector('button');
  button?.focus();
  focus.mockClear();
  await end();
  expect(focus).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button);
});

it('is where the person moved to, though the cards were not read yet', async () => {
  await leftAt(2730);
  await back(3000);
  window.dispatchEvent(new Event('wheel'));
  stand(1500);
  await travel(1);
  await leave();
  await back(3000);
  await grow(5000);
  expect(moved).toEqual([2730, 1500]);
});

it('knows how high the page was at the end, not at the last move', async () => {
  visit('#/chat/1');
  height = 3000;
  await (await open()).read();
  stand(1500);
  // Cards below what is in sight: the window stays, and nothing is told of it.
  height = 5600;
  visit('#/search/2');
  await leave();
  await back(5000);
  await grow(5600);
  expect(moved).toEqual([1500, 1500]);
});

it.each([1500, 0])(
  'is what was in sight at the end, where cards read above moved it and the window stayed at %i',
  async (y) => {
    visit('#/chat/1');
    height = 3000;
    await (await open()).read();
    if (y > 0) stand(y);
    // A browser that does not keep in sight what is in sight: nothing is told of it.
    above = 1200;
    height = 4200;
    visit('#/search/2');
    await leave();
    await back(4200);
    expect(moved).toEqual([y]);
  },
);

it('is what was in sight, though the cards above were unread then and are read before the window is put there again', async () => {
  visit('#/chat/1');
  height = 3000;
  await (await open()).read();
  stand(1500);
  visit('#/search/2');
  await leave();
  // A card says that it is being read only once it is on the page.
  above = -100;
  await back(2900);
  expect(moved).toEqual([1400]);
  await grow(4200, 1300);
  expect(moved).toEqual([1400, 2700]);
});

it('is what was in sight at once, before the cards above that were read then are read again', async () => {
  await leftAt(2730);
  above = -1200;
  await back(3800);
  expect(moved).toEqual([1530]);
  await grow(4400, 600);
  await grow(5000, 600);
  expect(moved).toEqual([1530, 2130, 2730]);
});

it('is a whole number of pixels, which a browser would cut short otherwise', async () => {
  await leftAt(1500);
  above = -0.3;
  await back();
  expect(moved).toEqual([1500]);
});

it('is as far into the last part where there are no longer so many', async () => {
  // Three hundred into the last but one of twelve.
  await leftAt(4300);
  await travel(-1);
  await (await open(1, conversation([answered(2, refs(5, 6))]))).read();
  expect(document.querySelector('form')?.getBoundingClientRect().top).toBe(3200 - window.scrollY);
  expect(moved).toEqual([3500]);
});

/** Two cards that stand at this message, or at none. */
const cards = (...messages: Parameters<typeof conversation>[0] & object) =>
  conversation(messages, { proposals: [8, 9].map((id) => ({ id, state: 'pending' })) });
const AT_ONE = cards(answered(2, { refs: { searchRunIds: [], proposalIds: [8, 9] } }));
const APART = cards(answered(2));
it.each([
  ['in the second card', AT_ONE, 50],
  ['at the first card’s very end', AT_ONE, 0],
  ['in the second card of those that stand at no message', APART, 50],
])('is told by the card and not by what holds it: %s', async (_where, stored, into) => {
  visit('#/chat/1');
  high.set('chat-suggestion-8', 100);
  await (await open(1, stored)).read();
  const second = document.getElementById('chat-suggestion-9') as HTMLElement;
  const y = boxOf(second).top + into;
  stand(y);
  visit('#/search/2');
  await leave();
  stand(0);
  await travel(-1);
  high.set('chat-suggestion-8', 700);
  // What grows below it says nothing.
  high.set('chat-suggestion-9', 900);
  await (await open(1, stored)).read();
  expect(moved).toEqual([y + 600]);
});

it('is each visit’s own where one leads to another of the same conversation', async () => {
  await leftAt(800);
  visit('#/chat/1');
  await (await open()).read();
  stand(2500);
  // Two entries back at once: the address and the view stay.
  await travel(-2);
  expect(moved).toEqual([800]);
  stand(1600);
  await travel(2);
  expect(moved).toEqual([800, 2500]);
  await travel(-2);
  expect(moved).toEqual([800, 2500, 1600]);
  await travel(1);
  await leave();
  await back();
  expect(moved).toEqual([800, 2500, 1600, 1600]);
});

it('is not that of a visit from before a reload', async () => {
  const page = async (began: number) => {
    vi.resetModules();
    vi.spyOn(performance, 'timeOrigin', 'get').mockReturnValue(began);
    return (await import('../../chat/place.ts')).keepPlace();
  };
  visit('#/chat/1');
  const before = await page(1000);
  stand(900);
  before();
  // Reloaded there, then on to another one, and back.
  visit('#/chat/2');
  const after = await page(2000);
  stand(1700);
  after();
  await travel(-1);
  const { keepPlace } = await import('../../chat/place.ts');
  expect(window.history.state).toEqual({ visit: '1000-1' });
  keepPlace()();
  expect(moved).toEqual([]);
});

/** A visit in which this link is followed. */
async function followed(href: string, nth: number, stored = SEARCHES) {
  visit('#/chat/1');
  const view = await open(1, stored);
  await view.read();
  return async () => {
    linksTo(href)[nth]?.focus();
    expect(document.activeElement?.getAttribute('href')).toBe(href);
    visit(href);
    await leave();
    expect(document.activeElement).toBe(document.body);
  };
}

it.each([
  ['#/search/5', 0],
  ['#/search/5', 1],
  ['#/search/3', 1],
])('gives the focus back to the link that was followed: %s, %i', async (href, nth) => {
  await (await followed(href, nth))();
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  await back();
  expect(document.activeElement).toBe(linksTo(href)[nth]);
  // Which would move the window otherwise.
  expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
});

it('leaves the focus with what the person gave it to meanwhile', async () => {
  await (await followed('#/search/5', 1))();
  await travel(-1);
  const view = await open();
  const button = document.querySelector('button');
  button?.focus();
  await view.read();
  expect(document.activeElement).toBe(button);
});

it('gives the focus to nothing where the link is gone, or none was followed', async () => {
  await (await followed('#/search/6', 0))();
  await travel(-1);
  await (await open(1, conversation([answered(2, refs(5))]))).read();
  expect(document.activeElement).toBe(document.body);
  await leave();
  await leftAt(500);
  await back();
  expect(document.activeElement).toBe(document.body);
});

it('waits for the card whose link was followed, and takes no other card’s for it', async () => {
  const ids = [8, 9, 10];
  const stored = conversation(
    ids.map((id) => answered(id, { refs: { searchRunIds: [], proposalIds: [id] } })),
    { proposals: ids.map((id) => ({ id, state: 'pending' })) },
  );
  const read = (server: FakeServer, id: number) =>
    act(async () =>
      server.calls
        .find((call) => call.line.endsWith(`/${id}`) && call.line.includes('proposals'))
        ?.answer(card({ id, change: updateChange() })),
    );
  visit('#/chat/1');
  const first = await open(1, stored);
  await first.read();
  for (const id of ids) await read(first.server, id);
  linksTo('#/watch/4')[1]?.focus();
  visit('#/watch/4');
  await leave();
  await travel(-1);
  height = 3000;
  const again = await open(1, stored);
  await again.read();
  for (const [id, high] of [
    [9, 3500],
    [10, 4000],
    [8, 5000],
  ] as const) {
    await read(again.server, id);
    await grow(high);
    expect(document.activeElement?.closest('article')?.id).toBe('chat-suggestion-9');
  }
});

it('gives the focus to the visit’s own link where one leads to another of the same conversation', async () => {
  await (await followed('#/search/5', 1))();
  await followed('#/search/6', 0);
  linksTo('#/search/6')[0]?.focus();
  await travel(-2);
  expect(document.activeElement).toBe(linksTo('#/search/5')[1]);
  await travel(2);
  expect(document.activeElement).toBe(linksTo('#/search/6')[0]);
});
