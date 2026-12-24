// Small pieces of the review queue's page: a shop's text, an answer in words, how far a file is.
import type { ReviewProgress } from '@agentic-dasher/shared';
import { drawable, showsSomething } from '../../chat/visible.ts';
import { marked } from '../../review/marked.ts';
import type { Question, Value } from '../../review/steps.ts';
import { w } from '../../review/words.ts';
import { ExternalLink, isHttpUrl } from '../../ui.tsx';

/** Text a person wrote, or the file but no shop: always plain, its direction kept to itself. */
export const Theirs = ({ text }: { text: string }) => <bdi>{drawable(text)}</bdi>;

/**
 * Text a shop wrote, plain too, in a look that no word of the app has (`shops` in review.css): beside
 * our words, or in place of them, nothing else tells it apart. `isEvidence`: a sign that cannot be
 * seen is shown to be there.
 */
export const Shops = ({ text, isEvidence = false }: { text: string; isEvidence?: boolean }) => (
  <bdi className="shops" translate="no">
    {isEvidence ? marked(text) : drawable(text)}
  </bdi>
);

export const Title = ({ text }: { text: string }) =>
  showsSomething(text) ? <Shops text={text} /> : <span className="muted">{w.untitled}</span>;

/** The way to a shop's page, which only the person opens; an address of no page is plain text. */
export function PageLink({ url }: { url: string }) {
  if (!isHttpUrl(url)) {
    return (
      <span className="muted">
        {w.noPage} <Shops text={url} />
      </span>
    );
  }
  return <ExternalLink href={url}>{w.openPage}</ExternalLink>;
}

/** An answer as a person reads it. */
export function AnswerText({ question, value }: { question: Question; value: Value }) {
  if (value === null) return <>{w.blank}</>;
  if (typeof value === 'object') {
    if (!value.found) return <>{w.offerNone}</>;
    return (
      <>
        {value.currency} {value.decimal}, <Shops text={value.url} />
      </>
    );
  }
  if (question === 'relation' && Object.hasOwn(w.relation, value)) {
    return <>{w.relation[value as keyof typeof w.relation].name}</>;
  }
  if (question === 'price' || question === 'headline') {
    if (value === 'left') return <>{w.leftBlank}</>;
    if (Object.hasOwn(w.verdict, value)) {
      return <>{w.verdict[value as keyof typeof w.verdict]}</>;
    }
  }
  return <Theirs text={value} />;
}

/** Of prices and first offers only those shown are counted: never how many are to come. */
export function Progress({ progress }: { progress: ReviewProgress }) {
  const { relations, bestOffers, prices, headlines } = progress;
  const parts = [
    w.progress.relations(relations.answered, relations.total),
    w.progress.bestOffers(bestOffers.answered, bestOffers.total),
    w.progress.prices(prices.answered, prices.shown, prices.left),
    w.progress.headlines(headlines.answered, headlines.shown, headlines.left),
  ];
  return (
    <ul className="plain review-progress" aria-label={w.progressLabel}>
      {parts.map((part) => (
        <li key={part}>{part}</li>
      ))}
    </ul>
  );
}
