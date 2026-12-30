import { useEffect, useRef } from 'react';
import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { ListingHistory } from '@agentic-dasher/shared';
import { chartGutter } from '../listing-view.ts';
import { formatMoney } from '../money.ts';
import { t } from '../strings.ts';
import { formatTime } from '../ui.tsx';

/** The font of the axes, by which the room for the price labels is measured. */
const AXIS_FONT = '12px system-ui, sans-serif';

export default function PriceChart({
  points,
  currency,
}: {
  points: ListingHistory['points'];
  currency: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = container.current;
    if (!el) return;
    // The table retains every observation. uPlot takes one value per x coordinate.
    const at = new Map<number, number | null>();
    for (const point of points) at.set(Date.parse(point.observedAt) / 1000, point.effective);
    const css = getComputedStyle(el);
    const colour = css.getPropertyValue('--accent').trim();
    const ink = css.getPropertyValue('--muted').trim();
    const grid = { stroke: css.getPropertyValue('--border').trim(), width: 1 };
    const pen = document.createElement('canvas').getContext('2d');
    if (pen !== null) pen.font = AXIS_FONT;
    // Without a canvas to measure on, a wide letter's room for each.
    const widthOf = (label: string) => pen?.measureText(label).width ?? label.length * 8;
    const width = () => Math.max(1, Math.floor(el.clientWidth));
    const plot = new uPlot(
      {
        width: width(),
        height: 190,
        cursor: { drag: { x: false, y: false } },
        axes: [
          { stroke: ink, grid, font: AXIS_FONT },
          {
            stroke: ink,
            grid,
            font: AXIS_FONT,
            size: (_u, labels) => chartGutter(labels, widthOf),
            values: (_u, values) =>
              values.map((v) => (Number.isSafeInteger(v) ? formatMoney(v, currency) : '')),
          },
        ],
        series: [
          {},
          {
            label: `${t.price} (${currency})`,
            stroke: colour,
            width: 2,
            points: { show: true, size: 5 },
            // No point is pointed at: as uPlot says it of the time, not that the price is unknown.
            value: (_u, v, _series, at) =>
              at == null ? '--' : v == null ? t.unknown : formatMoney(v, currency),
          },
        ],
      },
      [[...at.keys()], [...at.values()]],
      el,
    );
    const observer = new ResizeObserver(() => {
      const w = width();
      if (w !== plot.width) plot.setSize({ width: w, height: 190 });
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      plot.destroy();
    };
  }, [points, currency]);
  return (
    <div className="price-chart">
      <div ref={container} aria-hidden="true" />
      <details>
        <summary>{t.historyValues}</summary>
        <table>
          <thead>
            <tr>
              <th scope="col">{t.observedAt}</th>
              <th scope="col">
                {t.price} ({currency})
              </th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.observationId}>
                <td>{formatTime(p.observedAt)}</td>
                <td>{p.effective === null ? t.unknown : formatMoney(p.effective, currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}
