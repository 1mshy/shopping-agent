// Whether a text shows a person anything (S§5.7 "Chat run"): asked of what they type and of what the
// model answers, so that neither is a message with nothing in it.
import { type KnownIds, replyFault } from './reply.ts';

const NO_IDS: KnownIds = {
  listing: new Set(),
  search: new Set(),
  watch: new Set(),
  proposal: new Set(),
  asked: new Set(),
  counted: new Set(),
};
/**
 * Whether the reply check reads a character as nothing (reply.ts). Asked of the check itself, so that
 * there is one list: inside a number word, only what it takes out leaves the word to be found.
 */
const unseen = (character: string) => replyFault(`ni${character}ne`, NO_IDS) === 'number_word';
/** Whether a text has no visible character. A placeholder is visible: its reference shows something. */
export const showsNothing = (text: string) =>
  [...new Set(text)].every((c) => c.trim() === '' || unseen(c));
