// Small shared pieces: times, safe external links, money text, messages, buttons, forms.
import {
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { formatMoney } from './money.ts';
import { type NamesSearch, t, type Worded } from './strings.ts';

/** A timestamp for display in the browser's locale; "never"/"not read yet" is the caller's word. */
export function formatTime(iso: string | null | undefined, empty: string = t.never): string {
  if (iso === null || iso === undefined || iso === '') return empty;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** Only http(s) URLs become links. Store text is data: rendered as text, never as HTML. */
export function isHttpUrl(value: string): boolean {
  return value.startsWith('http://') || value.startsWith('https://');
}

export function ExternalLink({ href, children }: { href: string; children?: ReactNode }) {
  if (!isHttpUrl(href)) return <span>{children ?? href}</span>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children ?? href}
    </a>
  );
}

/** A sentence that names a search by its number, the name a link to that search's own page. */
export function SearchNamed({
  id,
  parts: [before, name, after],
}: {
  id: number;
  parts: NamesSearch;
}) {
  return (
    <>
      {before}
      <a href={`#/search/${id}`}>{name}</a>
      {after}
    </>
  );
}

export interface MoneyLike {
  readonly amountMinor: number;
  readonly currency: string;
}

/** An amount always with its currency; null shows "unknown" rather than a blank or a zero. */
export function MoneyText({
  value,
  empty = t.unknown,
}: {
  value: MoneyLike | null;
  empty?: string;
}) {
  if (value === null) return <span className="muted">{empty}</span>;
  return <span>{formatMoney(value.amountMinor, value.currency)}</span>;
}

/** A server code in words; an unknown code's generic words carry the code in small type. */
export function WordedText({ value }: { value: Worded }) {
  return (
    <>
      {value.text}
      {value.code !== null && (
        <small className="muted code"> {t.unknownCodeNote(value.code)}</small>
      )}
    </>
  );
}

/**
 * A message in a live region that stays mounted while empty, so a screen reader announces the
 * text when it is put in (a region inserted already filled may not be announced). The same text is
 * put in again, and so announced again, when `nth` is another.
 */
export function Message({
  kind,
  text,
  nth,
}: {
  kind: 'error' | 'warn' | 'ok' | 'muted';
  text: string | null;
  nth?: number;
}) {
  const shown = text !== null && text !== '';
  return (
    <div
      role={kind === 'error' ? 'alert' : 'status'}
      aria-live={kind === 'error' ? 'assertive' : 'polite'}
    >
      {shown && (
        <p key={nth} className={kind === 'muted' ? 'muted' : `msg ${kind}`}>
          {text}
        </p>
      )}
    </div>
  );
}

/** How long a press is left out after a request: the second of a double press, not an answer to it. */
const AGAIN_AFTER_MS = 500;

/**
 * The app's button. While a request of its own or of its group runs it is `closed`, and while there is
 * nothing for it to send it can be `empty`: it looks and is announced as off, and a press does nothing,
 * nor does Enter in a field of its form, which the browser makes a press of the form's button. Both
 * leave it the focus. `disabled` takes it, and is for what another state switches off, as an archived
 * watch does.
 *
 * What a button does can be undone by the same button ("Pause", "Resume"), and its request can be over
 * before the second press of a double one: for a moment after `closed` the button that was pressed
 * does nothing either. The others of its group do. A key that is held down is one press.
 *
 * `about` is what it acts on, where a page has the same button more than once: the accessible name is
 * the visible words, then that (WCAG 2.5.3). An `aria-label` of its own begins with them too.
 */
export function Button({
  closed = false,
  empty = false,
  about,
  type = 'button',
  onClick,
  children,
  ...rest
}: Omit<ComponentProps<'button'>, 'children' | 'aria-disabled' | 'onKeyDown'> & {
  closed?: boolean;
  empty?: boolean;
  about?: string;
  children: string;
}) {
  /** It was pressed, and is `closed` since. */
  const pressed = useRef(false);
  const wasClosed = useRef(false);
  const openedAt = useRef(Number.NEGATIVE_INFINITY);
  useEffect(() => {
    if (!closed) {
      if (wasClosed.current && pressed.current) openedAt.current = performance.now();
      pressed.current = false;
    }
    wasClosed.current = closed;
  });
  function press(e: MouseEvent<HTMLButtonElement>) {
    const justOpened = performance.now() - openedAt.current < AGAIN_AFTER_MS;
    if (closed || empty || justOpened) return e.preventDefault();
    pressed.current = true;
    onClick?.(e);
  }
  return (
    <button
      type={type}
      aria-label={about === undefined ? undefined : t.about(children, about)}
      {...rest}
      aria-disabled={closed || empty || undefined}
      onClick={press}
      onKeyDown={onlyOnce}
    >
      {children}
    </button>
  );
}

/** A held key repeats, and the browser presses the button at each repeat of Enter. */
function onlyOnce(e: KeyboardEvent) {
  if (e.repeat && (e.key === 'Enter' || e.key === ' ')) e.preventDefault();
}

/**
 * For what holds fields or buttons: an Enter that is held down acts once in it, where the browser would
 * send a form, press a button or open a link at each repeat. A box of several lines takes line after
 * line, but only of an Enter pressed in it, not of one still held on the button that gave it the focus.
 *
 * Nothing but a repeat is left out, and nothing waits for the key to come up, which the page may not be
 * told. So the next press acts, as does what is no repeat of a key: a click, a phone's keyboard, a
 * screen reader. An input method has the Enter that accepts a word to itself; held on after that, it is
 * left out here as any other that was not pressed in the field. A keyboard that calls a first press a
 * repeat is not told from an Enter still held from elsewhere, and is left out too: a click does it.
 */
export function useEnterOnce() {
  /** What Enter was pressed in, until the focus leaves it. */
  const from = useRef<EventTarget | null>(null);
  return {
    onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Enter' || e.nativeEvent.isComposing) return;
      if (!e.repeat) from.current = e.target;
      else if (!(e.target instanceof HTMLTextAreaElement && e.target === from.current)) {
        e.preventDefault();
      }
    },
    onBlur() {
      from.current = null;
    },
  };
}

/**
 * The app's form: one press of Enter in a field sends it once, however long it is held. The second of a
 * double press is for its `Button` to leave out, which the browser presses for Enter.
 */
export function Form(props: Omit<ComponentProps<'form'>, 'onKeyDown' | 'onBlur'>) {
  return <form {...props} {...useEnterOnce()} />;
}

/** Keys that go to another control or scroll the page. */
const LEAVING_KEYS: ReadonlySet<string> = new Set([
  ...['Tab', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'],
]);
const SIGNS = ['click', 'pointerdown', 'wheel', 'touchmove', 'keydown', 'focusin'] as const;
/**
 * The fields in which a key does not scroll the page: in text, a number and a list the arrows, Home and
 * End move within it; on a radio button the arrows alone. On a checkbox and a file they all scroll.
 */
const WRITTEN = 'select, textarea, input:not([type="checkbox"], [type="file"], [type="radio"])';
const ARROWED = `${WRITTEN}, [type="radio"]`;
const WITHIN: ReadonlyMap<string | null, string> = new Map([
  ...[['Home', WRITTEN] as const, ['End', WRITTEN] as const],
  ...[['ArrowUp', ARROWED] as const, ['ArrowDown', ARROWED] as const],
]);
let goneOn = false;
/** It was by Tab that the person went on last. */
let byTab = false;
/** The control that Tab led to, unless the person has gone on from it since. */
let standsOn: Element | null = null;
function note(e: Event) {
  const at = e.target instanceof Element ? e.target : null;
  if (e.type === 'focusin') {
    // A click gives the focus too, and so does the browser when its window is looked at again.
    standsOn = byTab ? at : null;
  } else if (e.type === 'click') {
    if (at !== null && at.closest('a, button') !== null) goneOn = false;
  } else {
    const key = e.type === 'keydown' ? (e as Event & { key: string }).key : null;
    if (key !== null && !LEAVING_KEYS.has(key)) return;
    const within = WITHIN.get(key);
    if (within !== undefined && at?.matches(within)) return;
    goneOn = true;
    byTab = key === 'Tab';
    standsOn = null;
  }
}

/**
 * Whether the person has done something else since the last press of a button or a link: clicked
 * elsewhere, scrolled, or used a key that does. What has the focus does not tell: after a click on
 * plain text nothing has it, as after a button that went away.
 */
export const hasGoneOn = (): boolean => goneOn;

const isGone = (at: Element) => !at.isConnected || at.matches(':disabled');

/** What had the focus at each call whose answer may still take it away. */
const holds = new Set<{ readonly at: Element; readonly late: boolean }>();

/**
 * For a button that can go away with what it does. Called at the press, or before its answer is shown:
 * once what has the focus is gone or `disabled`, `to` gets it. Nothing is moved while it still stands,
 * nor once the person has gone on to something else, nor where the press gave the button no focus (a
 * mouse in Safari). Who went on by Tab stands on another control, and that can go with the same answer,
 * as one of the same row does: then `to` gets the focus too. Once the button itself is gone or
 * `disabled`, what goes at a later drawing is not for `to`. Nor is, where the button stays and its
 * answer has come, what goes after this is called for the next button, if the person still stands on that.
 * Left: called at the answer, after Tab, it does not end the older ones; and a field that had the focus when
 * its form was sent counts as answered.
 */
export function useFocusHeld(to: RefObject<HTMLElement | null>): () => void {
  /** `late`: called at the answer, and the person had gone on: for the next drawing only. */
  const held = useRef<{ readonly at: Element; readonly late: boolean } | null>(null);
  const end = useCallback(() => {
    if (held.current !== null) holds.delete(held.current);
    held.current = null;
  }, []);
  useEffect(() => {
    // The same listener is added to a document once only, however many views ask.
    for (const s of SIGNS) document.addEventListener(s, note, { capture: true, passive: true });
    return end;
  }, [end]);
  // After every drawing: the button can go at a later one than the next.
  useEffect(() => {
    if (held.current === null || !holds.has(held.current)) return;
    const { at: pressed, late } = held.current;
    const was = goneOn ? standsOn : pressed;
    const now = document.activeElement;
    const gone = was !== null && isGone(was);
    const waits = goneOn ? !late && !isGone(pressed) : now === was;
    if (!gone && waits) return;
    end();
    if (gone && (now === was || now === null || now === document.body)) to.current?.focus();
  });
  return useCallback(() => {
    end();
    const at = document.activeElement;
    // Not once the person has gone on: an answer can come while they are at another thing, still held.
    if (!goneOn) {
      for (const h of holds) {
        if (h.at !== at && h.at.getAttribute('aria-disabled') !== 'true') holds.delete(h);
      }
    }
    if (at === null || at === document.body) return;
    held.current = { at, late: goneOn };
    holds.add(held.current);
  }, [end]);
}

/**
 * "Load more" under a list. The button goes with the last page: a line that these are all then stands
 * in its place and has the focus.
 */
export function LoadMore({
  more,
  closed = false,
  onLoad,
}: {
  more: boolean;
  closed?: boolean;
  onLoad: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [pressed, setPressed] = useState(false);
  const end = useRef<HTMLParagraphElement>(null);
  const hold = useFocusHeld(end);
  async function load() {
    hold();
    setPressed(true);
    setBusy(true);
    await onLoad();
    setBusy(false);
  }
  if (more) {
    return (
      <Button closed={busy || closed} onClick={load}>
        {t.loadMore}
      </Button>
    );
  }
  return pressed ? (
    <p ref={end} tabIndex={-1} className="muted">
      {t.allLoaded}
    </p>
  ) : null;
}
