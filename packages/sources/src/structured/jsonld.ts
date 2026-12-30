// The JSON-LD reader (S§5.2 "JSON-LD (including ProductGroup/hasVariant)"): every
// application/ld+json block of the page, read by the lenient bounded parser (numbers stay text),
// flattened through `@graph` and lists, `@id` references resolved, then read as schema.org
// products by product.ts. A pure function of the page and the request.
import type { PageResponse } from '@agentic-dasher/fetch';
import type { DocumentReader, ReadRequest } from '../read/contract.ts';
import { guarded } from './guard.ts';
import { type JsonValue, parseLenientJson } from './json.ts';
import { IdIndex, isNode, list, type Node, prop } from './nodes.ts';
import { pageContext } from './page.ts';
import { type DocumentReading, readProducts } from './product.ts';
import { PageRefusal } from './work.ts';

/** Past either limit the page is not read (work.ts): what was left out could change the answer. */
export const JSON_LD_LIMITS = {
  /** Values parsed over all blocks of one page. */
  nodes: 300_000,
  /** Nesting depth of one block. */
  depth: 64,
} as const;

export function readJsonLd(request: ReadRequest, page: PageResponse): DocumentReading {
  return guarded('json_ld', page, () => {
    const ctx = pageContext(request, page);
    if (ctx.facts.jsonLdDropped > 0)
      throw new PageRefusal('the page was not read: it has too many JSON-LD blocks');
    const roots: JsonValue[] = [];
    const tops: Node[] = [];
    let budget: number = JSON_LD_LIMITS.nodes;
    const keep = (value: JsonValue) => {
      if (isNode(value)) tops.push(value);
    };
    for (const block of ctx.facts.jsonLd) {
      const parsed = parseLenientJson(block, { maxDepth: JSON_LD_LIMITS.depth, maxNodes: budget });
      if (!parsed.ok) {
        if (parsed.limited)
          throw new PageRefusal(
            'the page was not read: its JSON-LD is nested too deep or too large',
          );
        continue; // a malformed block is skipped; the others are still read
      }
      budget -= parsed.nodes;
      roots.push(parsed.value);
      for (const item of list(parsed.value)) {
        for (const inner of Array.isArray(item) ? list(item) : [item]) {
          if (!isNode(inner)) continue;
          const graph = prop(inner, '@graph');
          if (graph === undefined) keep(inner);
          else {
            for (const g of list(graph)) keep(g);
            if (prop(inner, '@type') !== undefined) keep(inner);
          }
        }
      }
    }
    if (tops.length === 0) return { outcome: { kind: 'not_applicable' }, unconfirmed: false };
    const index = new IdIndex(roots);
    const resolved = new Set<Node>();
    for (const t of tops) {
      const d = index.deref(t);
      if (isNode(d)) resolved.add(d);
    }
    return readProducts({ method: 'json_ld', tops: [...resolved], index, ctx });
  });
}

export const jsonLdReader: DocumentReader = {
  method: 'json_ld',
  read: (request, page) => readJsonLd(request, page).outcome,
};
