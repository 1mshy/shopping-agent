// How a reply is split into sentences: once, for the number of searches (search-total.ts) and for the
// place of a refused sentence (place.ts), so that the two never count them two ways. It knows stops and
// line ends, and no meaning: a list item, a heading and a piece after "Inc." are sentences to it.

/** Each sentence with what ends it; a line's end ends one too. A stop inside a word ends none. */
export const sentencesIn = (text: string) =>
  text.matchAll(/[^\s](?:[^.!?\n]|[.!?](?!\s|$))*(?:[.!?]|(?=\n)|$)/gu);

/** Whether the stop at the end of this text may be a short form's ("Inc.", "e.g.", "U.S."). */
export const endsInShortForm = (text: string): boolean =>
  /(?:^|[^\p{L}])(?:\p{L}|\p{L}\.\p{L}|etc|vs|approx|inc|ltd|corp|co|dr|mr|mrs|ms|st|no|incl)\.$/iu.test(
    text,
  );
