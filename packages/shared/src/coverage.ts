// The coverage record (S§2.8, S§8): per-source accounting of one search, stored as
// `search_run.coverage_json` and streamed as the `coverage` block. Every field is set by code.
import { z } from 'zod';
import { distinct, Id } from './common.ts';
import { Host, SourceId } from './vocab.ts';

/**
 * The S§2.8 fields of one source. `completed`: its work finished; `timedOut`: the deadline or a
 * cancel cut it; `walled`: at least one of its requests met a wall. The counts are listings found
 * without a verified price, and verified listings.
 */
const accounting = {
  enabled: z.boolean(),
  attempted: z.boolean(),
  completed: z.boolean(),
  walled: z.boolean(),
  timedOut: z.boolean(),
  foundUnverified: z.int().nonnegative(),
  verified: z.int().nonnegative(),
};
type Accounting = { [K in keyof typeof accounting]: z.infer<(typeof accounting)[K]> };

function consistent(s: Accounting, ctx: z.RefinementCtx): void {
  const refuse = (path: keyof Accounting, message: string) =>
    ctx.addIssue({ code: 'custom', path: [path], message });
  if (s.attempted && !s.enabled) refuse('attempted', 'a disabled source is never attempted');
  for (const path of ['completed', 'walled', 'timedOut', 'foundUnverified', 'verified'] as const) {
    if (!s.attempted && s[path]) refuse(path, `${path} needs an attempt`);
  }
  if (s.completed && s.timedOut) refuse('timedOut', 'a timed-out source did not complete');
}

/**
 * Why the candidate filter (S§5.3, S§5.6 step 3) did not read a web-search hit: the values and
 * order of packages/core `CANDIDATE_DROP_REASONS`, which a core test keeps equal to this list.
 */
export const HIT_DROP_REASONS = [
  'not_a_link',
  'duplicate',
  'denied_host',
  'not_a_product_page',
  'per_host_cap',
  'host_cap',
] as const;
export type HitDropReason = (typeof HIT_DROP_REASONS)[number];

/**
 * An engine's hits the candidate filter dropped, counted by reason, each hit once (added in
 * P2-6a1). Absent when none was dropped; a store cut by `host_cap` is also its own store entry,
 * enabled and not attempted.
 */
const DroppedHits = z.strictObject(
  Object.fromEntries(HIT_DROP_REASONS.map((r) => [r, z.int().nonnegative()])) as Record<
    HitDropReason,
    z.ZodInt
  >,
);

function droppedNeedsAttempt(
  s: { attempted: boolean; droppedHits?: Record<HitDropReason, number> | undefined },
  ctx: z.RefinementCtx,
): void {
  const any = s.droppedHits !== undefined && Object.values(s.droppedHits).some((n) => n > 0);
  if (any && !s.attempted) {
    ctx.addIssue({
      code: 'custom',
      path: ['droppedHits'],
      message: 'droppedHits needs an attempt',
    });
  }
}

/**
 * Why a store read gave no page (P2-F7), on its `store_read` block and in its store's entry. The
 * outcomes of a fetch (S§5.1) but `ok` and `wall`, told apart further: `timed_out` gave up while the
 * search still had time; `http_error` is an HTTP answer whose status has no reason of its own here
 * (`server_error` is a 5xx); `network_error` got no HTTP answer. `currency_not_given` (P2-F7-f2): the
 * shop's own data gave the product in another currency than the read needs, and its answer to the
 * request for that one was no such page, or gave no price to read (S§5.6 has each case).
 * `reader_error`: the reader itself stopped on an error.
 */
export const STORE_READ_FAILURES = [
  'timed_out',
  'network_error',
  'not_found',
  'server_error',
  'http_error',
  'rate_limited',
  'login_required',
  'payment_required',
  'empty',
  'currency_not_given',
  'refused_by_policy',
  'reader_error',
] as const;
export const StoreReadFailure = z.enum(STORE_READ_FAILURES);
export type StoreReadFailure = z.infer<typeof StoreReadFailure>;

function failuresNeedAnOpenAttempt(
  s: { attempted: boolean; completed: boolean; readFailures?: readonly unknown[] | undefined },
  ctx: z.RefinementCtx,
): void {
  if (s.readFailures !== undefined && (!s.attempted || s.completed)) {
    const message = 'a store with a failed read was attempted and did not complete';
    ctx.addIssue({ code: 'custom', path: ['readFailures'], message });
  }
}

/**
 * One source of a search (S§5.6 step 2). A web-search source is one engine, so an unresponsive
 * engine shows as its own entry (attempted, not completed, timed out). A store is keyed by host;
 * `storeId` is null for a host not yet in the directory (a store is added only after a read), and
 * `readFailures` holds each reason a read there failed for, absent when none did.
 */
export const CoverageSource = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('catalog'), ...accounting }).superRefine(consistent),
  z
    .strictObject({
      kind: z.literal('web_search'),
      engine: SourceId,
      ...accounting,
      droppedHits: DroppedHits.optional(),
    })
    .superRefine(consistent)
    .superRefine(droppedNeedsAttempt),
  z
    .strictObject({
      kind: z.literal('store'),
      host: Host,
      storeId: Id.nullable(),
      ...accounting,
      readFailures: distinct(StoreReadFailure, STORE_READ_FAILURES.length).min(1).optional(),
    })
    .superRefine(consistent)
    .superRefine(failuresNeedAnOpenAttempt),
  z
    .strictObject({ kind: z.literal('marketplace'), adapterId: SourceId, ...accounting })
    .superRefine(consistent),
]);
export type CoverageSource = z.infer<typeof CoverageSource>;

function sourceKey(s: CoverageSource): string {
  switch (s.kind) {
    case 'catalog':
      return 'catalog';
    case 'web_search':
      return `web_search:${s.engine}`;
    case 'store':
      return `store:${s.host}`;
    case 'marketplace':
      return `marketplace:${s.adapterId}`;
  }
}

/** The model steps of a fast search (S§5.6 steps 1, 5 and 7). */
export const MODEL_STEPS = ['interpret', 'judge', 'summary'] as const;
/** How a model step ended without an answer; `cut`: the deadline or a cancel, as for a read. */
export const LOST_STEP_ENDS = ['cut', 'failed'] as const;
const LostStep = z.strictObject({ step: z.enum(MODEL_STEPS), ended: z.enum(LOST_STEP_ENDS) });
export type LostStep = z.infer<typeof LostStep>;

/**
 * Every source of one search, each once. Totals are derived from the entries, never stored.
 * `modelSteps` names each model step that was due and gave no answer (P2-F7); absent when every one
 * that was due answered.
 */
export const CoverageRecord = z.strictObject({
  sources: z
    .array(CoverageSource)
    .max(500)
    .refine((all) => new Set(all.map(sourceKey)).size === all.length, 'each source once'),
  modelSteps: z
    .array(LostStep)
    .min(1)
    .refine((all) => new Set(all.map((s) => s.step)).size === all.length, 'each step once')
    .optional(),
});
export type CoverageRecord = z.infer<typeof CoverageRecord>;
