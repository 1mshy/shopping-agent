// One message of a conversation (S§5.7 "Chat run"): whose words, then every segment in its place with
// space on both sides. A figure is a block of its own, headed as the app's, with its currency and with
// what it is a price of: a word the assistant wrote beside it stands outside the block and cannot be
// read as part of the amount. Every text the assistant, a store or the person wrote is plain text in a
// `<bdi>`, so its direction and its control characters end with it.
import { Fragment, type ReactNode } from 'react';
import type { MessageView } from '../../chat/messages.ts';
import type { FigureView, NameView, SegmentView } from '../../chat/segments.ts';
import { t } from '../../strings.ts';
import { WordedText } from '../../ui.tsx';

const c = t.chat;

export function Name({ title, host }: NameView) {
  return (
    <>
      {title === null ? (
        <span className="muted">{c.titleUnknown}</span>
      ) : (
        <strong>
          <bdi>{title}</bdi>
        </strong>
      )}{' '}
      {c.atHost} <bdi>{host}</bdi>
    </>
  );
}

function Figure({ figure }: { figure: FigureView }) {
  return (
    <div className="figure">
      <p className="muted">
        {c.figureLabel}: {figure.lead}
      </p>
      <p>
        {figure.amount === null ? (
          <strong>{figure.none}</strong>
        ) : (
          <bdi className="price">{figure.amount}</bdi>
        )}
      </p>
      <p>
        <Name title={figure.title} host={figure.host} />
      </p>
      <ul className="plain">
        {figure.lines.map((line) => (
          <li key={line.text} className={line.warn ? 'warn-line' : undefined}>
            {line.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Segment({
  segment,
  onProposal,
}: {
  segment: SegmentView;
  onProposal: (id: number) => void;
}) {
  switch (segment.kind) {
    case 'words':
      return <bdi className="words">{segment.text}</bdi>;
    case 'figure':
      return <Figure figure={segment.figure} />;
    case 'listing':
      return (
        <span className="ref">
          <Name title={segment.title} host={segment.host} />
        </span>
      );
    case 'store':
      return (
        <span className="ref">
          <bdi>{segment.host}</bdi>
        </span>
      );
    case 'watch':
      return (
        <span className="ref">
          <a href={`#/watch/${segment.watchId}`}>{c.watchRef}</a>{' '}
          {segment.name !== null ? (
            <strong>
              <bdi>{segment.name}</bdi>
            </strong>
          ) : segment.listing !== null ? (
            <Name title={segment.listing.title} host={segment.listing.host} />
          ) : (
            c.watchNumber(segment.watchId)
          )}{' '}
          <span className="muted">
            (<WordedText value={segment.status} />)
          </span>
        </span>
      );
    case 'proposal':
      return (
        <span className="ref">
          <button type="button" className="link" onClick={() => onProposal(segment.proposalId)}>
            {c.proposalRef(segment.proposalId)}
          </button>
        </span>
      );
    case 'note':
      return <span className="ref">{segment.text}</span>;
  }
}

export function MessageItem({
  message,
  unanswered,
  onProposal,
  newConversation,
  children,
}: {
  message: MessageView;
  unanswered: boolean;
  onProposal: (id: number) => void;
  /** The button that starts one, for a message that offers it. */
  newConversation: ReactNode;
  /** The cards of the suggestions that stand at this message. */
  children?: ReactNode;
}) {
  const { by, segments, note, searchIds, offer } = message;
  return (
    <li className={`message by-${by}`}>
      <h2>{c.by[by]}</h2>
      {segments.length > 0 && (
        <div className="reply">
          {segments.map((segment, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: a message's segments never move.
            <Fragment key={i}>
              {' '}
              <Segment segment={segment} onProposal={onProposal} />{' '}
            </Fragment>
          ))}
        </div>
      )}
      {note !== null && <p className="muted">{note}</p>}
      {unanswered && <p className="msg warn">{c.notAnswered}</p>}
      {(offer.settings || offer.newConversation) && (
        <div className="actions">
          {offer.settings && <a href="#/settings">{c.openSettings}</a>}
          {offer.newConversation && newConversation}
        </div>
      )}
      {searchIds.length > 0 && (
        <p className="muted">
          {c.searchesStarted}
          {searchIds.map((id) => (
            <Fragment key={id}>
              {' '}
              <a href={`#/search/${id}`}>{c.searchLink(id)}</a>
            </Fragment>
          ))}
        </p>
      )}
      {children}
    </li>
  );
}
