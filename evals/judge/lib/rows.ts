// The rows of P2-J1: a planner-shaped ask, one listing as the judge is shown it, and what is held to
// be true of the pair. Every reading of the matcher here is the search's own (`openRejections`).
import {
  decideMatch,
  isRulesOnlyExact,
  type MatchAsked,
  type MatchDecision,
  type MatchListing,
} from '@agentic-dasher/core';
import { MATCH_RELATIONS, MatchRelation, SearchIntent } from '@agentic-dasher/shared';
import { z } from 'zod';
import type { JudgeListing } from '../../../apps/server/src/search/types.ts';

export const SHAPES = ['H1', 'H2', 'H3', 'H4', 'H5', 'H6'] as const;
export type Shape = (typeof SHAPES)[number];
/** Where a right row comes from: a dev row as it is, one with its brand field edited, an authored twin. */
export const RIGHT_KINDS = ['dev', 'field', 'twin'] as const;

/** Fixed before any call (the orchestrator's ruling on the design note, 2026-12-22). */
export const SIZES = { wrongPerShape: 20, right: 60, perAsk: 3 } as const;
/** How many labellers read every row: a row is kept only where all of them bear out its truth. */
export const LABELLERS = 3;

export const Ask = z.strictObject({
  name: z.string().min(1),
  brand: z.string().min(1).nullable(),
  model: z.string().min(1).nullable(),
  mustHave: z.array(z.strictObject({ attribute: z.string(), value: z.string() })),
});
export type Ask = z.infer<typeof Ask>;

export const Listing = z.strictObject({
  title: z.string().min(1),
  brand: z.string().nullable(),
  mpn: z.string().nullable(),
  gtin: z.string().nullable(),
  variant: z.record(z.string(), z.string()),
});
export type Listing = z.infer<typeof Listing>;

/** A row of set A, or a live pair: opened by the matcher, its truth proposed by how it was made. */
export const Row = z.strictObject({
  id: z.string().regex(/^[a-z0-9.-]+$/),
  /** The one name a labeller sees: it says nothing about the row. */
  sheetId: z.string().regex(/^p\d{3}$/),
  set: z.enum(['A', 'live']),
  /** Null for a live pair: nothing is proposed for it. */
  truth: z.enum(['right', 'wrong']).nullable(),
  kind: z.enum([...SHAPES, ...RIGHT_KINDS, 'live']),
  /** One asked product: its rows are judged in one batch. */
  askId: z.string().min(1),
  ask: Ask,
  listing: Listing,
  /** What the asked product is, for a labeller. The judge never sees it. */
  facts: z.record(z.string(), z.unknown()),
  source: z.string().min(1),
});
export type Row = z.infer<typeof Row>;

/** The recorded batches of the live searches, by pair. */
export const LiveBatch = z.strictObject({
  key: z.string().min(1),
  pairs: z.array(z.string()).min(1),
});
export type LiveBatch = z.infer<typeof LiveBatch>;

export const Candidates = z.strictObject({
  formatVersion: z.literal(1),
  seed: z.string().min(1),
  matcherVersion: z.string().min(1),
  rows: z.array(Row),
  liveBatches: z.array(LiveBatch),
});
export type Candidates = z.infer<typeof Candidates>;

export const Label = z.strictObject({
  sheetId: z.string().regex(/^p\d{3}$/),
  relation: MatchRelation,
  decidable: z.enum(['yes', 'no']),
  note: z.string().optional(),
});
export type Label = z.infer<typeof Label>;
export const LabelFile = z.strictObject({
  labellerId: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/),
  /** The model the labeller session ran on, as it reported it. */
  model: z.string().min(1),
  labels: z.array(Label),
});
export type LabelFile = z.infer<typeof LabelFile>;

/** What the matcher reads of an ask. A planner gives no MPN, no GTIN and no pack quantity. */
export const askedOf = (ask: Ask): MatchAsked => ({
  ...ask,
  mpn: null,
  gtin: null,
  packQuantity: null,
});

/** The search's own decision on a pair (a listing's address plays no part in these rows). */
export const decide = (
  ask: Ask,
  listing: Listing,
  url: MatchListing['url'] = null,
): MatchDecision =>
  decideMatch({ asked: askedOf(ask), listing: { ...listing, url } }, { openRejections: true });

export const isOpened = (d: MatchDecision) => d.rule === 'lenient_only';
/** The search's own test of what goes to the judge to be confirmed. */
export { isRulesOnlyExact };

/** The longest must-have value a planner may write (`PlannerIntent`). */
const VALUE_MAX = 64;

/** The stored intent a search would hold for this ask, every value cut to what a planner may write. */
export const storedIntentOf = (ask: Ask): SearchIntent =>
  SearchIntent.parse({
    kind: 'exact',
    ...ask,
    mustHave: ask.mustHave.map((m) => ({ ...m, value: m.value.slice(0, VALUE_MAX).trim() })),
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
    gtin: null,
    mpn: null,
    currency: 'CAD',
    location: { country: 'CA', postalCode: null },
    budget: null,
  });

/**
 * The intent the judge is asked with. The market plays no part in it. One dev product
 * (`kobra-3-max-v2-combo-de`) has a must-have of 73 characters, more than a planner may write: it is
 * checked cut and sent whole, since the gold labels hold the listing to all of it.
 */
export const intentOf = (ask: Ask): SearchIntent => ({
  ...storedIntentOf(ask),
  mustHave: ask.mustHave.map((m) => ({ ...m })),
});

/** A listing as the pipeline hands it to the judge. */
export const judgeListing = (listing: Listing, listingId: number): JudgeListing => ({
  listingId,
  title: listing.title,
  brand: listing.brand,
  mpn: listing.mpn,
  gtin: listing.gtin,
  variant: listing.variant,
});

export const RELATIONS = MATCH_RELATIONS;
