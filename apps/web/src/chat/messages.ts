// How a conversation's messages are shown (S§5.7 "Chat run"): whose words they are, and where each
// suggestion's card stands. Whose words is the server's `ending` alone, never read from the text.
import type {
  ConversationMessage,
  ConversationProposal,
  ConversationSearch,
} from '@agentic-dasher/shared';
import type { TimeText } from '../listing-view.ts';
import { t } from '../strings.ts';
import { type SegmentView, segmentViews } from './segments.ts';
import { drawable, showsSomething } from './visible.ts';

const c = t.chat;

/** A search that an answer started: its number, and what else is known of it. */
export interface SearchView {
  readonly id: number;
  /** What it looked for, to be drawn in quotes: no longer than one line or two. */
  readonly query: string | null;
  /** Whose wording that is, where the app can tell. */
  readonly wording: string | null;
  /** What became of it, where that is not simply that it finished. */
  readonly state: string | null;
}

/** Characters of a query that are shown; its search's own page has it whole. */
export const QUERY_SHOWN = 80;

const SINGLE_QUOTES = /[‘’‚‛‹›❛❜❟′‵´`ʹʻʼʽˈʾʿ՚׳ߴ＇]/gu;
/** Every other kind of quotation mark, and the marks that are drawn like a double one. */
const DOUBLE_QUOTES = /[\p{Pi}\p{Pf}„❝❞❠〝〞〟〃″‴‶‷⁗ʺˮ˝״ߵ＂🙶🙷🙸]/gu;
/** White space, and the characters that are drawn as nothing but take the room of a letter. */
const SPACES = /[\s\u115f\u1160\u2800\u3164\uffa0]+/gu;

/** The words for a value the server sent; null for one that this page does not know. */
const wordsFor = (words: Record<string, string>, value: string | null): string | null =>
  value !== null && Object.hasOwn(words, value) ? (words[value] ?? null) : null;

function searchView(id: number, search: ConversationSearch | undefined): SearchView {
  if (search === undefined) return { id, query: null, wording: null, state: null };
  const { status, foundNone } = search;
  const ended = foundNone ? c.searchFoundNone : null;
  const said = {
    id,
    state: status === 'completed' ? ended : wordsFor(t.search.status, status),
  };
  if (search.query === null || !showsSomething(search.query)) {
    return { ...said, query: null, wording: null };
  }
  // The quotes around it are the app's: with none that looks like them inside, none can seem to close
  // them. Wide spaces, and what looks like one, would push the words after them to another line.
  const letters = [
    ...drawable(search.query)
      .replace(SINGLE_QUOTES, "'")
      .replace(DOUBLE_QUOTES, '"')
      .replace(SPACES, ' ')
      .trim(),
  ];
  const cut = letters.length > QUERY_SHOWN;
  const query = cut ? `${letters.slice(0, QUERY_SHOWN).join('').trimEnd()}…` : letters.join('');
  return { ...said, query, wording: wordsFor(c.searchWording, search.wording) };
}

export type Speaker = 'you' | 'assistant' | 'app' | 'unknown';

export interface MessageView {
  readonly id: number;
  readonly by: Speaker;
  readonly segments: readonly SegmentView[];
  /** A sentence of the app's: in the place of a text that shows nothing, or that none answered. */
  readonly note: string | null;
  readonly searches: readonly SearchView[];
  readonly proposalIds: readonly number[];
  /** What the app can offer beside its sentence. */
  readonly offer: { readonly settings: boolean; readonly newConversation: boolean };
}

/** The endings whose sentence sends the person to Settings. */
const IN_SETTINGS: ReadonlySet<string> = new Set([
  'no_endpoint',
  'key_unreadable',
  'no_tools',
  'too_dear',
]);

type AssistantMessage = Extract<ConversationMessage, { author: 'assistant' }>;

function assistantView(m: AssistantMessage, time: TimeText) {
  const { ending, segments } = m;
  const offer = {
    settings: ending !== null && IN_SETTINGS.has(ending),
    newConversation: ending === 'too_dear',
  };
  // A reference is always drawn as something; only words can show nothing.
  if (!segments.some((s) => s.kind !== 'text' || showsSomething(s.text))) {
    // Never an empty box under the assistant's name: the app says that there is nothing to see.
    return ending === null
      ? { by: 'app' as const, segments: [], note: c.emptyReply, offer }
      : { by: byOf(ending), segments: [], note: c.emptyUnknown, offer };
  }
  return { by: byOf(ending), segments: segmentViews(segments, time), note: null, offer };
}

/**
 * Only null is the model's own words; every code, one of a newer server too, is the app's. An answer
 * without the field (a server that does not send it) says nothing of whose it is.
 */
const byOf = (ending: string | null | undefined): Speaker => {
  if (ending === null) return 'assistant';
  return ending === undefined || ending === 'not_recorded' ? 'unknown' : 'app';
};

/**
 * The letter each suggestion of the conversation goes by, in the order they were made: A to Z, then
 * AA. A conversation only ever gains suggestions, so a letter stays. A letter and not a number, since
 * the assistant writes the words around a reference: "It costs [Suggestion B] dollars" is no amount.
 */
export function suggestionLetters(
  proposals: readonly ConversationProposal[],
): ReadonlyMap<number, string> {
  const ids = proposals.map((p) => p.id).sort((a, b) => a - b);
  return new Map(
    ids.map((id, i) => {
      let letters = '';
      for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) {
        letters = String.fromCharCode(65 + ((n - 1) % 26)) + letters;
      }
      return [id, letters];
    }),
  );
}

/** The conversation's messages, with each suggestion at the first answer whose run made or names it. */
export function messageViews(
  messages: readonly ConversationMessage[],
  proposals: readonly ConversationProposal[],
  time: TimeText,
): { readonly messages: readonly MessageView[]; readonly loose: readonly number[] } {
  const placed = new Set<number>();
  const place = (ids: readonly number[]) => {
    const fresh = [...new Set(ids)].filter((id) => !placed.has(id));
    for (const id of fresh) placed.add(id);
    return fresh;
  };
  // First where it was made, so that a later answer naming it does not take its card along.
  const made = new Map(
    messages.map((m) => [m.id, m.author === 'assistant' ? place(m.refs.proposalIds) : []]),
  );
  const views = messages.map((m): MessageView => {
    if (m.author === 'user') {
      const seen = showsSomething(m.text);
      return {
        id: m.id,
        by: 'you',
        segments: seen ? [{ kind: 'words', text: m.text }] : [],
        note: seen ? null : c.nothingVisible,
        searches: [],
        proposalIds: [],
        offer: { settings: false, newConversation: false },
      };
    }
    const named = m.segments.flatMap((s) => (s.kind === 'proposal' ? s.proposalId : []));
    return {
      id: m.id,
      ...assistantView(m, time),
      // One that is gone keeps its number, as do all in an answer of a server that sends no more.
      searches: m.refs.searchRunIds.map((id) =>
        searchView(
          id,
          m.searches?.find((s) => s.id === id),
        ),
      ),
      proposalIds: [...(made.get(m.id) ?? []), ...place(named)],
    };
  });
  // Those of an answer that kept no message, or of one still being written.
  return { messages: views, loose: place(proposals.map((p) => p.id)) };
}

/** Whether the person's message stands with nothing answering it. */
export const unanswered = (m: ConversationMessage): boolean =>
  m.author === 'user' && m.reply === 'none';
