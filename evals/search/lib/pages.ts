// What the stores answered in one search, kept so that a person can check a price hours later:
// `pages/<query id>.<trial>.json.gz` in the run's folder (gitignored). Nothing in the product knows
// of it. The runtime takes its network from the runner, and `recordAnswers` wraps that network: each
// chunk goes on as it came and a reference to it stays here.
//
// Which answers a price came from is not guessed from addresses. After the search has ended, the
// product's own readers run again over the kept answers (`keepPages`). A read that gives the stored
// observation's currency, amounts, method and candidates names the answers it was given; one that
// does not is marked, and its answers are kept all the same, since a run may not be repeatable.
//
// A body is a shop's text. It is stored as text and never rendered, followed or given to a model.
// Not kept: the Shopify Catalog's answers and a store catalog's (S§5.3), request headers, response
// headers but the content type, and every cookie but `cart_currency`, which is what states the
// currency of a Shopify price (S§5.2).
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { buildObservationRecord, moneyToDecimal } from '@agentic-dasher/core';
import {
  CookieJars,
  classifyResponse,
  fetchPage,
  type HttpNetwork,
  type TransportResponse,
} from '@agentic-dasher/fetch';
import { Id, Timestamp } from '@agentic-dasher/shared';
import {
  type ListingRead,
  type Market,
  PLATFORM_READERS,
  type ReaderContext,
  readListing,
  type SteeringMemory,
} from '@agentic-dasher/sources';
import { z } from 'zod';
import { GoldId } from '../../gold/lib/formats.ts';
import { excerptsOf, sightings } from './excerpt.ts';
import { publicUrl } from './private.ts';
import type { SearchRecord, ShownRow } from './record.ts';
import type { PriceRead, ReadOf } from './review.ts';
import { holdsKey, KeyLeak } from './secret.ts';

export const PAGES_VERSION = 1;
/** Body bytes one search keeps at most; what comes after is marked `over_cap`. */
export const MAX_KEPT_BYTES = 128 * 1024 * 1024;

const Answer = z.strictObject({
  /** The address asked, and the one that answered after redirects. */
  url: z.string(),
  finalUrl: z.string(),
  status: z.int(),
  contentType: z.string().nullable(),
  /** When the answer had arrived. */
  at: Timestamp,
  /** The value of the `cart_currency` cookie it set. */
  cartCurrency: z.string().nullable(),
  bytes: z.int().nonnegative(),
  text: z.string().nullable(),
  /** Why there is no text. `not_whole`: the body was not read to its end, so no price came of it. */
  omitted: z.enum(['not_text', 'not_whole', 'over_cap']).nullable(),
});

const Read = z.strictObject({
  listingId: Id,
  observationId: Id,
  url: z.string(),
  /** Whether the readers gave the stored observation again; `from` is empty when they did not. */
  reproduced: z.boolean(),
  /** The answers the reader was given, as places in `answers`, in the order it asked. */
  from: z.array(z.int().nonnegative()),
  /** How the store names the variant priced; null when it has one only or does not say. */
  variant: z.string().nullable(),
  /** What the store calls what was priced, by the name of each id; null when not reproduced. */
  identifiers: z
    .strictObject({
      brand: z.string().nullable(),
      gtin: z.string().nullable(),
      mpn: z.string().nullable(),
      sku: z.string().nullable(),
      /** The platform's own id of the variant. */
      externalId: z.string().nullable(),
    })
    .nullable(),
  /** Of the stored price; null when the store stated none. */
  currency: z.string().nullable(),
  /** Each figure the reader saw, as text. */
  figures: z.array(z.string()),
  /**
   * Where the price stands in the text of an answer: with another figure at this place the readers
   * priced otherwise. Null when no place could be shown to be it.
   */
  place: z
    .strictObject({
      answer: z.int().nonnegative(),
      from: z.int().nonnegative(),
      to: z.int().nonnegative(),
    })
    .nullable(),
});

export const KeptPages = z.strictObject({
  formatVersion: z.literal(PAGES_VERSION),
  kind: z.literal('search_pages'),
  runId: GoldId,
  /** The search's key in searches.jsonl. */
  key: z.string().min(1),
  answers: z.array(Answer),
  reads: z.array(Read),
});
export type KeptPages = z.infer<typeof KeptPages>;

interface Hop {
  readonly url: string;
  readonly response: Omit<TransportResponse, 'body' | 'discard'>;
  chunks: Uint8Array[];
  bytes: number;
  whole: boolean;
}
/** One request of the search: its redirects and the answer, all in memory. */
export interface Asked {
  readonly hops: Hop[];
  /** Epoch milliseconds of the last thing that arrived. */
  at: number;
  overCap: boolean;
}

export interface Recorder {
  readonly network: HttpNetwork;
  readonly asked: readonly Asked[];
}

/** The network as it is, with what the stores answer kept in `asked`. */
export function recordAnswers(
  network: HttpNetwork,
  now: () => number,
  maxBytes = MAX_KEPT_BYTES,
): Recorder {
  const asked: Asked[] = [];
  let kept = 0;
  const tapped = (
    body: AsyncIterable<Uint8Array>,
    request: Asked,
    hop: Hop,
  ): AsyncIterable<Uint8Array> => ({
    // Every call is handed to the body's own iterator, so it is read and released as without this.
    [Symbol.asyncIterator]() {
      const inner = body[Symbol.asyncIterator]();
      return {
        async next() {
          const step = await inner.next();
          request.at = now();
          if (step.done) {
            hop.whole = true;
          } else {
            const { byteLength } = step.value;
            hop.bytes += byteLength;
            if (request.overCap || kept + byteLength > maxBytes) {
              kept -= hop.chunks.reduce((n, chunk) => n + chunk.byteLength, 0);
              request.overCap = true;
              hop.chunks = [];
            } else {
              kept += byteLength;
              hop.chunks.push(step.value);
            }
          }
          return step;
        },
        return: async (value?: unknown) =>
          (await inner.return?.(value)) ?? { done: true as const, value: undefined },
      };
    },
  });
  return {
    asked,
    network: {
      open(context) {
        const net = network.open(context);
        if (context.globalCatalogSearch !== undefined || context.catalogSearch !== undefined) {
          return net;
        }
        const request: Asked = { hops: [], at: now(), overCap: false };
        return {
          lookup: (host) => net.lookup(host),
          async exchange(address, port, url) {
            const response = await net.exchange(address, port, url);
            const { body, discard: _, ...head } = response;
            const hop: Hop = { url, response: head, chunks: [], bytes: 0, whole: body === null };
            if (request.hops.length === 0) asked.push(request);
            request.hops.push(hop);
            request.at = now();
            return body === null ? response : { ...response, body: tapped(body, request, hop) };
          },
        };
      },
    },
  };
}

const failed = (code: string) => Object.assign(new Error(code), { code });

async function* bodyOf(request: Asked, hop: Hop): AsyncGenerator<Uint8Array> {
  yield* hop.chunks;
  if (!hop.whole || request.overCap) throw failed('ERR_NOT_KEPT');
}

/** A network that gives the kept answers again and reaches nothing. */
function replayed(find: (url: string) => Asked | undefined, used: Asked[] = []): HttpNetwork {
  return {
    open() {
      let request: Asked | undefined;
      let next = 0;
      return {
        // Any public address: the guard passes it, and no connection is made to it.
        lookup: async () => ['8.8.8.8'],
        async exchange(_address, _port, url) {
          if (next === 0) {
            request = find(url);
            if (request !== undefined && !used.includes(request)) used.push(request);
          }
          const hop = request?.hops[next];
          next += 1;
          if (request === undefined || hop?.url !== url) throw failed('ERR_NOT_KEPT');
          return { ...hop.response, body: bodyOf(request, hop) };
        },
      };
    },
  };
}

/** One kept request through the product's own `fetchPage`: redirects, decoding, wall rules. */
const page = (
  request: { readonly url: string; readonly rung: 'api' | 'http' },
  network: HttpNetwork,
  at: number,
) =>
  fetchPage(
    { ...request, deadline: at + 60_000, signal: new AbortController().signal },
    { network, jars: new CookieJars(), classify: classifyResponse, now: () => at },
  );

/** A stored observation, as far as a read of the same answers must give it again. */
export interface Observed {
  readonly listingId: number;
  readonly observationId: number;
  readonly url: string;
  readonly observedAt: string;
  readonly currency: string;
  readonly sticker: number | null;
  readonly effective: number | null;
  readonly readPath: string;
  readonly rawCandidates: unknown;
}

/** A store whose currency switch did not take on another page of it in this search. */
const HELD: SteeringMemory = {
  held: (_key, at) => ({ at, detail: 'replayed' }),
  remember() {},
  backedOff: () => null,
  backOff() {},
};

function gives(read: ListingRead, row: Observed): boolean {
  const record = buildObservationRecord({ ...read, observedAt: row.observedAt });
  if (!record.ok) return false;
  const facts = (of: Omit<Observed, 'listingId' | 'observationId' | 'url'>) =>
    JSON.parse(
      JSON.stringify([of.currency, of.sticker, of.effective, of.readPath, of.rawCandidates]),
    );
  return isDeepStrictEqual(facts(record.value), facts(row));
}

/** An answer's text with another figure put into it. */
interface Changed {
  readonly answer: number;
  readonly text: string;
}
interface Again {
  readonly read: ListingRead;
  readonly used: readonly number[];
  /** The same read over the same answers but for one text; null when that gives none. */
  readonly change: (changed: Changed) => Promise<ListingRead | null>;
}

/** Runs the readers again for one observation over what had arrived when it was stored. */
async function readAgain(
  row: Observed,
  market: Market,
  asked: readonly Asked[],
): Promise<Again | null> {
  const at = Date.parse(row.observedAt);
  // One answer is read many times over: it is decoded once.
  const decoded = new Map<string, Awaited<ReturnType<typeof page>>>();
  const run = async (steering: SteeringMemory | undefined, changed: Changed | null) => {
    const used: number[] = [];
    const context: ReaderContext = {
      now: () => at,
      get: async ({ url, rung }) => {
        const i = asked.findLastIndex((r) => r.hops[0]?.url === url && Math.floor(r.at) <= at);
        const request = asked[i];
        if (request !== undefined && !used.includes(i)) used.push(i);
        const name = `${rung} ${url}`;
        const was =
          decoded.get(name) ??
          (await page(
            { url, rung },
            replayed(() => request),
            at,
          ));
        decoded.set(name, was);
        if (changed?.answer !== i || was.response === null) return was;
        return { ...was, response: { ...was.response, text: changed.text } };
      },
      ...(steering === undefined ? {} : { steering }),
    };
    try {
      const request = { url: row.url, market, store: null, variant: null };
      const result = await readListing(request, PLATFORM_READERS, context);
      return result.kind === 'read' ? { read: result.read, used } : null;
    } catch {
      // A reader that throws here gave no observation there either.
      return null;
    }
  };
  // A search starts with an empty database, so all it knows of a store is the market prefix in the
  // link itself: no store hint changes a read. Only that the store's currency switch was held is not
  // recorded, so both are tried; only a match counts.
  for (const steering of [undefined, HELD]) {
    const again = await run(steering, null);
    if (again !== null && gives(again.read, row)) {
      const change = async (changed: Changed) => (await run(steering, changed))?.read ?? null;
      return { ...again, change };
    }
  }
  return null;
}

/** Places tried for one price: each is a whole read. */
const MAX_TRIED = 8;

/**
 * Where a price was read from. The likeliest places of its figure are tried in turn: the readers
 * read again with a digit put before it, and the first place where they then price another amount,
 * or another variant, is it. Where they read nothing at all, it is no proof: a page that states its
 * price twice is refused when the two differ, whichever of them was changed.
 */
async function placeOf(
  row: Observed,
  { read, used, change }: Again,
  answers: KeptPages['answers'],
): Promise<KeptPages['reads'][number]['place']> {
  if (row.effective === null) return null;
  const { currency } = read;
  if (currency === 'unknown') return null;
  const decimal = moneyToDecimal({ amountMinor: row.effective, currency });
  if (!decimal.ok) return null;
  const priced = ({ sticker, identifiers, variant, variants }: ListingRead) => [
    ...[sticker, identifiers, variant, variants?.chosen ?? null],
  ];
  const places = used
    .flatMap((answer) => {
      const text = answers[answer]?.text ?? null;
      if (text === null) return [];
      return sightings(text, decimal.value, read.identifiers).map((s) => ({ ...s, answer, text }));
    })
    .sort((a, b) => a.rank - b.rank)
    .slice(0, MAX_TRIED);
  for (const { answer, text, from, to } of places) {
    const other = await change({ answer, text: `${text.slice(0, from)}1${text.slice(from)}` });
    if (other === null || other.method !== read.method) continue;
    if (!isDeepStrictEqual(priced(other), priced(read))) return { answer, from, to };
  }
  return null;
}

const TEXT = /^(?:text\/|application\/(?:[\w.-]+\+)?(?:json|xml|javascript|ecmascript)\b)/i;

async function answerOf(request: Asked): Promise<KeptPages['answers'][number]> {
  const last = request.hops.at(-1) as Hop;
  const header = (name: string) => last.response.headers.find(([n]) => n === name)?.[1] ?? null;
  const cookie = last.response.headers
    .filter(([name]) => name === 'set-cookie')
    .map(([, value]) => /^\s*cart_currency\s*=\s*"?([A-Za-z]{3})"?\s*(?:;|$)/.exec(value)?.[1])
    .find((code) => code !== undefined);
  const type = header('content-type');
  const omitted = request.overCap
    ? 'over_cap'
    : !last.whole
      ? 'not_whole'
      : type !== null && !TEXT.test(type.trim())
        ? 'not_text'
        : null;
  const url = request.hops[0]?.url ?? last.url;
  let text: string | null = null;
  if (omitted === null) {
    const network = replayed(() => request);
    text = (await page({ url, rung: 'http' }, network, request.at)).response?.text ?? null;
  }
  return {
    url,
    finalUrl: last.url,
    status: last.response.status,
    contentType: type,
    at: new Date(Math.floor(request.at)).toISOString(),
    cartCurrency: cookie ?? null,
    bytes: last.bytes,
    text,
    omitted: text === null ? (omitted ?? 'not_whole') : null,
  };
}

/** What a search keeps: every answer, and which of them each priced observation was read from. */
export async function keepPages(
  search: { readonly runId: string; readonly key: string; readonly market: Market },
  rows: readonly Observed[],
  asked: readonly Asked[],
): Promise<KeptPages> {
  const answers: KeptPages['answers'] = [];
  for (const request of asked) answers.push(await answerOf(request));
  const reads: KeptPages['reads'] = [];
  for (const row of rows) {
    const again = await readAgain(row, search.market, asked);
    const { listingId, observationId, url } = row;
    const options = Object.entries(again?.read.variant ?? {}).map(([k, v]) => `${k}: ${v}`);
    reads.push({
      listingId,
      observationId,
      url,
      reproduced: again !== null,
      from: again === null ? [] : [...again.used],
      variant: again?.read.variants?.chosen?.label ?? (options.join(', ') || null),
      identifiers: again === null ? null : { ...again.read.identifiers },
      currency: row.currency === 'unknown' ? null : row.currency,
      figures: again?.read.candidates.map((c) => c.value) ?? [],
      place: again === null ? null : await placeOf(row, again, answers),
    });
  }
  const { runId, key } = search;
  return KeptPages.parse({
    formatVersion: PAGES_VERSION,
    kind: 'search_pages',
    ...{ runId, key, answers, reads },
  });
}

/** The file of a search's answers, from the run's folder. */
export const pagesFile = (key: string): string => join('pages', `${key.replace('#', '.')}.json.gz`);

/** Written whole or not at all, readable by its owner alone, and never with the model key in it. */
export function writePages(dir: string, pages: KeptPages, key: string | null): void {
  const text = JSON.stringify(pages);
  if (holdsKey(text, key)) throw new KeyLeak('a file of pages');
  mkdirSync(join(dir, 'pages'), { recursive: true });
  const file = join(dir, pagesFile(pages.key));
  writeFileSync(`${file}.part`, gzipSync(text), { mode: 0o600 });
  renameSync(`${file}.part`, file);
}

/** Throws when `writePages` could not write a file here, or it did not come back as written. */
export function tryPages(dir: string): void {
  const file = join(dir, 'pages', '.trial');
  const text = 'tried before a run';
  mkdirSync(join(dir, 'pages'), { recursive: true });
  try {
    writeFileSync(`${file}.part`, gzipSync(text), { mode: 0o600 });
    renameSync(`${file}.part`, file);
    if (gunzipSync(readFileSync(file)).toString('utf8') !== text) throw failed('ERR_NOT_KEPT');
  } finally {
    for (const left of [file, `${file}.part`]) rmSync(left, { force: true });
  }
}

/** The kept answers of a search; null when there are none, or they cannot be read. */
export function readPages(dir: string, runId: string, key: string): KeptPages | null {
  const file = join(dir, pagesFile(key));
  if (!existsSync(file)) return null;
  try {
    const pages = KeptPages.parse(JSON.parse(gunzipSync(readFileSync(file)).toString('utf8')));
    return pages.runId === runId && pages.key === key ? pages : null;
  } catch {
    return null;
  }
}

/** How many of some shown prices have what they were read from. */
export interface KeptPrices {
  readonly of: number;
  readonly kept: number;
  /** Of those kept: the readers, run again, gave the price; and the place of its figure is known. */
  readonly reproduced: number;
  readonly placed: number;
}
/** What a run kept of the stores' answers, for its report. */
export interface Evidence {
  readonly searches: { readonly of: number; readonly kept: number };
  readonly sampledPrices: KeptPrices;
  readonly headlines: KeptPrices;
  /** Answers whose text was left out because their search held too much. */
  readonly overCap: number;
}
export function evidenceOf(
  dir: string,
  searches: readonly SearchRecord[],
  shown: Readonly<Record<'sampledPrices' | 'headlines', readonly Shown[]>>,
): Evidence {
  let [kept, overCap] = [0, 0];
  const counts = (list: readonly Shown[]) => ({
    of: list.length,
    kept: 0,
    reproduced: 0,
    placed: 0,
  });
  const prices = {
    sampledPrices: counts(shown.sampledPrices),
    headlines: counts(shown.headlines),
  };
  for (const { runId, key } of searches) {
    const pages = readPages(dir, runId, key);
    if (pages === null) continue;
    kept += 1;
    overCap += pages.answers.filter((a) => a.omitted === 'over_cap').length;
    for (const name of ['sampledPrices', 'headlines'] as const) {
      for (const { record, row } of shown[name]) {
        if (record.key !== key) continue;
        const read = pages.reads.find((r) => r.observationId === row.observationId);
        if (read === undefined) continue;
        prices[name].kept += 1;
        if (read.reproduced) prices[name].reproduced += 1;
        if (read.place !== null) prices[name].placed += 1;
      }
    }
  }
  return { searches: { of: searches.length, kept }, ...prices, overCap };
}
interface Shown {
  readonly record: Pick<SearchRecord, 'key'>;
  readonly row: Pick<ShownRow, 'observationId'>;
}

/**
 * What a run's folder kept of a shown price: excerpts of the answers it was read from, and where
 * they lie whole. When the readers did not give the price again, what its shop had answered by then
 * stands in: the listing's own address first, then the shop's endpoints, and its other pages only
 * when the listing's own is not there.
 */
export function priceReads(dir: string): ReadOf {
  // A review asks search by search, and one search's answers are megabytes: only the last is held.
  let last: { readonly key: string; readonly pages: KeptPages | null } | null = null;
  return ({ runId, key }, row, decimal): PriceRead => {
    if (last?.key !== key) last = { key, pages: readPages(dir, runId, key) };
    const { pages } = last;
    if (pages === null) return { kept: false, why: 'the run has no answers of this search' };
    const read = pages.reads.find((r) => r.observationId === row.observationId);
    if (read === undefined) return { kept: false, why: 'no answers were kept for this price' };
    const host = (url: string) => URL.parse(url)?.host.replace(/^www\./, '');
    // A platform's endpoint is the listing's own address with an ending.
    const path = (url: string) => URL.parse(url)?.pathname.replace(/\/$|\.js(?:on)?$/, '');
    const by = row.observedAt === null ? Number.POSITIVE_INFINITY : Date.parse(row.observedAt);
    const all = pages.answers.map((answer, place) => ({ place, answer }));
    const shops = all.filter(
      ({ answer }) => host(answer.url) === host(read.url) && Date.parse(answer.at) <= by,
    );
    const own = shops.filter(({ answer }) => path(answer.url) === path(read.url));
    // The page of another product at the same price would be taken for evidence.
    const others = shops.filter(
      (one) =>
        !own.includes(one) && (own.length === 0 || !/html/i.test(one.answer.contentType ?? '')),
    );
    const answers = read.reproduced ? read.from.flatMap((i) => all[i] ?? []) : [...own, ...others];
    const { reproduced, variant, currency, place } = read;
    // Of a price that was not read again, the listing's address may still say which variant it is.
    const asked = URL.parse(read.url)?.searchParams.get('variant') ?? null;
    const ids = read.identifiers ?? { gtin: null, mpn: null, sku: null, externalId: asked };
    const found = excerptsOf(
      answers.map(({ answer }) => answer),
      {
        ...{ decimal, currency, ids },
        place:
          place === null
            ? null
            : { ...place, answer: answers.findIndex((one) => one.place === place.answer) },
      },
    );
    return {
      kept: true,
      file: pagesFile(key),
      reproduced,
      variant,
      priceFrom: found.priceFrom,
      answers: answers.map(({ place, answer }) => ({
        place,
        url: publicUrl(answer.finalUrl, read.url),
        status: answer.status,
        contentType: answer.contentType,
        at: answer.at,
        cartCurrency: answer.cartCurrency,
      })),
      excerpts: [...found.excerpts],
      inVisibleText: found.inVisibleText,
    };
  };
}
