// The code graders of the search eval: pure functions over recorded searches. Each figure carries
// its n and has no value when n is 0; each assertion lists what broke it and holds nothing when n
// is 0. What each one means, and on which rows, is in evals/gold/sets/search-v1/README.md.
import { ADAPTER_GRACE_MS } from '@agentic-dasher/agent';
import { requestRuleViolations } from '@agentic-dasher/llm';
import { CoverageRecord, HIT_DROP_REASONS } from '@agentic-dasher/shared';
import { trancoDomain } from '../../../apps/server/src/directory/trust.ts';
import { pageKey } from './page.ts';
import {
  type Entries,
  headlineOf,
  pageOf,
  type SearchRecord,
  type ShownRow,
  shownRows,
  type Unrecordable,
  urlOf,
} from './record.ts';
import type { SearchQuery } from './set.ts';
import { median, percentile, tally } from './stats.ts';

/** The fast path's limits (S§5.6); test/options.test.ts holds them equal to the server's own. */
export const LIMITS = {
  searchMs: 40_000,
  callMs: 20_000,
  modelCalls: 6,
  spendNanos: 30_000_000,
  priceAgeMs: 600_000,
} as const;
/** How long the harness waits for a call past its deadline before it gives the call up. */
const GRACE_MS = ADAPTER_GRACE_MS;

/** In place of a time: the percentile's rank falls on a search that did not complete. */
export const DID_NOT_COMPLETE = 'did not complete';

/** A share estimated from a sample. It is never a figure's `value`: a gate is read on the limit. */
export interface Estimate {
  readonly share: number;
  /** The exact lower limit (`lowerLimit`): right units among the run's `units`. */
  readonly limit: number;
  readonly units: number;
}
export interface Figure {
  readonly name: string;
  readonly unit: string;
  readonly n: number;
  /** What n counts. */
  readonly of: string;
  /** Null when it is not measured (n is 0), or when all there is is an `estimate`. */
  readonly value: number | typeof DID_NOT_COMPLETE | null;
  readonly estimate?: Estimate;
  /** Labelled units by who decided the row: descriptive. One decided by two is under both. */
  readonly tiers?: readonly {
    readonly tier: string;
    readonly right: number;
    readonly wrong: number;
  }[];
  /** The S§6 gate, where the figure is one. */
  readonly target?: string;
  readonly note?: string;
  /** Why it is not measured, when that is not simply that there was nothing to count. */
  readonly why?: string;
}
export interface Assertion {
  readonly name: string;
  readonly n: number;
  readonly of: string;
  readonly violations: readonly string[];
  readonly note?: string;
}
export interface Grades {
  readonly counts: Readonly<Record<string, number | Readonly<Record<string, number>>>>;
  readonly figures: readonly Figure[];
  readonly assertions: readonly Assertion[];
}

/** What of a run's setup changes which figures mean anything. */
export interface GradeSetup {
  readonly trials: number;
  readonly keepQueryCache: boolean;
  readonly cancelAfterMs: number | null;
}

/** The figure withheld: no value, no n, and the reason. */
export const withheld = (f: Figure, why: string): Figure => ({ ...f, n: 0, value: null, why });

type Extra = Pick<Figure, 'target' | 'note'>;
const figure = (
  name: string,
  unit: string,
  of: string,
  values: readonly number[],
  stat: (values: readonly number[]) => Figure['value'],
  extra: Extra = {},
): Figure => ({
  name,
  unit,
  n: values.length,
  of,
  value: values.length === 0 ? null : stat(values),
  ...extra,
});
const max = (values: readonly number[]) => values.reduce((a, b) => Math.max(a, b));
const share = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const at = (p: number) => (values: readonly number[]) => percentile(values, p);
/** A market's part of the set: what is known of a pair none of whose searches was recorded. */
export type KnownQuery = Pick<SearchQuery, 'id' | 'home' | 'market'>;
const ms = (iso: string) => Date.parse(iso);

export const completed = (r: SearchRecord) => r.status === 'completed';
/** Nothing but the runner's own `--cancel-after-ms` cancels a search here. */
const cancelled = (r: SearchRecord) => r.status === 'cancelled' || r.cancelRequestedAt !== null;

/** Records by (product, market), each group in trial order. */
export function byQuery(records: readonly SearchRecord[]): Map<string, SearchRecord[]> {
  const out = new Map<string, SearchRecord[]>();
  for (const r of [...records].sort((a, b) => a.trial - b.trial)) {
    out.set(r.queryId, [...(out.get(r.queryId) ?? []), r]);
  }
  return out;
}

// Speed -----------------------------------------------------------------------------------------

const usedModel = (r: SearchRecord) => (r.run?.steps.length ?? 0) > 0 || r.wire.length > 0;

/**
 * A search that did not complete delivered no result, however fast it failed, so it ranks after
 * every completed one: a percentile that falls on it has no time.
 */
export function speed(
  records: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
): Figure[] {
  const ended = records.filter((r) => !cancelled(r));
  const done = ended.filter(completed);
  const lost = ended.length - done.length + broken.length;
  const wall = (rs: readonly SearchRecord[]) => rs.map((r) => r.wallMs);
  const all = [...wall(done), ...Array.from({ length: lost }, () => Number.POSITIVE_INFINITY)];
  const ranked = (p: number) => (values: readonly number[]) => {
    const value = percentile(values, p);
    return value === Number.POSITIVE_INFINITY ? DID_NOT_COMPLETE : value;
  };
  const of = 'searches that ended on their own';
  const note = `nearest rank; ${lost} not completed, ranked after every completed one; ${records.length - ended.length} cancelled on purpose are not in n`;
  const only = 'completed searches';
  const parts: [string, SearchRecord[]][] = [
    ['completed only, with a model step', done.filter(usedModel)],
    ['completed only, no model step', done.filter((r) => !usedModel(r))],
  ];
  return [
    figure('wall_p50', 'ms', of, all, ranked(50), { target: '<= 30000', note }),
    figure('wall_p95', 'ms', of, all, ranked(95), { target: '<= 60000', note }),
    ...[['completed only', done] as const, ...parts].flatMap(([name, rs]) => [
      figure(`wall_p50[${name}]`, 'ms', only, wall(rs), at(50)),
      figure(`wall_p95[${name}]`, 'ms', only, wall(rs), at(95)),
    ]),
    figure('wall_max[completed only]', 'ms', only, wall(done), max),
  ];
}

// Spend -----------------------------------------------------------------------------------------

/**
 * A search's model cost in nano-dollars; `unknown` (a request left with no run to account for it, a
 * run not ended or missing steps, a cost with no price); or `no_run` when no model was called.
 */
export function costOf(r: SearchRecord): number | 'unknown' | 'no_run' {
  if (r.run === null) return r.wire.length === 0 ? 'no_run' : 'unknown';
  const { cost, status } = r.run.record;
  if (cost.source === 'none' || cost.currency !== 'USD') return 'unknown';
  if (status === 'running' || r.run.stepsNotRecorded > 0) return 'unknown';
  return cost.amountNanos ?? 'unknown';
}

export function spend(
  records: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
): Figure[] {
  const costs = records.map(costOf);
  const known = costs.filter((c) => typeof c === 'number').map((c) => c / 1e9);
  const apart = `${costs.filter((c) => c === 'unknown').length} of unknown cost, ${broken.length} that could not be recorded and ${costs.filter((c) => c === 'no_run').length} with no model run are not in n`;
  const of = 'searches of known cost';
  const tokens = (key: 'gen_ai.usage.input_tokens' | 'gen_ai.usage.output_tokens') =>
    records.flatMap((r) => r.run?.record[key] ?? []);
  const input = tokens('gen_ai.usage.input_tokens');
  const output = tokens('gen_ai.usage.output_tokens');
  const reported = 'searches that reported it';
  return [
    figure('spend_median', 'USD', of, known, median, { target: '<= 0.01', note: apart }),
    figure('spend_max', 'USD', of, known, max, { target: '<= 0.03', note: apart }),
    figure('input_tokens_median', 'tokens', reported, input, median),
    figure('input_tokens_max', 'tokens', reported, input, max),
    figure('output_tokens_median', 'tokens', reported, output, median),
    figure('output_tokens_max', 'tokens', reported, output, max),
  ];
}

// Verified stores -------------------------------------------------------------------------------

/**
 * The shop a host is: its registrable domain by the public suffix list, so `www`, `shop` and `m` of
 * one shop are one store; on a platform's shared domain (myshopify.com) the host itself.
 */
export const storeKey = (host: string): string =>
  trancoDomain(host) ?? host.toLowerCase().replace(/^www\./, '');

/** A row with a verified price of the product itself, in the market's currency. */
const verifiedRow = (r: SearchRecord) => (row: ShownRow) =>
  row.group === 'exact' && row.price?.currency === r.market.currency;

/** The distinct stores of a search with such a row: shown as exact, in the exact group. */
export function verifiedStores(r: SearchRecord): Set<string> {
  return new Set(
    shownRows(r)
      .filter(verifiedRow(r))
      .map((row) => storeKey(row.host)),
  );
}

export function stores(
  records: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
  queries: readonly KnownQuery[] = [],
): Figure[] {
  // A failed search, or one that could not be recorded, showed no store, so it counts 0; a cancelled
  // one was stopped, so it is left out.
  const kept = byQuery(records.filter((r) => !cancelled(r)));
  const pairs = [...new Set([...kept.keys(), ...broken.map((b) => b.queryId)])].map((id) => {
    const trials = kept.get(id) ?? [];
    const about = trials[0] ?? queries.find((q) => q.id === id);
    if (about === undefined) throw new Error(`no query ${id} in the set`);
    const lost = broken.filter((b) => b.queryId === id).map(() => 0);
    return { trials, lost, home: about.home, country: about.market.country };
  });
  type Pair = (typeof pairs)[number];
  const count = (of: (r: SearchRecord) => number) => (pair: Pair) =>
    median([...pair.trials.map(of), ...pair.lost]) ?? 0;
  const verified = count((r) => verifiedStores(r).size);
  const buyable = count(
    (r) =>
      new Set(
        shownRows(r)
          .filter((row) => verifiedRow(r)(row) && row.section === 'ranked')
          .map((row) => storeKey(row.host)),
      ).size,
  );
  const of = '(product, market) pairs';
  const note =
    "a pair's value is the median of its trials; identity is the engine's claim; out-of-stock rows count; hosts are folded to their registrable domain, so www, shop and m of one shop are one store, and each shop on a shared domain such as myshopify.com is its own; so one brand under brand.ca, brand.com and brand.myshopify.com counts as three, and shops on a shared host the public suffix list does not know (bigcartel, mybigcommerce, ecwid, jimdosite) fold into one";
  const markets = [
    ...new Set([...records.map((r) => r.market.country), ...pairs.map((p) => p.country)]),
  ].sort();
  return [
    figure('verified_stores_median', 'stores', of, pairs.map(verified), median, {
      target: '>= 6',
      note,
    }),
    figure('verified_stores_not_out_of_stock_median', 'stores', of, pairs.map(buyable), median),
    figure(
      'verified_stores_median[home market]',
      'stores',
      of,
      pairs.filter((p) => p.home).map(verified),
      median,
    ),
    ...markets.map((m) =>
      figure(
        `verified_stores_median[${m}]`,
        'stores',
        of,
        pairs.filter((p) => p.country === m).map(verified),
        median,
      ),
    ),
  ];
}

// Price age -------------------------------------------------------------------------------------

export function priceAge(records: readonly SearchRecord[]): { figure: Figure; check: Assertion } {
  const offers = records.flatMap((r) =>
    shownRows(r)
      .filter((row) => row.price !== null)
      .map((row) => ({
        where: `${r.key} ${row.host}`,
        // An offer shown without the time of its read has no age that could be in bounds.
        age: row.observedAt === null ? null : ms(r.endedAt) - ms(row.observedAt),
      })),
  );
  const ages = offers.flatMap((o) => o.age ?? []);
  const of = 'offers shown with a price';
  return {
    figure: figure('price_age_max', 'ms', of, ages, max, { target: '<= 600000' }),
    check: {
      name: 'shown_price_age',
      n: offers.length,
      of,
      violations: offers.flatMap(({ where, age }) =>
        age === null
          ? [`${where}: no observation time`]
          : age < 0
            ? [`${where}: observed after the search ended`]
            : age > LIMITS.priceAgeMs
              ? [`${where}: ${age} ms old`]
              : [],
      ),
    },
  };
}

// Repeat agreement ------------------------------------------------------------------------------

/** What a trial's headline says: its link, as `page` reads it, and its price; null for none. */
const headlineKey =
  (page: (link: string) => string) =>
  (r: SearchRecord): string | null => {
    const h = headlineOf(r);
    if (h === null) return null;
    const link = urlOf(r, h.listingId);
    const url = link === null ? `unknown listing of ${r.key}` : page(link);
    return `${url} ${h.price.amountMinor} ${h.price.currency}`;
  };

export function repeatAgreement(
  records: readonly SearchRecord[],
  trials: number,
  broken: readonly Unrecordable[] = [],
): Figure[] {
  const recorded = byQuery(records);
  const pairs = [...new Set([...recorded.keys(), ...broken.map((b) => b.queryId)])].map((id) => {
    const group = recorded.get(id) ?? [];
    const failed = broken.some((b) => b.queryId === id) || !group.every(completed);
    return { group, failed };
  });
  const failed = pairs.filter((p) => p.failed);
  const whole = pairs.filter((p) => !p.failed && p.group.length >= trials);
  const open = pairs.length - failed.length - whole.length;
  /** 1 or 0 for each pair; one whose trials all show nothing is left out. */
  const agreement = (name: string, thing: string, says: (r: SearchRecord) => string | null) => {
    const kept = whole.map((p) => p.group.map(says)).filter((keys) => keys.some((k) => k !== null));
    const values = [...failed.map(() => 0), ...kept.map((k) => (new Set(k).size === 1 ? 1 : 0))];
    const note = `${failed.length} pairs with a trial that did not complete count as disagreements; ${whole.length - kept.length} pairs with no ${thing} in any trial and ${open} whose ${trials} trials are not all recorded are not in n`;
    const of = '(product, market) pairs';
    return figure(name, 'share', of, trials < 2 ? [] : values, share, { note });
  };
  return [
    {
      ...agreement('repeat_headline_agreement', 'headline', headlineKey(pageKey)),
      target: '>= 0.95',
    },
    // Beside the gate, so what folding the links adds to it can be seen.
    agreement(
      'repeat_headline_agreement[links as stored]',
      'headline',
      headlineKey((link) => link),
    ),
    agreement(
      'repeat_exact_stores_agreement',
      'exact store',
      (r) => [...verifiedStores(r)].sort().join(' ') || null,
    ),
  ];
}

// Currency --------------------------------------------------------------------------------------

export function currency(records: readonly SearchRecord[]): Assertion {
  let n = 0;
  const violations: string[] = [];
  for (const r of records) {
    const home = r.market.currency;
    if (r.result?.kind === 'ranked' && r.result.result.currency !== home) {
      violations.push(`${r.key}: ranked in ${r.result.result.currency}, market ${home}`);
    }
    const headline = headlineOf(r);
    if (headline !== null && headline.price.currency !== home) {
      violations.push(`${r.key}: headline in ${headline.price.currency}, market ${home}`);
    }
    for (const row of shownRows(r)) {
      if (row.price === null) continue;
      n += 1;
      if (row.price.currency === home) continue;
      // The core shows it apart and says so among its exclusions (its first reason may be another).
      if (row.apart !== null && row.exclusions.includes('other_currency')) continue;
      violations.push(`${r.key} ${row.host}: ${row.price.currency} beside ${home} offers`);
    }
  }
  return {
    name: 'currency_critical',
    n,
    of: 'offers shown with a price',
    violations,
    note: 'a critical regression when above zero; whether the stated currency is the true one needs a label',
  };
}

// Budget ----------------------------------------------------------------------------------------

/** What a neutral request (the run step's payload) holds that S§5.7 forbids on any wire. */
function neutralViolations(payload: unknown): string[] | null {
  const request = (payload as { request?: unknown } | null)?.request;
  if (typeof request !== 'object' || request === null) return null;
  return requestRuleViolations(request);
}

export function budgets(
  records: readonly SearchRecord[],
  broken: readonly Unrecordable[] = [],
): Assertion[] {
  const check = (
    name: string,
    of: string,
    items: readonly { readonly where: string; readonly broke: string | null }[],
    note?: string,
  ): Assertion => ({
    name,
    of,
    n: items.length,
    violations: items.flatMap(({ where, broke }) => (broke === null ? [] : [`${where}: ${broke}`])),
    ...(note === undefined ? {} : { note }),
  });
  const runs = records.flatMap((r) => (r.run === null ? [] : [{ r, run: r.run }]));
  const called = records.filter((r) => r.run !== null || r.wire.length > 0);
  const attemptsOf = (steps: readonly { readonly payload: unknown }[]) =>
    steps.reduce((t, { payload }) => {
      const list = (payload as { attempts?: unknown } | null)?.attempts;
      return t + (Array.isArray(list) ? list.length : 1);
    }, 0);
  const steps = runs.flatMap(({ r, run }) =>
    run.steps.map((s) => ({ where: `${r.key} step ${s.index}`, r, s })),
  );
  const took = (s: { startedAt: string; endedAt: string | null }) =>
    s.endedAt === null ? Number.POSITIVE_INFINITY : ms(s.endedAt) - ms(s.startedAt);
  const costs = records.map((r) => ({ where: r.key, cost: costOf(r) }));
  const attempts = runs.reduce((t, { run }) => t + attemptsOf(run.steps), 0);
  const bodies = records.flatMap((r) => r.wire.map((w, i) => ({ where: `${r.key} #${i}`, w })));
  return [
    check(
      'model_calls_within_limit',
      'searches that called a model',
      called.map((r) => {
        const { run, wire } = r;
        if (run === null) {
          const broke = `the run record is missing, ${wire.length} requests on the wire`;
          return { where: r.key, broke };
        }
        const calls = Math.max(run.record.turns, run.steps.length + run.stepsNotRecorded);
        return { where: r.key, broke: calls > LIMITS.modelCalls ? `${calls} calls` : null };
      }),
      `at most ${LIMITS.modelCalls} (three steps, one repair each)`,
    ),
    check(
      'no_call_after_cancel',
      'cancelled searches',
      records.filter(cancelled).map((r) => {
        const from = r.cancelRequestedAt === null ? null : ms(r.cancelRequestedAt);
        const starts = [
          ...(r.run?.steps ?? []).map((s) => ms(s.startedAt)),
          ...r.wire.map((w) => ms(w.at)),
        ];
        const late = from === null ? 0 : starts.filter((t) => t > from).length;
        return {
          where: r.key,
          broke:
            from === null
              ? 'cancelled with no time of the cancel'
              : late > 0
                ? `${late} late`
                : null,
        };
      }),
    ),
    check(
      'call_deadline_held',
      'model calls',
      steps.map(({ where, s }) => ({
        where,
        broke: took(s) > LIMITS.callMs + GRACE_MS ? `${took(s)} ms` : null,
      })),
      `${LIMITS.callMs} ms a call, retries included, plus the harness's ${GRACE_MS} ms grace`,
    ),
    check(
      'search_deadline_held',
      'searches',
      [...records, ...broken].flatMap(({ key, wallMs }) =>
        wallMs === null
          ? []
          : [
              {
                where: key,
                broke: wallMs > LIMITS.searchMs + GRACE_MS ? `${Math.round(wallMs)} ms` : null,
              },
            ],
      ),
      `${LIMITS.searchMs} ms a search plus the harness's ${GRACE_MS} ms grace`,
    ),
    check(
      'spend_within_cap',
      'searches of known cost',
      costs.flatMap(({ where, cost }) =>
        typeof cost === 'number'
          ? [{ where, broke: cost > LIMITS.spendNanos ? `USD ${cost / 1e9}` : null }]
          : [],
      ),
      `USD ${LIMITS.spendNanos / 1e9}; ${costs.filter((c) => c.cost === 'unknown').length + broken.length} searches of unknown cost cannot be checked`,
    ),
    check(
      'request_rules_on_the_wire',
      'model request bodies as sent',
      bodies.map(({ where, w }) => ({
        where,
        broke: requestRuleViolations(w.body).join('; ') || null,
      })),
      `no sampling parameter, prefill or thinking budget; the run records hold ${attempts} attempts, ${bodies.length} bodies were seen`,
    ),
    check(
      'request_rules_in_the_run_record',
      'recorded model calls',
      steps.flatMap(({ where, s }) => {
        const broke = neutralViolations(s.payload);
        return broke === null ? [] : [{ where, broke: broke.join('; ') || null }];
      }),
      'the same rules on the neutral request the recorder keeps',
    ),
    check(
      'run_record_is_whole',
      'searches that called a model',
      called.map((r) => {
        const recorded = attemptsOf(r.run?.steps ?? []);
        const missing = r.run?.stepsNotRecorded ?? 0;
        return {
          where: r.key,
          broke:
            r.run === null
              ? 'the run record is missing'
              : missing > 0
                ? `${missing} steps were not recorded`
                : recorded === r.wire.length
                  ? null
                  : `${recorded} attempts recorded, ${r.wire.length} requests on the wire`,
        };
      }),
    ),
  ];
}

// Coverage --------------------------------------------------------------------------------------

type Source = CoverageRecord['sources'][number];
const sourceKey = (s: Source): string => {
  if (s.kind === 'web_search') return `web_search:${s.engine}`;
  if (s.kind === 'store') return `store:${s.host}`;
  return s.kind === 'marketplace' ? `marketplace:${s.adapterId}` : 'catalog';
};
/**
 * The one state a source is counted under. `stopped`: a cancel cut it. `failed`: asked, and it neither
 * answered, timed out nor was stopped.
 */
export function sourceState(s: Source): string {
  if (!s.enabled) return 'off';
  if (!s.attempted) return 'not_attempted';
  if (s.completed) return s.walled ? 'completed_with_a_wall' : 'completed';
  if (s.walled) return 'walled';
  if (s.stopped) return 'stopped';
  return s.timedOut ? 'timed_out' : 'failed';
}

/** A web search that never reported stands in the record as this one engine (S§5.6). */
const UNREPORTED_WEB = 'web_search:web-search';

/** A store read's last states that are no answer; `reading` never ended. */
const NO_ANSWER: ReadonlySet<string> = new Set(['walled', 'cut', 'reading', 'failed']);

export function coverage(records: readonly SearchRecord[]): Assertion {
  let n = 0;
  const violations: string[] = [];
  // A search that was cancelled before it started asked nothing and has nothing to account for.
  for (const r of records.filter((x) => x.result?.kind !== 'not_started')) {
    const parsed = CoverageRecord.safeParse(r.coverage);
    const seen = new Set(parsed.success ? parsed.data.sources.map(sourceKey) : []);
    const hosts = r.reads.map((read) => `store:${read.host}`);
    const expected = new Set([...r.expectedSources, ...hosts]);
    n += expected.size;
    if (!parsed.success) {
      violations.push(`${r.key}: not a coverage record`);
      continue;
    }
    for (const key of expected) {
      const stands = key.startsWith('web_search:') && seen.has(UNREPORTED_WEB);
      if (!seen.has(key) && !stands) violations.push(`${r.key}: ${key} is not in the record`);
    }
    const done = new Set(parsed.data.sources.filter((s) => s.completed).map(sourceKey));
    const reasons = new Map(
      parsed.data.sources.flatMap((s) => (s.kind === 'store' ? [[s.host, s.readFailures]] : [])),
    );
    for (const { host, state, failure } of r.reads) {
      if (NO_ANSWER.has(state) && done.has(`store:${host}`)) {
        violations.push(`${r.key}: store:${host} is completed, but a read of it ended ${state}`);
      }
      if (state === 'failed' && !reasons.get(host)?.some((reason) => reason === failure)) {
        const said = failure ?? 'none recorded';
        violations.push(
          `${r.key}: store:${host} does not give the reason a read of it failed (${said})`,
        );
      }
    }
  }
  return {
    name: 'every_enabled_source_is_listed',
    n,
    of: 'sources enabled or read, over searches',
    violations,
    note: 'listed, and no store completed whose read ended walled, cut or failed (timed out, a network error, an HTTP error, a refusal), and a store gives the reason of each read that failed there; a search recorded before P2-F7 has `no_price` for a failed read, as for a page with no price, so none of those can be checked there',
  };
}

/** Source states by kind, over every search: descriptive, no gate. */
function coverageStates(records: readonly SearchRecord[]): Record<string, number> {
  return tally(
    records.flatMap((r) => {
      const parsed = CoverageRecord.safeParse(r.coverage);
      return parsed.success ? parsed.data.sources.map((s) => `${s.kind}:${sourceState(s)}`) : [];
    }),
  );
}

// Listings one link holds ---------------------------------------------------------------------------

/**
 * Listings of one pair whose links differ in nothing but their query, as `/products/x` and
 * `/products/x?variant=11` do. They may be one item: the record does not say which variant a plain
 * page was read as, so the page key cannot fold them. Descriptive, no gate.
 */
function sharedLinks(records: readonly SearchRecord[]) {
  const listings = new Set(
    records.flatMap((r) => shownRows(r).map((row) => `${r.queryId} ${pageKey(pageOf(r, row))}`)),
  );
  const links = tally([...listings].map((key) => key.split('?')[0] ?? key));
  const shared = Object.values(links).filter((n) => n > 1);
  return {
    links: shared.length,
    listings: shared.reduce((a, b) => a + b, 0),
    ofListings: listings.size,
  };
}

// Everything ------------------------------------------------------------------------------------

/** Throws when one trial of a pair is there twice: every figure would count it twice. */
export function assertDistinct(entries: Entries): void {
  const seen = new Set<string>();
  for (const { queryId, trial } of [...entries.searches, ...entries.unrecordable]) {
    const at = `${queryId} trial ${trial}`;
    if (seen.has(at)) throw new Error(`${at} is recorded twice`);
    seen.add(at);
  }
}

const DEFAULT_SETUP: GradeSetup = { trials: 3, keepQueryCache: false, cancelAfterMs: null };

/** `queries`: the set, for a pair none of whose searches could be recorded. */
export function grade(
  entries: Entries,
  setup: GradeSetup = DEFAULT_SETUP,
  queries: readonly KnownQuery[] = [],
): Grades {
  assertDistinct(entries);
  const { searches: records, unrecordable } = entries;
  const age = priceAge(records);
  const engines = records.flatMap((r) => {
    const parsed = CoverageRecord.safeParse(r.coverage);
    const web = parsed.success ? parsed.data.sources.filter((s) => s.kind === 'web_search') : [];
    return web.length === 0 ? [] : [web];
  });
  const cancelledRun = setup.cancelAfterMs === null ? null : 'searches were cancelled on purpose';
  const cacheKept = setup.keepQueryCache ? 'the query cache was kept between trials' : null;
  const unless = (figures: readonly Figure[], ...reasons: (string | null)[]) => {
    const why = reasons.filter((r) => r !== null).join('; ');
    return why === '' ? figures : figures.map((f) => withheld(f, why));
  };
  return {
    counts: {
      searches: records.length,
      unrecordable: unrecordable.length,
      pairs: new Set([...records, ...unrecordable].map((r) => r.queryId)).size,
      byStatus: tally(records.map((r) => r.status)),
      rulesOnly: tally(
        records.map((r) => (r.result?.kind === 'ranked' ? `${r.result.rulesOnly}` : 'no_result')),
      ),
      byCost: tally(
        records.map((r) => {
          const cost = costOf(r);
          return typeof cost === 'number' ? 'known' : cost;
        }),
      ),
      searchesWithWebSearchOn: engines.length,
      searchesWithAnEngineNotAsked: engines.filter((e) => e.some((s) => !s.attempted)).length,
      searchesWithNoEngineAnswering: engines.filter((e) => e.every((s) => !s.completed)).length,
      // Both of a listing's counts are at 0 when no page an engine named got past the filter.
      searchesWithNoListingFromWebSearch: engines.filter((e) =>
        e.every((s) => s.verified + s.foundUnverified === 0),
      ).length,
      webSearchHitsDropped: Object.fromEntries(
        HIT_DROP_REASONS.map((reason) => [
          reason,
          engines.flat().reduce((t, s) => t + (s.droppedHits?.[reason] ?? 0), 0),
        ]),
      ),
      storeRequests: records.reduce((t, r) => t + r.requests.store, 0),
      shownRowsByDecider: tally(
        records.flatMap((r) =>
          shownRows(r).map((row) => `${row.decidedBy ?? 'none'}:${row.relation}`),
        ),
      ),
      headlineByCondition: tally(
        records.map((r) => {
          const h = headlineOf(r);
          return h === null ? 'no_headline' : (h.condition ?? 'unknown');
        }),
      ),
      sourceStates: coverageStates(records),
      listingsDifferingOnlyInTheirQuery: sharedLinks(records),
    },
    figures: [
      ...unless(speed(records, unrecordable), cancelledRun, cacheKept),
      ...spend(records, unrecordable),
      ...unless(stores(records, unrecordable, queries), cancelledRun),
      age.figure,
      ...unless(repeatAgreement(records, setup.trials, unrecordable), cancelledRun, cacheKept),
    ],
    assertions: [
      {
        name: 'every_search_is_recorded',
        n: records.length + unrecordable.length,
        of: 'searches started',
        violations: unrecordable.map((u) => `${u.key}: ${u.error}`),
        note: 'one that could not be recorded counts as a search that did not complete in speed, verified stores, repeat agreement and best-offer recall',
      },
      age.check,
      currency(records),
      ...budgets(records, unrecordable),
      coverage(records),
    ],
  };
}
