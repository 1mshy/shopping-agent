// Text the harness cuts to a length before it keeps it (S§5.7, S§5.15): an adapter's thrown
// message, a tool's error, what a refusal saw, a provider string for a column.
import type { EndpointKey } from '@agentic-dasher/llm';

/** Characters kept past the cut until the scrub is done: the scrub then sees a key across it. */
const SCRUB_MARGIN = 64;
/** EndpointKey.scrub catches a key in any run of this many of its characters. */
const KEY_RUN = 8;

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * The text cut to at most `max` UTF-16 units: scrubbed of the key first, cut on a code-point
 * boundary, and well-formed (a lone surrogate it came in with becomes U+FFFD).
 *
 * Only a head of the text is scrubbed, for a long text, but enough of one: the scrubbed head
 * reaches at least KEY_RUN past the cut. A key that starts before the cut is then seen in at least
 * KEY_RUN of its characters and hidden whole; what is left at the head's end that the scrub could
 * not see (fewer than KEY_RUN characters of a key) lies past the cut. The head grows while the
 * scrub shrinks it below that (many copies of a long key).
 */
export function cutText(text: string, max: number, key: EndpointKey | null = null): string {
  let clean = text;
  if (key !== null) {
    let reach = max + SCRUB_MARGIN;
    for (;;) {
      const head = text.length > reach ? text.slice(0, reach) : text;
      clean = key.scrub(head);
      if (head.length === text.length || clean.length >= max + KEY_RUN) break;
      reach *= 2;
    }
  }
  let out = clean;
  if (out.length > max) {
    out = out.slice(0, max);
    if (out.length > 0 && isHighSurrogate(out.charCodeAt(out.length - 1))) out = out.slice(0, -1);
  }
  return out.toWellFormed();
}
