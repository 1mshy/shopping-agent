// One search as the runner records it: one JSON line of searches.jsonl. The graders read nothing
// else, so a run can be graded again offline. The coverage record is kept as it was stored and is
// checked by its grader, not here: a record the server got wrong must be graded, not refused.
import {
  Availability,
  Condition,
  DecidedBy,
  Id,
  ListingCurrency,
  MatchRelation,
  Money,
  ResultGroup,
  RunRecord,
  RunStep,
  SearchRunStatus,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { GoldId, SPLIT_SIDES } from '../../gold/lib/formats.ts';
import { SearchMarket } from './set.ts';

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

export const SearchRecord = z.strictObject({
  formatVersion: z.literal(1),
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
  /** The harness's own run and steps (`run`, `run_step`); null when the search has no run. */
  run: z
    .strictObject({
      record: RunRecord,
      steps: z.array(RunStep),
      stepsNotRecorded: z.int().nonnegative(),
    })
    .nullable(),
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

/** The records of a searches.jsonl text. Throws naming the line that is not a record. */
export function parseRecords(text: string): SearchRecord[] {
  return text.split('\n').flatMap((line, i) => {
    if (line.trim() === '') return [];
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new Error(`line ${i + 1} is not JSON`);
    }
    const parsed = SearchRecord.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`line ${i + 1}: ${issue?.path.join('.')}: ${issue?.message}`);
    }
    return [parsed.data];
  });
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
