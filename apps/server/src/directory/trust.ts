import { lookalikeReferences } from '@agentic-dasher/core';
import { type Database, schema } from '@agentic-dasher/db';
import type { TrustTier } from '@agentic-dasher/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { parse } from 'tldts';

/** Initial trust for a newly discovered host. Intake's ON CONFLICT preserves all owner decisions. */
export function initialStoreTrust(
  db: Database,
  host: string,
): { tier: TrustTier; reasons: string[] } {
  const ranked = trancoReason(db.orm, host);
  const tranco = ranked ? [ranked] : [];
  const refs = lookalikeReferences(host);
  if (refs.length) {
    const s = schema.store;
    // Exact candidate keys use the existing (host, market_prefix) index. An unverified
    // shop, a country-pack entry or a successful price read alone is never a reference.
    const bare = host
      .toLowerCase()
      .replace(/\.$/, '')
      .replace(/^www\./, '');
    const ownHosts = [bare, `www.${bare}`, `${bare}.`, `www.${bare}.`];
    const spellings = [...ownHosts, ...refs.flatMap((ref) => [ref, `${ref}.`])];
    const known = db.orm
      .selectDistinct({ host: s.host })
      .from(s)
      .where(and(inArray(s.host, spellings), eq(s.trustTier, 'known')))
      .orderBy(asc(s.host))
      .all();
    const first = known[0];
    if (first && !known.some((row) => ownHosts.includes(row.host)))
      return {
        tier: 'caution',
        reasons: [`Hostname resembles known storefront ${first.host}`, ...tranco],
      };
  }
  return { tier: 'unverified', reasons: tranco };
}

/** Reads that work on the database and inside one of its transactions alike. */
type Reader = Pick<Database['orm'], 'select'>;

/**
 * The pay-level domain a Tranco list ranks a store host under: its registrable domain in the ICANN
 * section of the public suffix list, as Tranco builds the list (PY22J ranks myshopify.com and no
 * name under it). A host on a private suffix, a platform's shared domain, has none: the
 * platform's rank says nothing about one storefront on it.
 */
export function trancoDomain(host: string): string | null {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (!/^[a-z0-9.-]+$/.test(name)) return null;
  const parsed = parse(name, {
    allowPrivateDomains: true,
    extractHostname: false,
    validateHostname: true,
  });
  return parsed.isIcann && !parsed.isPrivate && !parsed.isIp ? parsed.domain : null;
}

/** A reason as `trancoReason` words it. Any other reason belongs to another signal or the owner. */
const TRANCO_REASON =
  /^\S+ is in the Tranco top 1M \(rank \d+, list [A-Z0-9]+ of \d{4}-\d{2}-\d{2}\)$/;

/**
 * What the local Tranco list says about store hosts, as a trust reason naming the rank, the list
 * and the day it was generated; null when no list is imported or it does not rank the host's
 * domain. One indexed lookup per host, with one prepared statement: the list stays on disk. A
 * rank changes no tier (S§5.5 names Tranco as a signal and gives it no rule), and absence from
 * the list is no reason either way.
 */
export function trancoLookup(db: Reader): (host: string) => string | null {
  const list = db.select().from(schema.trancoList).get();
  if (!list) return () => null;
  const rank = db
    .select({ rank: schema.trancoRank.rank })
    .from(schema.trancoRank)
    .where(eq(schema.trancoRank.domain, sql.placeholder('domain')))
    .prepare();
  return (host) => {
    const domain = trancoDomain(host);
    const ranked = domain ? rank.get({ domain }) : undefined;
    return ranked
      ? `${domain} is in the Tranco top 1M (rank ${ranked.rank}, list ${list.listId} of ${list.listDate})`
      : null;
  };
}

/** `trancoLookup` for one host. */
export function trancoReason(db: Reader, host: string): string | null {
  return trancoDomain(host) ? trancoLookup(db)(host) : null;
}

/**
 * A store's reasons with its Tranco reason replaced by `reason`, or dropped when that is null.
 * Null when nothing changes, or when the stored reasons are not a list.
 */
export function updateTrancoReason(reasons: unknown, reason: string | null): unknown[] | null {
  if (!Array.isArray(reasons)) return null;
  const others = reasons.filter((r) => typeof r !== 'string' || !TRANCO_REASON.test(r));
  const held = reasons.length - others.length;
  if (reason ? held === 1 && reasons.includes(reason) : held === 0) return null;
  return reason ? [...others, reason] : others;
}
