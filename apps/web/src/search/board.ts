// The results board's view model (S§5.12 "Search results board"): what the board says, as plain
// functions of what the server sent, so the wording and the money rules are tested without a
// browser. Rows, groups, their order, the headline and every figure are the server's (S§2
// invariants 1 and 5): this module formats amounts and basis points, words codes, joins a stored
// row to the stream blocks of its listing by id, and counts coverage entries and progress blocks.
// It computes no price, total, percentage or order of its own.
import type {
  CoverageRecord,
  Money,
  SearchListItem,
  SearchRunResponse,
  StreamBlock,
  SummarySegment,
} from '@agentic-dasher/shared';
import type { TimeText } from '../listing-view.ts';
import { basisPointsToPercent, formatMoney } from '../money.ts';
import { t, type Worded, worded } from '../strings.ts';
import { blocksOf, type LiveState } from './live.ts';

const s = t.search;
type Block<K extends StreamBlock['type']> = Extract<StreamBlock, { type: K }>;

/** A row of packages/core's SearchResult as GET /api/search/:id returns it (the fields shown). */
interface StoredRow {
  readonly listingId: number;
  readonly storeId: number;
  readonly host: string;
  readonly trustTier: string | null;
  readonly condition: string;
  /** The class of condition its title or an option says; `used` also for a grade in an option. */
  readonly titleCondition?: string | null;
  readonly relation: string;
  readonly decidedBy: string | null;
  readonly section: string | null;
  readonly apart: string | null;
  readonly price: Money | null;
  readonly delivered: Money | null;
  readonly availability: string | null;
  readonly observedAt: string | null;
  readonly outlier: {
    readonly outlier: boolean;
    readonly thresholdBp: number;
    readonly median: Money;
    readonly poolStores: number;
    readonly weak: boolean;
  } | null;
  /** Every reason the row cannot headline. */
  readonly exclusions?: readonly string[];
  readonly problem: string | null;
}

interface StoredResult {
  readonly currency: string;
  readonly basis: string;
  readonly headline: {
    readonly listingId: number;
    readonly basis: string;
    readonly price: Money;
    readonly delivered: Money | null;
    readonly availability: string;
    readonly qualifiedStores: number;
    readonly condition?: string;
  } | null;
  readonly noHeadline: string | null;
  readonly groups: Readonly<Record<string, readonly StoredRow[]>>;
  readonly apart: readonly StoredRow[];
  readonly leftOut?: { readonly count: number };
}

const GROUPS = ['exact', 'substitute', 'used'] as const;
/** The statuses of a run that has ended (the board's phase, and search/follow.ts's re-read). */
export const ENDED: ReadonlySet<string> = new Set(['completed', 'cancelled', 'failed']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const rowsOf = (value: unknown): StoredRow[] =>
  Array.isArray(value)
    ? value.filter((r): r is StoredRow => isRecord(r) && typeof r.listingId === 'number')
    : [];

/** The stored result's shape, checked where the board relies on it; null when it is not one. */
function storedResult(run: SearchRunResponse | null): StoredResult | null {
  const r = run?.result?.kind === 'ranked' ? run.result.result : null;
  if (!isRecord(r) || !Array.isArray(r.apart)) return null;
  const held = r.groups;
  if (!isRecord(held)) return null;
  const groups = Object.fromEntries(GROUPS.map((g) => [g, rowsOf(held[g])]));
  return { ...(r as unknown as StoredResult), groups, apart: rowsOf(r.apart) };
}

export interface RowView {
  readonly listingId: number;
  /** The store's title for the product (page text, shown as text); null when not streamed. */
  readonly title: string | null;
  /** The listing's page, for its link and for "Watch this"; null when not streamed. */
  readonly url: string | null;
  readonly host: string;
  /** The trust tier's code; the badge words it. */
  readonly trustTier: string | null;
  readonly condition: Worded;
  readonly identity: Worded | null;
  readonly price: string | null;
  readonly tax: string | null;
  readonly delivered: string | null;
  readonly stock: Worded | null;
  readonly section: Worded | null;
  readonly deal: string | null;
  readonly share90: string | null;
  readonly freshness: string | null;
  readonly readPath: Worded | null;
  readonly apart: Worded | null;
  readonly outlier: string | null;
  readonly problem: string | null;
}

export interface ReadView {
  readonly key: string;
  readonly host: string;
  readonly state: Worded;
  readonly price: string | null;
}

export interface HeadlineView {
  readonly listingId: number;
  readonly price: string;
  readonly delivered: string | null;
  readonly host: string | null;
  readonly title: string | null;
  readonly url: string | null;
  readonly lead: string;
  readonly notes: readonly string[];
}

export interface ChipView {
  readonly attribute: string;
  readonly spread: string | null;
  /** Options are buttons only once the run has ended (refine reads the chip stored at `end`). */
  readonly canPick: boolean;
  readonly options: readonly { readonly value: string; readonly text: string }[];
}

export interface Board {
  readonly phase: 'starting' | 'queued' | 'running' | 'ended';
  readonly status: Worded | null;
  /** The progress line (an aria-live region). */
  readonly progress: string;
  readonly queries: readonly string[];
  readonly reads: readonly ReadView[];
  /** The heading of `reads`: how many there are. */
  readonly readsTitle: string;
  /** While no stored result: the listings streamed so far, in arrival order, not ranked. */
  readonly found: readonly RowView[];
  readonly headline: HeadlineView | null;
  readonly noHeadline: Worded | null;
  readonly groups: readonly { key: string; title: string; rows: readonly RowView[] }[];
  readonly apart: readonly RowView[];
  readonly coverage: readonly string[] | null;
  readonly chip: ChipView | null;
  readonly summary: string | null;
  readonly failure: Worded | null;
  readonly refines: number | null;
  readonly notes: readonly string[];
}

export interface BoardInput {
  readonly live: LiveState;
  readonly run: SearchRunResponse | null;
  readonly nowMs: number;
  readonly time: TimeText;
  /** Whether the page still takes the log in: that of an ended search is then on its way. */
  readonly following?: boolean;
}

const money = (m: Money | null | undefined) =>
  m === null || m === undefined ? null : formatMoney(m.amountMinor, m.currency);

/** How old a read is, against the clock given. */
export function freshText(observedAt: string, nowMs: number, time: TimeText): string {
  const age = nowMs - Date.parse(observedAt);
  // An unparseable time, or one more than a minute ahead of this clock, is not known.
  if (!Number.isFinite(age) || age < -60_000) return s.freshUnknown;
  if (age < 60_000) return s.freshNow;
  if (age < 3_600_000) return s.freshMinutes(Math.floor(age / 60_000));
  if (age < 86_400_000) return s.freshHours(Math.floor(age / 3_600_000));
  return s.freshOn(time(observedAt));
}

/** A refusal's code in words. */
export function errorText(code: string): Worded {
  return worded(s.error, code, s.errorUnknown);
}

/** The summary's segments joined: model text as given, values filled from the server's figures. */
export function summaryText(segments: readonly SummarySegment[]): string {
  return segments
    .map((seg) => {
      switch (seg.kind) {
        case 'text':
          return seg.text;
        case 'money':
          return money(seg.amount);
        case 'count':
          return String(seg.n);
        case 'store':
          return seg.host;
      }
      return '';
    })
    .join('');
}

/**
 * What cut a search, in words, where that is told: one thing cuts all of it. A source `stopped` is a
 * cancel's (P2-W3b), and a search that finished was not cancelled. Null for any other: a cancelled one
 * with nothing `stopped` can be from before that was recorded, and a failed one may have been cut by
 * its error.
 */
function cutText(status: string | null, record: CoverageRecord | null): string | null {
  if (record?.sources.some((x) => x.stopped)) return s.cutBy.cancel;
  return status === 'completed' ? s.cutBy.deadline : null;
}

/**
 * The coverage strip: the record's entries counted (S§2.8 totals are derived, never stored), with a
 * line when some are missing from it, then each model step that was due and gave no answer.
 * `cut`: what cut the search (`cutText`).
 */
export function coverageItems(record: CoverageRecord, cut: string | null = null): string[] {
  const stores = record.sources.filter((x) => x.kind === 'store');
  const late = record.sources.filter((x) => x.timedOut);
  // What a cancel stopped was not checked to its end: with the checked ones it makes those asked.
  const stopped = record.sources.filter((x) => x.stopped);
  const checked = stores.filter((x) => x.attempted && !x.stopped);
  const storesStopped = stopped.filter((x) => x.kind === 'store').length;
  const items = [
    s.coverageChecked(checked.length, stores.filter((x) => x.enabled).length),
    ...(storesStopped > 0 ? [s.coverageStopped(storesStopped)] : []),
    s.coverageWalled(record.sources.filter((x) => x.walled).length),
    s.coverageNoPrice(checked.filter((x) => x.verified === 0).length),
    s.coverageUnverified(stores.reduce((n, x) => n + x.foundUnverified, 0)),
    s.coverageTimedOut(late.length),
  ];
  if (record.sourcesLeftOut !== undefined) items.push(s.coverageLeftOut(record.sourcesLeftOut));
  for (const x of late) {
    if (x.kind === 'web_search') items.push(s.coverageEngineLate(x.engine));
    if (x.kind === 'marketplace') items.push(s.coverageMarketplaceLate(x.adapterId));
    if (x.kind === 'catalog') items.push(s.coverageCatalogLate);
  }
  for (const x of stopped) {
    if (x.kind === 'web_search') items.push(s.coverageEngineStopped(x.engine));
    if (x.kind === 'marketplace') items.push(s.coverageMarketplaceStopped(x.adapterId));
    if (x.kind === 'catalog') items.push(s.coverageCatalogStopped);
  }
  for (const { step, ended } of record.modelSteps ?? []) {
    const what = worded(s.modelStep, step, s.modelStepUnknown).text;
    const how = worded(s.modelStepEnded, ended, s.modelStepEndedUnknown).text;
    items.push(s.modelStepLost(what, ended === 'cut' ? (cut ?? how) : how));
  }
  return items;
}

/** An `exact` that title rules alone gave: the judge was not there for it (S§5.4). */
const isUnconfirmedExact = (relation: string, decidedBy: string | null) =>
  relation === 'exact' && decidedBy === 'rules';

/**
 * A row's match by who decided that row: a model can have judged one row of a search and not the
 * next. `rulesOnly` null: not known yet whether a model judged (the run has no stored result).
 */
function identityText(
  relation: string,
  decidedBy: string | null,
  rulesOnly: boolean | null,
): Worded {
  if (relation === 'unknown') {
    const text =
      decidedBy === 'model'
        ? s.unconfirmedByModel
        : rulesOnly === null
          ? s.unconfirmedYet
          : s.unconfirmedRulesOnly;
    return { text, code: null };
  }
  if (isUnconfirmedExact(relation, decidedBy)) return { text: s.exactByRules, code: null };
  const words = worded(s.relation, relation, s.relationUnknown);
  if (decidedBy === null) return words;
  const by = worded(s.decidedBy, decidedBy, '');
  // One code beside the words: the relation's when it has none, else who decided (P2-7a-f1).
  if (by.code === null) return { text: `${words.text} (${by.text})`, code: words.code };
  return words.code === null ? { ...words, code: by.code } : words;
}

function dealText(v: Block<'verdict'> | undefined): string | null {
  const deal = v?.deal;
  if (deal === null || deal === undefined) return null;
  if (deal.label === 'cheapest_of_n') {
    return s.dealCheapest(deal.storeCount, basisPointsToPercent(deal.underMedianBp));
  }
  return worded(s.deal, deal.label, s.dealUnknown).text;
}

function taxText(included: boolean | null): string {
  return included === null ? s.taxUnknown : included ? s.taxIncluded : s.taxBefore;
}

/**
 * Whether the stores a price was compared with hold offers a model could not tell about (S§5.5 "a
 * model's doubt"): the server counts the stores, and those with an exact offer of the row's set are
 * counted here; the ones over that count have only such an offer. Null: none, as far as can be told.
 */
function doubtOf(r: StoredRow, rows: readonly StoredRow[]): string | null {
  const o = r.outlier;
  if (o === null) return null;
  const page = (x: StoredRow) => (x.condition === 'unknown' ? 'new' : x.condition);
  const title = (x: StoredRow) =>
    page(x) === 'new' || page(x) === 'used' ? (x.titleCondition ?? page(x)) : page(x);
  // The pool of a buyable row: the buyable offers, or the out-of-stock ones where there is no other.
  const pool = rows.filter(
    (x) =>
      x.storeId !== r.storeId &&
      x.relation === 'exact' &&
      x.trustTier !== 'blocked' &&
      x.price !== null &&
      x.price.currency === r.price?.currency &&
      (r.availability === 'out' || (x.availability === 'out') === o.weak),
  );
  // Sets are made by the page's condition or by the title's, and the row does not say by which: the
  // larger count, so that a doubt is never told where there may be none.
  const exact = Math.max(
    ...[page, title].map(
      (set) => new Set(pool.filter((x) => set(x) === set(r)).map((x) => x.storeId)).size,
    ),
  );
  if (o.poolStores <= exact) return null;
  if (o.poolStores === 1) return s.outlierDoubt.one;
  return exact === 0 ? s.outlierDoubt.all : s.outlierDoubt.some;
}

/** What an outlier's price was compared with; null for a row that is none. */
function outlierText(r: StoredRow, rows: readonly StoredRow[]): string | null {
  const o = r.outlier;
  if (o?.outlier !== true) return null;
  const share = basisPointsToPercent(o.thresholdBp);
  const note = s.outlierNote(share, o.poolStores, money(o.median) ?? '');
  const doubt = doubtOf(r, rows);
  return doubt === null ? note : `${note} ${doubt}`;
}

/** Why there is no headline, with the offers that miss it for their price alone. */
function noHeadlineText(reason: string, rows: readonly StoredRow[]): Worded {
  const words = worded(s.noHeadline, reason, s.noHeadlineUnknown);
  const n = rows.filter(({ exclusions: e }) => e?.length === 1 && e[0] === 'outlier').length;
  if (reason !== 'none_qualifies' || n === 0) return words;
  return { ...words, text: `${words.text} ${s.noHeadlineOutliers(n)}` };
}

interface Joined {
  /** Every row of the stored result. */
  readonly rows: readonly StoredRow[];
  readonly candidates: ReadonlyMap<number, Block<'candidate'>>;
  readonly verdicts: ReadonlyMap<number, Block<'verdict'>>;
  readonly rulesOnly: boolean | null;
  readonly currency: string;
  readonly nowMs: number;
  readonly time: TimeText;
}

/** What the stream said of a listing, whichever way the row comes. */
function streamed(listingId: number, j: Joined) {
  const c = j.candidates.get(listingId);
  const v = j.verdicts.get(listingId);
  const o = c?.observation ?? null;
  return {
    title: c?.title ?? null,
    url: c?.url ?? null,
    tax: o === null ? null : taxText(o.taxIncluded),
    readPath: o === null ? null : worded(s.readPath, o.readPath, s.readPathUnknown),
    deal: dealText(v),
    share90:
      v?.shareAtOrBelow90dBp === null || v === undefined
        ? null
        : s.share90(basisPointsToPercent(v.shareAtOrBelow90dBp)),
  };
}

function apartText(r: StoredRow, currency: string): Worded | null {
  if (r.apart === null) return null;
  if (r.apart === 'other_currency') {
    return { text: s.apartOtherCurrency(r.price?.currency ?? t.unknown, currency), code: null };
  }
  return worded(s.apart, r.apart, s.apartUnknown);
}

/** Where a page says only "used", the word that the title or an option gives (S§5.5). */
const shownCondition = (r: StoredRow): string =>
  r.condition === 'used' ? (r.titleCondition ?? r.condition) : r.condition;

function storedRow(r: StoredRow, j: Joined): RowView {
  return {
    listingId: r.listingId,
    host: r.host,
    trustTier: r.trustTier,
    condition: worded(t.conditionLabel, shownCondition(r), t.conditionUnknownCode),
    identity: identityText(r.relation, r.decidedBy, j.rulesOnly),
    price: money(r.price),
    delivered: money(r.delivered),
    stock:
      r.availability === null
        ? null
        : worded(t.availabilityLabel, r.availability, t.availabilityUnknownCode),
    section: sectionText(r.section),
    freshness: r.observedAt === null ? null : freshText(r.observedAt, j.nowMs, j.time),
    apart: apartText(r, j.currency),
    outlier: outlierText(r, j.rows),
    problem: typeof r.problem === 'string' ? s.problem(r.problem) : null,
    ...streamed(r.listingId, j),
  };
}

/**
 * A stored row's section line: none in the ranked section (it is the list itself, as a live row
 * has none), words for out of stock and unpriced, the unknown sentence with its code otherwise.
 */
function sectionText(section: string | null): Worded | null {
  if (section === null || section === 'ranked') return null;
  return worded(s.section, section, s.sectionUnknown);
}

function candidateRow(c: Block<'candidate'>, j: Joined): RowView {
  const v = j.verdicts.get(c.listingId);
  const o = c.observation;
  return {
    listingId: c.listingId,
    host: c.host,
    trustTier: c.trustTier,
    condition: worded(t.conditionLabel, c.condition, t.conditionUnknownCode),
    identity: v === undefined ? null : identityText(v.relation, v.decidedBy, j.rulesOnly),
    price: money(o?.itemPrice),
    delivered: money(o?.landed),
    stock: null,
    section: null,
    freshness: o === null ? null : freshText(o.observedAt, j.nowMs, j.time),
    apart: null,
    outlier: null,
    problem: null,
    ...streamed(c.listingId, j),
  };
}

function chipOf(live: LiveState, run: SearchRunResponse | null, ended: boolean): ChipView | null {
  const stored = run?.result?.kind === 'ranked' ? run.result.clarify : null;
  const chip = blocksOf(live, 'clarify').at(-1) ?? (stored?.ask === true ? stored : null);
  if (chip === null) return null;
  return {
    attribute: chip.attribute,
    spread: chip.spreadBp === null ? null : s.chipSpread(basisPointsToPercent(chip.spreadBp)),
    canPick: ended,
    options: chip.options.map((o) => ({
      value: o.value,
      text: s.chipOption(o.offers, o.stores, money(o.median) ?? ''),
    })),
  };
}

/**
 * The reads there are, and those of them still going. Not how many read a page (P2-F7-f3): one can end
 * `failed` or `walled` with its page read, its price there not taken, and `no_price` with only the
 * shop's own product data asked for.
 */
function countReads(reads: readonly Block<'store_read'>[]) {
  return { tried: reads.length, reading: reads.filter((r) => r.state === 'reading').length };
}

function progressOf(
  phase: Board['phase'],
  ended: string | null,
  { tried, reading }: ReturnType<typeof countReads>,
  broken: boolean,
) {
  if (phase === 'starting') return s.progressStarting;
  if (phase === 'queued') return s.progressQueued;
  if (phase === 'ended') return worded(s.progressEnded, ended ?? '', s.failedUnknown).text;
  // What it counted when it stopped following is no count of now.
  return broken ? s.progressUnfollowed : s.progressRunning(reading, tried - reading);
}

/**
 * Of a page the log leaves at `reading` when nothing reads any more, or none that this page can tell
 * of (P2-W4e). At the end of a failed search it is told as not finished, as when the server died. Any
 * other search says of every read how it ended, before its `end`: where that is missing, the `end`
 * was written without the events before it (the server's `finishRun`), and the read may have ended.
 * Without an `end` the log is on its way, or not followed.
 */
function leftReading(live: LiveState, following: boolean): string {
  if (live.end !== null) return live.end.status === 'failed' ? s.readUnfinished : s.readUnrecorded;
  return following ? s.readLoading : s.readUnfollowed;
}

export function buildBoard({ live, run, nowMs, time, following = false }: BoardInput): Board {
  const result = storedResult(run);
  const statusCode = live.end?.status ?? run?.status ?? null;
  const phase: Board['phase'] =
    statusCode !== null && ENDED.has(statusCode)
      ? 'ended'
      : statusCode === 'queued'
        ? 'queued'
        : statusCode === null && live.blocks.length === 0
          ? 'starting'
          : 'running';
  const all = GROUPS.flatMap((g) => result?.groups[g] ?? []);
  const j: Joined = {
    rows: [...all, ...(result?.apart ?? [])],
    candidates: new Map(blocksOf(live, 'candidate').map((c) => [c.listingId, c])),
    verdicts: new Map(blocksOf(live, 'verdict').map((v) => [v.listingId, v])),
    rulesOnly: run?.result?.kind === 'ranked' ? run.result.rulesOnly : null,
    currency: result?.currency ?? t.unknown,
    nowMs,
    time,
  };
  const reads = countReads(blocksOf(live, 'store_read'));
  const groups = GROUPS.map((key) => ({
    key,
    title: worded(s.groupTitle, key, key).text,
    rows: (result?.groups[key] ?? []).map((r) => storedRow(r, j)),
  })).filter((g) => g.rows.length > 0);
  const h = result?.headline ?? null;
  const hRow = h === null ? undefined : all.find((r) => r.listingId === h.listingId);
  const hStreamed = h === null ? null : streamed(h.listingId, j);
  const coverage =
    live.end?.coverage ?? run?.coverage ?? blocksOf(live, 'coverage').at(-1)?.coverage ?? null;
  const cut = cutText(statusCode, coverage);
  const summary = blocksOf(live, 'summary').at(-1);
  const notes: string[] = [];
  if (live.broken !== null) notes.push(s.unreadable);
  if (result?.leftOut !== undefined) notes.push(s.leftOut(result.leftOut.count));
  if (run?.result?.kind === 'not_started') notes.push(s.notStarted);
  const plan = blocksOf(live, 'plan').at(-1);
  if (plan?.onlyPasted !== undefined) {
    notes.push(worded(s.onlyPasted, String(plan.onlyPasted), s.onlyPastedUnknown).text);
  }
  return {
    phase,
    status: statusCode === null ? null : worded(s.status, statusCode, t.statusUnknown),
    progress: progressOf(phase, statusCode, reads, live.broken !== null),
    queries: plan?.queries ?? [],
    readsTitle: s.readsTitle(reads.tried),
    reads: live.blocks.flatMap(({ blockId, block: b }) => {
      if (b.type !== 'store_read') return [];
      const state =
        b.state === 'reading' && (live.broken !== null || phase === 'ended')
          ? { text: leftReading(live, following), code: null }
          : b.state === 'cut' && cut !== null
            ? { text: cut, code: null }
            : b.failure === undefined
              ? worded(s.readState, b.state, t.statusUnknown)
              : worded(s.readFailed, b.failure, s.readState.failed ?? t.statusUnknown);
      const vendor = b.wallVendor === null ? '' : ` (${b.wallVendor})`;
      return [
        {
          key: String(blockId),
          host: b.host,
          state: { ...state, text: state.text + vendor },
          price: money(b.price),
        },
      ];
    }),
    found: result === null ? blocksOf(live, 'candidate').map((c) => candidateRow(c, j)) : [],
    headline:
      h === null
        ? null
        : {
            listingId: h.listingId,
            price: money(h.price) ?? '',
            delivered: money(h.delivered),
            host: hRow?.host ?? null,
            title: hStreamed?.title ?? null,
            url: hStreamed?.url ?? null,
            lead: s.headlineLead(h.qualifiedStores),
            notes: [
              ...(h.condition === 'unknown' ? [s.headlineConditionUnknown] : []),
              ...(h.availability === 'unknown' ? [s.headlineStockUnknown] : []),
              ...(h.basis === 'delivered' ? [s.headlineDeliveredBasis] : []),
              ...(hRow !== undefined && isUnconfirmedExact(hRow.relation, hRow.decidedBy)
                ? [s.headlineExactByRules]
                : []),
            ],
          },
    noHeadline:
      result === null || h !== null || result.noHeadline === null
        ? null
        : noHeadlineText(result.noHeadline, j.rows),
    groups,
    apart: (result?.apart ?? []).map((r) => storedRow(r, j)),
    coverage: coverage === null ? null : coverageItems(coverage, cut),
    chip: chipOf(live, run, phase === 'ended'),
    summary: summary === undefined ? null : summaryText(summary.segments),
    failure:
      run?.result?.kind === 'failed' ? worded(s.failed, run.result.code, s.failedUnknown) : null,
    refines: run?.refines ?? null,
    notes,
  };
}

export interface RecentView {
  readonly id: number;
  readonly input: string | null;
  readonly status: Worded;
  readonly when: string;
  readonly headline: string | null;
}

export function recentItem(item: SearchListItem, time: TimeText): RecentView {
  const h = item.headline;
  return {
    id: item.id,
    input: item.input,
    status: worded(s.status, item.status, t.statusUnknown),
    when: item.createdAt === null ? t.unknown : time(item.createdAt),
    headline: h === null ? null : s.recentHeadline(money(h.price) ?? '', h.host),
  };
}
