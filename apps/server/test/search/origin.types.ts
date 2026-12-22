// Whose words a search's input is, is always stated (S§4.2 `search_run.origin`): checked by tsc only.
import type { SearchListItem } from '@agentic-dasher/shared';
import type { SearchService } from '../../src/search/types.ts';

declare const search: SearchService;
declare const listed: Omit<SearchListItem, 'origin'>;

export const byPerson = () => search.start({ input: 'Widget Pro', origin: 'user' });
export const byChat = () => search.start({ input: 'Widget Pro', origin: 'chat' });

// @ts-expect-error a caller that does not say whose words the input is
export const byNobody = () => search.start({ input: 'Widget Pro' });

// @ts-expect-error a listed search that does not say whose words its input is
export const listedByNobody: SearchListItem = listed;
