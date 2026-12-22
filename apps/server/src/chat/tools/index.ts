// The seven tools of a chat run (S§5.7), ready for the harness: definitions and executors over the
// services the UI's routes call. No tool makes a request, reads a page's body, takes its scope from an
// argument or writes a watch: the two watch tools propose, and a person confirms (../proposals.ts,
// ../apply.ts). Built per run, with a scope code made (../scope.ts).
import type { Tool } from '@agentic-dasher/agent';
import type { ToolDeps } from './common.ts';
import { createWatch } from './create-watch.ts';
import { digDeeper } from './dig-deeper.ts';
import { getListing } from './get-listing.ts';
import { listWatches } from './list-watches.ts';
import { searchProducts } from './search-products.ts';
import { suggestProfileNote } from './suggest-profile-note.ts';
import { updateWatch } from './update-watch.ts';

export { type ChatScope, type ChatServices, newRunCounts } from '../scope.ts';
export { RESULT_MAX_BYTES } from './common.ts';

/** The chat run's allow-list, in a fixed order, so the tool list is the same bytes for every run. */
export function createChatTools(deps: ToolDeps): readonly Tool[] {
  return [
    searchProducts(deps),
    getListing(deps),
    listWatches(deps),
    createWatch(deps),
    updateWatch(deps),
    digDeeper(deps),
    suggestProfileNote(deps),
  ];
}
