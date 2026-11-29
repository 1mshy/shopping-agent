import type { DefaultTreeAdapterTypes } from 'parse5';
export type Node = DefaultTreeAdapterTypes.Node;
export type Element = DefaultTreeAdapterTypes.Element;
export function attribute(el: Element, name: string) {
  return el.attrs.find((a) => a.name === name)?.value;
}
const hiddenTags = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe']);
export function* visibleNodes(root: Node, limit: number): Generator<Node, boolean> {
  const stack = [root];
  let complete = true;
  for (let visited = 0; stack.length && visited < limit; visited++) {
    const node = stack.pop();
    if (!node) break;
    if (
      'tagName' in node &&
      (hiddenTags.has(node.tagName) ||
        (node.tagName === 'dialog' && attribute(node, 'open') === undefined) ||
        // A popover is not rendered until a script or a button opens it.
        attribute(node, 'popover') !== undefined ||
        attribute(node, 'hidden') !== undefined ||
        attribute(node, 'aria-hidden')?.trim().toLowerCase() === 'true' ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))(?:\s*!important)?\s*(?:;|$)/i.test(
          attribute(node, 'style') ?? '',
        ))
    )
      continue;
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
