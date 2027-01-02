// The reader of Walmart's embedded data (S§5.2 "Walmart's embedded data"). walmart.com states a
// product's price only in the JSON its page carries for its own scripts (`<script
// id="__NEXT_DATA__">`, the record at props.pageProps.initialData.data.product); walmart.ca carries
// the same record beside its JSON-LD. Seen on eight pages on 2027-01-02. The ladder asks this reader
// only for a page no other method read or refused for (read/ladder.ts).
//
// The record is the shop's own and undocumented, so every rule here fails closed: what the record
// does not settle is a refusal, never a guess.
//
// 1. The page is an item page of walmart.com or walmart.ca, and the item number in the address asked
//    and in the one the page came from is the record's `usItemId`. Nothing outside that record is
//    read: the page holds sponsored and similar items too.
// 2. The link may ask for a condition (`conditionGroupCode`) or name an offer or a seller; the
//    record must be of that one. A VariantSelector must match the item, as in product.ts; an option
//    that repeats one of those parameters of the link is settled by the check of the link.
// 3. Each variant has an item number and an address of its own. Where the record lists variants, the
//    options marked as chosen, the chosen ids and the item's entry must name the same variant.
// 4. The offer is the one the record names as chosen; with several offers and none named, none is.
// 5. The price is `priceInfo.currentPrice`. What repeats it (the texts shown, the chosen offer's
//    entry, the chosen variant's) must state the same figure, and a text shown must be the money and
//    nothing else but "Now" before it. An entry of the chosen offer or variant that states no price
//    is refused. So is an average for goods sold by weight, a price per another unit, for members or
//    businesses, or one the shop shows with a condition. `wasPrice` is a claim; no other figure is
//    looked at.
// 6. Stock and condition are what every place that states them agrees on. Stock that disagrees is
//    unknown; a condition that disagrees is refused, and so is an item said not to be new in words
//    this reader does not know, as an unknown condition is searched like a new one. `conditionType`
//    is not read: it says "New" on a restored phone.
//
// A pure function of the page and the request.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { Availability, Condition, RawCandidate } from '@agentic-dasher/shared';
import type { NoReadReason, ReadRequest } from '../read/contract.ts';
import { titleText } from '../read/title.ts';
import { guarded } from './guard.ts';
import { HTML_LIMITS } from './html.ts';
import { type JsonValue, parseLenientJson } from './json.ts';
import { figureText, readAmountIn, readPrice } from './money.ts';
import { cleanText, identifier, isNode, list, type Node, prop, scalar } from './nodes.ts';
import { type PageContext, pageContext } from './page.ts';
import type { DocumentReading } from './product.ts';
import { parseUrl } from './urls.ts';
import { PageRefusal } from './work.ts';

/** Past either limit the page is not read (work.ts). The pages seen hold 18,775 values, 25 deep. */
export const WALMART_LIMITS = { nodes: 300_000, depth: 64 } as const;

const CONFIDENCE = { selected: 0.6, other: 0.2, reference: 0.1 } as const;
const HOSTS: ReadonlySet<string> = new Set(['walmart.com', 'walmart.ca']);
const ITEM_PATH = /^\/(?:[a-z]{2}\/)?ip\/(?:[^/]+\/)?([A-Za-z0-9]{1,32})\/?$/;
const CONDITION_PARAM = 'conditiongroupcode';
const OFFER_PARAM = /offer|seller/;
/** A price as the pages show it ("$36.97", "Now $102.68"), and as their data writes it. */
const SHOWN = /^(?:Now )?\$(\d{1,3}(?:,\d{3})+|\d+)(\.\d{2})?$/;
const WRITTEN = /^(\d+)(\.\d+)?$/;
/** Characters of a figure; a longer one is no price. */
const FIGURE_CHARS = 32;
const NOT_READ: DocumentReading = { outcome: { kind: 'not_applicable' }, unconfirmed: false };

/** The record's own words for a condition (`groupText`), lower case. */
const CONDITIONS: Readonly<Record<string, Condition>> = {
  new: 'new',
  restored: 'refurbished',
  refurbished: 'refurbished',
  'open box': 'open_box',
  used: 'used',
  'pre-owned': 'used',
};

/** What ends the read of the record: a refusal with its reason. */
class Refused extends Error {
  readonly reason: NoReadReason;
  readonly unconfirmed: boolean;
  constructor(reason: NoReadReason, detail: string, unconfirmed = false) {
    super(detail);
    this.reason = reason;
    this.unconfirmed = unconfirmed;
  }
}

/** The shop and the item number an address names; null when it is no item page. */
function itemAddress(raw: string): { readonly shop: string; readonly item: string } | null {
  const url = parseUrl(raw, '');
  if (url === null) return null;
  const shop = url.hostname.toLowerCase().replace(/^www\./, '');
  const item = ITEM_PATH.exec(url.pathname)?.[1];
  return HOSTS.has(shop) && item !== undefined ? { shop, item } : null;
}

function child(value: JsonValue | undefined, ...path: readonly string[]): Node | null {
  let at = value;
  for (const key of path) at = isNode(at) ? prop(at, key) : undefined;
  return isNode(at) ? at : null;
}

const text = (node: Node | null, key: string): string | null =>
  node === null ? null : scalar(prop(node, key));
const lower = (s: string): string => s.trim().toLowerCase();

/** A yes or no, also when written as text; null when the data does not say. */
function flag(node: Node | null, key: string): boolean | null {
  const value = node === null ? undefined : prop(node, key);
  if (typeof value === 'boolean') return value;
  const word = lower(scalar(value) ?? '');
  return word === 'true' ? true : word === 'false' ? false : null;
}
const isTrue = (node: Node | null, key: string): boolean => flag(node, key) === true;

/** The chosen variant's entry among the variants; null when the record lists none. */
const ownVariant = (record: Node): Node | null =>
  child(record, 'variantsMap', text(record, 'id') ?? '');

/** The page's product record, or null when the page has none (or two scripts of the name). */
function recordOf(ctx: PageContext): Node | null {
  const [body, ...more] = ctx.facts.nextData;
  if (body === undefined || more.length > 0) return null;
  if (body.length > HTML_LIMITS.nextDataChars)
    throw new PageRefusal('the page was not read: its embedded data is too large');
  const parsed = parseLenientJson(body, {
    maxDepth: WALMART_LIMITS.depth,
    maxNodes: WALMART_LIMITS.nodes,
  });
  if (!parsed.ok) {
    if (parsed.limited)
      throw new PageRefusal(
        'the page was not read: its embedded data is nested too deep or too large',
      );
    return null;
  }
  return child(parsed.value, 'props', 'pageProps', 'initialData', 'data', 'product');
}

/** Rule 1 and the address's half of rule 2. */
function checkAddress(record: Node, ctx: PageContext): string {
  const at = itemAddress(ctx.page.finalUrl);
  const asked = itemAddress(ctx.request.url);
  const item = text(record, 'usItemId');
  if (at === null || item === null || at.item !== item)
    throw new Refused('variant_not_found', 'the embedded data is not of the item in the address');
  if (asked === null || asked.item !== item || asked.shop !== at.shop)
    throw new Refused('variant_not_found', 'the address asked does not name the item of the page');

  const condition = text(child(record, 'conditionV2'), 'groupCode');
  const offers = ['offerId', 'sellerId', 'catalogSellerId'].map((k) => text(record, k));
  for (const [name, value] of parseUrl(ctx.request.url, '')?.searchParams ?? []) {
    const key = lower(name);
    if (key === CONDITION_PARAM && value.trim() !== condition)
      throw new Refused('variant_not_found', 'the link asks for another condition than the page');
    if (OFFER_PARAM.test(key) && !offers.includes(value.trim()))
      throw new Refused('variant_not_found', 'the link names another offer than the page');
  }
  return item;
}

/** Rule 3: the options of the item, as the shop names them. Empty when it has no variants. */
function optionsOf(record: Node): Record<string, string> {
  const unsettled = (why: string) => new Refused('variant_not_found', `the variants: ${why}`);
  const criteria = list(prop(record, 'variantCriteria'));
  const chosen = list(prop(record, 'selectedVariantIds')).map(scalar);
  if (criteria.length === 0) {
    const listed = Object.keys(child(record, 'variantsMap') ?? {});
    const others = listed.some((id) => id !== text(record, 'id'));
    if (chosen.length > 0 || others || text(record, 'classType') === 'VARIANT')
      throw unsettled('the item is one of several and the options are not stated');
    return {};
  }
  const own = ownVariant(record);
  if (own === null || text(own, 'usItemId') !== text(record, 'usItemId'))
    throw unsettled('the item is not among them');
  const ids = new Set(chosen);
  const ownIds = new Set(list(prop(own, 'variants')).map(scalar));
  if (ids.size !== criteria.length || ownIds.size !== ids.size)
    throw unsettled('an option is not chosen');
  const options: Record<string, string> = {};
  for (const criterion of criteria) {
    const name = cleanText(text(isNode(criterion) ? criterion : null, 'name'), 100);
    const selected = list(isNode(criterion) ? prop(criterion, 'variantList') : undefined).filter(
      (v): v is Node => isNode(v) && isTrue(v, 'selected'),
    );
    const only = selected.length === 1 ? (selected[0] as Node) : null;
    const id = text(only, 'id');
    const value = cleanText(text(only, 'name'), 200);
    if (name === null || value === null || id === null || !ids.has(id) || !ownIds.has(id))
      throw unsettled('the chosen options do not name this item');
    options[name] = value;
  }
  if (Object.keys(options).length !== criteria.length)
    throw unsettled('two options have the same name');
  return options;
}

/** True when the option repeats a parameter of the address asked that checkAddress has accepted. */
function checkedInAddress(name: string, value: string, ctx: PageContext): boolean {
  return (
    OFFER_PARAM.test(lower(name)) &&
    parseUrl(ctx.request.url, '')?.searchParams.getAll(name).includes(value) === true
  );
}

/** The selector's half of rule 2. */
function checkSelector(
  record: Node,
  options: Readonly<Record<string, string>>,
  ctx: PageContext,
): void {
  const sel = ctx.request.variant;
  if (sel === null) return;
  const among = (asked: string | undefined, ...keys: string[]) => {
    if (asked === undefined) return;
    if (!keys.some((k) => lower(text(record, k) ?? '') === lower(asked)))
      throw new Refused('variant_not_found', 'the selector names another item than the page');
  };
  among(sel.variantId, 'usItemId', 'id');
  among(sel.sku, 'usItemId', 'id');
  among(sel.code, 'upc', 'model', 'manufacturerProductId');
  const named = new Map(Object.entries(options).map(([k, v]) => [lower(k), v]));
  named.set(CONDITION_PARAM, text(child(record, 'conditionV2'), 'groupCode') ?? '');
  for (const [name, value] of Object.entries(sel.options ?? {})) {
    const stated = named.get(lower(name));
    if (stated === undefined && checkedInAddress(name, value, ctx)) continue;
    if (stated === undefined)
      throw new Refused('variant_not_found', 'the page has no such option to check', true);
    if (lower(stated) !== lower(value))
      throw new Refused('variant_not_found', 'the selector names another variant than the page');
  }
}

/** Rule 4: the chosen offer's entry among the offers by condition; null where the shop lists none. */
function ownOffer(record: Node): Node | null {
  const unsettled = () =>
    new Refused('multiple_prices', "several offers, and the page's own is not certain");
  const id = text(record, 'offerId');
  const selected = text(record, 'selectedOfferId');
  if (id === null || (selected !== null && selected !== id)) throw unsettled();
  const offersToBuy = text(record, 'transactableOfferCount') ?? '0';
  const otherOffers = text(record, 'additionalOfferCount') ?? '0';
  if (selected === null && !(/^[01]$/.test(offersToBuy) && otherOffers === '0')) throw unsettled();
  const offers = list(prop(record, 'conditionOffers'));
  if (offers.length === 0) return null;
  const own = offers.filter((o): o is Node => isNode(o) && text(o, 'offerId') === id);
  if (own.length !== 1) throw unsettled();
  return own[0] as Node;
}

/** Rule 6, the condition. */
function conditionOf(record: Node, offer: Node | null): Condition {
  const known = new Set<Condition>();
  const own = ownVariant(record);
  const stated = [child(record, 'conditionV2'), child(offer, 'condition'), child(own, 'condition')];
  for (const words of stated) {
    const said = text(words, 'groupText') ?? text(words, 'text');
    if (said === null) continue;
    const key = lower(said);
    const condition = Object.hasOwn(CONDITIONS, key) ? CONDITIONS[key] : undefined;
    if (condition === undefined)
      throw new Refused('no_price', 'the item is in a condition this reader does not know');
    known.add(condition);
  }
  const flags = [record, offer, own].map((n) => flag(n, 'isConditionNew'));
  if (flags.includes(true)) known.add('new');
  // `isPreowned` is false on a restored phone too, so only a yes says something.
  const notNew = flags.includes(false) || isTrue(record, 'isPreowned');
  const [condition = 'unknown'] = known;
  if (known.size > 1 || (notNew && (condition === 'new' || condition === 'unknown')))
    throw new Refused('no_price', 'the data does not settle the condition of the item');
  return condition;
}

const STOCK: Readonly<Record<string, Availability>> = { IN_STOCK: 'in', OUT_OF_STOCK: 'out' };

/** Rule 6, the stock: in or out, and not for one store's own shelf. */
function availabilityOf(record: Node, offer: Node | null): Availability {
  const stated = text(record, 'availabilityStatus');
  const repeats = [
    text(record, 'itemPageAvailabilityStatus'),
    text(child(record, 'availabilityStatusV2'), 'value'),
    text(child(offer, 'availabilityStatus'), 'value'),
    text(ownVariant(record), 'availabilityStatus'),
  ];
  if (stated === null || repeats.some((r) => r !== null && r !== stated)) return 'unknown';
  if (isTrue(child(record, 'preOrder'), 'isPreOrder')) return 'unknown';
  if (text(record, 'offerType') === 'STORE_ONLY') return 'unknown';
  return Object.hasOwn(STOCK, stated) ? (STOCK[stated] as Availability) : 'unknown';
}

/** The second half of rule 5: why the current price is not what one item costs anybody. */
function checkTerms(record: Node, info: Node): void {
  const codes = child(info, 'priceDisplayCodes');
  const no = (why: string) => new Refused('no_price', why);
  const unit = text(record, 'salesUnit');
  if (isTrue(codes, 'finalCostByWeight') || (unit !== null && unit !== 'EACH'))
    throw no('the item is sold by weight or measure: the figure is an average');
  const type = text(codes, 'priceDisplayType');
  if (
    text(codes, 'priceDisplayCondition') !== null ||
    text(codes, 'submapType') !== null ||
    (type !== null && type !== 'UNKNOWN')
  )
    throw no('the shop shows the price with a condition');
  if (isTrue(codes, 'isB2BPrice')) throw no('the price is for businesses');
  if (isTrue(record, 'isEarlyAccessItem') || isTrue(record, 'earlyAccessEvent'))
    throw no('the price is for members');
  if (isTrue(record, 'buyBoxSuppression')) throw no('the shop shows no price to buy at');
  const range = child(info, 'priceRange');
  if (text(range, 'minPrice') !== null || text(range, 'maxPrice') !== null)
    throw new Refused('multiple_prices', 'the item states a price range');
}

/** One statement of the item's price: its value, and the currency stated beside it, if any. */
interface Statement {
  readonly value: JsonValue | undefined;
  /** A text the page shows, not a figure for its scripts. */
  readonly isShown: boolean;
  readonly currency: string | null;
}

/** What a `currentPrice`, or an offer's `price`, states: the figure, then the texts shown. */
function statementsOf(price: Node | null, reduced: JsonValue | undefined): Statement[] {
  const at = (key: string) => (price === null ? undefined : prop(price, key));
  const currency = text(price, 'currencyUnit');
  const others = [at('variantPriceString'), at('priceDisplay'), reduced];
  return [
    { value: at('price'), isShown: false, currency },
    { value: at('priceString'), isShown: true, currency },
    ...others
      .filter((value) => figureText(value).kind !== 'none')
      .map((value) => ({ value, isShown: true, currency })),
  ];
}

/**
 * The figure's digits, so that "1299.5" and "$1,299.50" are equal; null when it is no such text, or
 * longer than any price: dropping the zeros at its end costs the square of its length.
 */
function digitsOf(figure: string, isShown: boolean): string | null {
  const m = figure.length > FIGURE_CHARS ? null : (isShown ? SHOWN : WRITTEN).exec(figure);
  if (m === null) return null;
  const whole = (m[1] as string).replaceAll(',', '').replace(/^0+(?=\d)/, '');
  const fraction = (m[2] ?? '').replace(/\.?0+$/, '');
  return whole + fraction;
}

/** A figure as text for the candidate list. */
function shown(value: JsonValue | undefined): string | null {
  const f = figureText(value);
  return (
    (f.kind === 'text' ? f.text : f.kind === 'invalid' ? f.shown : null)?.slice(0, 256) ?? null
  );
}

function readRecord(record: Node, ctx: PageContext, figures: RawCandidate[]): DocumentReading {
  const info = child(record, 'priceInfo');
  const current = child(info, 'currentPrice');
  const was = child(info, 'wasPrice');
  const keep = (value: JsonValue | undefined, confidence: number) => {
    const figure = shown(value);
    if (figure !== null) figures.push({ method: 'adapter', confidence, value: figure });
  };
  if (current !== null) keep(prop(current, 'price'), CONFIDENCE.other);
  if (was !== null && shown(prop(was, 'price')) !== figures[0]?.value)
    keep(prop(was, 'price'), CONFIDENCE.reference);

  const item = checkAddress(record, ctx);
  const options = optionsOf(record);
  checkSelector(record, options, ctx);
  const offer = ownOffer(record);
  const condition = conditionOf(record, offer);
  if (info === null || current === null)
    throw new Refused('no_price', 'the item states no current price');
  checkTerms(record, info);

  const declared = text(current, 'currencyUnit');
  const amountOf = (stated: Statement) => {
    const f = figureText(stated.value);
    if (f.kind === 'none') throw new Refused('no_price', 'the item states no current price');
    if (f.kind === 'invalid') throw new Refused('unreadable_price', 'a price that is not a figure');
    const r = readPrice(f.text, stated.currency ?? declared, ctx);
    if (r.kind === 'refused') throw new Refused(r.reason, r.detail);
    const digits = digitsOf(f.text, stated.isShown);
    if (digits === null)
      throw new Refused('unreadable_price', 'a price with other words than its figure');
    // The digits count too: an amount in an unknown currency has nothing else to compare.
    return { price: r, key: `${r.kind === 'amount' ? r.currency : '?'}:${digits}` };
  };
  const { price, key } = amountOf({
    value: prop(current, 'price'),
    isShown: false,
    currency: declared,
  });
  const own = ownVariant(record);
  const ownInfo = child(own, 'priceInfo');
  const statements = [
    ...statementsOf(current, prop(info, 'priceReducedDisplay')),
    ...(offer === null ? [] : statementsOf(child(offer, 'price'), undefined)),
    ...(own === null
      ? []
      : statementsOf(
          child(ownInfo, 'currentPrice'),
          ownInfo === null ? undefined : prop(ownInfo, 'priceReducedDisplay'),
        )),
  ];
  if (statements.some((s) => amountOf(s).key !== key))
    throw new Refused('multiple_prices', "the item's price is stated in two figures");

  const wasText = shown(was === null ? undefined : prop(was, 'price'));
  const wasCurrency = text(was, 'currencyUnit');
  const gtin = identifier(text(record, 'upc'));
  const number = identifier(text(record, 'manufacturerProductId'));
  const [first, ...rest] = figures;
  return {
    outcome: {
      kind: 'read',
      read: {
        method: 'adapter',
        rung: 'http',
        title: cleanText(titleText(text(record, 'name')), 500) ?? ctx.fallbackTitle,
        identifiers: {
          brand: cleanText(text(record, 'brand'), 256),
          gtin,
          // Sellers type the barcode here too, and among variants the number is the whole group's.
          mpn: number === gtin || Object.keys(options).length > 0 ? null : number,
          sku: item,
          externalId: null,
        },
        variant: options,
        condition,
        currency: price.kind === 'amount' ? price.currency : 'unknown',
        sticker: price.kind === 'amount' ? price.minor : null,
        referenceClaimed:
          price.kind === 'amount' &&
          wasText !== null &&
          (wasCurrency === null || wasCurrency === price.currency)
            ? readAmountIn(wasText, price.currency, ctx, false)
            : null,
        coupon: null,
        memberPrice: null,
        shipping: null,
        shippingStatus: 'unknown',
        taxIncluded: null,
        unitPrice: null,
        unit: null,
        availability: availabilityOf(record, offer),
        candidates:
          first === undefined ? [] : [{ ...first, confidence: CONFIDENCE.selected }, ...rest],
      },
    },
    unconfirmed: false,
  };
}

export function readWalmart(request: ReadRequest, page: PageResponse): DocumentReading {
  if (itemAddress(page.finalUrl) === null) return NOT_READ;
  return guarded('adapter', page, () => {
    const ctx = pageContext(request, page);
    const record = recordOf(ctx);
    if (record === null) return NOT_READ;
    const figures: RawCandidate[] = [];
    try {
      return readRecord(record, ctx, figures);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return {
        outcome: {
          kind: 'no_read',
          method: 'adapter',
          reason: error.reason,
          detail: error.message,
          candidates: figures,
          fetch: null,
        },
        unconfirmed: error.unconfirmed,
      };
    }
  });
}
