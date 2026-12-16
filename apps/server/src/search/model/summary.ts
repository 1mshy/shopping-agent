// The summary's placeholders (S§2.1, S§5.6 step 7, P2-6c). The model writes wording around named
// placeholders; code turns its reply into segments and fills every value from the ranked result.
// A summary is absent (null) when it names a placeholder that is unknown or that this result cannot
// fill, holds a brace that is not a placeholder, or holds a figure in its text (a decimal digit in
// any script, or a number word), or when a text piece is not model text (a currency or percent
// sign): no figure the model wrote can reach a segment.
import type { SearchResult } from '@agentic-dasher/core';
import type { SummarySegment } from '@agentic-dasher/shared';
import { z } from 'zod';

/** The reply the summary prompt asks for. */
export const SUMMARY_REPLY = z.strictObject({ summary: z.string().min(1).max(400) });

export const PLACEHOLDERS = {
  price: 'the lowest verified price among the offers checked',
  store: 'the store that has that price',
  stores: 'how many stores had an offer that qualified',
  exact_offers: 'how many offers are the exact product',
  offers: 'how many offers were found in all',
} as const;
export type Placeholder = keyof typeof PLACEHOLDERS;

const NUMBER_WORDS =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|dozen|half|single|double|twice|thrice|once)\b/iu;
/** Any number character (`\p{N}`: digits, ½, ①, Roman numerals), a currency or percent sign, a brace. */
const FORBIDDEN_TEXT = /[\p{N}\p{Sc}%％٪﹪‰{}]/u;

/** The value of each placeholder this result can fill, by code. */
export function fills(result: SearchResult): Partial<Record<Placeholder, SummarySegment>> {
  const rows = [
    ...result.groups.exact,
    ...result.groups.substitute,
    ...result.groups.used,
    ...result.apart,
  ];
  const out: Partial<Record<Placeholder, SummarySegment>> = {
    exact_offers: { kind: 'count', n: result.groups.exact.length },
    offers: { kind: 'count', n: rows.length },
  };
  const h = result.headline;
  const row = h === null ? undefined : rows.find((r) => r.listingId === h.listingId);
  if (h !== null && row !== undefined && row.price !== null && row.observationId !== null) {
    out.price = { kind: 'money', observationId: row.observationId, amount: row.price };
    out.store = { kind: 'store', host: row.host };
    out.stores = { kind: 'count', n: h.qualifiedStores };
  }
  return out;
}

/** What the model is told: the placeholders it may use and figure-free facts about the result. */
export function summaryFacts(result: SearchResult): string {
  const can = fills(result);
  const placeholders = Object.fromEntries(
    (Object.keys(can) as Placeholder[]).map((p) => [`{${p}}`, PLACEHOLDERS[p]]),
  );
  return JSON.stringify({
    placeholders,
    lowestVerifiedPriceFound: result.headline !== null,
    exactOffersFound: result.groups.exact.length > 0,
    substitutesFound: result.groups.substitute.length > 0,
    usedOffersFound: result.groups.used.length > 0,
  });
}

/** The reply as segments with every value filled by code; null when it cannot stand. */
export function toSegments(reply: string, result: SearchResult): SummarySegment[] | null {
  const can = fills(result);
  const segments: SummarySegment[] = [];
  const pattern = /\{([a-z_]{1,40})\}/gu;
  let at = 0;
  const text = (piece: string): boolean => {
    if (piece === '') return true;
    if (FORBIDDEN_TEXT.test(piece) || NUMBER_WORDS.test(piece) || piece.length > 500) return false;
    // Kept as written, white space included, so the UI can join the segments.
    segments.push({ kind: 'text', text: piece });
    return true;
  };
  for (const m of reply.matchAll(pattern)) {
    if (!text(reply.slice(at, m.index))) return null;
    const value = Object.hasOwn(can, m[1] as string) ? can[m[1] as Placeholder] : undefined;
    if (value === undefined) return null;
    segments.push(value);
    at = m.index + m[0].length;
  }
  if (!text(reply.slice(at))) return null;
  if (segments.length === 0 || segments.length > 64) return null;
  return segments;
}
