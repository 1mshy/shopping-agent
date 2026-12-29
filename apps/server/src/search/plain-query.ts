// Which text a model wrote may go out as a search: what `search_products` takes (S§5.7 "Chat
// tools"), and in the search itself the planner's name and a pasted page's title (S§5.6, intent.ts
// `plainName`). A search's words go to a web search and to shops' own search routes, and
// store-written titles are in the chat model's context, so a query must not be able to point the
// search at a host the person never named: no link, no letters joined by a colon to what follows
// (`site:x`), no address with a path, and no host name unless the person wrote that same name.
//
// What is judged is the text the search sends: the query after the web search's own cleaning
// (`normaliseQuery`, which makes an invisible character a space), so nothing can look joined here
// and reach an engine apart.
//
// A run of dots ends one name and starts another (P2-F7-f2), so a host is found wherever it stands
// beside one ("Widget...evil.example"). `‥` is such a run and nothing else (P2-F7-f3): it is what the
// web search is sent for it, and some Japanese titles use it for an ellipsis. `︰`, its upright form, is
// read both as that run and as one dot.
//
// Let through: the operators that are no word and colon, `-word` and quotes, which can narrow a
// search but name no host.
//
// Accepted false refusals: a name with a colon inside it ("re:Zero figure") reads as an operator, and
// a dotted name ("St.Ives", "will.i.am", "Vol.II", "node.js", "Amazon.com gift card") as a host until
// the person has written it. The model is told to ask, or to leave the word out.
import { domainToASCII } from 'node:url';
import { normaliseQuery } from '@agentic-dasher/sources';

/** Every maximal run of name characters and dots: linear, however long the text is. */
const DOTTED = /[\p{L}\p{M}\p{N}_.-]+/gu;

/**
 * One form of a text for comparing hosts: NFKC, lower case, and the ideographic full stop as the
 * dot it is in a host name (NFKC folds its halfwidth form into it, but not it into a dot).
 */
const folded = (text: string) =>
  text.normalize('NFKC').toLowerCase().normalize('NFKC').replaceAll('。', '.');

/** The upright sign of two dots (NFKC makes it two full stops, as it does `‥`). */
const UPRIGHT_DOTS = '\ufe30';

/** The longest host name there is; anything longer is compared as written. */
const MAX_HOST = 253;

/** One form of a host name: punycode, without a leading `www.`. */
const hostForm = (name: string) =>
  ((name.length <= MAX_HOST && domainToASCII(name)) || name).replace(/^www\./, '');

/**
 * A part of a run of name characters without the signs around it: dots and hyphens at its start, and
 * low lines too at its end. Each sign is looked at once: an expression for the end looks at the rest of
 * a run of them again from each one (P2-F7-f3).
 */
function trimmed(part: string): string {
  let start = 0;
  let end = part.length;
  while (start < end && '.-'.includes(part.charAt(start))) start += 1;
  while (end > start && '._-'.includes(part.charAt(end - 1))) end -= 1;
  return part.slice(start, end);
}

interface Dotted {
  /** In one form (`hostForm`), without a trailing dot. */
  readonly name: string;
  /** Joined to a path: always refused. */
  readonly path: boolean;
}

/** The addresses in a folded text: host names, and IPv4 addresses that a path follows. */
function addressesOf(text: string): Dotted[] {
  return [...text.matchAll(DOTTED)].flatMap((m) => {
    const end = m.index + m[0].length;
    const joined = /^(?::[0-9]{1,5})?\//.test(text.slice(end, end + 7));
    const names = m[0]
      .split(/\.{2,}/)
      .map(trimmed)
      .filter((name) => name !== '');
    return names.flatMap((name, i) => {
      const labels = name.split('.');
      if (labels.length < 2) return [];
      const path = joined && i === names.length - 1;
      const last = labels.at(-1) ?? '';
      // A last label of two or more letters, or a punycode one.
      if (/^[\p{L}\p{M}]{2,}$/u.test(last) || last.startsWith('xn--')) {
        return [{ name: hostForm(name), path }];
      }
      const ipv4 = labels.length === 4 && labels.every((l) => /^[0-9]{1,3}$/.test(l) && +l <= 255);
      return ipv4 && path ? [{ name, path }] : [];
    });
  });
}

/** Whether the query is a product's words; `messages` holds only what the person wrote. */
export function isPlainQuery(query: string, messages: readonly string[]): boolean {
  const oneDot = query.replaceAll(UPRIGHT_DOTS, '.');
  return isPlain(query, messages) && (oneDot === query || isPlain(oneDot, messages));
}

function isPlain(query: string, messages: readonly string[]): boolean {
  const sent = normaliseQuery(query);
  // Nothing in it that a search could send.
  if (sent === null) return false;
  const text = folded(sent);
  if (text.includes(':/')) return false;
  // Letters, a colon, then anything but a space: `site:`, `intitle:`, and a host with a port.
  if (/\p{L}\p{M}*:\S/u.test(text)) return false;
  const addresses = addressesOf(text);
  if (addresses.length === 0) return true;
  if (addresses.some((a) => a.path)) return false;
  const written = new Set(messages.flatMap((m) => addressesOf(folded(m)).map((a) => a.name)));
  return addresses.every((a) => written.has(a.name));
}
