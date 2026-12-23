// The SearchIntent in code (S§5.4, S§5.6 step 1), for the inputs that take no model and for a
// name when no model is configured. The orchestrator's ruling for the latter (the owner may
// overrule): the intent's product text is the typed text exactly (trimmed, white space collapsed);
// no rule infers a condition, a budget, a quantity or a second product from it; the two web
// searches are the text, and the text plus the country's name; what tiers 1-2 cannot confirm is
// shown unconfirmed. Fixed defaults, not inferences: conditions `new` (a retail search), both
// fulfilments, no must-have, no substitute, no budget.
import { normaliseGtin } from '@agentic-dasher/core';
import { type MinorUnitCurrency, PlannerOutput, SearchIntent } from '@agentic-dasher/shared';
import type { ListingRead, Market } from '@agentic-dasher/sources';
import { isPlainQuery } from './plain-query.ts';

/** Text a model or a page wrote, as SearchIntent's text fields take it (`modelText`). */
function intentText(raw: string | null | undefined, max: number): string | null {
  const text = (raw ?? '')
    .replace(/[\p{Sc}%％٪﹪‰]/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .split(/\s+/u)
    .filter(Boolean)
    .join(' ');
  const points = [...text];
  const cut = points.length > max ? points.slice(0, max).join('').trimEnd() : text;
  return cut === '' ? null : cut;
}

function base(market: Market, name: string): SearchIntent {
  return {
    kind: 'exact',
    name,
    brand: null,
    model: null,
    mustHave: [],
    substitutes: [],
    conditions: ['new'],
    packQuantity: null,
    fulfilment: ['delivery', 'pickup'],
    gtin: null,
    mpn: null,
    currency: market.currency as MinorUnitCurrency,
    location: { country: market.country, postalCode: null },
    budget: null,
  };
}

function valid(intent: SearchIntent): SearchIntent | null {
  const parsed = SearchIntent.safeParse(intent);
  return parsed.success ? parsed.data : null;
}

/** The intent's name for typed text: the text, with only what `modelText` refuses taken out. */
export function nameOf(text: string): string | null {
  return intentText(text, 200);
}

/** A name with no model configured, or a barcode alone (then with its GTIN). */
export function typedIntent(
  text: string,
  market: Market,
  gtin: string | null,
): SearchIntent | null {
  const name = nameOf(text);
  return name === null ? null : valid({ ...base(market, name), gtin });
}

/**
 * A URL alone: the product is what the shop's own page states (its title, brand, MPN and a GTIN
 * whose check digit holds), never a guess from the URL; for a listing a watch follows, what its
 * rows hold of the page (it is not read). With no title, the shop's host names it, and there is
 * nothing to search for elsewhere.
 */
export function readIntent(
  read: {
    readonly title: string | null;
    readonly identifiers: Pick<ListingRead['identifiers'], 'brand' | 'mpn' | 'gtin'>;
  } | null,
  host: string,
  market: Market,
): { readonly intent: SearchIntent; readonly searchable: boolean } | null {
  const title = intentText(read?.title, 200);
  const ids = read?.identifiers;
  const mpn = ids?.mpn?.trim() ? ids.mpn.trim().slice(0, 64) : null;
  const gtin = ids?.gtin ? normaliseGtin(ids.gtin) : null;
  const intent = valid({
    ...base(market, title ?? host),
    brand: intentText(ids?.brand, 100),
    mpn,
    gtin,
  });
  return intent === null ? null : { intent, searchable: title !== null };
}

/**
 * The planner's answer, checked: its own fields from the schema, and the rest set by code (no
 * budget, currency, location or identifier comes from a model, S§5.4). Null when it fails.
 */
export function plannedIntent(
  answer: unknown,
  market: Market,
): { readonly intent: SearchIntent; readonly queries: readonly string[] } | null {
  const parsed = PlannerOutput.safeParse(answer);
  if (!parsed.success) return null;
  const intent = valid({ ...base(market, parsed.data.intent.name), ...parsed.data.intent });
  return intent === null ? null : { intent, queries: parsed.data.queries };
}

/**
 * A text as a search sends it, to the web search, the Catalog and a shop's own search alike: control
 * and invisible characters as spaces, white space collapsed. So what `plainName` judges is what each
 * of them gets, and no shop can read a host in it that the check did not see.
 */
export function sentText(text: string): string {
  return text
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * What is sent for a name the person did not write (the planner's, or a pasted page's title), or
 * null when it is not plain text beside what they did: a link, a search operator, a host that is in
 * none of `written` (plain-query.ts).
 */
export function plainName(name: string, written: readonly string[]): string | null {
  const sent = sentText(name);
  return isPlainQuery(sent, written) ? sent : null;
}

/** The country's name in the user's language (S§5.6 step 2: "name + country"). */
export function countryName(market: Market): string {
  for (const locale of [market.language, 'en']) {
    try {
      const name = new Intl.DisplayNames([locale], { type: 'region' }).of(market.country);
      if (name !== undefined && name !== market.country) return name;
    } catch {
      // An unknown locale: try the next.
    }
  }
  return market.country;
}

/** S§5.6 step 2: two web searches, the text and the text plus the country's name. */
export function webQueries(text: string, market: Market): readonly string[] {
  return [text, `${text} ${countryName(market)}`];
}
