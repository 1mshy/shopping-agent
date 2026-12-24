// P2-S11 scratch rig: one Shopify shop whose answers are a function of simulated time, read by the
// real sweep, readers, fetcher and pacing. Never committed.
import { type Database, schema } from '@agentic-dasher/db';
import {
  CookieJars,
  classifyResponse,
  createFetcher,
  type HttpNetwork,
  memoryPacingStore,
  memoryPlaybookStore,
} from '@agentic-dasher/fetch';
import { eq } from 'drizzle-orm';
import { checkListing, type SweepDeps } from '../../src/sweep/index.ts';
import type { SweepLogRecord } from '../../src/sweep/log.ts';
import {
  CA,
  Clock,
  checkRow,
  follow,
  insertListing,
  insertStore,
  insertWatch,
  listingRow,
  observationsOf,
  T0,
} from './harness.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export type Js =
  | 'own'
  | 'renamed'
  | '404'
  | '429'
  | 'neterr'
  | 'html'
  | 'empty'
  | 'other'
  | 'otherRedirect';
export type Page = 'own' | 'ownNoPrice' | '404' | 'collection' | 'home' | 'otherProduct';
export const FALSE_JS: readonly Js[] = ['html', 'empty', 'other', 'otherRedirect'];
export interface Phase {
  /** Milliseconds after T0. */
  readonly from: number;
  readonly js: Js;
  readonly page: Page;
  /** Hundredths. */
  readonly price: number;
  readonly stock: boolean;
}
export const phaseAt = (script: readonly Phase[], ms: number): Phase =>
  script.findLast((p) => p.from <= ms - T0) as Phase;

const TEXT = 'Some words about nothing in particular. '.repeat(20);
const productJson = (
  handle: string,
  title: string,
  variant: number,
  price: number,
  stock: boolean,
) =>
  JSON.stringify({
    id: variant - 1,
    title,
    handle,
    options: ['Title'],
    variants: [
      { id: variant, title: 'Default Title', option1: 'Default Title', price, available: stock },
    ],
  });
const page = (title: string, price: number | null, stock: boolean) =>
  `<!DOCTYPE html><html><head><title>${title}</title><meta property="og:type" content="product"><meta property="og:title" content="${title}">${
    price === null
      ? ''
      : `<meta property="og:price:amount" content="${(price / 100).toFixed(2)}"><meta property="og:price:currency" content="CAD"><meta property="og:availability" content="${stock ? 'instock' : 'oos'}">`
  }</head><body><p>${TEXT}</p></body></html>`;

interface Reply {
  readonly status?: number;
  readonly json?: string;
  readonly text?: string;
  readonly to?: string;
  readonly fail?: true;
}

export interface Gate {
  /** [t since T0, hash of everything before this read, gone after it] for each read of a gone listing. */
  readonly t: number;
  readonly prefix: string;
  readonly goneAfter: boolean;
  readonly served: readonly string[];
}
export interface Run {
  readonly requests: number[];
  readonly checks: number;
  readonly confirmed: number[];
  readonly gates: Gate[];
  readonly events: string[];
  readonly lookups: number;
  readonly falsePrices: number;
  readonly ownPrices: number;
}

let hash = 0n;
const mix = (text: string) => {
  for (let i = 0; i < text.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(text.charCodeAt(i))) * 1099511628211n);
  }
  return hash.toString(36);
};

export interface SimOptions {
  readonly days: number;
  readonly onCheck?: (c: {
    readonly t: number;
    readonly outcome: string;
    readonly served: readonly string[];
    readonly watchId: number;
    readonly listingId: number;
    readonly log: SweepLogRecord | undefined;
  }) => Promise<void> | void;
}

export async function simulate(
  db: Database,
  name: string,
  script: readonly Phase[],
  o: SimOptions,
): Promise<Run> {
  const clock = new Clock();
  const host = `${name}.example.com`;
  const shop = `https://${host}`;
  const storeId = insertStore(db, { host, platform: 'shopify' });
  const listingId = insertListing(db, clock, {
    storeId,
    url: `${shop}/products/a`,
    currency: 'CAD',
  });
  const watchId = insertWatch(db, clock, { restock: true });
  follow(db, watchId, listingId, 'user', clock.iso());
  const logs: SweepLogRecord[] = [];
  const served: string[] = [];
  const requests = Array.from({ length: o.days }, () => 0);

  const answer = (path: string): Reply => {
    const p = phaseAt(script, clock.ms);
    if (path === '/cart.js') return { json: '{"currency":"CAD"}' };
    if (path === '/products/a.js' || path === '/products/a.json') {
      served.push(`js:${p.js}`);
      switch (p.js) {
        case 'own':
          return { json: productJson('a', 'Widget', 11, p.price, p.stock) };
        case 'renamed':
          return { to: `${shop}/products/a-new.js` };
        case '404':
          return { status: 404 };
        case '429':
          return { status: 429 };
        case 'neterr':
          return { fail: true };
        case 'html':
          return {
            text: `<!DOCTYPE html><html><head><title>Oops</title></head><body><p>${TEXT}</p></body></html>`,
          };
        case 'empty':
          return { json: '{}' };
        case 'other':
          return { json: productJson('other', 'Gadget', 901, 9_900, true) };
        case 'otherRedirect':
          return { to: `${shop}/products/other.js` };
      }
    }
    if (path === '/products/a-new.js')
      return { json: productJson('a-new', 'Widget', 11, p.price, p.stock) };
    if (path === '/products/other.js')
      return { json: productJson('other', 'Gadget', 901, 9_900, true) };
    if (path === '/products/a') {
      served.push(`page:${p.page}`);
      switch (p.page) {
        case 'own':
          return { text: page('Widget', p.price, p.stock) };
        case 'ownNoPrice':
          return { text: page('Widget', null, true) };
        case '404':
          return { status: 404 };
        case 'collection':
          return { to: `${shop}/collections/all` };
        case 'home':
          return { to: `${shop}/` };
        case 'otherProduct':
          return { to: `${shop}/products/other` };
      }
    }
    if (path === '/products/other') return { text: page('Gadget', 9_900, true) };
    return {
      text: `<!DOCTYPE html><html><head><title>Shop</title></head><body><p>${TEXT}</p></body></html>`,
    };
  };
  const network: HttpNetwork = {
    open: () => ({
      lookup: async () => ['93.184.215.14'],
      exchange: async (_a, _p, raw) => {
        const url = new URL(raw);
        const day = Math.floor((clock.ms - T0) / DAY);
        if (day < o.days) requests[day] = (requests[day] ?? 0) + 1;
        const r = answer(url.pathname);
        if (r.fail) throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
        const json = r.json !== undefined;
        const headers: [string, string][] = [
          ['content-type', json ? 'application/json' : 'text/html'],
          ...(json ? [['set-cookie', 'cart_currency=CAD; path=/'] as [string, string]] : []),
          ...(r.to ? [['location', r.to] as [string, string]] : []),
        ];
        const body = r.json ?? r.text ?? `<html><body><h1>Error</h1><p>${TEXT}</p></body></html>`;
        return {
          status: r.to ? 302 : (r.status ?? 200),
          headers,
          location: r.to,
          contentLength: null,
          body: (async function* () {
            yield new TextEncoder().encode(body);
          })(),
        };
      },
    }),
  };
  const deps: SweepDeps = {
    db,
    now: clock.now,
    market: () => CA,
    logger: (r) => logs.push(r),
    fetcher: createFetcher({
      network,
      jars: new CookieJars(),
      classify: classifyResponse,
      pacing: memoryPacingStore(),
      playbook: memoryPlaybookStore(),
      robotsMode: () => 'ignore',
      now: clock.now,
      random: () => 0.5,
      sleep: async (ms) => clock.advance(ms),
    }),
  };

  hash = 14695981039346656037n;
  const gates: Gate[] = [];
  const confirmed: number[] = [];
  let checks = 0;
  let lookups = 0;
  const end = T0 + o.days * DAY;
  for (;;) {
    const next = Date.parse(checkRow(db, listingId)?.nextCheckAt ?? '');
    if (!Number.isFinite(next) || next >= end) break;
    clock.ms = Math.max(next, clock.ms + 1);
    const t = clock.ms - T0;
    const wasGone = listingRow(db, listingId)?.goneAt != null;
    const prefix = hash.toString(36);
    served.length = 0;
    logs.length = 0;
    const r = (await checkListing(deps, listingId)).outcome;
    checks++;
    const goneNow = listingRow(db, listingId)?.goneAt != null;
    const text =
      r.kind === 'failed'
        ? `failed ${r.cause} ${r.reason}`
        : r.kind === 'deferred'
          ? 'deferred'
          : r.kind;
    if (r.kind === 'aborted' || r.kind === 'skipped')
      throw new Error(`${name}: ${JSON.stringify(r)}`);
    if (wasGone) gates.push({ t, prefix, goneAfter: goneNow, served: [...served] });
    else if (goneNow) confirmed.push(t);
    mix(`${t}|${text}|${goneNow}`);
    const w = db.orm.select().from(schema.watch).where(eq(schema.watch.id, watchId)).get();
    if (w?.lookupState === 'queued') {
      lookups++;
      db.orm
        .update(schema.watch)
        .set({ lookupState: 'done', lookupDueAt: null })
        .where(eq(schema.watch.id, watchId))
        .run();
    }
    await o.onCheck?.({
      t,
      outcome: text,
      served: [...served],
      watchId,
      listingId,
      log: logs.find((l) => l.event === 'failed_read'),
    });
  }
  const observations = observationsOf(db, listingId);
  const prices = new Map(observations.map((x) => [x.id, x]));
  const events = db.orm
    .select()
    .from(schema.notificationEvent)
    .where(eq(schema.notificationEvent.watchId, watchId))
    .orderBy(schema.notificationEvent.id)
    .all()
    .map((e) => {
      const x = e.observationId === null ? undefined : prices.get(e.observationId);
      return `${e.kind}@${Date.parse(e.createdAt) - T0}=${x?.effective ?? '?'}`;
    });
  return {
    requests,
    checks,
    confirmed,
    gates,
    events,
    lookups,
    falsePrices: observations.filter((x) => x.sticker === 9_900).length,
    ownPrices: observations.filter((x) => x.sticker !== null && x.sticker !== 9_900).length,
  };
}
