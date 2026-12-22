// `dig_deeper`: a structured refusal until deep mode exists (Phase 6). It starts and writes nothing.
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { ownSearch } from '../stored.ts';
import { chatTool, noSuchSearch, type ToolDeps, ToolRefused } from './common.ts';

const schema = z.strictObject({
  search_id: Id.describe('The search to dig deeper into: the id a search result gave.'),
});

export function digDeeper(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'dig_deeper',
    description:
      'Asks for a longer, wider search built on an earlier one. Not available in this version: it answers a refusal to pass on to the person.',
    schema,
    execute({ search_id: id }) {
      if (!ownSearch(services.db, scope.profileId, id)) throw noSuchSearch();
      throw new ToolRefused(
        'not_available',
        'a request for a deeper search, which this version does not have; nothing was started',
        'Say that digging deeper is not available yet, and answer from the results you have.',
      );
    },
  });
}
