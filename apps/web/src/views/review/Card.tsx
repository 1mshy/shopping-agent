// The question that is up, with its answers (S§5.16). Every kind is drawn from the sheet as it was last
// read. An answer that cannot be given now is marked so and not switched off: a button that goes dead
// under the focus takes the keys with it, and the controller lets no press through.
//
// Nothing here says that a listing has no price question, or that a price or a first offer is to come.
import type { MatchRelation, ReviewListing, ReviewPair, ReviewSheet } from '@agentic-dasher/shared';
import type { MouseEvent, ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { exponentOf } from '../../money.ts';
import { NOTE_FIELD } from '../../review/deps.ts';
import { BLANK_KEY, RELATIONS, VERDICT_KEYS, VERDICTS } from '../../review/keys.ts';
import { canBeLeft } from '../../review/left.ts';
import {
  isFree,
  isLocked,
  isNoteOpen,
  mayBeTaken,
  offerIn,
  type SittingController,
  type SittingState,
} from '../../review/sitting.ts';
import {
  contradicts,
  isAllGiven,
  isFinished,
  isSettled,
  leftIn,
  pairOf,
  type Step,
  valueAt,
} from '../../review/steps.ts';
import { w } from '../../review/words.ts';
import { Button, Form, formatTime, MoneyText } from '../../ui.tsx';
import { AnswerText, PageLink, Shops, Theirs, Title } from './parts.tsx';
import { Read } from './Read.tsx';

interface Of {
  readonly state: SittingState;
  readonly controller: SittingController;
}
/** The heading the focus goes to when another question is up. */
export const HEADING = 'review-question';
const Heading = ({ children }: { children: ReactNode }) => (
  <h2 id={HEADING} tabIndex={-1}>
    {children}
  </h2>
);

const exampleOf = (currency: string): string => {
  const decimals = exponentOf(currency) ?? 0;
  return decimals === 0 ? '1299' : `1299.${'0'.repeat(decimals)}`;
};

interface Choice {
  readonly value: MatchRelation | (typeof VERDICTS)[number] | 'left';
  readonly key: string;
  readonly name: string;
  readonly hint: string | null;
}
const RELATION_CHOICES: readonly Choice[] = RELATIONS.map((value, i) => ({
  value,
  key: String(i + 1),
  ...w.relation[value],
}));
const VERDICT_CHOICES: readonly Choice[] = VERDICTS.map((value) => ({
  value,
  key: VERDICT_KEYS[value].toUpperCase(),
  name: w.verdict[value],
  hint: value === 'unclear' ? w.unclearHint : null,
}));

const BLANK: Choice = { value: 'left', key: BLANK_KEY.toUpperCase(), ...w.leaveBlank };

/** What can be said of a price or a first offer. The hints are the words of one rule. */
function verdictsOf({ rule, formatVersion }: ReviewSheet, at: Step): readonly Choice[] {
  const all = canBeLeft({ formatVersion }, at) ? [...VERDICT_CHOICES, BLANK] : VERDICT_CHOICES;
  return rule.known ? all : all.map((c) => ({ ...c, hint: null }));
}

function Choices({ state, controller, choices }: Of & { choices: readonly Choice[] }) {
  const { sheet, at } = state;
  const given = sheet !== null && at !== null ? valueAt(sheet, at) : null;
  const closed = !isFree(state) || isLocked(state);
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset's look is another one, and nothing here is a form.
    <div role="group" aria-labelledby={HEADING} className="review-choices">
      {choices.map(({ value, key, name, hint }) => (
        <button
          key={value}
          type="button"
          className="choice"
          aria-pressed={given === value}
          aria-disabled={closed}
          aria-keyshortcuts={state.keys ? key : undefined}
          onClick={() =>
            void (value === 'left' ? controller.leaveBlank() : controller.answer(value))
          }
        >
          {state.keys && <kbd>{key}</kbd>}{' '}
          <span>
            {name} {hint !== null && <span className="muted">{hint}</span>}
          </span>{' '}
          {given === value && (
            <span className="given">✓ {value === 'left' ? w.leftBlank : w.yourAnswer}</span>
          )}
        </button>
      ))}
    </div>
  );
}

/** What can be done about an answer to a price or a first offer, a blank left on purpose included. */
function Given({ state, controller }: Of) {
  const { sheet, at } = state;
  const value = sheet !== null && at !== null ? (valueAt(sheet, at) ?? null) : null;
  if (sheet === null || value === null) return null;
  const closed = !isFree(state);
  return (
    <p className="actions">
      <button type="button" aria-disabled={closed} onClick={() => void controller.takeBack()}>
        {w.takeBack}
      </button>
      {value === 'left' && leftIn(sheet.progress) > 1 && (
        <button type="button" aria-disabled={closed} onClick={() => controller.toLeft()}>
          {w.nextLeft}
        </button>
      )}
    </p>
  );
}

/** One field for each listing and product (its key): the focus never goes on into another's. */
function Note({
  state,
  controller,
  question,
  id,
  saved,
}: Of & { question: 'listing_note' | 'pair_note'; id: string; saved: string | null }) {
  const { sheet, at, leaving } = state;
  const typed = state.notes[id];
  const open = isNoteOpen(state, id, saved);
  const isForBlank = sheet !== null && canBeLeft(sheet, at);
  // Opened, it takes the focus at once: until it has it, what is typed is an answer to the question.
  const toggle = (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    const field = e.currentTarget.nextElementSibling as HTMLElement | null;
    flushSync(() => controller.showNote(!open));
    if (!open) field?.focus();
  };
  return (
    <details className="review-note" open={open}>
      {/* biome-ignore lint/a11y/noStaticElementInteractions: a summary is a control of its own. */}
      <summary onClick={toggle}>
        {question === 'pair_note' ? w.noteOfPair : w.noteOfListing}{' '}
        {isForBlank ? w.noteForBlank : w.noteFree}
      </summary>
      <textarea
        id={NOTE_FIELD}
        aria-label={w.noteTitle}
        rows={2}
        maxLength={4_000}
        value={typed ?? saved ?? ''}
        onChange={(e) => controller.typeNote(id, e.target.value)}
      />
      <p className="actions">
        {leaving === null ? (
          <button
            type="button"
            aria-disabled={typed === undefined || !isFree(state)}
            onClick={() => void controller.saveNote(question, id)}
          >
            {w.noteSave}
          </button>
        ) : (
          <button
            type="button"
            className="primary"
            aria-disabled={!isFree(state)}
            onClick={() => void controller.saveAndLeave()}
          >
            {w.leaveSave}
          </button>
        )}
        {typed !== undefined && <span className="muted">{w.noteUnsaved}</span>}
      </p>
    </details>
  );
}

const PairNote = ({ pair, ...of }: Of & { pair: ReviewPair }) => (
  <Note key={pair.id} {...of} question="pair_note" id={pair.id} saved={pair.note} />
);

/** What stands between an answer that has opened something, or that a copy may hold, and a change. */
function Settled({ state, controller }: Of) {
  const { sheet, unlocked, undoing, at } = state;
  if (sheet !== null && at !== null && isLocked(state)) {
    return (
      <p className="actions">
        <span>{valueAt(sheet, at) === 'left' ? w.settledLeft : w.settled}</span>
        <button type="button" onClick={() => controller.change()}>
          {state.keys && <kbd>C</kbd>} {w.change}
        </button>
      </p>
    );
  }
  if (sheet === null || at === null || !unlocked) return null;
  return (
    <div className="msg warn">
      {isSettled(sheet, at) && <p>{w.changeWarn}</p>}
      {mayBeTaken(state) && <p>{w.changeTaken}</p>}
      <div className="actions">
        {undoing && (
          <button type="button" onClick={() => void controller.undo()}>
            {state.keys && <kbd>Z</kbd>} {w.putBack}{' '}
            <AnswerText question={at.question} value={controller.before()} />
          </button>
        )}
        <button type="button" onClick={() => controller.leave()}>
          {w.leave}
        </button>
      </div>
    </div>
  );
}

function BestOffer({
  state,
  controller,
  pair,
  rule,
}: Of & { pair: ReviewPair; rule: ReviewSheet['rule'] }) {
  const { currency } = pair.market;
  const { offerProblem: problem } = state;
  const typed = offerIn(state, pair.id);
  const closed = !isFree(state) || isLocked(state);
  const example = exampleOf(currency);
  const wrong = (field: 'url' | 'amount') => problem?.field === field;
  const errorOf = (field: 'url' | 'amount') => (
    <div id={`review-offer-${field}-error`} role="status" aria-live="polite">
      {problem?.field === field && <p className="msg error">{w.offerProblem(problem, example)}</p>}
    </div>
  );
  return (
    <>
      <Heading>{w.bestAsk}</Heading>
      <RuledBy rule={rule} words={[w.bestHint(currency)]} />
      {pair.bestOffer !== null && (
        <p>
          <span className="given">✓ {w.yourAnswer}</span>:{' '}
          <AnswerText question="best" value={pair.bestOffer} />
        </p>
      )}
      <Settled state={state} controller={controller} />
      <Form
        onSubmit={(e) => {
          e.preventDefault();
          void controller.saveOffer();
        }}
      >
        <label htmlFor="review-offer-url">{w.offerUrl}</label>
        <input
          id="review-offer-url"
          type="text"
          inputMode="url"
          autoComplete="off"
          readOnly={closed}
          value={typed.url}
          aria-invalid={wrong('url')}
          aria-describedby="review-offer-url-error"
          onChange={(e) => controller.typeOffer({ url: e.target.value })}
        />
        {errorOf('url')}
        <label htmlFor="review-offer-amount">{w.offerAmount(currency)}</label>
        <input
          id="review-offer-amount"
          type="text"
          inputMode="decimal"
          autoComplete="off"
          readOnly={closed}
          value={typed.amount}
          aria-invalid={wrong('amount')}
          aria-describedby="review-offer-form review-offer-amount-error"
          onChange={(e) => controller.typeOffer({ amount: e.target.value })}
        />
        <p id="review-offer-form" className="muted">
          {w.offerForm(example)}
        </p>
        {errorOf('amount')}
        <div className="actions">
          <Button type="submit" className="primary" closed={closed}>
            {w.offerSave}
          </Button>
          <button
            type="button"
            aria-disabled={closed}
            onClick={() => void controller.answer({ found: false })}
          >
            {w.offerNone}
          </button>
        </div>
      </Form>
      <PairNote state={state} controller={controller} pair={pair} />
    </>
  );
}

/** The listing a question is about. */
function Listing({ listing }: { listing: ReviewListing }) {
  return (
    <div className="review-listing">
      <h3>
        <Title text={listing.title} />
      </h3>
      <p>
        {w.store}: <Shops text={listing.store} /> · <PageLink url={listing.url} />
      </p>
    </div>
  );
}

function PriceAge({ readAt, now }: { readAt: string | null; now: number }) {
  const at = readAt === null ? Number.NaN : Date.parse(readAt);
  if (Number.isNaN(at)) return <p className="muted">{w.readUnknown}</p>;
  const minutes = Math.floor((now - at) / 60_000);
  return <p>{w.readAt(formatTime(readAt), w.ago(minutes))}</p>;
}

/** What an answer means: our words, or the file's own rule when they were written for another one. */
function RuledBy({ rule, words }: { rule: ReviewSheet['rule']; words: readonly string[] }) {
  if (rule.known) {
    return words.map((said) => (
      <p key={said} className="muted">
        {said}
      </p>
    ));
  }
  if (rule.text === '') return <p className="msg warn">{w.ruleNone}</p>;
  return (
    <div className="msg warn">
      <p>{w.ruleOther}</p>
      <p>
        <Theirs text={rule.text} />
      </p>
    </div>
  );
}

/**
 * The answers to a price or a first offer, right below what they are judged from, and the rule below
 * them: it is read once, and the answers are used at every price.
 */
function Verdicts({
  state,
  controller,
  choices,
  sheet: { rule },
  words,
  children,
}: Of & {
  choices: readonly Choice[];
  sheet: ReviewSheet;
  words: readonly string[];
  children: ReactNode;
}) {
  const of = { state, controller };
  const hasRule = rule.text !== '';
  return (
    <>
      {!rule.known && <p className="msg warn">{hasRule ? w.ruleOtherBelow : w.ruleNone}</p>}
      <Settled {...of} />
      <Choices {...of} choices={choices} />
      <Given {...of} />
      {children}
      {hasRule && <RuledBy rule={rule} words={words} />}
    </>
  );
}

interface Asked extends Of {
  readonly sheet: ReviewSheet;
  readonly pair: ReviewPair;
  readonly at: Step;
}
function AskedOf({ state, controller, sheet, pair, at }: Asked) {
  const of = { state, controller };
  const { rule, formatVersion } = sheet;
  const verdicts = { sheet, choices: verdictsOf(sheet, at) };
  if (at.question === 'best') return <BestOffer {...of} pair={pair} rule={rule} />;
  if (at.question === 'headline') {
    if (pair.headline.state !== 'shown') return null;
    const { store, url, price, read } = pair.headline;
    return (
      <>
        <Heading>{w.headlineAsk}</Heading>
        <div className="review-listing">
          <p className="price">
            <MoneyText value={price} />
          </p>
          <p>
            {w.store}: <Shops text={store} /> · <PageLink url={url} />
          </p>
        </div>
        <Read key={at.id} read={read} rule={rule} />
        <Verdicts {...of} {...verdicts} words={w.headlineRule[formatVersion]}>
          <PairNote {...of} pair={pair} />
        </Verdicts>
      </>
    );
  }
  const listing = pair.listings.find((l) => l.id === at.listingId);
  if (listing === undefined) return null;
  const { id } = listing;
  const note = <Note key={id} {...of} question="listing_note" id={id} saved={listing.note} />;
  if (at.question === 'relation') {
    return (
      <>
        <Heading>{w.relationAsk}</Heading>
        <Listing listing={listing} />
        <RuledBy rule={rule} words={[w.relationHint]} />
        <Settled {...of} />
        <Choices {...of} choices={RELATION_CHOICES} />
        <p className="muted">{w.relationLoose}</p>
        {note}
      </>
    );
  }
  const offer = listing.prices?.find((o) => o.id === at.id);
  if (offer === undefined) return null;
  return (
    <>
      <Heading>{w.priceAsk}</Heading>
      <Listing listing={listing} />
      <p className="price">
        <MoneyText value={offer.price} />
      </p>
      <PriceAge readAt={offer.observedAt} now={controller.now()} />
      <Read key={offer.id} read={offer.read} rule={rule} />
      <Verdicts {...of} {...verdicts} words={w.priceRule[formatVersion]}>
        {note}
      </Verdicts>
    </>
  );
}

/** In place of the question: an answer given elsewhere beside the person's own. */
function Conflict({ state, controller }: Of) {
  const { conflict } = state;
  if (conflict === null) return null;
  return (
    <>
      <Heading>{w.conflict}</Heading>
      <p>
        {w.conflictStored} <AnswerText question={conflict.question} value={conflict.was} />
      </p>
      <p>
        {w.conflictMine} <AnswerText question={conflict.question} value={conflict.mine} />
      </p>
      <div className="actions">
        <button type="button" onClick={() => controller.keepStored()}>
          {w.keepStored}
        </button>
        <button type="button" onClick={() => void controller.saveMine()}>
          {w.saveMine}
        </button>
      </div>
    </>
  );
}

/** In place of the question: whether it is answered is not known. */
function Doubt({ state, controller }: Of) {
  const { doubt } = state;
  if (doubt === null) return null;
  return (
    <>
      <Heading>{doubt.looking ? w.lookingUp : w.stillUnknown}</Heading>
      {doubt.failed !== null && <p className="msg error">{doubt.failed}</p>}
      {!doubt.looking && (
        <button type="button" onClick={() => void controller.lookAgain()}>
          {w.lookAgain}
        </button>
      )}
    </>
  );
}

function End({ sheet, controller }: { sheet: ReviewSheet; controller: SittingController }) {
  const done = isFinished(sheet.progress);
  const given = isAllGiven(sheet.progress);
  const wrong = sheet.pairs.filter(contradicts);
  const said = given ? w.allGiven(leftIn(sheet.progress)) : w.someOpen;
  return (
    <>
      <Heading>{done ? w.allDone : said}</Heading>
      {done && <p>{w.allDoneNext}</p>}
      {given && (
        <>
          <p>{w.allGivenNext}</p>
          <button type="button" onClick={() => controller.toLeft()}>
            {w.toLeft}
          </button>
        </>
      )}
      {!done && !given && (
        <button type="button" className="primary" onClick={() => controller.toOpen()}>
          {w.nextOpen}
        </button>
      )}
      {wrong.length > 0 && (
        <div className="msg warn">
          <h3>{w.contradictionsTitle}</h3>
          <ul className="plain">
            {wrong.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => controller.toBest(p.id)}>
                  <Theirs text={`${p.query}, ${p.market.country}`} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function Card({ state, controller }: Of) {
  const { sheet, at } = state;
  if (sheet === null) return null;
  const pair = at === null ? undefined : pairOf(sheet, at.pairId);
  let inside: ReactNode;
  if (state.doubt !== null) inside = <Doubt state={state} controller={controller} />;
  else if (state.conflict !== null) inside = <Conflict state={state} controller={controller} />;
  else if (at === null || pair === undefined)
    inside = <End sheet={sheet} controller={controller} />;
  else {
    const n = pair.listings.findIndex((l) => l.id === at.listingId) + 1;
    inside = (
      <>
        <p className="muted">
          {w.pairAt(sheet.pairs.indexOf(pair) + 1, sheet.pairs.length)}
          {n > 0 && ` · ${w.listingAt(n, pair.listings.length)}`}
        </p>
        {contradicts(pair) && at.listingId === null && (
          <p className="msg warn">{w.contradiction}</p>
        )}
        <AskedOf state={state} controller={controller} sheet={sheet} pair={pair} at={at} />
        {sheet.rule.known && (
          <details className="review-rule">
            <summary>{w.ruleWhole}</summary>
            <p className="muted">
              <Theirs text={sheet.rule.text} />
            </p>
          </details>
        )}
      </>
    );
  }
  return <div className="card review-card">{inside}</div>;
}
