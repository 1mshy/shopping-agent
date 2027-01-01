// What a visitor sees of a parsed page, as far as the markup alone tells. Stylesheets, scripts,
// `font-size: 0` and off-screen positioning are not evaluated, so content hidden only by those
// is still walked.
import type { Element, Node } from './bounded-parse.ts';

export type { Element, Node };
export function attribute(el: Element, name: string) {
  return el.attrs.find((a) => a.name === name)?.value;
}

const HTML_NS: string = 'http://www.w3.org/1999/xhtml';
// Not rendered, or rendered as something other than their children: a canvas, video, audio or
// object shows its children only as fallback when it cannot show itself.
const hiddenTags = new Set([
  'head',
  'title',
  'script',
  'style',
  'template',
  'noscript',
  'noembed',
  'noframes',
  'iframe',
  'datalist',
  'canvas',
  'video',
  'audio',
  'object',
]);
const hiddenStyle =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|content-visibility\s*:\s*hidden)(?:\s*!important)?\s*(?:;|$)/i;
// The common utility classes that keep text for screen readers only.
const screenReaderClasses = new Set([
  'sr-only',
  'visually-hidden',
  'visuallyhidden',
  'screen-reader-text',
]);

/** An inline style as CSS reads it: comments removed and escapes resolved. */
function cssText(style: string): string {
  return style
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(
      /\\(?:([0-9a-f]{1,6})[ \t\n\r\f]?|([^\n\r\f]))/gi,
      (_, hex?: string, char?: string) => {
        if (hex === undefined) return char ?? '';
        const code = Number.parseInt(hex, 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? '\uFFFD'
          : String.fromCodePoint(code);
      },
    );
}

export interface VisibleOptions {
  /**
   * Also skip text kept for screen readers only (`sr-only` and similar classes). Off by default:
   * that text is still a link's accessible name.
   */
  readonly skipScreenReaderText?: boolean;
}

// What `hidden` said of an element, with and without `skipScreenReaderText`: a walk from an element
// inside another walk asks again about the same ones, whose style or class may be long.
const verdicts = { all: new WeakMap<Element, boolean>(), shown: new WeakMap<Element, boolean>() };

function hidden(el: Element, options: VisibleOptions): boolean {
  const known = options.skipScreenReaderText === true ? verdicts.shown : verdicts.all;
  const before = known.get(el);
  if (before !== undefined) return before;
  const verdict = isHidden(el, options);
  known.set(el, verdict);
  return verdict;
}

function isHidden(el: Element, options: VisibleOptions): boolean {
  if (el.namespaceURI !== HTML_NS) return true; // SVG and MathML content, not page text
  if (hiddenTags.has(el.tagName)) return true;
  if (el.tagName === 'dialog' && attribute(el, 'open') === undefined) return true;
  // A popover is not rendered until a script or a button opens it.
  if (attribute(el, 'popover') !== undefined || attribute(el, 'hidden') !== undefined) return true;
  if (attribute(el, 'aria-hidden')?.trim().toLowerCase() === 'true') return true;
  const style = attribute(el, 'style');
  if (style && hiddenStyle.test(cssText(style))) return true;
  return (
    options.skipScreenReaderText === true &&
    (attribute(el, 'class') ?? '').split(/\s+/).some((name) => screenReaderClasses.has(name))
  );
}

export function* visibleNodes(
  root: Node,
  limit: number,
  options: VisibleOptions = {},
): Generator<Node, boolean> {
  const stack = [root];
  let complete = true;
  for (let visited = 0; stack.length && visited < limit; visited++) {
    const node = stack.pop();
    if (!node) break;
    if ('tagName' in node && hidden(node, options)) continue;
    yield node;
    // Schedule children in visible document order, respecting this walk's total node limit.
    if ('childNodes' in node) {
      const end = Math.min(node.childNodes.length, limit - visited - 1);
      if (end < node.childNodes.length) complete = false;
      if (
        'tagName' in node &&
        node.tagName === 'details' &&
        attribute(node, 'open') === undefined
      ) {
        // On a closed disclosure only its first direct summary is visible.
        const summary = node.childNodes
          .slice(0, end)
          .find((child) => 'tagName' in child && child.tagName === 'summary');
        if (summary) stack.push(summary);
        continue;
      }
      for (let i = end - 1; i >= 0; i--) {
        const child = node.childNodes[i];
        if (child) stack.push(child);
      }
    }
  }
  return complete && stack.length === 0;
}
