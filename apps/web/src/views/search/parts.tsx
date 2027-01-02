// The results board's pieces (S§5.12): a result row, the headline, the chip, the coverage strip.
// They lay out what search/board.ts says; every store and model text is rendered as text.
import { useRef, useState } from 'react';
import type { ChipView, HeadlineView, RowView } from '../../search/board.ts';
import { t } from '../../strings.ts';
import { Button, ExternalLink, Message, WordedText } from '../../ui.tsx';
import { TrustBadge } from '../WatchDetail.tsx';

const s = t.search;

/** What a row's "Watch this" was answered. */
export interface WatchSaid {
  readonly kind: 'ok' | 'error';
  readonly text: string;
}

export function RowCard({
  row,
  onWatch,
  busy,
  said,
}: {
  row: RowView;
  /** Settles once the press is answered. */
  onWatch: (listingId: RowView['listingId'], url: string) => Promise<void>;
  busy: boolean;
  /** The answer to this row's own last press; null before one, and while one waits. */
  said: WatchSaid | null;
}) {
  const answer = useRef<HTMLDivElement>(null);
  // While a second press waits, the first answer's room is kept: no row below moves under a finger.
  const [room, setRoom] = useState(0);
  async function press(link: string) {
    setRoom(answer.current?.getBoundingClientRect().height ?? 0);
    await onWatch(row.listingId, link);
    setRoom(0);
  }
  const url = row.url;
  const name = row.title === null ? row.host : `${row.title}, ${row.host}`;
  return (
    <article className="card result">
      <h4>
        {row.title === null || url === null ? (
          (row.title ?? row.host)
        ) : (
          <ExternalLink href={url}>{row.title}</ExternalLink>
        )}
      </h4>
      <div className="chips">
        {row.trustTier !== null && <TrustBadge tier={row.trustTier} />}
        <span className="badge">
          <WordedText value={row.condition} />
        </span>
        {row.section !== null && (
          <span className="badge warn">
            <WordedText value={row.section} />
          </span>
        )}
      </div>
      <p>
        <span className="price">{row.price ?? <span className="muted">{s.noPrice}</span>}</span>
        {row.tax !== null && row.price !== null && <span className="muted"> {row.tax}</span>}
      </p>
      <dl className="facts">
        {row.title !== null && (
          <>
            <dt>{t.storeHost}</dt>
            <dd>{row.host}</dd>
          </>
        )}
        {row.delivered !== null && (
          <>
            <dt>{s.delivered}</dt>
            <dd>{row.delivered}</dd>
          </>
        )}
        {row.stock !== null && (
          <>
            <dt>{s.stock}</dt>
            <dd>
              <WordedText value={row.stock} />
            </dd>
          </>
        )}
        {row.identity !== null && (
          <>
            <dt>{s.match}</dt>
            <dd>
              <WordedText value={row.identity} />
            </dd>
          </>
        )}
        {(row.deal !== null || row.share90 !== null) && (
          <>
            <dt>{t.verdict}</dt>
            <dd>{[row.deal, row.share90].filter((x) => x !== null).join('; ')}</dd>
          </>
        )}
        {row.readPath !== null && (
          <>
            <dt>{s.readFrom}</dt>
            <dd>
              <WordedText value={row.readPath} />
            </dd>
          </>
        )}
        {row.freshness !== null && (
          <>
            <dt>{t.lastRead}</dt>
            <dd>{row.freshness}</dd>
          </>
        )}
      </dl>
      {row.apart !== null && (
        <p className="msg warn">
          <WordedText value={row.apart} />
          {row.outlier !== null && ` ${row.outlier}`}
          {row.problem !== null && ` ${row.problem}`}
        </p>
      )}
      {url !== null && (
        <>
          <div className="actions">
            <Button closed={busy} about={name} onClick={() => press(url)}>
              {s.watch}
            </Button>
          </div>
          <div ref={answer} className="answer" style={{ minHeight: room }}>
            <Message kind="error" text={said?.kind === 'error' ? said.text : null} />
            <Message kind="ok" text={said?.kind === 'ok' ? said.text : null} />
          </div>
        </>
      )}
    </article>
  );
}

export function HeadlineCard({ headline }: { headline: HeadlineView }) {
  const name = headline.title ?? headline.host;
  return (
    <div className="card headline">
      <p className="muted">{headline.lead}</p>
      <p>
        <span className="price">{headline.price}</span>
        {headline.delivered !== null && (
          <span className="muted">
            {' '}
            ({s.delivered} {headline.delivered})
          </span>
        )}
      </p>
      {name !== null && (
        <p>
          {headline.url === null ? name : <ExternalLink href={headline.url}>{name}</ExternalLink>}
          {headline.title !== null && headline.host !== null && (
            <span className="muted"> {s.headlineAt(headline.host)}</span>
          )}
        </p>
      )}
      {headline.notes.length > 0 && <p className="muted">{headline.notes.join(' · ')}</p>}
    </div>
  );
}

export function Chip({
  chip,
  busy,
  onPick,
}: {
  chip: ChipView;
  busy: boolean;
  onPick: (value: string) => void;
}) {
  return (
    <fieldset className="card chip">
      <legend>{s.chipQuestion(chip.attribute)}</legend>
      {chip.spread !== null && <p className="muted">{chip.spread}</p>}
      <ul className="plain">
        {chip.options.map((o) => (
          <li key={o.value}>
            {chip.canPick ? (
              <Button closed={busy} onClick={() => onPick(o.value)}>
                {o.value}
              </Button>
            ) : (
              <strong>{o.value}</strong>
            )}{' '}
            <span className="muted">{o.text}</span>
          </li>
        ))}
      </ul>
      <p className="muted">{s.chipDefault}</p>
    </fieldset>
  );
}

export function CoverageStrip({ items }: { items: readonly string[] }) {
  return (
    <section aria-label={s.coverageTitle}>
      <h2>{s.coverageTitle}</h2>
      <ul className="chips plain coverage">
        {items.map((item) => (
          <li key={item} className="badge">
            {item}
          </li>
        ))}
      </ul>
    </section>
  );
}
