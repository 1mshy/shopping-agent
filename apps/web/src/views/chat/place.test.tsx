// @vitest-environment jsdom
// Where the window stands when a conversation is come back to (P2-8d-f11). jsdom has a history but no
// layout: how far the window is moved is told here by a stand-in, and seen in a browser alone.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationController } from '../../chat/conversation.ts';
import { answered, conversation, FakeServer } from '../../chat/fixtures.ts';
import { ConversationView } from './ConversationView.tsx';

let root: Root;
let moved: number[];
/** How high the page is, and what is told of it when that changes. */
let height: number;
const watching = new Set<() => void>();
async function grow(to: number) {
  height = to;
  await act(async () => {
    for (const tell of [...watching]) tell();
  });
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  moved = [];
  vi.stubGlobal('scrollTo', (_x: number, y: number) => {
    moved.push(y);
    stand(y);
  });
  height = 5000;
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** The window stands at `y`, and says so. */
function stand(y: number) {
  vi.stubGlobal('scrollY', y);
  window.dispatchEvent(new Event('scroll'));
}
const leave = () => act(async () => root.unmount());

/** The conversation's view as its route draws it, nothing read yet. */
async function open(id = 1) {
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
  const answer = () => act(async () => server.last().answer(conversation([answered(2)])));
  return {
    read: answer,
    readAgain: async () => {
      void controller.read();
      expect(server.calls).toHaveLength(2);
      await answer();
    },
  };
}
const visit = (hash: string) => {
  window.location.hash = hash;
};
const travel = (by: number) =>
  new Promise<void>((resolve) => {
    window.addEventListener('popstate', () => resolve(), { once: true });
    window.history.go(by);
  });

/** A visit of conversation 1 that is left at `y` for a search's page. */
async function leftAt(y: number) {
  visit('#/chat/1');
  await (await open()).read();
  stand(y);
  visit('#/search/2');
  await leave();
  stand(0);
}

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
  // The browser keeps what is in sight in sight, which was not yet what the person had left.
  stand(3230);
  await grow(4200);
  stand(3400);
  await grow(5000);
  expect(moved).toEqual([2730, 2730, 2730]);
  // An answer that comes in later moves nothing.
  stand(2800);
  await grow(6000);
  expect(moved).toHaveLength(3);
});

it.each(['wheel', 'touchstart', 'pointerdown', 'keydown'])(
  'is the person’s again at once: %s',
  async (doing) => {
    await leftAt(2730);
    await travel(-1);
    height = 3000;
    await (await open()).read();
    window.dispatchEvent(new Event(doing));
    stand(100);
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
