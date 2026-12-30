// A bounded inspection of the already parsed storefront home. Only four booleans leave
// this module. Merchant addresses, legal names, free text and link URLs are never retained.
import { attribute, type Node, type VisibleOptions, visibleNodes } from './visible.ts';

// Text kept for screen readers only is not shown, so it cannot vouch for a store.
const SHOWN: VisibleOptions = { skipScreenReaderText: true };

function shortText(el: Node): string {
  let text = '';
  const nodes = visibleNodes(el, 80, SHOWN);
  for (let next = nodes.next(); ; next = nodes.next()) {
    if (next.done) return next.value ? text.replace(/\s+/g, ' ').trim() : '';
    const node = next.value;
    if (node.nodeName === '#text' && 'value' in node) {
      if (text.length + node.value.length > 320) return '';
      text += ` ${node.value}`;
    }
  }
}
const returns =
  /^(?:returns?(?:\s+(?:and|&)\s+(?:refunds?|exchanges?))?(?: policy)?|refund(?: and return)? policy|politique de retour|rückgaberecht)$/iu;
const imprint = /^(?:imprint|impressum|legal notice|mentions légales)$/iu;

const prepaidEn = String.raw`prepayment only|(?:we (?:accept|require) |we only accept )?(?:advance payment|prepayment)(?: by bank transfer)? only|we only accept (?:advance payment|prepayment)(?: by bank transfer)?|payment in advance (?:by bank transfer )?only`;
const prepaidDe = String.raw`(?:(?:be)?zahlung |lieferung |versand |wir (?:akzeptieren|liefern) )?(?:nur|ausschließlich) (?:per |gegen |über |via )?vor(?:aus)?kasse(?: (?:per |via )?(?:bank)?überweisung| \((?:bank)?überweisung\))?(?: möglich)?`;
const advance = String.raw`(?:prépaiement|paiement (?:d['’]avance|anticipé|à l['’]avance))`;
const prepaidFr = String.raw`(?:nous acceptons )?uniquement (?:le |par |en )?${advance}|${advance}(?: par virement(?: bancaire)?)? uniquement`;
const prepaid = new RegExp(String.raw`^(?:${prepaidEn}|${prepaidDe}|${prepaidFr})[.!]?$`, 'iu');
// A cheap first look: only text containing one of these words can start a statement.
const prepaidWord = /prepay|vor(?:aus)?kasse|prépaiement|advance|avance|anticip/iu;

const cased = (...words: string[]) =>
  words.flatMap((w) => [w, w.charAt(0).toUpperCase() + w.slice(1), w.toUpperCase()]).join('|');
const streetType = String.raw`(?:${cased('street', 'st', 'road', 'rd', 'avenue', 'ave', 'boulevard', 'blvd', 'lane', 'ln', 'drive', 'dr', 'way', 'court', 'ct', 'place', 'crescent', 'highway', 'hwy')})\.?`;
const streetName = String.raw`(?:\p{Lu}[\p{L}'’.-]*|\d{1,3}(?:st|nd|rd|th))`;
const streets = [
  // 428 Market Street, 350 5th Avenue, 100-1234 Main St: a house number that does not continue
  // another number (a phone number), then capitalised name words and the street type.
  new RegExp(
    String.raw`(?<!\d[\s.]?)\b\d{1,5}[A-Za-z]?\s+(?:${streetName}\s+){1,4}${streetType}(?!\p{L})`,
    'u',
  ),
  // Main Street 12
  new RegExp(String.raw`\b\p{Lu}[\p{L}'’-]*\s+${streetType}\s+\d{1,5}[A-Za-z]?\b`, 'u'),
  // Hauptstraße 12, Berliner Str. 4a
  /\b\p{Lu}[\p{L}-]*(?:straße|strasse|str\.|weg|allee|platz|gasse|\s(?:Straße|Strasse|Str\.|Weg|Allee|Platz|Gasse))\s*\d{1,4}\s?[a-z]?\b/u,
  // 12 rue de la Paix, 10, avenue Victor Hugo
  new RegExp(
    String.raw`\b\d{1,4}(?:\s?(?:bis|ter))?,?\s+(?:${cased('rue', 'avenue', 'boulevard', 'bd', 'chemin', 'place', 'allée', 'impasse', 'quai', 'route')})\s+\p{L}`,
    'u',
  ),
];

// The policy links and statements sit in the footer, after the menus and product tiles, so the
// walk covers the whole visible page a fingerprint accepts (its body cap is 512 KiB).
const LIMITS = {
  nodes: 50_000,
  links: 2_000,
  addresses: 500,
  prepaidTexts: 500,
  climb: 8,
} as const;

const inline = new Set([
  'a',
  'abbr',
  'b',
  'bdi',
  'bdo',
  'cite',
  'code',
  'data',
  'dfn',
  'em',
  'font',
  'i',
  'kbd',
  'label',
  'mark',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'sup',
  'time',
  'u',
  'var',
]);
function neighbours(node: Node): (Node | undefined)[] {
  const parent = 'parentNode' in node ? node.parentNode : null;
  if (!parent) return [];
  const siblings: readonly Node[] = parent.childNodes;
  const i = siblings.indexOf(node);
  return [siblings[i - 1], siblings[i + 1]];
}
const runningText = (n: Node | undefined) =>
  n !== undefined && n.nodeName === '#text' && 'value' in n && n.value.trim() !== '';
/** A text node with only line breaks, blocks or nothing beside it: a line of its own. */
const ownLine = (text: Node) =>
  neighbours(text).every(
    (n) =>
      n === undefined ||
      (n.nodeName === '#text' ? !runningText(n) : n.nodeName === '#comment') ||
      ('tagName' in n && (n.tagName === 'br' || !inline.has(n.tagName))),
  );

/**
 * Whether a visible text node belongs to a whole prepayment-only statement: its own line in a
 * block, the nearest block around it, or an inline element between the two that no sentence runs
 * into. "<b>Prepayment only</b> for custom orders" states no such thing.
 */
function statesPrepayment(text: Node): boolean {
  const parent = 'parentNode' in text ? text.parentNode : null;
  if (
    parent &&
    'tagName' in parent &&
    !inline.has(parent.tagName) &&
    'value' in text &&
    prepaid.test(text.value.replace(/\s+/g, ' ').trim()) &&
    ownLine(text)
  )
    return true;
  let el = parent;
  let matched = false;
  for (let depth = 0; el && 'tagName' in el && depth < LIMITS.climb; depth++) {
    const block = !inline.has(el.tagName);
    if (!matched) {
      const phrase = shortText(el);
      if (!phrase) return false; // too long, and every element around it is longer still
      matched = prepaid.test(phrase);
      if (!matched && block) return false; // the nearest block decides
    }
    if (matched) {
      if (block) return true;
      if (neighbours(el).some(runningText)) return false;
    }
    el = el.parentNode;
  }
  return false;
}

export interface StorefrontTrustSignals {
  returnPolicy: boolean;
  imprint: boolean;
  postalAddress: boolean;
  prepaymentOnly: boolean;
}

export function storefrontLocale(pathname: string): string {
  return pathname.match(/^\/([a-z]{2}(?:-[a-z]{2})?)(?:\/|$)/i)?.[1]?.toLowerCase() ?? '';
}

export function inspectStorefront(
  doc: Node,
  page: URL,
  baseHref: string | null,
): StorefrontTrustSignals {
  const signals = {
    returnPolicy: false,
    imprint: false,
    postalAddress: false,
    prepaymentOnly: false,
  };
  // The document's first base href controls even links whose href begins with a slash. One that
  // is not a URL leaves the page address as the base, as in a browser.
  const base = (baseHref === null ? null : URL.parse(baseHref, page)) ?? page;
  const locale = storefrontLocale(page.pathname);
  let links = 0;
  let addresses = 0;
  let prepaidTexts = 0;
  for (const node of visibleNodes(doc, LIMITS.nodes, SHOWN)) {
    if (node.nodeName === '#text') {
      if (
        !signals.prepaymentOnly &&
        'value' in node &&
        prepaidWord.test(node.value) &&
        prepaidTexts++ < LIMITS.prepaidTexts &&
        statesPrepayment(node)
      )
        signals.prepaymentOnly = true;
      continue;
    }
    if (!('tagName' in node)) continue;
    if (node.tagName === 'a' && links++ < LIMITS.links) {
      const href = attribute(node, 'href');
      if (!href || href.length > 2048 || href.trim().startsWith('#')) continue;
      const target = URL.parse(href, base);
      if (
        !target ||
        target.origin !== page.origin ||
        target.username ||
        target.password ||
        (target.pathname === page.pathname && target.search === page.search)
      )
        continue;
      const targetLocale = storefrontLocale(target.pathname);
      if (targetLocale && targetLocale !== locale) continue;
      const label = shortText(node);
      if (returns.test(label)) signals.returnPolicy = true;
      if (imprint.test(label)) signals.imprint = true;
    } else if (
      node.tagName === 'address' &&
      !signals.postalAddress &&
      addresses++ < LIMITS.addresses
    ) {
      const text = shortText(node);
      if (streets.some((street) => street.test(text))) signals.postalAddress = true;
    }
  }
  return signals;
}
