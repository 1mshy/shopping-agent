// One message of a conversation (S§5.7 "Chat run"): whose words, then every segment in its place with
// space on both sides. A figure is a block of its own, headed as the app's, with its currency and with
// what it is a price of: a word the assistant wrote beside it stands outside the block and cannot be
// read as part of the amount. A sentence of the app's inside a message says that it is the app's.
import { Fragment, type ReactNode } from 'react';
import type { MessageView, SearchView } from '../../chat/messages.ts';
import type { FigureView, NameView, SearchName, SegmentView } from '../../chat/segments.ts';
import { drawable } from '../../chat/visible.ts';
import { t } from '../../strings.ts';
import { SearchNamed, WordedText } from '../../ui.tsx';

const c = t.chat;

/**
 * A text the assistant, a store or the person wrote, and the only way one is drawn in the chat: plain
 * text, apart from the app's own words on its line, with nothing in it that could end that.
 */
export function Theirs({ text, className }: { text: string; className?: string }) {
  return <bdi className={className}>{drawable(text)}</bdi>;
}

/** A listing by its store's title, which can hold any words and digits and so is said to be one. */
export function Name({ title, host, label, untitled }: NameView & Labels) {
  return (
    <>
      <span className="muted">{title === null ? untitled : label}</span>
      {title !== null && (
        <>
          {' '}
          <Theirs text={title} />
        </>
      )}{' '}
      {c.atHost} <Theirs text={host} />
    </>
  );
}
interface Labels {
  readonly label: string;
  readonly untitled: string;
}
export const AS_TITLE: Labels = { label: c.storeTitle, untitled: c.titleUnknown };
const AS_LISTING: Labels = { label: c.listingRef, untitled: c.listingUntitled };

/** A sentence of the app's, with the link to the search it names where it has one. */
const sentence = (text: string, search: SearchName | undefined): ReactNode =>
  search === undefined ? text : <SearchNamed {...search} />;

function Figure({ figure }: { figure: FigureView }) {
  return (
    <div className="figure">
      <p className="muted">
        {c.figureLabel}: {sentence(figure.lead, figure.leadSearch)}
      </p>
      <p>
        {figure.amount === null ? (
          <strong>{figure.none}</strong>
        ) : (
          <bdi className="price">{figure.amount}</bdi>
        )}
      </p>
      <p className="title">
        <Name title={figure.title} host={figure.host} {...AS_TITLE} />
      </p>
      <ul className="plain">
        {figure.lines.map((line) => (
          <li key={line.text} className={line.warn ? 'warn-line' : undefined}>
            {sentence(line.text, line.search)}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface Suggestions {
  /** What a suggestion is called: "Suggestion B". */
  readonly suggestion: (id: number) => string;
  readonly onSuggestion: (id: number) => void;
}

function Segment({
  segment,
  suggestion,
  onSuggestion,
}: { segment: SegmentView } & Suggestions): ReactNode {
  switch (segment.kind) {
    case 'words':
      return <Theirs className="words" text={segment.text} />;
    case 'figure':
      return <Figure figure={segment.figure} />;
    case 'listing':
      return (
        <span className="ref">
          <Name title={segment.title} host={segment.host} {...AS_LISTING} />
        </span>
      );
    case 'store':
      return (
        <span className="ref">
          <Theirs text={segment.host} />
        </span>
      );
    case 'asked':
      return (
        <span className="ref">
          <Theirs text={segment.name} /> {c.asSearched}
        </span>
      );
    case 'count':
      return <span className="ref">{segment.text}</span>;
    case 'watch':
      return (
        <span className="ref">
          <a href={`#/watch/${segment.watchId}`}>{c.watchRef}</a>{' '}
          {segment.name !== null ? (
            <Theirs text={segment.name} />
          ) : segment.listing !== null ? (
            <Name {...segment.listing} {...AS_TITLE} />
          ) : (
            c.watchFollowsNone
          )}{' '}
          <span className="muted">
            (<WordedText value={segment.status} />)
          </span>
        </span>
      );
    case 'proposal':
      return (
        <button
          type="button"
          className="ref-button"
          onClick={() => onSuggestion(segment.proposalId)}
        >
          {suggestion(segment.proposalId)}
        </button>
      );
    case 'note':
      return (
        <div className="figure note">
          <span className="muted">{c.figureLabel}:</span> {sentence(segment.text, segment.search)}
        </div>
      );
  }
}

/** A search by its number, which alone is the link, then what it looked for and what became of it. */
function Started({ search: { id, query, wording, state } }: { search: SearchView }) {
  const [open, close] = c.searchQuoted;
  return (
    <>
      <a href={`#/search/${id}`}>{c.searchLink(id)}</a>
      {query !== null && (
        <>
          : {open}
          <Theirs text={query} />
          {close}
        </>
      )}
      {wording !== null && ` ${wording}`}
      {state !== null && `, ${state}`}
    </>
  );
}

export function MessageItem({
  message,
  unanswered,
  suggestion,
  onSuggestion,
  newConversation,
  children,
}: {
  message: MessageView;
  unanswered: boolean;
  /** The button that starts one, for a message that offers it. */
  newConversation: ReactNode;
  /** The cards of the suggestions that stand at this message. */
  children?: ReactNode;
} & Suggestions) {
  const { by, segments, note, searches, offer } = message;
  // Under another's name each sentence of the app's says that it is the app's.
  const appSays = by === 'app' ? null : <strong>{c.appSays} </strong>;
  return (
    <li className={`message by-${by}`}>
      <h2>{c.by[by]}</h2>
      {segments.length > 0 && (
        <div className="reply">
          {segments.map((segment, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a message's segments never move.
            <Fragment key={i}>
              {' '}
              <Segment segment={segment} suggestion={suggestion} onSuggestion={onSuggestion} />{' '}
            </Fragment>
          ))}
        </div>
      )}
      {note !== null && (
        <p className="muted">
          {appSays}
          {note}
        </p>
      )}
      {unanswered && (
        <p className="msg warn">
          {appSays}
          {c.notAnswered}
        </p>
      )}
      {(offer.settings || offer.newConversation) && (
        <div className="actions">
          {offer.settings && <a href="#/settings">{c.openSettings}</a>}
          {offer.newConversation && newConversation}
        </div>
      )}
      {searches.length > 0 && (
        <div className="muted started">
          <p>
            {appSays}
            {c.searchesStarted}
          </p>
          {/* biome-ignore lint/a11y/noRedundantRoles: a list drawn without markers is none to VoiceOver. */}
          <ul className="plain" role="list">
            {searches.map((search) => (
              <li key={search.id}>
                <Started search={search} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {children}
    </li>
  );
}
