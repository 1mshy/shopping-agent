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
// beside one ("Widget...evil.example"). A sign that shows two dots is read both as that run and as one
// dot, which is how an engine could take it.
//
// Let through: the operators that are no word and colon, `-word` and quotes, which can narrow a
// search but name no host.
//
// Accepted false refusals: a name with a colon inside it ("re:Zero figure") reads as an operator, and
// a dotted name ("St.Ives", "will.i.am", "Vol.II", "node.js", "Amazon.com gift card") as a host until
// the person has written it, as do two words with a two-dot sign between them ("total‥recall"), which
// some Japanese titles use for an ellipsis. The model is told to ask, or to leave the word out.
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

/** The signs that show two dots (NFKC makes each of them two full stops). */
const TWO_DOTS = /[\u2025\ufe30]/gu;

/** The longest host name there is; anything longer is compared as written. */
const MAX_HOST = 253;

/** One form of a host name: punycode, without a leading `www.`. */
const hostForm = (name: string) =>
  ((name.length <= MAX_HOST && domainToASCII(name)) || name).replace(/^www\./, '');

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
      .map((part) => part.replace(/^[.-]+|[._-]+$/g, ''))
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
  const oneDot = query.replace(TWO_DOTS, '.');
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
