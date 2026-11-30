import type { PageResponse } from '@agentic-dasher/fetch';
import type { ReaderContext } from '../read/contract.ts';
import { parseDocument } from '../structured/bounded-parse.ts';
import { HTML_LIMITS } from '../structured/html.ts';
import { attribute, type Element, visibleNodes } from '../structured/visible.ts';
import { searchTemplate, storeUrl } from './evidence.ts';
import type { DirectoryCandidate, StoreSearch, StoreSearchResult } from './search.ts';

const PRODUCT_PATH = /\/(?:products?|p|dp|pdp|artikel)\/[^/]+/i;

function linkTitle(link: Element): string {
  const label = attribute(link, 'aria-label') || attribute(link, 'title');
  const words: string[] = [];
  if (!label) {
    for (const node of visibleNodes(link, 300)) {
      if (node.nodeName === '#text' && 'value' in node) words.push(node.value);
    }
  }
  return (label || words.join(' ')).replace(/\s+/g, ' ').trim().slice(0, 500);
}

/**
 * Read product-shaped links from the store's result page; the product reader verifies prices
 * later. Null when the page was refused unparsed (bounded-parse.ts): that is no answer, not an
 * answer without products.
 */
export function productLinks(
  page: PageResponse,
  input: StoreSearch,
  accepts = PRODUCT_PATH,
): DirectoryCandidate[] | null {
  const base = new URL(page.finalUrl);
  const parsed = parseDocument(page.text.slice(0, HTML_LIMITS.chars));
  if (!parsed.ok) return null;
  const found = new Map<string, DirectoryCandidate>();
  for (const node of visibleNodes(parsed.document, 50_000)) {
    if (!('tagName' in node) || node.tagName !== 'a') continue;
    const url = storeUrl(attribute(node, 'href') ?? '', base);
    if (!url?.pathname.startsWith(`${input.marketPrefix}/`) || !accepts.test(url.pathname))
      continue;
    url.hash = '';
    const title = linkTitle(node);
    if (title && !found.has(url.href))
      found.set(url.href, {
        url: url.href,
        storeHost: url.hostname,
        marketPrefix: input.marketPrefix,
        title,
        brand: null,
        sku: null,
        mpn: null,
        gtin: null,
        variant: {},
      });
    if (found.size === 10) break;
  }
  return [...found.values()];
}

export async function searchDeclaredTemplate(
  input: StoreSearch,
  template: string,
  context: ReaderContext,
): Promise<StoreSearchResult> {
  const base = new URL(input.origin);
  const checked = searchTemplate(template, base);
  if (!checked) return { kind: 'unsupported' };
  const endpoint = URL.parse(
    checked.replace(/\{[a-zA-Z_][a-zA-Z0-9_]*\}/, () => encodeURIComponent(input.query)),
  );
  if (!endpoint || endpoint.origin !== base.origin) return { kind: 'unsupported' };
  return readProductLinks(input, endpoint, context);
}

export async function readProductLinks(
  input: StoreSearch,
  endpoint: URL,
  context: ReaderContext,
  accepts = PRODUCT_PATH,
): Promise<StoreSearchResult> {
  const { outcome, response } = await context.get({ url: endpoint.href, rung: 'http' });
  if (outcome.kind === 'not_found') return { kind: 'unsupported' };
  if (outcome.kind !== 'ok') return { kind: 'fetch_failed', outcome };
  if (
    !response ||
    URL.parse(response.finalUrl)?.origin !== endpoint.origin ||
    !/^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.contentType ?? '')
  )
    return { kind: 'invalid_response' };
  const candidates = productLinks(response, input, accepts);
  return candidates === null ? { kind: 'invalid_response' } : { kind: 'results', candidates };
}
