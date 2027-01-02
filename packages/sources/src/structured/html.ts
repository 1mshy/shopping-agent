// What the structured-data readers need from a fetched page, read once per page: the JSON-LD
// blocks, the data a Next.js page embeds for its own scripts (as text, for walmart.ts), the meta tags, the link tags, `<html lang>` and the microdata items; and, for currency
// steering (read/steer.ts), the document base and the links and GET forms shaped like a currency
// switch.
//
// The page is parsed by parse5 through bounded-parse.ts, the one module that imports it (S§3.3,
// CONTRIBUTING rule 6). It builds the tree the HTML standard prescribes, so a page that never
// closes its tags, a `<div>` in `<head>` or an ld+json block inside a comment or a template
// script is read the way a browser would read it: microdata scoping (which price belongs to which
// item) depends on that tree being right.
//
// Bounded: the text read is capped, the parse is bounded (a page past its bounds is refused, and
// `refused` says why), the tree is walked without recursion, and the number of JSON-LD blocks and
// of microdata items and values kept is capped. What a cap leaves out is counted, and the reader of
// that data then does not read the page (jsonld.ts, microdata.ts): nothing is cut in silence.
// Nothing here fetches, evaluates or follows anything (S§2.7).
import type { PageResponse } from '@agentic-dasher/fetch';
import {
  type Element,
  type Node,
  type ParentNode,
  parseDocument,
  type Template,
  type TextNode,
} from './bounded-parse.ts';
import { inspectStorefront, type StorefrontTrustSignals } from './storefront-trust.ts';

const HTML_NS: string = 'http://www.w3.org/1999/xhtml';

export const HTML_LIMITS = {
  /** Characters of page text parsed. The fetch body cap is 6 MiB; a reader given more reads this much. */
  chars: 8 * 1024 * 1024,
  /** JSON-LD blocks kept, in document order. */
  jsonLdBlocks: 1000,
  /** Characters of all JSON-LD blocks together. */
  jsonLdChars: 6 * 1024 * 1024,
  /** Characters read of one `__NEXT_DATA__` script; one more is kept, so a longer one shows. */
  nextDataChars: 6 * 1024 * 1024,
  /** Microdata items (elements with itemscope) kept, in document order. */
  microdataItems: 5000,
  /** Microdata property values kept, over all items. */
  microdataValues: 100_000,
  /** Types of one microdata item kept. */
  itemTypes: 100,
  /** Characters of an element's text content read as a property value. */
  textChars: 1000,
  /** Nodes visited reading text content, over the whole page (5000 per element). */
  textNodes: 500_000,
  /** Switch-shaped links and form submissions kept, in document order. */
  switchChoices: 200,
  /** Nodes visited reading one form's controls. */
  formNodes: 2000,
  /** Nodes visited reading forms over the whole page; past it no more forms are read. */
  formNodesTotal: 50_000,
} as const;

/** Why a page whose text content would take too long to read is not read. */
const TEXT_REFUSED = 'the page was not read: its property text takes too many steps to read';

export interface MetaTag {
  /** `property`, else `name`, else `itemprop`, lower case. */
  readonly key: string;
  readonly content: string;
}

export interface LinkTag {
  readonly type: string | null;
  readonly rel: string;
  readonly hreflang: string | null;
  readonly href: string;
}

/** A microdata property value: text, or a nested item. */
export type MicroValue = string | MicroItem;

export interface MicroItem {
  /** itemtype, split on spaces. */
  readonly types: readonly string[];
  /** itemid, or null. */
  readonly id: string | null;
  /** Property values in document order. Null prototype. */
  readonly props: Readonly<Record<string, MicroValue[]>>;
  /** True when the element has no itemprop: a top-level item (HTML microdata). */
  readonly topLevel: boolean;
  /**
   * The itemprop names of an element that has an itemprop but no enclosing item (a property of
   * nothing), as written; empty for every other item.
   */
  readonly orphanProps: readonly string[];
}

/**
 * A link, or one submission of a GET form, whose query carries a value of three upper-case letters
 * (`?cid=CAD`): the shape of a store's currency switch. Only collected here, never followed;
 * read/steer.ts decides whether it is a switch to the desired currency.
 */
export interface SwitchChoice {
  readonly via: 'link' | 'form';
  /** The link's href, or the form's action ('' when it has none: the page itself), as written. */
  readonly target: string;
  /**
   * For a form: the name-value pairs a GET submission sends, in tree order (they replace the
   * action's own query). Null for a link, whose query is in its href.
   */
  readonly query: readonly (readonly [string, string])[] | null;
}

export interface PageFacts {
  /**
   * Why the page was not parsed (a parse bound, see bounded-parse.ts), else null. When set, every
   * other field is empty: nothing on the page was read, which is not the same as the page
   * holding nothing.
   */
  readonly refused: string | null;
  /** The document base: the first HTML `<base>` with an href outside a template, as written. */
  readonly baseHref: string | null;
  /**
   * Switch-shaped links and GET form submissions shown on the page (not in a template, not in
   * SVG), in document order, at most `HTML_LIMITS.switchChoices`.
   */
  readonly switchChoices: readonly SwitchChoice[];
  /** The first `<body>`'s class attribute, as written. */
  readonly bodyClass: string | null;
  /** A script or link the page loads from WooCommerce's plugin directory (`/wp-content/plugins/woocommerce/`). */
  readonly wooCommerceAsset: boolean;
  readonly storefrontTrust: StorefrontTrustSignals | null;
  readonly magentoInit: boolean;
  readonly shopifyPredictiveSearch: boolean | null;
  readonly htmlLang: string | null;
  readonly title: string | null;
  readonly jsonLd: readonly string[];
  /** Blocks found beyond the caps (count only). */
  readonly jsonLdDropped: number;
  /** The text of the page's `<script id="__NEXT_DATA__" type="application/json">`, the first two. */
  readonly nextData: readonly string[];
  readonly metas: readonly MetaTag[];
  readonly links: readonly LinkTag[];
  readonly items: readonly MicroItem[];
  /** Microdata items and property values found beyond the caps (count only). */
  readonly itemsDropped: number;
}

const cache = new WeakMap<PageResponse, { facts: PageFacts; storefront: string | null }>();

/**
 * The page's facts, parsed once per PageResponse object. Never throws. Given `storefront`, the
 * page is also inspected as that storefront's home (`storefrontTrust`); asking for another
 * storefront parses the page again.
 */
export function pageFacts(page: PageResponse, storefront?: URL): PageFacts {
  const hit = cache.get(page);
  if (hit !== undefined && (!storefront || hit.storefront === storefront.href)) return hit.facts;
  let facts: PageFacts;
  try {
    const text = typeof page.text === 'string' ? page.text : '';
    facts = readFacts(
      text.length > HTML_LIMITS.chars ? text.slice(0, HTML_LIMITS.chars) : text,
      storefront,
    );
  } catch {
    facts = EMPTY;
  }
  cache.set(page, { facts, storefront: storefront?.href ?? null });
  return facts;
}

const EMPTY: PageFacts = {
  refused: null,
  baseHref: null,
  switchChoices: [],
  bodyClass: null,
  wooCommerceAsset: false,
  storefrontTrust: null,
  magentoInit: false,
  shopifyPredictiveSearch: null,
  htmlLang: null,
  title: null,
  jsonLd: [],
  jsonLdDropped: 0,
  nextData: [],
  metas: [],
  links: [],
  items: [],
  itemsDropped: 0,
};

function attr(el: Element, name: string): string | null {
  for (const a of el.attrs) if (a.name === name) return a.value;
  return null;
}

function isElement(node: Node): node is Element {
  return 'tagName' in node;
}

function childrenOf(node: ParentNode | Element): readonly Node[] {
  if (isElement(node) && node.tagName === 'template') {
    return (node as Template).content.childNodes;
  }
  return node.childNodes;
}

/** What one page's walk may still spend reading text content (HTML_LIMITS.textNodes). */
interface TextBudget {
  left: number;
}

/**
 * Text content of an element, cut at `limit` characters and a node budget, the visits charged to
 * the page's `spent` budget too. Iterative.
 */
function textOf(el: Element, limit: number, spent: TextBudget): string {
  let out = '';
  let budget = 5000;
  // The lists of children under way, each with the next one to visit: children the budget never
  // reaches cost nothing, and of a long text only what still fits is taken.
  const stack: { readonly kids: readonly Node[]; next: number }[] = [
    { kids: childrenOf(el), next: 0 },
  ];
  while (stack.length > 0 && out.length < limit && budget > 0) {
    const level = stack[stack.length - 1] as { readonly kids: readonly Node[]; next: number };
    const node = level.kids[level.next];
    if (node === undefined) {
      stack.pop();
      continue;
    }
    level.next += 1;
    budget -= 1;
    spent.left -= 1;
    if (node.nodeName === '#text') out += (node as TextNode).value.slice(0, limit - out.length);
    else if (isElement(node)) stack.push({ kids: childrenOf(node), next: 0 });
  }
  return out;
}

function isLdJson(el: Element): boolean {
  const type = attr(el, 'type');
  if (type === null) return false;
  return type.split(';')[0]?.trim().toLowerCase() === 'application/ld+json';
}

/** A microdata property value as the HTML standard reads it, with schema.org's `content`. */
function propertyValue(el: Element, spent: TextBudget): string {
  const content = attr(el, 'content');
  if (content !== null) return content;
  switch (el.tagName) {
    case 'a':
    case 'area':
    case 'link':
      return attr(el, 'href') ?? '';
    case 'img':
    case 'audio':
    case 'video':
    case 'source':
    case 'track':
    case 'iframe':
    case 'embed':
      return attr(el, 'src') ?? '';
    case 'object':
      return attr(el, 'data') ?? '';
    case 'data':
    case 'meter':
      return attr(el, 'value') ?? '';
    case 'time':
      return attr(el, 'datetime') ?? textOf(el, HTML_LIMITS.textChars, spent);
    default:
      return textOf(el, HTML_LIMITS.textChars, spent);
  }
}

/** The distinct names in a space-separated attribute, one at a time: it may hold very many. */
function* names(text: string): Generator<string> {
  const seen = new Set<string>();
  for (const [name] of text.matchAll(/\S+/g)) {
    if (seen.has(name)) continue;
    seen.add(name);
    yield name;
  }
}

/** The first `max` of them, and whether there are more. */
function firstNames(
  text: string,
  max: number,
): { readonly kept: string[]; readonly more: boolean } {
  const kept: string[] = [];
  for (const name of names(text)) {
    if (kept.length >= max) return { kept, more: true };
    kept.push(name);
  }
  return { kept, more: false };
}

interface OpenItem {
  readonly item: MicroItem;
  readonly props: Record<string, MicroValue[]>;
}

/** A value a currency switch could carry: an ISO 4217-shaped code, exactly as written. */
const CODE_VALUE = /^[A-Z]{3}$/;
/** An href whose query has a parameter of exactly such a value. */
const CODE_PARAM = /[?&][^=&#?]*=[A-Z]{3}(?=[&#]|$)/;
/**
 * Longer hrefs are not tested: a switch is a short link. Nor is a form whose action or whose
 * submission is longer, for steering takes no longer URL (read/steer.ts).
 */
const MAX_SWITCH_HREF = 2048;
/** Where WooCommerce's own scripts and styles are served from on a WordPress site. */
const WOOCOMMERCE_ASSETS = '/wp-content/plugins/woocommerce/';

/** One control of a form, in tree order: a fixed pair, or the form's one select with its options. */
type FormPart =
  | { readonly kind: 'pair'; readonly name: string; readonly value: string }
  | { readonly kind: 'select'; readonly name: string; readonly values: readonly string[] };

/**
 * The submissions a GET form can make on its own that carry an ISO-shaped value: one per option of
 * its single select (its hidden fields beside), or the one its hidden fields make. Empty for a form
 * with anything else to fill (a text field, a checkbox, a second select, a multiple select, a
 * textarea): a switch asks nothing but the choice. Disabled controls and options are not
 * submitted (HTML form submission), and buttons only send when they are the submitter, so they are
 * left out; but a form with a submitter that changes the method (`formmethod` other than get) or
 * the action (`formaction`) is no GET switch at all. Template content and SVG are not walked.
 * Bounded by `HTML_LIMITS.formNodes` and the
 * page's form budget (`HTML_LIMITS.formNodesTotal`), apart from the text budget, so forms never
 * make a page unreadable: a form past either bound gives nothing.
 */
function formChoices(form: Element, spent: TextBudget): SwitchChoice[] {
  const target = attr(form, 'action') ?? '';
  if (target.length > MAX_SWITCH_HREF) return [];
  const parts: FormPart[] = [];
  let budget: number = HTML_LIMITS.formNodes;
  let selects = 0;
  const stack: Node[] = [...form.childNodes].reverse();
  while (stack.length > 0) {
    if (budget <= 0 || spent.left <= 0) return [];
    budget -= 1;
    spent.left -= 1;
    const node = stack.pop() as Node;
    if (!isElement(node) || node.namespaceURI !== HTML_NS) continue;
    const tag = node.tagName;
    if (tag === 'template') continue;
    if (tag === 'fieldset' && attr(node, 'disabled') !== null) continue;
    const name = attr(node, 'name');
    const enabled = attr(node, 'disabled') === null && name !== null && name !== '';
    const type = (attr(node, 'type') ?? (tag === 'button' ? 'submit' : 'text'))
      .trim()
      .toLowerCase();
    const submitter =
      (tag === 'button' && type === 'submit') ||
      (tag === 'input' && (type === 'submit' || type === 'image'));
    if (submitter) {
      const method = attr(node, 'formmethod')?.trim().toLowerCase();
      if (attr(node, 'formaction') !== null || (method !== undefined && method !== 'get')) {
        return [];
      }
    }
    if (tag === 'input') {
      if (!enabled || ['submit', 'image', 'reset', 'button'].includes(type)) continue;
      if (type !== 'hidden') return [];
      parts.push({ kind: 'pair', name, value: attr(node, 'value') ?? '' });
      continue;
    }
    if (tag === 'textarea') {
      if (enabled) return [];
      continue;
    }
    if (tag === 'select') {
      if (!enabled) continue;
      selects += 1;
      if (selects > 1 || attr(node, 'multiple') !== null) return [];
      const values: string[] = [];
      const options: Node[] = [...node.childNodes].reverse();
      while (options.length > 0) {
        if (budget <= 0 || spent.left <= 0) return [];
        budget -= 1;
        spent.left -= 1;
        const option = options.pop() as Node;
        if (!isElement(option) || attr(option, 'disabled') !== null) continue;
        if (option.tagName === 'optgroup') {
          for (let k = option.childNodes.length - 1; k >= 0; k -= 1)
            options.push(option.childNodes[k] as Node);
        } else if (option.tagName === 'option') {
          const value =
            attr(option, 'value') ?? textOf(option, 100, spent).replace(/\s+/g, ' ').trim();
          values.push(value);
        }
      }
      parts.push({ kind: 'select', name, values });
      continue;
    }
    if (tag === 'button') continue;
    for (let k = node.childNodes.length - 1; k >= 0; k -= 1) stack.push(node.childNodes[k] as Node);
  }
  const pairs = (choice: string | null): [string, string][] =>
    parts.map((p): [string, string] =>
      p.kind === 'pair' ? [p.name, p.value] : [p.name, choice ?? ''],
    );
  // The pairs' own characters: the query they make is at least as long.
  const fixed = parts.reduce(
    (sum, p) => sum + p.name.length + (p.kind === 'pair' ? p.value.length : 0) + 2,
    0,
  );
  if (fixed > MAX_SWITCH_HREF) return [];
  const select = parts.find((p) => p.kind === 'select');
  if (select !== undefined) {
    return select.values
      .filter((v) => CODE_VALUE.test(v))
      .map((v) => ({ via: 'form', target, query: pairs(v) }));
  }
  return parts.some((p) => p.kind === 'pair' && CODE_VALUE.test(p.value))
    ? [{ via: 'form', target, query: pairs(null) }]
    : [];
}

function readFacts(text: string, storefront?: URL): PageFacts {
  const parsed = parseDocument(text);
  if (!parsed.ok) return { ...EMPTY, refused: parsed.detail };
  const doc = parsed.document;
  let baseHref: string | null = null;
  let htmlLang: string | null = null;
  let title: string | null = null;
  let magentoInit = false;
  let shopifyPredictiveSearch: boolean | null = null;
  const jsonLd: string[] = [];
  let jsonLdChars = 0;
  let jsonLdDropped = 0;
  const nextData: string[] = [];
  const metas: MetaTag[] = [];
  const links: LinkTag[] = [];
  const items: MicroItem[] = [];
  let itemsDropped = 0;
  let microValues = 0;
  const switchChoices: SwitchChoice[] = [];
  const formSpent: TextBudget = { left: HTML_LIMITS.formNodesTotal };
  let bodyClass: string | null = null;
  let wooCommerceAsset = false;
  const spent: TextBudget = { left: HTML_LIMITS.textNodes };

  // Depth-first walk in document order. Each entry carries the nearest enclosing item (or null),
  // so an itemprop is attached to the item it belongs to, and only to that one, and whether it
  // lies in a template's inert content, a fragment outside the document.
  type Entry = { node: Node; owner: OpenItem | null; inert: boolean };
  const stack: Entry[] = [];
  const pushChildren = (node: ParentNode | Element, owner: OpenItem | null, inert: boolean) => {
    const kids = childrenOf(node);
    const inside = inert || (isElement(node) && node.tagName === 'template');
    for (let k = kids.length - 1; k >= 0; k -= 1)
      stack.push({ node: kids[k] as Node, owner, inert: inside });
  };
  pushChildren(doc, null, false);

  while (stack.length > 0) {
    // Text read beyond the page's budget would be cut short: the page is not read instead.
    if (spent.left < 0) return { ...EMPTY, refused: TEXT_REFUSED };
    const { node, owner, inert } = stack.pop() as Entry;
    if (!isElement(node)) continue;
    const tag = node.tagName;

    // The document base is its first HTML base element with an href (a browser ignores one in
    // SVG, and one in a template is not in the document).
    if (tag === 'base' && baseHref === null && !inert && node.namespaceURI === HTML_NS)
      baseHref = attr(node, 'href');
    // Currency-switch shapes: a link shown on the page, a GET form's submissions.
    if (
      !inert &&
      node.namespaceURI === HTML_NS &&
      switchChoices.length < HTML_LIMITS.switchChoices
    ) {
      if (tag === 'a') {
        const href = attr(node, 'href');
        if (href !== null && href.length <= MAX_SWITCH_HREF && CODE_PARAM.test(href)) {
          switchChoices.push({ via: 'link', target: href, query: null });
        }
      } else if (tag === 'form') {
        const method = (attr(node, 'method') ?? '').trim().toLowerCase();
        // A missing or invalid method is GET (HTML); POST and dialog never are.
        if (method !== 'post' && method !== 'dialog') {
          for (const choice of formChoices(node, formSpent)) {
            if (switchChoices.length < HTML_LIMITS.switchChoices) switchChoices.push(choice);
          }
        }
      }
    }
    if (tag === 'body' && bodyClass === null && !inert) bodyClass = attr(node, 'class');
    if (!wooCommerceAsset && !inert && (tag === 'script' || tag === 'link')) {
      const source = attr(node, tag === 'script' ? 'src' : 'href');
      if (source?.includes(WOOCOMMERCE_ASSETS)) wooCommerceAsset = true;
    }
    if (tag === 'html' && htmlLang === null) htmlLang = attr(node, 'lang');
    if (tag === 'title' && title === null) title = textOf(node, 500, spent);
    if (tag === 'script') {
      const type = attr(node, 'type')?.trim().toLowerCase();
      if (type === 'text/x-magento-init') magentoInit = true;
      if (type === 'application/json' && attr(node, 'id') === 'shopify-features') {
        try {
          const data: unknown = JSON.parse(textOf(node, 16_384, spent));
          if (
            data &&
            typeof data === 'object' &&
            'predictiveSearch' in data &&
            typeof data.predictiveSearch === 'boolean'
          )
            shopifyPredictiveSearch = data.predictiveSearch;
        } catch {
          // Malformed or oversized feature records provide no flag.
        }
      }
      if (
        type === 'application/json' &&
        !inert &&
        nextData.length < 2 &&
        attr(node, 'id') === '__NEXT_DATA__'
      ) {
        // A budget of its own, so that it never makes a page unreadable to the other readers.
        const own: TextBudget = { left: HTML_LIMITS.textNodes };
        nextData.push(textOf(node, HTML_LIMITS.nextDataChars + 1, own));
      }
      if (isLdJson(node)) {
        const body = textOf(node, HTML_LIMITS.jsonLdChars, spent);
        if (
          jsonLd.length < HTML_LIMITS.jsonLdBlocks &&
          jsonLdChars + body.length <= HTML_LIMITS.jsonLdChars
        ) {
          jsonLd.push(body);
          jsonLdChars += body.length;
        } else {
          jsonLdDropped += 1;
        }
      }
      continue; // script text is never markup
    }
    if (tag === 'meta') {
      const key = attr(node, 'property') ?? attr(node, 'name') ?? attr(node, 'itemprop');
      const content = attr(node, 'content');
      if (key !== null && content !== null) metas.push({ key: key.trim().toLowerCase(), content });
    }
    if (tag === 'link') {
      const rel = attr(node, 'rel');
      const href = attr(node, 'href');
      if (rel !== null && href !== null) {
        links.push({
          type: attr(node, 'type'),
          rel: rel.trim().toLowerCase(),
          hreflang: attr(node, 'hreflang'),
          href,
        });
      }
    }

    const itemprop = attr(node, 'itemprop');
    const scoped = attr(node, 'itemscope') !== null;
    let childOwner = owner;
    let value: MicroValue | null = null;
    if (scoped) {
      if (items.length < HTML_LIMITS.microdataItems) {
        const props: Record<string, MicroValue[]> = Object.create(null);
        const types = firstNames(attr(node, 'itemtype') ?? '', HTML_LIMITS.itemTypes);
        if (types.more) itemsDropped += 1;
        const item: MicroItem = {
          types: types.kept,
          id: attr(node, 'itemid'),
          props,
          topLevel: itemprop === null,
          orphanProps: itemprop !== null && owner === null ? firstNames(itemprop, 10).kept : [],
        };
        items.push(item);
        childOwner = { item, props };
        value = item;
      } else {
        itemsDropped += 1;
        // Properties below an item that was not kept must not leak into the item above it.
        childOwner = null;
      }
    }
    if (itemprop !== null && owner !== null) {
      const v = value ?? (scoped ? null : propertyValue(node, spent));
      if (v !== null) {
        // The names are a set (HTML): one written twice gives its value once.
        for (const name of names(itemprop)) {
          if (microValues >= HTML_LIMITS.microdataValues) {
            itemsDropped += 1;
            break;
          }
          microValues += 1;
          const list = owner.props[name];
          if (list === undefined) owner.props[name] = [v];
          else list.push(v);
        }
      }
    }
    pushChildren(node, childOwner, inert);
  }
  if (spent.left < 0) return { ...EMPTY, refused: TEXT_REFUSED };

  return {
    refused: null,
    baseHref,
    switchChoices,
    bodyClass,
    wooCommerceAsset,
    storefrontTrust: storefront ? inspectStorefront(doc, storefront, baseHref) : null,
    magentoInit,
    shopifyPredictiveSearch,
    htmlLang,
    title: title === null ? null : title.trim() || null,
    jsonLd,
    jsonLdDropped,
    nextData,
    metas,
    links,
    items,
    itemsDropped,
  };
}
