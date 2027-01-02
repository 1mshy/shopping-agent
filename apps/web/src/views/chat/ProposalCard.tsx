// A suggestion's card (S§5.7 "The confirmation door"): the one place in the chat where something the
// assistant asked for becomes a change, because a person presses Confirm. What is suggested is the
// assistant's choice; every word of the card is the door's or this app's (chat/card.ts).
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { type AskView, type CardListingView, cardView } from '../../chat/card.ts';
import {
  canDecide,
  type Decision,
  type ProposalController,
  sentenceOf,
  storedOf,
} from '../../chat/proposal.ts';
import { t } from '../../strings.ts';
import { Button, formatTime, hasGoneOn, useFocusHeld, WordedText } from '../../ui.tsx';
import { AS_TITLE, Name, Theirs } from './Reply.tsx';

const c = t.chat;

export const cardElementId = (id: number) => `chat-suggestion-${id}`;

/** Takes the person to a suggestion's card. */
export const focusCard = (id: number): void => document.getElementById(cardElementId(id))?.focus();

function CardListing({ listing }: { listing: CardListingView }) {
  return (
    <li className="title">
      <Name title={listing.title} host={listing.host} {...AS_TITLE} />
      {listing.variant !== null && (
        <>
          {' '}
          · {c.versionIs} <Theirs text={listing.variant} />
        </>
      )}{' '}
      <span className="muted">· {listing.currency}</span>
      {listing.gone && <span className="badge warn">{c.pageGone}</span>}
    </li>
  );
}

/** The question about the target price: an amount the person types, or the other choice. */
export function TargetQuestion({
  ask,
  controller,
  disabled,
}: {
  ask: AskView;
  controller: ProposalController;
  disabled: boolean;
}) {
  const id = `${cardElementId(controller.id)}-target`;
  const radio = (pick: 'amount' | 'none', label: string) => (
    <label className="inline">
      <input
        type="radio"
        name={`${id}-pick`}
        checked={ask.pick === pick}
        onChange={() => controller.pickTarget(pick)}
      />
      {label}
    </label>
  );
  return (
    <fieldset className="target-question" disabled={disabled}>
      <legend>{c.targetAsk}</legend>
      {radio('amount', c.targetAmount)}
      <div className="target-field">
        <label htmlFor={`${id}-text`}>{ask.field}</label>
        <input
          type="text"
          id={`${id}-text`}
          inputMode="decimal"
          autoComplete="off"
          value={ask.text}
          aria-describedby={`${id}-form ${id}-error`}
          aria-invalid={ask.error !== null}
          onChange={(e) => controller.typeTarget(e.target.value)}
        />
        <p id={`${id}-form`} className="muted">
          {ask.form}
        </p>
        <div id={`${id}-error`} role="status" aria-live="polite">
          {ask.error !== null && <p className="warn-line">{ask.error}</p>}
        </div>
      </div>
      {radio('none', ask.other)}
    </fieldset>
  );
}

export function ProposalCard({
  controller,
  name,
}: {
  controller: ProposalController;
  /** What it is called in the conversation: "Suggestion B". */
  name: string;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.state, controller.state);
  const box = useRef<HTMLElement>(null);
  const hold = useFocusHeld(box);
  // Once the person has decided, what became of it is announced; a card just read is not.
  const [decided, setDecided] = useState(false);

  useEffect(() => controller.open(), [controller]);

  async function decide(what: Decision) {
    hold();
    setDecided(true);
    await controller.decide(what);
    // The button pressed goes with the card's next state: the focus is the card's, unless it moved on.
    if (hasGoneOn()) return;
    const at = document.activeElement;
    if (at === document.body || box.current?.contains(at)) box.current?.focus();
  }

  const { card, acting, gone, loadError, actError, loading } = state;
  const view = card === null ? null : cardView(card, formatTime, state);
  // Before the card is read again nothing of an old one is offered or claimed.
  const current = view !== null && !state.outdated && !gone ? view : null;
  const said = sentenceOf(state);
  const stored = storedOf(state);
  const outcome = (
    <>
      {said !== null && <p>{said}</p>}
      {stored !== null && <p>{stored}</p>}
    </>
  );
  return (
    <article
      ref={box}
      id={cardElementId(controller.id)}
      tabIndex={-1}
      className="card suggestion"
      aria-label={name}
    >
      <h3>
        {name}
        {current?.kind != null && `: ${current.kind}`}
      </h3>
      <p className="muted">{c.cardFrom}</p>
      {card === null && loading && <p className="muted">{c.cardLoading}</p>}
      {current !== null && current.watchName !== null && (
        <p className="title">
          {c.aboutWatch}:{' '}
          <strong>
            <Theirs text={current.watchName} />
          </strong>
        </p>
      )}
      {current !== null && current.listings.length > 0 && (
        <ul className="plain">
          {current.listings.map((l) => (
            <CardListing key={l.listingId} listing={l} />
          ))}
        </ul>
      )}
      {current !== null && current.facts.length > 0 && (
        <dl className="facts">
          {current.facts.map((f) => (
            <div key={f.name} className="fact">
              <dt>{f.name}</dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {current?.notes.map((note) => (
        <p key={note} className="msg warn">
          {note}
        </p>
      ))}
      {!decided && outcome}
      <div role="status" aria-live="polite">
        {decided && outcome}
      </div>
      {current !== null && current.until !== null && <p className="muted">{current.until}</p>}
      <div role="alert">
        {actError !== null && <p className="msg error">{actError}</p>}
        {loadError !== null && (
          <p className="msg error">
            <WordedText value={loadError} />
          </p>
        )}
      </div>
      {current !== null && current.ask !== null && (
        <TargetQuestion ask={current.ask} controller={controller} disabled={acting !== null} />
      )}
      <div className="actions">
        {current?.canConfirm && (
          <Button
            className="primary"
            closed={!canDecide(state, 'confirm')}
            about={name}
            onClick={() => decide('confirm')}
          >
            {current.confirm}
          </Button>
        )}
        {current?.canDismiss && (
          <Button
            closed={!canDecide(state, 'dismiss')}
            about={name}
            onClick={() => decide('dismiss')}
          >
            {c.dismiss}
          </Button>
        )}
        {!gone && acting === null && (loadError !== null || current?.canLookAgain) && (
          <Button
            closed={loading}
            about={name}
            onClick={() => {
              hold();
              void controller.look();
            }}
          >
            {c.lookAgain}
          </Button>
        )}
        {current !== null && current.watchId !== null && (
          <a href={`#/watch/${current.watchId}`}>{c.openWatch}</a>
        )}
      </div>
    </article>
  );
}
