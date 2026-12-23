// One search as the runner records it: one JSON line of searches.jsonl. The graders read nothing
// else, so a run can be graded again offline. The schema says what happened, not what should have:
// the coverage record and the model run are kept as they were stored and judged by their graders.
// A search that still cannot be recorded leaves a line of its own kind, `unrecordable`.
import {
  Availability,
  Condition,
  DecidedBy,
  Id,
  ListingCurrency,
  MatchRelation,
  Money,
  ResultGroup,
  SearchRunStatus,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { GoldId, SPLIT_SIDES } from '../../gold/lib/formats.ts';
import { SearchMarket, type SearchQuery } from './set.ts';

/** Bumped when the shape changes; the graders refuse any other. */
export const RECORD_VERSION = 2;

/** A row of the stored result (packages/core `ResultRow`): the fields the graders read. */
export const ShownRow = z.looseObject({
  listingId: Id,
  observationId: Id.nullable(),
  host: z.string(),
  condition: Condition,
  relation: MatchRelation,
  decidedBy: DecidedBy.nullable(),
  group: ResultGroup.nullable(),
  section: z.enum(['ranked', 'out_of_stock', 'unpriced']).nullable(),
  /** Why it is shown apart from the groups; null when it is in one. */
  apart: z.string().nullable(),
  price: Money.nullable(),
  availability: Availability.nullable(),
  observedAt: Timestamp.nullable(),
  exclusions: z.array(z.string()),
});
export type ShownRow = z.infer<typeof ShownRow>;

const Rows = z.array(ShownRow);
const Result = z.discriminatedUnion('kind', [
  z.looseObject({
    kind: z.literal('ranked'),
    rulesOnly: z.boolean(),
    result: z.looseObject({
      currency: z.string(),
      headline: z
        .looseObject({ listingId: Id, price: Money, condition: Condition.optional() })
        .nullable(),
      groups: z.strictObject({ exact: Rows, substitute: Rows, used: Rows }),
      apart: Rows,
    }),
  }),
  z.looseObject({ kind: z.literal('not_started') }),
  z.looseObject({ kind: z.literal('failed'), code: z.string() }),
]);

const count = z.int().nullable();
const Accounted = {
  startedAt: Timestamp,
  endedAt: Timestamp.nullable(),
  'gen_ai.usage.input_tokens': count,
  'gen_ai.usage.output_tokens': count,
  /** `none` with no amount is an unknown cost. */
  cost: z.looseObject({
    source: z.string(),
    amountNanos: count.optional(),
    currency: z.string().nullable().optional(),
  }),
};
/** The harness's run and steps as its tables hold them: no limit is checked here. */
export const RecordedRun = z.strictObject({
  record: z.looseObject({ status: z.string(), turns: z.int(), ...Accounted }),
  steps: z.array(z.looseObject({ index: z.int(), payload: z.json().nullable(), ...Accounted })),
  stepsNotRecorded: z.int(),
});
export type RecordedRun = z.infer<typeof RecordedRun>;

export const SearchRecord = z.strictObject({
  formatVersion: z.literal(RECORD_VERSION),
  kind: z.literal('search'),
  runId: GoldId,
  /** `<query id>#<trial>`: a rerun of the run id skips a key it already holds. */
  key: z.string().min(1),
  queryId: GoldId,
  productId: GoldId,
  category: GoldId,
  split: z.enum(SPLIT_SIDES),
  home: z.boolean(),
  market: SearchMarket,
  trial: z.int().min(1),
  query: z.string().min(1),
  startedAt: Timestamp,
  endedAt: Timestamp,
  /** From `start` to `settled` on a monotonic clock. */
  wallMs: z.number().nonnegative(),
  status: SearchRunStatus,
  cancelRequestedAt: Timestamp.nullable(),
  result: Result.nullable(),
  intent: z.json(),
  coverage: z.json(),
  /** The sources this search had switched on, as coverage keys (`catalog`, `web_search:<id>`). */
  expectedSources: z.array(z.string()),
  /** The stored listing behind each row, and the observation shown. */
  listings: z.array(
    z.strictObject({
      listingId: Id,
      observationId: Id,
      url: z.string(),
      title: z.string(),
      currency: ListingCurrency,
      readMethod: z.string(),
    }),
  ),
  /** The progress log's rows: when each was written, not its payload. */
  events: z.array(
    z.strictObject({
      seq: z.int().positive(),
      event: z.string(),
      block: z.string().nullable(),
      host: z.string().nullable(),
      at: Timestamp,
    }),
  ),
  /** Each store read's last state in the search's own log (`storeReads`), in the order they began. */
  reads: z.array(
    z.strictObject({
      host: z.string(),
      state: z.string(),
      /** Why a `failed` read failed; absent for any other, and in a record from before P2-F7. */
      failure: z.string().optional(),
    }),
  ),
  /** Null when the search has no run. */
  run: RecordedRun.nullable(),
  /**
   * Every model request body as it left this process, seen at the endpoint's transport: the run's
   * steps hold the neutral request, which has no field for a sampling parameter or a prefill.
   */
  wire: z.array(z.strictObject({ at: Timestamp, body: z.json() })),
  /** HTTP exchanges with stores (redirects and robots.txt included), and with the Catalog. */
  requests: z.strictObject({
    store: z.int().nonnegative(),
    storeHosts: z.int().nonnegative(),
    catalog: z.int().nonnegative(),
  }),
});
export type SearchRecord = z.infer<typeof SearchRecord>;

/** A search that ran, or was to, and left no valid record: what there was of it, and the error. */
export const Unrecordable = z.strictObject({
  formatVersion: z.literal(RECORD_VERSION),
  kind: z.literal('unrecordable'),
  runId: GoldId,
  key: z.string().min(1),
  queryId: GoldId,
  trial: z.int().min(1),
  at: Timestamp,
  /** Null when it did not end. */
  wallMs: z.number().nonnegative().nullable(),
  error: z.string().min(1),
  raw: z.json(),
});
export type Unrecordable = z.infer<typeof Unrecordable>;

export type Entry = SearchRecord | Unrecordable;
export interface Entries {
  readonly searches: readonly SearchRecord[];
  readonly unrecordable: readonly Unrecordable[];
}

const Line = z.discriminatedUnion('kind', [SearchRecord, Unrecordable]);
const firstIssue = (error: z.ZodError) => {
  const issue = error.issues[0];
  return `${issue?.path.join('.')}: ${issue?.message}`;
};

/** The entries of a searches.jsonl text. Throws naming the line that is not one. */
export function parseEntries(text: string): Entries {
  const searches: SearchRecord[] = [];
  const unrecordable: Unrecordable[] = [];
  for (const [i, line] of text.split('\n').entries()) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`line ${i + 1} is not JSON`);
    }
    const version = (raw as { formatVersion?: unknown } | null)?.formatVersion;
    if (version !== RECORD_VERSION) {
      throw new Error(
        `line ${i + 1}: format version ${version} is not one these graders know (${RECORD_VERSION})`,
      );
    }
    const parsed = Line.safeParse(raw);
    if (!parsed.success) throw new Error(`line ${i + 1}: ${firstIssue(parsed.error)}`);
    if (parsed.data.kind === 'search') searches.push(parsed.data);
    else unrecordable.push(parsed.data);
  }
  return { searches, unrecordable };
}

/** The entry of a search: its record, or what there was of it when that is not a valid one. */
export function toEntry(
  planned: { readonly key: string; readonly query: SearchQuery; readonly trial: number },
  base: { readonly runId: string; readonly at: string; readonly wallMs: number | null },
  raw: unknown,
  clean: (text: string) => string,
  failure: string | null = null,
): Entry {
  let data: unknown = null;
  let error = failure;
  try {
    data = JSON.parse(clean(JSON.stringify(raw ?? null)));
  } catch {
    error ??= 'the data is not JSON';
  }
  if (error === null) {
    const parsed = SearchRecord.safeParse(data);
    if (parsed.success) return parsed.data;
    error = firstIssue(parsed.error);
  }
  return Unrecordable.parse({
    formatVersion: RECORD_VERSION,
    kind: 'unrecordable',
    ...base,
    key: planned.key,
    queryId: planned.query.id,
    trial: planned.trial,
    error: clean(error) || 'unknown',
    raw: data,
  });
}

interface AccountedRow {
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly inputTokens: number | null;
  readonly cacheReadInputTokens: number | null;
  readonly cacheWriteInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reasoningOutputTokens: number | null;
  readonly costSource: string | null;
  readonly costNanos: number | null;
  readonly costCurrency: string | null;
}
const accounted = (r: AccountedRow) => ({
  startedAt: r.startedAt,
  endedAt: r.endedAt,
  'gen_ai.usage.input_tokens': r.inputTokens,
  'gen_ai.usage.cache_read.input_tokens': r.cacheReadInputTokens,
  'gen_ai.usage.cache_write.input_tokens': r.cacheWriteInputTokens,
  'gen_ai.usage.output_tokens': r.outputTokens,
  'gen_ai.usage.reasoning.output_tokens': r.reasoningOutputTokens,
  cost:
    r.costSource === null || r.costSource === 'none'
      ? { source: 'none' }
      : { source: r.costSource, amountNanos: r.costNanos, currency: r.costCurrency },
});

/**
 * A `run` row and its `run_step` rows as a record holds them. Not the server's own reader
 * (`toRunRecord`), which refuses a run past its limits: that run is the one to be graded.
 */
export function runFromRows(
  run: AccountedRow & {
    readonly status: string;
    readonly turns: number;
    readonly maxTurns: number;
    readonly budgetHits: readonly string[];
  },
  steps: readonly (AccountedRow & {
    readonly index: number;
    readonly payload: unknown;
    readonly role?: string | null;
    readonly promptVersion?: string | null;
    readonly requestModel?: string | null;
    readonly finishReasons?: readonly string[] | null;
  })[],
  stepsNotRecorded: number,
): RecordedRun {
  const { status, turns, maxTurns, budgetHits } = run;
  return {
    record: { status, turns, maxTurns, budgetHits: [...budgetHits], ...accounted(run) },
    steps: steps.map((s) => ({
      index: s.index,
      payload: (s.payload ?? null) as RecordedRun['steps'][number]['payload'],
      role: s.role ?? null,
      promptVersion: s.promptVersion ?? null,
      model: s.requestModel ?? null,
      finishReasons: [...(s.finishReasons ?? [])],
      ...accounted(s),
    })),
    stepsNotRecorded,
  };
}

/** Each store read's host, last state and reason if it failed, from the rows of a search's log in order. */
export function storeReads(
  rows: readonly { readonly event: string; readonly payload: Readonly<Record<string, unknown>> }[],
): SearchRecord['reads'] {
  const reads = new Map<unknown, SearchRecord['reads'][number]>();
  for (const { event, payload } of rows) {
    if (event === 'block') {
      const block = payload.block as { type?: string; host?: string; state?: string } | undefined;
      if (block?.type !== 'store_read') continue;
      reads.set(payload.blockId, { host: block.host ?? '', state: block.state ?? '' });
    } else if (event === 'patch') {
      const read = reads.get(payload.blockId);
      const ops = payload.ops as readonly { path: string; value: unknown }[];
      const state = ops.findLast((op) => op.path === '/state');
      const failure = ops.findLast((op) => op.path === '/failure');
      if (read !== undefined && state !== undefined) read.state = String(state.value);
      if (read !== undefined && failure !== undefined) read.failure = String(failure.value);
    }
  }
  return [...reads.values()];
}

/** Every row the result shows, in its groups and apart from them. */
export function shownRows(record: SearchRecord): ShownRow[] {
  if (record.result?.kind !== 'ranked') return [];
  const { groups, apart } = record.result.result;
  return [...groups.exact, ...groups.substitute, ...groups.used, ...apart];
}
export const headlineOf = (record: SearchRecord) =>
  record.result?.kind === 'ranked' ? record.result.result.headline : null;
export const urlOf = (record: SearchRecord, listingId: number): string | null =>
  record.listings.find((l) => l.listingId === listingId)?.url ?? null;
/** The link of a shown row; words in its place when the record has none. */
export const pageOf = (record: SearchRecord, row: Pick<ShownRow, 'listingId' | 'host'>): string =>
  urlOf(record, row.listingId) ?? `no page recorded at ${row.host}`;
