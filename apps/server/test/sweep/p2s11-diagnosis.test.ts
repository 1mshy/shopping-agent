// P2-S11 scratch: what a false `.js` answer does to a person over 28 days. Never committed.
import { appendFileSync, writeFileSync } from 'node:fs';
import type { WatchDetail } from '@agentic-dasher/shared';
import { expect, it } from 'vitest';
import { createWatchRoutes, createWatchService } from '../../src/watches/index.ts';
import { CA, T0, TempDb } from './harness.ts';
import { DAY, HOUR, type Js, type Phase, simulate } from './p2s11-rig.ts';

const OUT = `/private/tmp/claude-501/s/337148548228/scratchpad/reports/p2-s11-files/diagnosis-${process.env.P2S11 ?? 'main'}.txt`;
writeFileSync(OUT, '');
const say = (t: string) => appendFileSync(OUT, `${t}\n`);

const own = { js: 'own', page: 'own', price: 21_000, stock: true } as const;
const cases: [string, Js, boolean][] = [
  ['z-both-404', '404', true],
  ['a-html', 'html', true],
  ['b-empty', 'empty', true],
  ['c-other', 'other', true],
  ['d-real', 'own', true],
  // The false answer from the first 404 on, not only once the listing is gone.
  ['a2-html-from-start', 'html', false],
  ['b2-empty-from-start', 'empty', false],
  ['c2-other-from-start', 'other', false],
];

for (const [name, js, goneFirst] of cases) {
  it(name, async () => {
    const tmp = new TempDb();
    const script: Phase[] = [
      { from: 0, ...own },
      { from: 2 * DAY, ...own, page: '404', js: goneFirst ? '404' : js },
      ...(goneFirst ? [{ from: 5 * DAY, ...own, page: '404', js } as Phase] : []),
    ];
    const shown = new Map<number, string>();
    let now = T0;
    const app = createWatchRoutes({
      db: tmp.db,
      watches: createWatchService({ db: tmp.db, now: () => now, market: () => CA }),
      refresh: () => ({ runId: 1, joined: false }),
    });
    const details = new Map<string, number>();
    const run = await simulate(tmp.db, name, script, {
      days: 28,
      onCheck: async (c) => {
        now = T0 + c.t;
        const res = await app.request(`/watches/${c.watchId}`);
        const l = ((await res.json()) as WatchDetail).listings[0];
        const day = Math.floor(c.t / DAY);
        shown.set(
          day,
          `last read ${c.outcome} [${c.served.join(' ')}]; shows ${l?.price?.effective?.amountMinor ?? 'no price'} ${l?.freshness}, stock ${l?.availability}, ${l?.gone ? `GONE since day ${((Date.parse(l.gone.at) - T0) / DAY).toFixed(1)}` : 'not gone'}, run ${l?.goneRun?.reads ?? '-'}, errors ${l?.consecutiveErrors}`,
        );
        const d = `${c.log?.reason ?? c.outcome} | ${JSON.stringify(c.log?.gone ?? null)}`;
        details.set(d, (details.get(d) ?? 0) + 1);
      },
    });
    say(
      `== ${name}: own to day 2, then page 404 and .js ${goneFirst ? `404, .js ${js} from day 5` : js}`,
    );
    say(
      `confirmed gone at days ${run.confirmed.map((t) => (t / DAY).toFixed(2)).join(', ') || 'never'}; came back at days ${
        run.gates
          .filter((g) => !g.goneAfter)
          .map((g) => (g.t / DAY).toFixed(2))
          .join(', ') || 'never'
      }`,
    );
    say(
      `events: ${run.events.map((e) => e.replace(/@(\d+)/, (_m, t) => `@day ${(Number(t) / DAY).toFixed(2)}`)).join(', ') || 'none'}; lookups queued ${run.lookups}; observations of the other product ${run.falsePrices}`,
    );
    say(`requests per day: ${run.requests.join(' ')}`);
    for (let d = 0; d < 28; d++) say(`  day ${d}: ${shown.get(d) ?? '(no check)'}`);
    for (const [d, n] of details) say(`  x${n} ${d}`);
    expect(run.checks).toBeGreaterThan(0);
    tmp.dispose();
  }, 120_000);
}
void HOUR;
