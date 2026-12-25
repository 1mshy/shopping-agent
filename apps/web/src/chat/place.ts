// Where a person was in a conversation, for a way back to it (S§5.12): what stood at the window's top
// edge, and the link that was followed. A browser puts the window back as the address changes, and a
// conversation is only read then: its page is a few lines high and the place is lost, and the link is
// another element. So both are kept here, by the visit (one entry of the tab's history) and not by the
// conversation, which opens at its top when it is opened anew. A reload forgets them.
interface Place {
  /**
   * The first of the page's parts that was in sight, by its number, and how far below the window's top
   * edge it began. Not how far the page was scrolled: the cards above can have been unread then and be
   * read now, or the other way round, and the same distance is then another place.
   */
  readonly part: number;
  readonly top: number;
  /** How high the page was then. */
  readonly height: number;
  /** The link that had the focus as the visit ended; null for none. */
  readonly link: Link | null;
}
/** A link of the page, named so that it is found again on a page drawn anew. */
interface Link {
  readonly href: string;
  /** Which message it stands in; -1 outside them all. */
  readonly message: number;
  /** Which one it is of the links to the same page there. */
  readonly nth: number;
}
const places = new Map<string, Place>();
let visits = 0;

const visitOf = (state: unknown): unknown => (state as { visit?: unknown } | null)?.visit;

/** The name of the visit that is on screen, given to its entry the first time. */
function thisVisit(): string {
  const { state } = window.history;
  const held = visitOf(state);
  if (typeof held === 'string') return held;
  visits += 1;
  // An entry outlives a reload, and this count does not.
  const visit = `${performance.timeOrigin}-${visits}`;
  window.history.replaceState({ ...state, visit }, '');
  return visit;
}

/**
 * What the page is made of, from its top down, none inside another: what stands in each message, and
 * what stands before and after the messages. A card is one from the start, read or not.
 */
const parts = () => [
  ...document.querySelectorAll(':is(.chat, .chat > section, .message) > :not(ul, section)'),
];
/** Where a part is in the window; the last one where there are no longer so many. */
function topOf(part: number): number {
  const all = parts();
  return (all[Math.min(part, all.length - 1)] ?? document.body).getBoundingClientRect().top;
}

const messages = () => [...document.querySelectorAll('.message')];
// Cards are read after the messages and hold links too: a count over the whole page would shift.
const linksTo = (href: string, message: number) =>
  [...(messages()[message] ?? document.body).querySelectorAll('a')].filter(
    (a) => a.getAttribute('href') === href,
  );

function linkInFocus(): Link | null {
  const link = document.activeElement;
  if (!(link instanceof HTMLAnchorElement)) return null;
  const href = link.getAttribute('href') ?? '';
  const message = messages().findIndex((m) => m.contains(link));
  return { href, message, nth: linksTo(href, message).indexOf(link) };
}

/** Gives the focus back to the link, unless something has it. The window is put in its place apart. */
function focusAgain(link: Link | null): void {
  if (link === null || document.activeElement !== document.body) return;
  linksTo(link.href, link.message)[link.nth]?.focus({ preventScroll: true });
}

const pageHeight = () => document.documentElement.scrollHeight;
/** What a person does to move the window, or to begin something else. */
const ACTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;
/**
 * How long the window is held at most. On a slow phone's network (2 s to each answer) the cards it
 * waits for are there after 2.1 s, and five seconds is what WCAG 2.2.2 allows for what moves by itself.
 */
const HELD_MS = 5_000;

/**
 * Puts the window at a place, and again as the page grows: a suggestion's card is read after the
 * conversation, and one above the place would push it away. It lets go of the window as
 * soon as the person acts. `over` is told once the page is as high as it was, anybody else has moved
 * the window, something is clicked, or the time is up; not at the act itself, which can be the key or
 * the mouse button for Forward, and not when the function returned ends it.
 */
function putBack({ part, top, height, link }: Place, over: () => void): () => void {
  const root = document.documentElement.style;
  let stood = 0;
  const put = () => {
    window.scrollTo(0, Math.round(window.scrollY + topOf(part) - top));
    stood = window.scrollY;
    focusAgain(link);
    if (pageHeight() >= height) end();
  };
  const isMoved = () => window.scrollY !== stood;
  const moved = () => {
    if (isMoved()) end();
  };
  const grown = new ResizeObserver(() => (isMoved() ? end() : put()));
  const letGo = () => {
    grown.disconnect();
    root.removeProperty('overflow-anchor');
    for (const act of ACTS) window.removeEventListener(act, letGo);
  };
  const stop = () => {
    letGo();
    clearTimeout(timer);
    window.removeEventListener('scroll', moved);
    window.removeEventListener('click', end, true);
  };
  const end = () => {
    stop();
    over();
  };
  const timer = setTimeout(end, HELD_MS);
  // The browser moves the window too as the page grows, to keep in sight what is in sight. Without
  // that, a window that stands elsewhere was moved by somebody.
  root.setProperty('overflow-anchor', 'none');
  window.addEventListener('scroll', moved, { passive: true });
  for (const act of ACTS) window.addEventListener(act, letGo, { passive: true });
  // Before what is clicked can change the address. A screen reader may click and do nothing else.
  window.addEventListener('click', end, true);
  grown.observe(document.body);
  put();
  return stop;
}

/** Puts the person where this visit left them, then keeps where they are until it ends. */
function beginVisit(): () => void {
  const visit = thisVisit();
  const here = (): Place => {
    const part = parts().filter((p) => p.getBoundingClientRect().bottom <= 0).length;
    return { part, top: topOf(part), height: pageHeight(), link: null };
  };
  const left = places.get(visit);
  let place = left ?? here();
  /** Where the window stood when `place` was taken. */
  let stoodAt = window.scrollY;
  // Until `putBack` is over the window may stand elsewhere than the person did: the place kept stays.
  let held = left !== undefined;
  const keep = () => {
    // The address can be the next page's before this one is gone: that place is not this visit's.
    if (visitOf(window.history.state) !== visit) return;
    held = false;
    place = here();
    stoodAt = window.scrollY;
  };
  const moved = () => {
    if (!held) keep();
  };
  let stop = () => {};
  if (left !== undefined) {
    // Nothing is drawn anew between two visits of one conversation: a link in focus is the other's.
    const { activeElement: link } = document;
    if (left.link !== null && link instanceof HTMLAnchorElement) link.blur();
    stop = putBack(left, keep);
  }
  window.addEventListener('scroll', moved, { passive: true });
  return () => {
    stop();
    window.removeEventListener('scroll', moved);
    if (!held) {
      // Where a browser does not keep in sight what is in sight (Safari before 27), cards read above
      // push it down, and no scroll tells of it. A window that has moved since is the next page's.
      if (window.scrollY === stoodAt) place = here();
      place = { ...place, height: pageHeight(), link: linkInFocus() };
    }
    places.set(visit, place);
  };
}

/**
 * Called once the conversation is on the page: puts the person where this visit left them, then keeps
 * where they are until the function returned is called.
 */
export function keepPlace(): () => void {
  const address = window.location.hash;
  let endVisit = beginVisit();
  // Several entries of the history at once can lead to another visit of this conversation, for which
  // the address stays and nothing is drawn anew.
  const travelled = () => {
    if (window.location.hash !== address) return;
    endVisit();
    endVisit = beginVisit();
  };
  window.addEventListener('popstate', travelled);
  return () => {
    window.removeEventListener('popstate', travelled);
    endVisit();
  };
}
