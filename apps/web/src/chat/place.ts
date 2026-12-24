// Where the window stood in a conversation, for a way back to it (S§5.12). A browser puts the window
// back as the address changes, and a conversation is only read then: its page is a few lines high and
// the place is lost. So it is kept here, by the visit (one entry of the tab's history) and not by the
// conversation, which opens at its top when it is opened anew. A reload forgets it.
interface Place {
  readonly y: number;
  /** How high the page was then. */
  readonly height: number;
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

const pageHeight = () => document.documentElement.scrollHeight;
/** What a person does to move the window, or to begin something else. */
const ACTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Puts the window at a place, and again as the page grows: a suggestion's card is read after the
 * conversation, and one above the place would push it away. Over once the page is as high as it was,
 * or the person acts.
 */
function putBack({ y, height }: Place): () => void {
  window.scrollTo(0, y);
  if (pageHeight() >= height) return () => {};
  const grown = new ResizeObserver(() => {
    window.scrollTo(0, y);
    if (pageHeight() >= height) over();
  });
  const over = () => {
    grown.disconnect();
    for (const act of ACTS) window.removeEventListener(act, over);
  };
  for (const act of ACTS) window.addEventListener(act, over, { passive: true });
  grown.observe(document.body);
  return over;
}

/**
 * Called once the conversation is on the page: puts the window where this visit left it, then keeps
 * where it stands until the function returned is called.
 */
export function keepPlace(): () => void {
  const visit = thisVisit();
  const left = places.get(visit);
  const over = left === undefined ? undefined : putBack(left);
  const keep = () => {
    // The address can be the next page's before this one is gone: that place is not this visit's.
    if (visitOf(window.history.state) !== visit) return;
    places.set(visit, { y: window.scrollY, height: pageHeight() });
  };
  window.addEventListener('scroll', keep, { passive: true });
  return () => {
    over?.();
    window.removeEventListener('scroll', keep);
  };
}
