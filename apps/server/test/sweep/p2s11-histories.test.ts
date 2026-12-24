// P2-S11 scratch: the bar's generated histories, one JSON line each. Never committed.
// P2S11=<label> P2S11_FROM=1 P2S11_TO=800
import { appendFileSync, writeFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { TempDb } from './harness.ts';
import { DAY, FALSE_JS, HOUR, type Js, type Page, type Phase, simulate } from './p2s11-rig.ts';

const FROM = Number(process.env.P2S11_FROM ?? 1);
const TO = Number(process.env.P2S11_TO ?? 10);
const OUT = `/private/tmp/claude-501/s/337148548228/scratchpad/reports/p2-s11-files/hist-${process.env.P2S11 ?? 'main'}-${FROM}.jsonl`;
const DAYS = 42;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generate(seed: number): Phase[] {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const clean = seed % 5 < 2;
  const trueJs: Js[] = ['own', 'own', 'own', '404', '404', '404', 'renamed', '429', 'neterr'];
  const allJs: Js[] = [...trueJs, ...FALSE_JS, ...FALSE_JS];
  const pages: Page[] = [
    '404',
    '404',
    '404',
    '404',
    'own',
    'own',
    'ownNoPrice',
    'collection',
    'home',
    'otherProduct',
  ];
  const price = () => Math.round(21_000 * pick([1, 1, 0.9, 0.8, 0.6, 1.1]));
  const span = (lo: number, hi: number) => Math.round(lo + r() * (hi - lo));
  const phases: Phase[] = [{ from: 0, js: 'own', page: 'own', price: 21_000, stock: true }];
  let at = span(DAY, 3 * DAY);
  phases.push({ from: at, js: '404', page: '404', price: 21_000, stock: true });
  at += span(2 * DAY, 9 * DAY);
  while (at < DAYS * DAY) {
    phases.push({
      from: at,
      js: pick(clean ? trueJs : allJs),
      page: pick(pages),
      price: price(),
      stock: r() < 0.75,
    });
    at += span(3 * HOUR, 8 * DAY);
  }
  if (!clean && !phases.some((p) => FALSE_JS.includes(p.js))) {
    const i = 2 + Math.floor(r() * (phases.length - 2));
    phases[i] = { ...(phases[i] as Phase), js: pick(FALSE_JS) };
  }
  return phases;
}

it('histories', async () => {
  writeFileSync(OUT, '');
  let tmp = new TempDb();
  for (let seed = FROM; seed <= TO; seed++) {
    if ((seed - FROM) % 50 === 49) {
      tmp.dispose();
      tmp = new TempDb();
    }
    if ((seed - FROM) % 50 === 0 || (seed - FROM) % 50 === 49) {
      tmp.db.exec('PRAGMA synchronous=OFF');
    }
    const script = generate(seed);
    const run = await simulate(tmp.db, `s${seed}`, script, { days: DAYS });
    appendFileSync(OUT, `${JSON.stringify({ seed, clean: seed % 5 < 2, script, ...run })}\n`);
  }
  tmp.dispose();
  expect(true).toBe(true);
}, 3_600_000);
