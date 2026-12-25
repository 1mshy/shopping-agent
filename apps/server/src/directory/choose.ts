// Which directory rows a watch's lookup asks, and in which order (S§5.2 "Which shops a lookup asks").
// The fast search has an order of its own (search/directory.ts): a new host would hold it open.
import { type Database, schema } from '@agentic-dasher/db';
import { amazonStorefront, type Market, type StoreFingerprint } from '@agentic-dasher/sources';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  like,
  lte,
  ne,
  notInArray,
  or,
} from 'drizzle-orm';
import { lastLook } from './triage.ts';

/** A host found to have no route is not looked at again for this long, however short its record. */
export const LOOK_AGAIN_AFTER = 30 * 24 * 60 * 60_000;
/** Where one place is left, a shop waiting for another look has it at most once in this long. */
export const LAST_PLACE_EVERY = 7 * 24 * 60 * 60_000;

const s = schema.store;
type Row = typeof s.$inferSelect;

/** Whether `searchStoreRoutes` (discover.ts) would ask this store anything: a test holds them together. */
export function hasSearchRoute(
  origin: string,
  market: Market,
  evidence: StoreFingerprint,
): boolean {
  if (evidence.ucpCatalogEndpoint || evidence.searchAction || evidence.openSearchTemplate)
    return true;
  if (origin === amazonStorefront(market.country)) return true;
  if (origin === 'https://www.bestbuy.ca' && market.country === 'CA') return true;
  switch (evidence.platform) {
    case 'shopify':
      return evidence.predictiveSearch !== false;
    case 'woo':
      return true;
    case 'magento':
      return evidence.magentoGeneration === 2;
    default:
      return false;
  }
}

/**
 * What is known of a row's search, for this market:
 * - `keeps`: a shop, by its row or by its last record, with a route, by that record whatever its age
 *   or by a search it answered before when its last look did not end; or a known shop never looked at;
 * - `again`: a known shop without a route that is worth another look: a read confirmed it and its
 *   last look did not end (the lookup's deadline, a wall, an outage), or that look is 30 days old;
 * - `none`: anything else.
 */
function standing(
  row: Row,
  look: ReturnType<typeof lastLook>,
  market: Market,
  now: number,
): 'keeps' | 'again' | 'none' {
  if (look === null) return row.isShop === 'yes' ? 'keeps' : 'none';
  const shop = row.isShop === 'yes' || look.isShop === 'yes';
  if (shop && hasSearchRoute(`https://${row.host}`, market, look.evidence)) return 'keeps';
  if (row.searchRoute !== null && !look.ended) return 'keeps';
  if (row.isShop !== 'yes') return 'none';
  return (look.confirmed && !look.ended) || now - look.at >= LOOK_AGAIN_AFTER ? 'again' : 'none';
}

/**
 * At most `limit` rows, the first ones asked first:
 * 1. shops that keep their place (`standing`), in the order the fast search has too;
 * 2. known shops worth another look, the one looked at longest ago first. They leave one place to a
 *    host never asked, so that shops nobody can look at do not end the search for new ones, and by
 *    turns, so that it does not cost the same shop its look every time. Where 1. leaves a single
 *    place it goes back and forth: one of these shops has it when none was looked at for 7 days and
 *    another host has been since, else the host never asked. Lookups can be weeks apart.
 *    Where 1. leaves none, no shop here is asked;
 * 3. rows not known as shops: never asked, then those last asked 30 days ago or more;
 * 4. where places are left, every other row, known shops without a route among them.
 */
export function chooseStores(input: {
  readonly db: Database;
  readonly now: number;
  readonly market: Market;
  readonly limit: number;
  /** Rows the lookup already asks. */
  readonly exclude: readonly number[];
}): Row[] {
  const { db, now, market, limit, exclude } = input;
  if (limit <= 0) return [];
  const inCountry = desc(eq(s.country, market.country));
  const usual = [inCountry, desc(eq(s.isShop, 'yes')), desc(s.lastOkAt), asc(s.id)];
  const eligible = (taken: readonly Row[]) => {
    const out = [...exclude, ...taken.map((r) => r.id)];
    return and(
      ne(s.trustTier, 'blocked'),
      or(eq(s.country, market.country), isNull(s.country)),
      out.length > 0 ? notInArray(s.id, out) : undefined,
    );
  };

  const keeps: Row[] = [];
  const again: { row: Row; at: number }[] = [];
  const known = db.orm
    .select()
    .from(s)
    .where(
      and(
        eligible([]),
        or(
          eq(s.isShop, 'yes'),
          isNotNull(s.searchRoute),
          // A shop in this market whose row says otherwise since another market's look.
          like(s.fingerprint, '%"classification":"yes"%'),
        ),
      ),
    )
    .orderBy(...usual)
    .all();
  for (const row of known) {
    if (keeps.length === limit) return keeps;
    const look = lastLook(row, `https://${row.host}`, market);
    const is = standing(row, look, market, now);
    if (is === 'keeps') keeps.push(row);
    else if (is === 'again') again.push({ row, at: look?.at ?? 0 });
  }
  if (keeps.length === limit) return keeps;
  const looks = again.sort((a, b) => a.at - b.at).map((a) => a.row);

  const unasked = db.orm
    .select()
    .from(s)
    .where(
      and(
        eligible([...keeps, ...looks]),
        ne(s.isShop, 'yes'),
        or(
          isNull(s.fingerprintedAt),
          lte(s.fingerprintedAt, new Date(now - LOOK_AGAIN_AFTER).toISOString()),
        ),
      ),
    )
    .orderBy(
      desc(isNull(s.fingerprintedAt)),
      inCountry,
      asc(s.fingerprintedAt),
      desc(s.lastOkAt),
      asc(s.id),
    )
    .limit(limit)
    .all();
  const lastTurn = again.at(-1)?.at;
  const theirTurn =
    limit - keeps.length === 1 &&
    lastTurn !== undefined &&
    now - lastTurn >= LAST_PLACE_EVERY &&
    db.orm
      .select({ id: s.id })
      .from(s)
      .where(
        and(
          eligible([...keeps, ...looks]),
          gt(s.fingerprintedAt, new Date(lastTurn).toISOString()),
        ),
      )
      .limit(1)
      .get() !== undefined;
  const forNew = unasked[0]?.fingerprintedAt === null && !theirTurn ? 1 : 0;
  const chosen = [...keeps, ...looks.slice(0, limit - keeps.length - forNew)];
  chosen.push(...unasked.slice(0, limit - chosen.length));
  if (chosen.length === limit) return chosen;
  const rest = db.orm
    .select()
    .from(s)
    .where(eligible(chosen))
    .orderBy(...usual)
    .limit(limit - chosen.length)
    .all();
  return [...chosen, ...rest];
}
