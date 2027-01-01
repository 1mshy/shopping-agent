// The one door to parse5 (S§3.3, CONTRIBUTING rule 6): every page this package reads as HTML is
// parsed here, and refused here when parsing it would hold the server's one event loop.
//
// parse5 builds the tree the HTML standard prescribes, and some of the standard's steps cost more
// on some markup than the markup is long: a block start tag looks for an open `<p>` through every
// open element, a formatting start tag looks through the formatting elements, a repeated `<body>`
// merges its attributes into the first, and the tokenizer compares each attribute name of a tag
// with every one before it. On 512 KiB built to hit these (nested `<div>`, `<li>` or `<b>`, one
// tag with 95,000 attributes, repeated `<body>`), parse5 took 8 s to 60 s, and the cost grows with
// the square of the length. So the parse is bounded three ways, none of them by time, so a page
// reads the same on every machine:
//
// - Before parse5 runs, a linear scan reads the tags as the tokenizer would and bounds the
//   attribute-name comparisons it would make (`attributePairs`). The scan does not know which
//   text the tree builder will treat as script or style, so it reads every `<` as a possible tag
//   and keeps, for each tokenizer state, the run with the most attributes: the bound holds
//   whatever the context, and real markup is far below it.
// - The tree adapter counts the open elements (the parser's stack, which the scope checks walk)
//   and refuses a page nested deeper than `depth`; Chromium stops nesting at 512 too.
// - The tree adapter charges every call the tree builder makes, at what the call costs (a node
//   inserted before another costs its siblings), against a budget linear in the page's length
//   (`stepsPerChar`). The tree builder's loops go through these calls; the few that do not are
//   bounded by the depth.
//
// The memory is bounded too: the tree adapter counts the nodes and attributes it keeps
// (`treeSize`) and refuses a page with more.
//
// Measured (Apple M-series, Node 26): none of 27 hostile shapes at 6 MiB took the parse more
// than 0.5 s, which is what parse5 takes on 6 MiB of plain dense markup (a page too deep or with
// too many attributes is refused within 0.1 s, one past the work budget within 0.5 s), and the
// 189 real pages measured (up to 3.2 MB) get the same tree as before, with every bound at least
// 12 times above the most any of them needs.
//
// A refused page is not guessed at: the caller says it was not read and why (S§2.10).
import {
  type DefaultTreeAdapterMap,
  type DefaultTreeAdapterTypes,
  defaultTreeAdapter,
  parse,
  type TreeAdapter,
} from 'parse5';

export type Document = DefaultTreeAdapterTypes.Document;
export type Node = DefaultTreeAdapterTypes.Node;
export type ParentNode = DefaultTreeAdapterTypes.ParentNode;
export type Element = DefaultTreeAdapterTypes.Element;
export type Template = DefaultTreeAdapterTypes.Template;
export type TextNode = DefaultTreeAdapterTypes.TextNode;

/** The bounds, and the most the real pages measured need (lab/reread and lab/transport pages). */
export const PARSE_LIMITS = {
  /** Elements open at once. The real pages nest at most 40 deep. */
  depth: 512,
  /**
   * Attribute-name comparisons the tokenizer may make, as bounded by the scan (16 million cost
   * parse5 about 50 ms). The real pages' bound is at most 224,346 (their real count: 50,814).
   */
  attributePairs: 16_000_000,
  /** Tree-building steps per character of page text. The real pages take at most 0.44. */
  stepsPerChar: 6,
  /** Tree-building steps any page may take, however short. */
  stepsFloor: 1_000_000,
  /** Nodes and attributes kept. The real pages keep at most 41,209 together. */
  treeSize: 500_000,
} as const;

export type ParseRefusal =
  | 'too_deep'
  | 'too_many_attributes'
  | 'too_much_work'
  | 'too_many_elements';

export type ParsedPage =
  | { readonly ok: true; readonly document: Document }
  | { readonly ok: false; readonly refusal: ParseRefusal; readonly detail: string };

const DETAIL: Readonly<Record<ParseRefusal, string>> = {
  too_deep: `the page was not read: its elements nest more than ${PARSE_LIMITS.depth} deep`,
  too_many_attributes: 'the page was not read: its tags carry too many attributes to parse',
  too_much_work: 'the page was not read: its markup takes too many steps to parse',
  too_many_elements: 'the page was not read: it has too many elements',
};

/** Parses a whole page, or refuses it. Never throws on what the text holds. */
export function parseDocument(text: string): ParsedPage {
  if (attributePairs(text, PARSE_LIMITS.attributePairs) > PARSE_LIMITS.attributePairs)
    return refused('too_many_attributes');
  const steps = PARSE_LIMITS.stepsFloor + PARSE_LIMITS.stepsPerChar * text.length;
  try {
    return { ok: true, document: parse(text, { treeAdapter: meteredAdapter(steps) }) };
  } catch (error) {
    if (error instanceof Overrun) return refused(error.refusal);
    throw error;
  }
}

function refused(refusal: ParseRefusal): ParsedPage {
  return { ok: false, refusal, detail: DETAIL[refusal] };
}

class Overrun extends Error {
  readonly refusal: ParseRefusal;
  constructor(refusal: ParseRefusal) {
    super(refusal);
    this.refusal = refusal;
  }
}

/**
 * The default tree adapter, charging each call the tree builder makes. `onItemPush` and
 * `onItemPop` are parse5's hooks on its stack of open elements.
 */
function meteredAdapter(steps: number): TreeAdapter<DefaultTreeAdapterMap> {
  const base = defaultTreeAdapter;
  let left = steps;
  let depth = 0;
  let size = 0;
  const keep = (count: number) => {
    size += count;
    if (size > PARSE_LIMITS.treeSize) throw new Overrun('too_many_elements');
  };
  const spend = (cost: number) => {
    left -= cost;
    if (left < 0) throw new Overrun('too_much_work');
  };
  return {
    ...base,
    createElement(tagName, namespaceURI, attrs) {
      spend(1);
      keep(1 + attrs.length);
      return base.createElement(tagName, namespaceURI, attrs);
    },
    createCommentNode(data) {
      keep(1);
      return base.createCommentNode(data);
    },
    appendChild(parentNode, newNode) {
      spend(1);
      base.appendChild(parentNode, newNode);
    },
    insertBefore(parentNode, newNode, referenceNode) {
      spend(1 + parentNode.childNodes.length);
      base.insertBefore(parentNode, newNode, referenceNode);
    },
    insertText(parentNode, text) {
      spend(1);
      const before = parentNode.childNodes.length;
      base.insertText(parentNode, text); // a text after a text joins it
      keep(parentNode.childNodes.length - before);
    },
    insertTextBefore(parentNode, text, referenceNode) {
      const before = parentNode.childNodes.length;
      spend(1 + before);
      base.insertTextBefore(parentNode, text, referenceNode);
      keep(parentNode.childNodes.length - before);
    },
    detachNode(node) {
      spend(1 + (node.parentNode?.childNodes.length ?? 0));
      base.detachNode(node);
    },
    adoptAttributes(recipient, attrs) {
      // A set of the recipient's names is built each time: some four steps a name.
      spend(1 + 4 * (recipient.attrs.length + attrs.length));
      keep(attrs.length);
      base.adoptAttributes(recipient, attrs);
    },
    getAttrList(element) {
      spend(1 + element.attrs.length);
      return base.getAttrList(element);
    },
    getTagName(element) {
      spend(1);
      return base.getTagName(element);
    },
    getNamespaceURI(element) {
      spend(1);
      return base.getNamespaceURI(element);
    },
    onItemPush() {
      depth += 1;
      if (depth > PARSE_LIMITS.depth) throw new Overrun('too_deep');
      spend(1);
    },
    onItemPop() {
      depth -= 1;
      spend(1);
    },
  };
}

// The tokenizer's tag states (HTML standard §13.2.5), from the `<` that may open a tag to the `>`
// that ends it. Every other state is outside any tag.
const TAG_OPEN = 0;
const END_TAG_OPEN = 1;
const TAG_NAME = 2;
const BEFORE_NAME = 3;
const NAME = 4;
const AFTER_NAME = 5;
const BEFORE_VALUE = 6;
const VALUE_DOUBLE = 7;
const VALUE_SINGLE = 8;
const VALUE_BARE = 9;
const AFTER_VALUE = 10;
const SELF_CLOSING = 11;
const STATES = 12;
/** The run ended: a `>` emitted the tag. */
const EMIT = -1;
/** The `<` opened no tag. */
const NOT_A_TAG = -2;

const LT = 0x3c;
const GT = 0x3e;
const SLASH = 0x2f;
const EQUALS = 0x3d;
const DOUBLE = 0x22;
const SINGLE = 0x27;

function isSpace(c: number): boolean {
  return c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0c || c === 0x0d;
}

function isAsciiAlpha(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/**
 * The state a run in `state` goes to on character `c`. `STATES + NAME` is the attribute-name state
 * entered by a new attribute (the run's count goes up by one); `EMIT` and `NOT_A_TAG` end the run.
 */
function step(state: number, c: number): number {
  switch (state) {
    case TAG_OPEN:
      return isAsciiAlpha(c) ? TAG_NAME : c === SLASH ? END_TAG_OPEN : NOT_A_TAG;
    case END_TAG_OPEN:
      return isAsciiAlpha(c) ? TAG_NAME : NOT_A_TAG;
    case TAG_NAME:
      return isSpace(c) ? BEFORE_NAME : c === SLASH ? SELF_CLOSING : c === GT ? EMIT : TAG_NAME;
    case BEFORE_NAME:
    case AFTER_VALUE:
    case SELF_CLOSING:
      if (isSpace(c)) return BEFORE_NAME;
      if (c === SLASH) return SELF_CLOSING;
      if (c === GT) return EMIT;
      return STATES + NAME; // a new attribute name begins with this character
    case NAME:
      if (isSpace(c)) return AFTER_NAME;
      if (c === SLASH) return SELF_CLOSING;
      if (c === GT) return EMIT;
      return c === EQUALS ? BEFORE_VALUE : NAME;
    case AFTER_NAME:
      if (isSpace(c)) return AFTER_NAME;
      if (c === SLASH) return SELF_CLOSING;
      if (c === GT) return EMIT;
      return c === EQUALS ? BEFORE_VALUE : STATES + NAME;
    case BEFORE_VALUE:
      if (isSpace(c)) return BEFORE_VALUE;
      if (c === GT) return EMIT;
      return c === DOUBLE ? VALUE_DOUBLE : c === SINGLE ? VALUE_SINGLE : VALUE_BARE;
    case VALUE_DOUBLE:
      return c === DOUBLE ? AFTER_VALUE : VALUE_DOUBLE;
    case VALUE_SINGLE:
      return c === SINGLE ? AFTER_VALUE : VALUE_SINGLE;
    default: // VALUE_BARE
      return isSpace(c) ? BEFORE_NAME : c === GT ? EMIT : VALUE_BARE;
  }
}

/**
 * An upper bound on the attribute-name comparisons parse5's tokenizer makes on `text`: Σ n(n−1)/2
 * over its tags, where n is a tag's attribute count (the tokenizer compares each new name with the
 * ones before it). Stops counting once past `limit`. Linear in the text's length.
 *
 * Which `<` opens a tag depends on the tree builder (script, style and textarea text holds none,
 * except in SVG), so every `<` starts a run. A tag is a run from its `<`, and runs in the same
 * state at the same character have the same future: they are kept as one, with the larger count.
 * Two runs alive at once overlap, so at most one of them is a real tag, and each run that ends
 * (its `>`, or the end of the text) adds its count's pairs once. A real tag is one such run, and
 * real tags never overlap, so the sum bounds the real work. A live run whose count alone passes
 * `limit` ends the count early: it will end some time, and add at least that much.
 */
export function attributePairs(text: string, limit: number): number {
  const pairsOf = (n: number) => (n * (n - 1)) / 2;
  // Live runs: bit s of `live` is set when a run is in state s, with `counts[s]` attributes.
  let live = 0;
  let counts = new Int32Array(STATES);
  let nextCounts = new Int32Array(STATES);
  let pairs = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (live === 0) {
      i = text.indexOf('<', i);
      if (i === -1) break;
    }
    const c = text.charCodeAt(i);
    let next = 0;
    for (let rest = live; rest !== 0; rest &= rest - 1) {
      const state = 31 - Math.clz32(rest & -rest);
      let to = step(state, c);
      let n = counts[state] as number;
      if (to === EMIT) pairs += pairsOf(n);
      if (to < 0) continue;
      if (to >= STATES) {
        to -= STATES;
        n += 1;
        if (pairs + pairsOf(n) > limit) return pairs + pairsOf(n);
      }
      if ((next & (1 << to)) === 0) {
        next |= 1 << to;
        nextCounts[to] = n;
      } else if (n > (nextCounts[to] as number)) nextCounts[to] = n;
    }
    if (c === LT && (next & (1 << TAG_OPEN)) === 0) {
      next |= 1 << TAG_OPEN;
      nextCounts[TAG_OPEN] = 0;
    }
    live = next;
    const swap = counts;
    counts = nextCounts;
    nextCounts = swap;
    if (pairs > limit) return pairs;
  }
  for (let rest = live; rest !== 0; rest &= rest - 1)
    pairs += pairsOf(counts[31 - Math.clz32(rest & -rest)] as number);
  return pairs;
}
