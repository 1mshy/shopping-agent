// What the shop answered when a price was read (S§5.16): by the rule of a format 6 file the evidence for
// "is this price right". Every text here but our own words is a shop's, or of the run's file: drawn as
// text, never as markup, a link or a request. The server sends no content security policy, so that is
// the only guard.
//
// It comes with its price, so it is up only once the relation is answered.
import type { ReviewRead, ReviewSheet } from '@agentic-dasher/shared';
import type { ReactNode } from 'react';
import { marked } from '../../review/marked.ts';
import { w } from '../../review/words.ts';

type Kept = Extract<ReviewRead, { state: 'kept' }>;
const of = w.readFrom;

/** A short text of the shop's in a line of ours. */
const Shops = ({ text }: { text: string }) => <bdi translate="no">{marked(text)}</bdi>;

/** A product's data at a Shopify shop, which writes its prices in hundredths. */
const isProductData = (url: string): boolean =>
  URL.canParse(url) && new URL(url).pathname.endsWith('.js');

const HIDDEN = '[hidden]';

function Answers({ answers }: { answers: Kept['answers'] }) {
  return (
    <ol className="review-answers">
      {answers.map(({ place, url, status, cartCurrency }) => (
        <li key={place}>
          <Shops text={url} />
          {status !== 200 && ` · ${of.status(status)}`}
          {cartCurrency !== null && (
            <>
              {' '}
              · {of.cart} <Shops text={cartCurrency} />
            </>
          )}
        </li>
      ))}
    </ol>
  );
}

function Pieces({ read }: { read: Kept }) {
  const { excerpts, answers } = read;
  return (
    <>
      <p className="muted">{of.pieces(excerpts.length)}</p>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: it scrolls, and the keys must reach that. */}
      <section className="review-pieces" tabIndex={0} aria-label={of.box}>
        {excerpts.map(({ answer, kind, text }, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one read never change.
          <div key={i}>
            <h4>
              {of.kind[kind]}
              {answers.length > 1 && `, ${of.ofAnswer(answer + 1)}`}
            </h4>
            <pre dir="auto" translate="no">
              {marked(text)}
            </pre>
          </div>
        ))}
      </section>
    </>
  );
}

function KeptAnswer({ read, isKnown }: { read: Kept; isKnown: boolean }) {
  const { variant, priceFrom, reproduced, inVisibleText, answers, excerpts, file } = read;
  const hasPieces = excerpts.length > 0;
  const texts = [variant ?? '', ...excerpts.map((e) => e.text), ...answers.map((a) => a.url)];
  const seen = inVisibleText === null ? of.visible.none : of.visible[inVisibleText ? 'yes' : 'no'];
  return (
    <>
      <p>{variant === null ? of.noVariant : <Named said={of.variant} text={variant} />}</p>
      <p>{of.priceFrom[priceFrom]}</p>
      {!reproduced && <p>{of.notReproduced}</p>}
      {hasPieces && <p>{seen}</p>}
      {hasPieces && inVisibleText === null && isKnown && <p>{of.leaveData}</p>}
      {!hasPieces && <p>{of.noPieces}</p>}
      {!hasPieces && isKnown && <p>{of.judgeNow}</p>}
      {answers.length > 0 && <Answers answers={answers} />}
      {answers.some((a) => isProductData(a.url)) && <p>{of.hundredths}</p>}
      {texts.some((text) => text.includes(HIDDEN)) && <p>{of.hidden}</p>}
      {hasPieces && <Pieces read={read} />}
      <details>
        <summary>{of.where}</summary>
        <p>{of.whereHow}</p>
        <p>
          <Shops text={file} />
          {answers.length > 0 && `: ${answers.map((a) => `answers[${a.place}]`).join(', ')}`}
        </p>
      </details>
    </>
  );
}

const Named = ({ said, text }: { said: string; text: string }) => (
  <>
    {said} <Shops text={text} />
  </>
);

/** Nothing for a file of format 5, which does not say it. `rule`: ours only when it is known. */
export function Read({ read, rule }: { read: ReviewRead | null; rule: ReviewSheet['rule'] }) {
  if (read === null) return null;
  let inside: ReactNode;
  if (read.state === 'kept') inside = <KeptAnswer read={read} isKnown={rule.known} />;
  else if (read.state === 'not_kept') {
    inside = (
      <>
        <p>{of.notKept}</p>
        <p>
          <Named said={of.why} text={read.why} />
        </p>
        {rule.known && <p>{of.judgeNow}</p>}
      </>
    );
  } else {
    inside = (
      <>
        <p>{of.unreadable}</p>
        {rule.known && <p>{of.leaveUnreadable}</p>}
      </>
    );
  }
  return (
    <div className="review-read">
      <h3>{of.title}</h3>
      {inside}
    </div>
  );
}
