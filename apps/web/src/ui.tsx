// Small shared pieces: times, safe external links, money text, messages, buttons.
import {
  type ComponentProps,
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

/**
 * The app's button. While a request of its own or of its group runs it is `closed`: it looks and is
 * announced as off, and a press does nothing, nor does Enter in a field of its form, which the
 * browser makes a press of the form's button. It is not `disabled` then, since that takes the focus
 * from the button just pressed. `disabled` is for what was off before any press of it.
 *
 * `about` is what it acts on, where a page has the same button more than once: the accessible name is
 * the visible words, then that (WCAG 2.5.3). An `aria-label` of its own begins with them too.
 */
export function Button({
  closed = false,
  about,
  type = 'button',
  onClick,
  children,
  ...rest
}: Omit<ComponentProps<'button'>, 'children' | 'aria-disabled'> & {
  closed?: boolean;
  about?: string;
  children: string;
}) {
  return (
    <button
      type={type}
      aria-label={about === undefined ? undefined : t.about(children, about)}
      {...rest}
      aria-disabled={closed || undefined}
      onClick={closed ? (e: MouseEvent) => e.preventDefault() : onClick}
    >
      {children}
    </button>
  );
}

/**
 * For a button that can go away with what it does. Called at the press, or before its answer is shown:
 * once what has the focus is gone or `disabled`, `to` gets it. Nothing is moved while it still stands,
 * nor once the person has gone elsewhere, nor where the press gave the button no focus (a mouse in
 * Safari).
 */
export function useFocusHeld(to: RefObject<HTMLElement | null>): () => void {
  const held = useRef<Element | null>(null);
  // After every drawing: the button can go at a later one than the next.
  useEffect(() => {
    const was = held.current;
    if (was === null) return;
    const now = document.activeElement;
    const gone = !was.isConnected || was.matches(':disabled');
    if (!gone && now === was) return;
    held.current = null;
    if (gone && (now === was || now === null || now === document.body)) to.current?.focus();
  });
  return useCallback(() => {
    const now = document.activeElement;
    held.current = now === document.body ? null : now;
  }, []);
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
