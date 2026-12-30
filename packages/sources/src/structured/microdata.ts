// The microdata reader (S§5.2): schema.org Product and Offer items written with itemscope,
// itemtype and itemprop. The HTML module scopes every itemprop to its nearest itemscope, as the
// HTML standard does, so a related-product tile's price never lands on the product. Top-level
// items (itemscope with no itemprop) are converted to the node model and read by product.ts, like
// JSON-LD. So is a Product whose itemprop no item encloses (Home Depot's hidden schema block is
// `<div itemprop="Product" itemscope itemtype="…/Product">` with no item around it), but only when
// it says it is the page's product: its itemprop is `Product` or `mainEntity`, or its `url` is this
// page. An orphaned related-product tile (`itemprop="isSimilarTo"` pointing elsewhere) is not the
// page's product, and an orphaned Offer or Brand stays ignored. `itemref` is not followed. A pure
// function of the page and the request.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { DocumentReader, ReadRequest } from '../read/contract.ts';
import { guarded } from './guard.ts';
import type { MicroItem } from './html.ts';
import type { JsonValue } from './json.ts';
import { hasType, IdIndex, type Node, PRODUCT_TYPES, prop, scalars } from './nodes.ts';
import { type PageContext, pageContext } from './page.ts';
import { type DocumentReading, readProducts } from './product.ts';
import { parseUrl, samePage } from './urls.ts';
import { PageRefusal } from './work.ts';

/** Nested items deeper than this are not converted (their figures are not read). */
const MAX_ITEM_DEPTH = 16;

/**
 * An item and the items below it as nodes. An item that is the value of several properties
 * (`itemprop="offers makesOffer"`) is converted once and shared, so the nodes are as many as the
 * items: it has one enclosing item, hence one depth.
 */
function toNode(item: MicroItem, depth: number, done: Map<MicroItem, Node>): Node {
  const before = done.get(item);
  if (before !== undefined) return before;
  const node: Node = Object.create(null);
  done.set(item, node);
  if (item.types.length > 0) node['@type'] = [...item.types];
  if (item.id !== null) node['@id'] = item.id;
  for (const name of Object.keys(item.props)) {
    const values: JsonValue[] = [];
    for (const v of item.props[name] ?? []) {
      if (typeof v === 'string') values.push(v);
      else if (depth < MAX_ITEM_DEPTH) values.push(toNode(v, depth + 1, done));
    }
    if (values.length === 1) node[name] = values[0] as JsonValue;
    else if (values.length > 1) node[name] = values;
  }
  return node;
}

/** Orphan itemprop names that state the item is the page's product (lower case). */
const MAIN_PROPS: ReadonlySet<string> = new Set(['product', 'mainentity']);

/** An orphaned item that is the page's product: a Product that says so by itemprop or url. */
function pagesProduct(item: MicroItem, node: Node, ctx: PageContext): boolean {
  if (!hasType(node, ...PRODUCT_TYPES)) return false;
  if (item.orphanProps.some((p) => MAIN_PROPS.has(p.toLowerCase()))) return true;
  const here = [ctx.page.finalUrl, ctx.request.url];
  return scalars(prop(node, 'url')).some((raw) => {
    const url = parseUrl(raw, ctx.page.finalUrl);
    return url !== null && here.some((h) => samePage(url, h));
  });
}

export function readMicrodata(request: ReadRequest, page: PageResponse): DocumentReading {
  return guarded('microdata', page, () => {
    const ctx = pageContext(request, page);
    if (ctx.facts.itemsDropped > 0)
      throw new PageRefusal('the page was not read: it has too many microdata items');
    const done = new Map<MicroItem, Node>();
    const tops = ctx.facts.items
      .filter((i) => i.topLevel || i.orphanProps.length > 0)
      .map((i) => ({ i, node: toNode(i, 0, done) }))
      .filter(({ i, node }) => i.topLevel || pagesProduct(i, node, ctx))
      .map(({ node }) => node);
    if (tops.length === 0) return { outcome: { kind: 'not_applicable' }, unconfirmed: false };
    return readProducts({ method: 'microdata', tops, index: new IdIndex([]), ctx });
  });
}

export const microdataReader: DocumentReader = {
  method: 'microdata',
  read: (request, page) => readMicrodata(request, page).outcome,
};
