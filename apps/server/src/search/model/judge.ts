// The batched judge (S§5.4 tier 3, S§5.6 step 5, P2-6c): one batch of at most JUDGE_MAX listings a
// search, the ones tiers 1-2 left `unknown`, in the pipeline's order. Each listing gets a short
// ASCII id (L1…) that code maps back; the judge sees the asked product and each listing's title and
// attributes only, as quoted data. The verdict cache comes first: a person's override wins and is
// never sent; a model verdict made under this prompt version and model is reused; the rest are sent
// once (no second batch) and what comes back is written to the cache with the prompt version and
// model. A relation is all that leaves this module: no figure a reply holds goes anywhere.
import { MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { type Database, schema, writeVerdict } from '@agentic-dasher/db';
import { JudgeVerdict, type MatchRelation, type SearchIntent } from '@agentic-dasher/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { askedOf, verdictKeys } from '../../sweep/identity.ts';
import type { JudgeListing } from '../types.ts';

/** S§5.4: at most 15 listings in the one batch a search makes. */
export const JUDGE_MAX = 15;
/** What one listing's title and attributes are cut to before they are sent (code points). */
const TITLE_MAX = 300;
const ATTRS_MAX = 10;
const ATTR_TEXT_MAX = 100;

export type Verdict = {
  readonly listingId: number;
  readonly relation: MatchRelation;
  readonly decidedBy: 'model' | 'person';
};

/** The batch's item schema: the shared contract `{id, relation, differingAttrs, reason}`. */
export const JUDGE_ITEM = JudgeVerdict;

const cut = (text: string, max: number) => [...text].slice(0, max).join('');

export interface Prepared {
  /** Verdicts the cache already holds (a person's, or a model's under this prompt and model). */
  readonly cached: readonly (Verdict & { readonly source: 'person' | 'cache' })[];
  /** What is to be sent, in order, each with its id. */
  readonly send: readonly { readonly id: string; readonly listing: JudgeListing }[];
  readonly keys: ReadonlyMap<number, { readonly specFp: string; readonly listingFp: string }>;
}

function keysOf(db: Database, listingId: number) {
  const row = db.orm
    .select({ listing: schema.listing, store: schema.store })
    .from(schema.listing)
    .innerJoin(schema.store, eq(schema.store.id, schema.listing.storeId))
    .where(eq(schema.listing.id, listingId))
    .get();
  if (row === undefined) return null;
  return verdictKeys(row.listing, row.store);
}

/** Splits the listings into cached verdicts and the ones to send (at most JUDGE_MAX in all). */
export function prepare(
  db: Database,
  intent: SearchIntent,
  listings: readonly JudgeListing[],
  versions: { readonly promptVersion: string; readonly modelId: string },
): Prepared {
  const specFp = specFingerprint(askedOf({ input: intent.name, spec: intent }));
  const v = schema.matchVerdict;
  const cached: (Verdict & { source: 'person' | 'cache' })[] = [];
  const send: { id: string; listing: JudgeListing }[] = [];
  const keys = new Map<number, { specFp: string; listingFp: string }>();
  for (const listing of listings.slice(0, JUDGE_MAX)) {
    const k = keysOf(db, listing.listingId);
    if (k === null) continue;
    keys.set(listing.listingId, { specFp, listingFp: k.primary });
    const pair = and(eq(v.specFp, specFp), inArray(v.listingFp, k.equivalent));
    const person = db.orm
      .select()
      .from(v)
      .where(and(pair, eq(v.decidedBy, 'person')))
      .orderBy(desc(v.decidedAt), desc(v.id))
      .get();
    if (person !== undefined) {
      cached.push({
        listingId: listing.listingId,
        relation: person.relation,
        decidedBy: 'person',
        source: 'person',
      });
      continue;
    }
    const model = db.orm
      .select()
      .from(v)
      .where(
        and(
          pair,
          eq(v.decidedBy, 'model'),
          eq(v.matcherVersion, MATCHER_VERSION),
          eq(v.promptVersion, versions.promptVersion),
          eq(v.modelId, versions.modelId),
        ),
      )
      .orderBy(desc(v.decidedAt), desc(v.id))
      .get();
    if (model !== undefined) {
      cached.push({
        listingId: listing.listingId,
        relation: model.relation,
        decidedBy: 'model',
        source: 'cache',
      });
      continue;
    }
    send.push({ id: `L${send.length + 1}`, listing });
  }
  return { cached, send, keys };
}

/** The user values of the judge prompt: the asked product and one JSON line per listing. */
export function judgeValues(
  intent: SearchIntent,
  send: Prepared['send'],
): { readonly asked: string; readonly listings: string } {
  const asked: Record<string, unknown> = { name: intent.name };
  if (intent.brand !== null) asked.brand = intent.brand;
  if (intent.model !== null) asked.model = intent.model;
  if (intent.mpn !== null) asked.mpn = intent.mpn;
  if (intent.gtin !== null) asked.gtin = intent.gtin;
  if (intent.mustHave.length > 0) asked.mustHave = intent.mustHave;
  if (intent.packQuantity !== null) asked.packQuantity = intent.packQuantity;
  const lines = send.map(({ id, listing: l }) => {
    const attributes = Object.fromEntries(
      Object.entries(l.variant)
        .slice(0, ATTRS_MAX)
        .map(([k, value]) => [cut(k, ATTR_TEXT_MAX), cut(value, ATTR_TEXT_MAX)]),
    );
    return JSON.stringify({
      id,
      title: cut(l.title, TITLE_MAX),
      brand: l.brand,
      mpn: l.mpn,
      gtin: l.gtin,
      attributes,
    });
  });
  return { asked: JSON.stringify(asked), listings: lines.join('\n') };
}

/**
 * The verdicts of the items that stood, mapped back by id (an id not sent is ignored), each
 * written to the cache. A cache write that fails is logged by the caller; the verdict still counts.
 */
export function takeVerdicts(
  db: Database,
  prepared: Prepared,
  items: readonly JudgeVerdict[],
  versions: { readonly promptVersion: string; readonly modelId: string },
  at: string,
  onWriteError: (error: unknown) => void,
): Verdict[] {
  const byId = new Map(prepared.send.map((s) => [s.id, s.listing.listingId]));
  const out: Verdict[] = [];
  for (const item of items) {
    const listingId = byId.get(item.id);
    const key = listingId === undefined ? undefined : prepared.keys.get(listingId);
    if (listingId === undefined || key === undefined) continue;
    byId.delete(item.id);
    out.push({ listingId, relation: item.relation, decidedBy: 'model' });
    try {
      writeVerdict(db, {
        specFp: key.specFp,
        listingFp: key.listingFp,
        relation: item.relation,
        differingAttrs: [...item.differingAttrs],
        decidedBy: 'model',
        matcherVersion: MATCHER_VERSION,
        promptVersion: versions.promptVersion,
        modelId: versions.modelId,
        decidedAt: at,
      });
    } catch (error) {
      onWriteError(error);
    }
  }
  return out;
}
