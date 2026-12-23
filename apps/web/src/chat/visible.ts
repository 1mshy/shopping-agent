// Whether a text shows anything: what the server's reply check takes for unseen
// (apps/server chat/reply.ts `UNSEEN`) and white space do not. Only ever used to say so in words; what
// is stored or sent is the server's to decide.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\p{Cc}\s\u2800]/gu;

/** The nine controls that open or close a direction: embeddings, overrides and isolates. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/g;

/**
 * What ends a paragraph to the direction rules, and with it every isolation in it: U+2029 and the
 * controls U+0085, U+000D and U+001C to U+001E; the other controls show nothing. U+2028 ends only a
 * line, which a title of one line has no use for either. A line feed stays: in a message it is a line
 * the writer ended, which a browser isolates on both sides, and elsewhere it is drawn as a space.
 */
const SEPARATOR = /[\u2028\u2029]|(?![\n\t])\p{Cc}/gu;

/**
 * A text as it is drawn. A browser keeps a `<bdi>` apart with controls of this very kind, so one in the
 * text could close it and turn the app's own words on the same line; what ends a paragraph could too,
 * and is drawn as a space. The marks U+200E, U+200F and
 * U+061C open and close nothing and stay. Only for drawing: what is stored or sent is never changed.
 */
export const drawable = (text: string): string =>
  text.replace(DIRECTION, '').replace(SEPARATOR, ' ');

export const showsSomething = (text: string): boolean => text.replace(UNSEEN, '') !== '';
