// Directory metadata is untrusted data. Retain only bounded, same-store route templates and
// concrete platform signals. Nothing in a document can name another origin to probe.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { StorePlatform } from '@agentic-dasher/shared';
import { pageFacts } from '../structured/html.ts';
import { type JsonValue, parseLenientJson } from '../structured/json.ts';
import { hasType, isNode, list, PRODUCT_TYPES, term } from '../structured/nodes.ts';
import type { StorefrontTrustSignals } from '../structured/storefront-trust.ts';

export function storeUrl(text: string, base: URL): URL | null {
  if (!text || text.length > 2048 || /[\s\\]/.test(text)) return null;
  const url = URL.parse(text, base);
  return url?.origin === base.origin && !url.username && !url.password ? url : null;
}

export function searchTemplate(text: string, base: URL): string | null {
  const slot = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/.exec(text)?.[0];
  if (!slot || text.includes('DASHERSEARCHTERM')) return null;
  const filled = text.replace(slot, 'DASHERSEARCHTERM');
  if (/[{}]/.test(filled)) return null;
  const url = storeUrl(filled, base);
  if (!url || !(url.pathname + url.search).includes('DASHERSEARCHTERM')) return null;
  url.hash = '';
  return url.href.replace('DASHERSEARCHTERM', slot);
}

export interface HomeEvidence {
  storefrontTrust: StorefrontTrustSignals | null;
  platform: StorePlatform;
  magentoGeneration: 1 | 2 | null;
  productMarkup: boolean;
  predictiveSearch: boolean | null;
  wordpress: boolean;
  searchAction: string | null;
  openSearchDescription: string | null;
}

/**
 * What the home page says about the store. Null when the page was refused unparsed (html.ts
 * `refused`): then nothing is known from it, which is not the same as a page with no markup.
 */
export function homeEvidence(page: PageResponse, base: URL): HomeEvidence | null {
  const facts = pageFacts(page, base);
  if (facts.refused !== null) return null;
  const generator = facts.metas
    .filter((m) => m.key === 'generator')
    .map((m) => m.content.toLowerCase());
  const assets = facts.links
    .filter((link) => /(?:^|\s)(?:stylesheet|preload|preconnect)(?:\s|$)/.test(link.rel))
    .flatMap((link) => URL.parse(link.href, base) ?? []);
  const styles = assets.filter((a) => a.origin === base.origin).map((a) => a.pathname);
  const hasGenerator = (name: string) =>
    generator.some((v) => v === name || v.startsWith(`${name} `));
  const m2 =
    facts.magentoInit || styles.some((p) => /^\/static\/(?:version\d+\/)?frontend\//i.test(p));
  const m1 = styles.some((p) => /^\/skin\/frontend\//i.test(p));
  const platform =
    facts.shopifyPredictiveSearch !== null ||
    hasGenerator('shopify') ||
    assets.some(
      (a) =>
        a.hostname === 'cdn.shopify.com' ||
        (a.origin === base.origin && a.pathname.startsWith('/cdn/shop/')),
    )
      ? 'shopify'
      : hasGenerator('woocommerce') ||
          styles.some((p) => p.includes('/wp-content/plugins/woocommerce/'))
        ? 'woo'
        : m1 || m2 || hasGenerator('magento')
          ? 'magento'
          : hasGenerator('wix.com website builder')
            ? 'wix'
            : hasGenerator('bigcommerce')
              ? 'bigcommerce'
              : 'unknown';
  let productMarkup = false;
  let searchAction: string | null = null;
  const target = (value: JsonValue | undefined) => {
    for (const v of list(value)) {
      const raw = typeof v === 'string' ? v : isNode(v) ? v.urlTemplate : null;
      if (typeof raw === 'string') searchAction ??= searchTemplate(raw, base);
    }
  };
  for (const block of facts.jsonLd) {
    const parsed = parseLenientJson(block, { maxDepth: 48, maxNodes: 10_000 });
    if (!parsed.ok) continue;
    const stack = [parsed.value];
    while (stack.length > 0) {
      const node = stack.pop();
      if (Array.isArray(node)) {
        for (const child of node) stack.push(child);
      } else if (isNode(node)) {
        if (hasType(node, ...PRODUCT_TYPES)) productMarkup = true;
        if (hasType(node, 'searchaction')) target(node.target);
        for (const child of Object.values(node)) stack.push(child);
      }
    }
  }
  for (const item of facts.items) {
    const types = item.types.map(term);
    if (types.some((t) => PRODUCT_TYPES.includes(t))) productMarkup = true;
    if (types.includes('searchaction')) {
      for (const v of item.props.target ?? []) {
        const raw = typeof v === 'string' ? v : v.props.urlTemplate?.[0];
        if (typeof raw === 'string') searchAction ??= searchTemplate(raw, base);
      }
    }
  }
  const openSearchDescription =
    facts.links
      .filter(
        (l) =>
          /(?:^|\s)search(?:\s|$)/.test(l.rel) &&
          l.type?.trim().toLowerCase() === 'application/opensearchdescription+xml',
      )
      .map((l) => storeUrl(l.href, base)?.href)
      .find((link) => link !== undefined) ?? null;
  return {
    storefrontTrust: facts.storefrontTrust,
    platform,
    magentoGeneration: m2 && !m1 ? 2 : m1 && !m2 ? 1 : null,
    productMarkup,
    predictiveSearch: facts.shopifyPredictiveSearch,
    wordpress: hasGenerator('wordpress') || facts.links.some((l) => l.rel === 'https://api.w.org/'),
    searchAction,
    openSearchDescription,
  };
}

// Read the small XML subsets needed here. Never expand entities, process a DTD or resolve a URL.
// Every pattern here takes each character once: a run is matched whole and trimmed after.
function xmlBody(page: PageResponse, ...roots: readonly string[]): string | null {
  const xml = withoutComments(page.text.trim().replace(/^<\?xml\b[^?]*\?>\s*/i, '')).trim();
  const root = roots.find(
    (r) =>
      xml.startsWith(`<${r}`) && /[\s>]/.test(xml[r.length + 1] ?? '') && xml.endsWith(`</${r}>`),
  );
  return root === undefined || /<!DOCTYPE|<!ENTITY/i.test(xml) ? null : xml;
}

/** The text without its `<!-- … -->` comments. One that is never closed is left as it is. */
function withoutComments(xml: string): string {
  const kept: string[] = [];
  let from = 0;
  for (;;) {
    const open = xml.indexOf('<!--', from);
    const close = open === -1 ? -1 : xml.indexOf('-->', open + 4);
    if (close === -1) break;
    kept.push(xml.slice(from, open));
    from = close + 3;
  }
  kept.push(xml.slice(from));
  return kept.join('');
}

/**
 * The attributes in a tag's text: `name="value"` or `name='value'`, the last of a name kept. Found
 * by their quoted value, and the name read backwards from there, so the tag is read once.
 */
function attributes(tag: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  const value = /=\s*(?:"([^"]*)"|'([^']*)')/g;
  let from = 0;
  for (let m = value.exec(tag); m !== null; m = value.exec(tag)) {
    let end = m.index;
    while (end > from && /\s/.test(tag[end - 1] as string)) end -= 1;
    let start = end;
    while (start > from && !/[\s=/]/.test(tag[start - 1] as string)) start -= 1;
    if (start === end) {
      value.lastIndex = m.index + 1; // no name: what follows the "=" may still hold one
      continue;
    }
    out.set(tag.slice(start, end), m[1] ?? m[2] ?? '');
    from = value.lastIndex;
  }
  return out;
}

export function openSearchTemplate(page: PageResponse, base: URL): string | null {
  const xml = xmlBody(page, 'OpenSearchDescription');
  if (!xml) return null;
  for (const tag of xml.matchAll(/<Url\s([^<>]*)>/g)) {
    const attrs = attributes(tag[1] ?? '');
    if (attrs.get('type') !== 'text/html' || (attrs.get('method') ?? 'GET').toUpperCase() !== 'GET')
      continue;
    const text = attrs.get('template');
    if (text?.includes('{searchTerms}')) {
      const valid = searchTemplate(text.replace(/&amp;/g, '&'), base);
      if (valid) return valid;
    }
  }
  return null;
}

export function productSitemap(page: PageResponse, base: URL): boolean | null {
  const xml = xmlBody(page, 'sitemapindex', 'urlset');
  if (!xml) return null;
  for (const loc of xml.matchAll(/<loc>([^<>]+)<\/loc>/g)) {
    const path = storeUrl((loc[1] ?? '').trim().replace(/&amp;/g, '&'), base)?.pathname;
    if (
      path &&
      /\/products?\/|\/(?:sitemap[-_]products?|products?[-_]sitemap)(?:[_.-]|$)/i.test(path)
    )
      return true;
  }
  return false;
}
