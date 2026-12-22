// S3 of P2-8b1 at the type level (checked by `tsc` only): what a tool takes as the person's words
// comes from the chat store, so an array of any strings is no `ChatScope.userMessages`.
import type { ChatScope } from '../../src/chat/scope.ts';
import type { ChatStore, UserMessages } from '../../src/chat/store.ts';

type Expect<T extends true> = T;
type Fits<From, To> = [From] extends [To] ? true : false;

export type _NoPlainStrings = Expect<
  Fits<string[] | readonly string[], ChatScope['userMessages']> extends false ? true : false
>;
export type _NoStoredMessages = Expect<
  Fits<ReturnType<ChatStore['messages']>, ChatScope['userMessages'] | null> extends false
    ? true
    : false
>;
export type _TheStoresOwn = Expect<
  Fits<NonNullable<ReturnType<ChatStore['userMessagesOf']>>, ChatScope['userMessages']>
>;
/** Nothing is lost by it: they still read as strings. */
export type _ReadAsStrings = Expect<Fits<UserMessages, readonly string[]>>;

// @ts-expect-error a plain array does not typecheck, whatever it holds
export const plain: ChatScope['userMessages'] = ['under $900'];
