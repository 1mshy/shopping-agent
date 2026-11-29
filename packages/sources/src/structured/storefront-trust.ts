// A bounded inspection of the already parsed storefront home. Only four booleans leave
// this module. Merchant addresses, legal names, free text and link URLs are never retained.
import { attribute, type Element, type Node, visibleNodes } from './visible.ts';

function shortText(el: Element): string {
  let text = '';
  const nodes = visibleNodes(el, 80);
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
const prepaid =
  /^(?:prepayment only|(?:we (?:accept|require) |we only accept )?(?:advance payment|prepayment)(?: by bank transfer)? only|we only accept (?:advance payment|prepayment)(?: by bank transfer)?|payment in advance (?:by bank transfer )?only)[.!]?$/iu;
const street =
  /\b\d{1,6}[a-z]?\s+(?:[\p{L}'-]+\s+){1,5}(?:street|st|road|rd|avenue|ave|boulevard|blvd|lane|drive)\b/iu;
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
  // The document's first base href controls even links whose href begins with a slash.
  const base = baseHref === null ? page : URL.parse(baseHref, page);
  const locale = storefrontLocale(page.pathname);
  let links = 0;
  let statements = 0;
  for (const node of visibleNodes(doc, 12_000)) {
    if (!('tagName' in node)) continue;
    if (node.tagName === 'a' && links++ < 250 && base) {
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
    } else if (node.tagName === 'address' && !signals.postalAddress) {
      const text = shortText(node);
      if (street.test(text)) signals.postalAddress = true;
    } else if (
      (node.tagName === 'p' || node.tagName === 'li') &&
      statements++ < 120 &&
      !signals.prepaymentOnly
    ) {
      if (prepaid.test(shortText(node))) signals.prepaymentOnly = true;
    }
  }
  return signals;
}
