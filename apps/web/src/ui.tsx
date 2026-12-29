// Small shared pieces: times, safe external links, money text, messages.
import type { ReactNode } from 'react';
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
