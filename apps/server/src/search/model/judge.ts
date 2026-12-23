// The batched judge (S§5.4 tier 3, S§5.6 step 5, P2-6c): one batch of at most JUDGE_MAX listings a
// search, the ones ../judged.ts says are due (what tiers 1-2 left `unknown` or call `exact` by the
// title rules alone), in the pipeline's order. Each listing gets a short
// ASCII id (L1…) that code maps back; the judge sees the asked product and each listing's title and
// attributes only, as quoted data. The verdict cache comes first (`recalled`): a person's override
// wins and is never sent; a model verdict made under this prompt version and model, for the same title
// and attributes, is reused; the rest are sent once (no second batch) and what comes back is written
// to the cache with the prompt version and model. A relation is all that leaves this module: no
// figure a reply holds goes anywhere.
import { MATCHER_VERSION, specFingerprint } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import {
  JudgeVerdict,
  type MatchRelation,
  MatchVerdict,
  type SearchIntent,
} from '@agentic-dasher/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { briefly } from '../../runs/tx.ts';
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

/** A verdict the cache holds, and whose it is. */
export type Recalled = Verdict & { readonly source: 'person' | 'cache' };

/** What a model verdict is made under. */
export interface Versions {
  readonly promptVersion: string;
  readonly modelId: string;
}

export interface Prepared {
  /** What is to be sent, in order, each with its id. */
  readonly send: readonly { readonly id: string; readonly listing: JudgeListing }[];
  readonly keys: ReadonlyMap<number, { readonly specFp: string; readonly listingFp: string }>;
}

function rowOf(db: Database, listingId: number) {
  return db.orm
    .select({ listing: schema.listing, store: schema.store })
    .from(schema.listing)
    .innerJoin(schema.store, eq(schema.store.id, schema.listing.storeId))
    .where(eq(schema.listing.id, listingId))
    .get();
}

/** The spec fingerprint of an intent, as the verdict cache keys it. */
export function specOf(intent: SearchIntent): string {
  return specFingerprint(askedOf({ input: intent.name, spec: intent }));
}

/**
 * A person's latest verdict for the listing under this spec, over every equivalent fingerprint of
 * its stored row (sweep/identity.ts `verdictKeys`); null when there is none. No model is involved:
 * the pipeline reads it for every listing it read, with or without an endpoint (fix round 1).
 */
export function personVerdict(
  db: Database,
  specFp: string,
  listingId: number,
): MatchRelation | null {
  const row = rowOf(db, listingId);
  if (row === undefined) return null;
  const v = schema.matchVerdict;
  const person = db.orm
    .select({ relation: v.relation })
    .from(v)
    .where(
      and(
        eq(v.specFp, specFp),
        inArray(v.listingFp, verdictKeys(row.listing, row.store).equivalent),
        eq(v.decidedBy, 'person'),
      ),
    )
    .orderBy(desc(v.decidedAt), desc(v.id))
    .get();
  return person?.relation ?? null;
}

/**
 * The model verdict's listing fingerprint, on the stored row's store and URL: from all that the judge
 * is shown of it, as read in this search (its title, its variant and the identifiers it states). So two
 * variants of one URL are two entries, and a page that changes any of it is judged anew. Each stated
 * identifier joins the variant under a name no store writes an option by (as `PINNED_VARIANT` does).
 */
function modelKeyOf(db: Database, listing: JudgeListing): string | null {
  const row = rowOf(db, listing.listingId);
  if (row === undefined) return null;
  const variant: Record<string, string> = { ...listing.variant };
  for (const name of ['brand', 'mpn', 'gtin'] as const) {
    const stated = listing[name];
    if (stated !== null) variant[`#stated ${name}`] = stated;
  }
  return verdictKeys({ ...row.listing, title: listing.title, variant }, row.store).primary;
}

/**
 * What the cache holds for these listings: a person's verdict, or a model's made under these versions
 * for what the listing states now. It has no term: a price or a date is no part of the key.
 */
export function recalled(
  db: Database,
  intent: SearchIntent,
  listings: readonly JudgeListing[],
  versions: Versions,
): Recalled[] {
  const specFp = specOf(intent);
  const v = schema.matchVerdict;
  return listings.flatMap((listing): Recalled[] => {
    const { listingId } = listing;
    const listingFp = modelKeyOf(db, listing);
    if (listingFp === null) return [];
    const person = personVerdict(db, specFp, listingId);
    if (person !== null) {
      return [{ listingId, relation: person, decidedBy: 'person', source: 'person' }];
    }
    const model = db.orm
      .select()
      .from(v)
      .where(
        and(
          eq(v.specFp, specFp),
          eq(v.listingFp, listingFp),
          eq(v.decidedBy, 'model'),
          eq(v.matcherVersion, MATCHER_VERSION),
          eq(v.promptVersion, versions.promptVersion),
          eq(v.modelId, versions.modelId),
        ),
      )
      .orderBy(desc(v.decidedAt), desc(v.id))
      .get();
    if (model === undefined) return [];
    return [{ listingId, relation: model.relation, decidedBy: 'model', source: 'cache' }];
  });
}

/** The listings to send, at most JUDGE_MAX, each with its id and the key its verdict is kept under. */
export function prepare(
  db: Database,
  intent: SearchIntent,
  listings: readonly JudgeListing[],
): Prepared {
  const specFp = specOf(intent);
  const send: { id: string; listing: JudgeListing }[] = [];
  const keys = new Map<number, { specFp: string; listingFp: string }>();
  for (const listing of listings.slice(0, JUDGE_MAX)) {
    const listingFp = modelKeyOf(db, listing);
    if (listingFp === null) continue;
    keys.set(listing.listingId, { specFp, listingFp });
    send.push({ id: `L${send.length + 1}`, listing });
  }
  return { send, keys };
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
      brand: l.brand === null ? null : cut(l.brand, ATTR_TEXT_MAX),
      mpn: l.mpn === null ? null : cut(l.mpn, ATTR_TEXT_MAX),
      gtin: l.gtin === null ? null : cut(l.gtin, ATTR_TEXT_MAX),
      attributes,
    });
  });
  return { asked: JSON.stringify(asked), listings: lines.join('\n') };
}

/** The verdicts of the items that stood, mapped back by id; an id not sent is ignored. */
export function verdictsOf(send: Prepared['send'], items: readonly JudgeVerdict[]): Verdict[] {
  const byId = new Map(send.map((s) => [s.id, s.listing.listingId]));
  return items.flatMap(({ id, relation }) => {
    const listingId = byId.get(id);
    return listingId === undefined ? [] : [{ listingId, relation, decidedBy: 'model' }];
  });
}

/**
 * The verdicts of the items that stood (as `verdictsOf`), written to the cache in one brief
 * transaction (`briefly`: at most 250 ms for the lock, fix round 1). A write that fails, a busy lock
 * included, is one call of `onWriteError`; the verdicts still count.
 */
export function takeVerdicts(
  db: Database,
  prepared: Prepared,
  items: readonly JudgeVerdict[],
  versions: Versions,
  at: string,
  onWriteError: (error: unknown) => void,
): Verdict[] {
  const byId = new Map(prepared.send.map((s) => [s.id, s.listing.listingId]));
  const out: Verdict[] = [];
  const rows: MatchVerdict[] = [];
  for (const item of items) {
    const listingId = byId.get(item.id);
    const key = listingId === undefined ? undefined : prepared.keys.get(listingId);
    if (listingId === undefined || key === undefined) continue;
    byId.delete(item.id);
    out.push({ listingId, relation: item.relation, decidedBy: 'model' });
    rows.push({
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
  }
  if (rows.length === 0) return out;
  try {
    const checked = rows.map((r) => MatchVerdict.parse(r));
    const v = schema.matchVerdict;
    briefly(db, () => {
      for (const r of checked) {
        // As packages/db `writeVerdict`: the row under the same key and decider is replaced.
        db.orm
          .delete(v)
          .where(
            and(
              eq(v.specFp, r.specFp),
              eq(v.listingFp, r.listingFp),
              eq(v.matcherVersion, r.matcherVersion),
              sql`coalesce(${v.promptVersion}, '') = ${r.promptVersion ?? ''}`,
              sql`coalesce(${v.modelId}, '') = ${r.modelId ?? ''}`,
              eq(v.decidedBy, r.decidedBy),
            ),
          )
          .run();
        db.orm.insert(v).values(r).run();
      }
    });
  } catch (error) {
    onWriteError(error);
  }
  return out;
}
