// A shop's text as evidence (S§5.16). Elsewhere a sign that cannot be seen is left out of what is drawn
// (`drawable` in chat/visible.ts); here the person judges by the text, so it is shown to be there.

/**
 * What shows nothing itself: controls, what turns the direction of the text or ends its line, spaces of
 * no width, tags. Not those that belong to the sign beside them, as emoji and many scripts need them:
 * joiners and the choice of a variant.
 */
const UNSEEN =
  /(?!\t|\n|\u200c|\u200d|[\ufe00-\ufe0f])[\p{Cc}\p{Default_Ignorable_Code_Point}\u2028\u2029\ufff9-\ufffb]/gu;

const codeOf = (sign: string): string =>
  `[U+${(sign.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}]`;

/** Only for drawing, and as text: it makes nothing safe that is not. */
export const marked = (text: string): string =>
  text.replaceAll('\r\n', '\n').replace(UNSEEN, codeOf);
