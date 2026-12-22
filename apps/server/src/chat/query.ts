// What `search_products` takes as plain text (S§5.7 "Chat tools"). A search's words go to a web
// search and to shops' own search routes, and store-written titles are in the model's context, so a
// query must not be able to point the search at a host the person never named: no link, no search
// operator, no host with a path, and no host name unless the person wrote that same name.
//
// Accepted false positives: a name with a colon inside it ("re:Zero figure") reads as an operator,
// and a dotted name ("node.js", "Dr.Martens") as a host until the person has written it. The model is
// told to ask, or to leave the word out.

/** Every maximal run of name characters and dots: linear, however long the text is. */
const DOTTED = /[\p{L}\p{M}\p{N}_.-]+/gu;

/** One form for look-alike characters ("：", "／"), and no invisible ones. */
const plain = (text: string) =>
  text
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .toLowerCase();

/** The host names in a text: labels joined by dots, the last of two or more letters. */
function hostsOf(text: string): { readonly name: string; readonly path: boolean }[] {
  return [...text.matchAll(DOTTED)].flatMap((m) => {
    const name = m[0].replace(/^[.-]+|[.-]+$/g, '');
    const labels = name.split('.');
    const last = labels.at(-1) ?? '';
    if (labels.length < 2 || labels.includes('') || !/^[\p{L}\p{M}]{2,}$/u.test(last)) return [];
    return [{ name, path: text[m.index + m[0].length] === '/' }];
  });
}

/** Whether the query is a product's words; `messages` holds only what the person wrote. */
export function isPlainQuery(query: string, messages: readonly string[]): boolean {
  const text = plain(query);
  if (text.includes(':/')) return false;
  // Letters, a colon, then anything but a space: `site:`, `intitle:`, and a host with a port.
  if (/\p{L}\p{M}*:\S/u.test(text)) return false;
  const hosts = hostsOf(text);
  if (hosts.length === 0) return true;
  if (hosts.some((h) => h.path)) return false;
  const written = new Set(messages.flatMap((m) => hostsOf(plain(m)).map((h) => h.name)));
  return hosts.every((h) => written.has(h.name));
}
