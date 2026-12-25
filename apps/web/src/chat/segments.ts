// What a reply's segments show (S§5.7 "Chat run"), as plain functions of what the server sent. The
// model's words stay words; every figure is a stored row's, and none is given without what it is a
// price of, when it was read and what is known of it (S§2 invariant 1). A null is "not recorded" or
// nothing, never a good sign. A count is a stored search's and stands with what it counts. A read's
// `availability` is left out on purpose: it can be of an older read than the newest one the assistant
// was shown.
import type { ChatJudged, ChatListingName, ChatPriced, ChatSegment } from '@agentic-dasher/shared';
import type { TimeText } from '../listing-view.ts';
import { formatMoney } from '../money.ts';
import { type NamesSearch, t, type Worded, worded } from '../strings.ts';
import { showsSomething } from './visible.ts';

const c = t.chat;

/** The search a sentence names, and the sentence in its parts: the name between them leads there. */
export interface SearchName {
  readonly id: number;
  readonly parts: NamesSearch;
}

export interface FigureLine {
  readonly text: string;
  readonly warn: boolean;
  /**
   * The search the line names, where the block names it for the first time. Up to four lines in a row
   * name one search: a link in each would be that many stops for a keyboard, all to one page.
   */
  readonly search?: SearchName;
}

/** One figure with all that must stand beside it, for one block. */
export interface FigureView {
  /** What was picked: a price that was read, or a search's first offer. */
  readonly lead: string;
  /** The search the lead names, if it names one. */
  readonly leadSearch?: SearchName;
  /** The amount with its currency; null when there is none, and `none` says why. */
  readonly amount: string | null;
  readonly none: string | null;
  /** Store-written; null when it is not known. */
  readonly title: string | null;
  readonly host: string;
  readonly lines: readonly FigureLine[];
}

export interface NameView {
  readonly title: string | null;
  readonly host: string;
}

export type SegmentView =
  | { readonly kind: 'words'; readonly text: string }
  | { readonly kind: 'figure'; readonly figure: FigureView }
  | ({ readonly kind: 'listing' } & NameView)
  | { readonly kind: 'store'; readonly host: string }
  | {
      readonly kind: 'watch';
      readonly watchId: number;
      /** What a name watch looks for, else null. */
      readonly name: string | null;
      readonly listing: NameView | null;
      readonly status: Worded;
    }
  | { readonly kind: 'proposal'; readonly proposalId: number }
  /** What a search looked for, and what the app says of it: whose words they are, where that is told. */
  | { readonly kind: 'asked'; readonly name: string; readonly label: string }
  /** A search's count with its noun, in the app's words. */
  | { readonly kind: 'count'; readonly text: string }
  /** A sentence of the app's in the place of something it cannot show, and the search it names. */
  | { readonly kind: 'note'; readonly text: string; readonly search?: SearchName };

/** A store's title, or null when there is none or nothing of it can be seen. */
export const seenTitle = (title: string | null): string | null =>
  title !== null && showsSomething(title) ? title : null;

const nameOf = ({ title, host }: ChatListingName): NameView => ({ title: seenTitle(title), host });

const pricedOf = (segment: ChatSegment): ChatPriced | null =>
  segment.kind === 'price' ? segment : segment.kind === 'headline' ? segment.offer : null;

/** When each listing's newest read among these segments was made. */
function newestReads(segments: readonly ChatSegment[]): ReadonlyMap<number, string> {
  const newest = new Map<number, string>();
  for (const segment of segments) {
    const p = pricedOf(segment);
    // A read is known only on a reply that kept it. Stored times have one fixed form, so text order
    // is time order (packages/shared common.ts).
    if (!p?.kept || p.read === null) continue;
    const held = newest.get(p.listingId);
    if (held === undefined || p.read.readAt > held) newest.set(p.listingId, p.read.readAt);
  }
  return newest;
}

/** The condition as a read stated it: null is not recorded, and neither is `new`. */
function conditionLine(condition: string | null): string {
  if (condition === null) return c.conditionNotRecorded;
  if (condition === 'unknown') return c.conditionNotStated;
  return c.conditionStated(worded(t.conditionLabel, condition, t.conditionUnknownCode).text);
}

/** What the search named made of the listing; a null of its says nothing. */
function judgedLines(judged: ChatJudged, read: ChatPriced['read']): FigureLine[] {
  const { searchId, relation, apart, titleCondition, sameRead } = judged;
  const says = (words: Readonly<Record<string, string>>, code: string, fallback: string) =>
    c.judged(searchId, worded(words, code, fallback).text);
  const line = (parts: NamesSearch, warn: boolean): FigureLine => ({
    text: parts.join(''),
    warn,
    search: { id: searchId, parts },
  });
  const lines = [line(says(c.relation, relation, c.relationUnknown), false)];
  if (titleCondition !== null) {
    lines.push(line(says(c.titleClass, titleCondition, c.titleClassUnknown), true));
  }
  if (apart !== null) lines.push(line(says(c.apart, apart, c.apartUnknown), true));
  // It may have judged another read, or none: which is not said.
  if (!sameRead && read !== null) lines.push(line(c.otherRead(searchId), true));
  return lines;
}

/** The lines, each search's name leading to its page only where the block has it first. */
function namedOnce(lines: readonly FigureLine[], lead: SearchName | undefined): FigureLine[] {
  const named = new Set(lead === undefined ? [] : [lead.id]);
  return lines.map((line) => {
    if (line.search === undefined) return line;
    if (named.has(line.search.id)) return { text: line.text, warn: line.warn };
    named.add(line.search.id);
    return line;
  });
}

function figureOf(
  p: ChatPriced,
  head: Pick<FigureView, 'lead' | 'leadSearch'>,
  newest: ReadonlyMap<number, string>,
  time: TimeText,
): FigureView {
  const base = { ...head, ...nameOf(p) };
  const goneLine = (text: string): FigureLine[] => (p.now.gone ? [{ text, warn: true }] : []);
  // `kept` first: on a reply from before it was kept, a null `read` does not mean "no price".
  if (!p.kept) return { ...base, amount: null, none: c.notKept, lines: goneLine(c.gone) };
  const { read } = p;
  const price = read?.price ?? null;
  const older = read !== null && read.readAt < (newest.get(p.listingId) ?? read.readAt);
  const judged = [...(p.judged === null ? [] : [p.judged]), ...(p.alsoJudged ?? [])];
  return {
    ...base,
    amount: price === null ? null : formatMoney(price.amountMinor, price.currency),
    none: price === null ? c.noPriceRead : null,
    lines: [
      ...(read === null ? [] : [{ text: c.readOn(time(read.readAt)), warn: false }]),
      ...(older ? [{ text: c.olderRead, warn: true }] : []),
      ...goneLine(price === null ? c.gone : c.goneWithPrice),
      ...(read === null ? [] : [{ text: conditionLine(read.condition), warn: false }]),
      // Then the searches that said otherwise: which one the words speak of is not known.
      ...namedOnce(
        judged.flatMap((j) => judgedLines(j, read)),
        head.leadSearch,
      ),
    ],
  };
}

/** A `{price}`: headed as a price only where there is one. */
function priceFigure(p: ChatPriced, newest: ReadonlyMap<number, string>, time: TimeText) {
  const figure = figureOf(p, { lead: c.priceLead }, newest, time);
  return figure.amount === null ? { ...figure, lead: c.noPriceLead } : figure;
}

/**
 * The noun of a count where the assistant wrote it too, right after the placeholder: the count brings
 * its own, in the number that agrees with it. Only that noun, on that line and in small letters:
 * another word there can be a verb ("offer") or begin the next label ("Shops that qualified: ").
 */
const nounAfter = (noun: string) =>
  new RegExp(`^[^\\S\\n\\r\\v\\f\\u2028\\u2029]+${noun}s?(?![\\p{L}\\p{M}\\p{N}'’-])`, 'u');
const NOUN_AFTER = {
  shops: nounAfter('shop'),
  qualified: nounAfter('shop'),
  found: nounAfter('listing'),
} as const;

/** Each segment as shown, one for one and in order: none is ever left out. */
export function segmentViews(segments: readonly ChatSegment[], time: TimeText): SegmentView[] {
  const newest = newestReads(segments);
  return segments.map((segment, i): SegmentView => {
    switch (segment.kind) {
      case 'text': {
        const before = segments[i - 1];
        const noun = before?.kind === 'count' ? NOUN_AFTER[before.of] : undefined;
        return { kind: 'words', text: noun ? segment.text.replace(noun, '') : segment.text };
      }
      case 'listing':
        return { kind: 'listing', ...nameOf(segment) };
      case 'store':
        return { kind: 'store', host: segment.host };
      case 'price':
        return { kind: 'figure', figure: priceFigure(segment, newest, time) };
      case 'headline': {
        const { searchId, offer, noneBecause } = segment;
        if (offer !== null) {
          const parts = c.headlineLead(searchId);
          const head = { lead: parts.join(''), leadSearch: { id: searchId, parts } };
          return { kind: 'figure', figure: figureOf(offer, head, newest, time) };
        }
        const why = noneBecause ?? '';
        const words = Object.hasOwn(c.noOffer, why) ? c.noOffer[why] : undefined;
        const parts = (words ?? c.noOfferUnknown)(searchId);
        return { kind: 'note', text: parts.join(''), search: { id: searchId, parts } };
      }
      case 'watch': {
        const { watchId, name, listing, status } = segment;
        return {
          kind: 'watch',
          watchId,
          name: seenTitle(name),
          listing: listing === null ? null : nameOf(listing),
          status: worded(t.status, status, t.statusUnknown),
        };
      }
      case 'proposal':
        return { kind: 'proposal', proposalId: segment.proposalId };
      case 'asked':
      case 'chosen': {
        const name = seenTitle(segment.name);
        const label = segment.kind === 'chosen' ? c.wordsChosen : c.asSearched;
        if (name !== null) return { kind: 'asked', name, label };
        return { kind: 'note', text: worded(c.missing, 'asked', c.missingUnknown).text };
      }
      case 'count': {
        const noun = Object.hasOwn(c.counted, segment.of) ? c.counted[segment.of] : undefined;
        return noun === undefined
          ? { kind: 'note', text: c.missingUnknown }
          : { kind: 'count', text: noun(segment.count) };
      }
      case 'missing':
        return { kind: 'note', text: worded(c.missing, segment.of, c.missingUnknown).text };
      default:
        // A kind of a newer server.
        return { kind: 'note', text: c.missingUnknown };
    }
  });
}
