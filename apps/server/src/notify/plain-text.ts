// Text from outside the app (a shop's title, a model's message) as a notice carries it. A phone or a
// receiver draws it beside the app's own words, so it may not turn them around or hide between them.

/** The nine controls that open or close a direction: embeddings, overrides and isolates. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/g;

/** The line and paragraph separators and every control character but a line feed and a tab. */
const CONTROL = /[\u2028\u2029]|(?![\n\t])\p{Cc}/gu;

/**
 * The text without the first and with a space for each of the second, as the web app draws it
 * (apps/web chat/visible.ts `drawable`). The marks U+200E, U+200F and U+061C, joiners and spaces of no
 * width stay: titles written from right to left, and emoji, need them, and none opens a direction. A
 * text that holds nothing of the kind is returned as it is.
 */
export const plainText = (text: string): string =>
  text.replace(DIRECTION, '').replace(CONTROL, ' ');
