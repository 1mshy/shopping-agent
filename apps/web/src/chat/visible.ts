// Whether a text shows anything: what the server's reply check takes for unseen
// (apps/server chat/reply.ts `UNSEEN`) and white space do not. Only ever used to say so in words; what
// is stored or sent is the server's to decide.
const UNSEEN = /[\p{Cf}\p{Default_Ignorable_Code_Point}\p{M}\p{Cc}\s\u2800]/gu;

/** The nine controls that open or close a direction: embeddings, overrides and isolates. */
const DIRECTION = /[\u202a-\u202e\u2066-\u2069]/g;

/**
 * A text as it is drawn. A browser keeps a `<bdi>` apart with controls of this very kind, so one in the
 * text could close it and turn the app's own words on the same line. The marks U+200E, U+200F and
 * U+061C open and close nothing and stay. Only for drawing: what is stored or sent is never changed.
 */
export const drawable = (text: string): string => text.replace(DIRECTION, '');

export const showsSomething = (text: string): boolean => text.replace(UNSEEN, '') !== '';
