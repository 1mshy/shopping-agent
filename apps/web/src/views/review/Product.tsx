// The product a pair asks for: what every answer is judged against.
import type { ReviewPair } from '@agentic-dasher/shared';
import type { ReactNode } from 'react';
import { w } from '../../review/words.ts';
import { t } from '../../strings.ts';
import { Theirs } from './parts.tsx';

export function Product({ pair }: { pair: ReviewPair }) {
  const { query, market, identity } = pair;
  const facts: [string, string | null][] = [
    [w.query, query],
    [w.brand, identity.brand],
    [w.model, identity.model],
    [w.mpn, identity.mpn],
    [w.gtin, identity.gtin],
  ];
  const fact = (name: ReactNode, value: ReactNode, key: string) => (
    <div key={key} className="fact">
      <dt>{name}</dt>
      <dd>{value}</dd>
    </div>
  );
  return (
    <section className="card review-product" aria-labelledby="review-product">
      <h2 id="review-product">{w.asked}</h2>
      <dl className="facts">
        {facts.map(([name, value]) => value !== null && fact(name, <Theirs text={value} />, name))}
        {identity.mustHave.map(({ name, value, anyValue }) =>
          fact(
            <Theirs text={name} />,
            <>
              <Theirs text={value} />
              {anyValue && ` (${w.anyValue})`}
            </>,
            `must ${name}`,
          ),
        )}
        {fact(w.condition, t.conditionLabel[identity.condition] ?? identity.condition, 'condition')}
        {fact(w.pack, identity.packQuantity, 'pack')}
        {fact(w.market, <Theirs text={`${market.country}, ${market.currency}`} />, 'market')}
      </dl>
    </section>
  );
}
