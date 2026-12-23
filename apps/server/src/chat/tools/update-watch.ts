// `update_watch`: proposes to pause or resume one watch, to ask the person for another target price,
// or to clear it (../proposals.ts); it writes nothing. Nothing else of the UI's route is offered: a
// drop percentage, a cooldown and a reference price are figures the card does not ask the person for,
// and a model passes none; deleting a watch is a human-only door (S§5.15).
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { WatchError } from '../../watches/service.ts';
import { heldBy, watchCurrency } from '../proposals.ts';
import { chatTool, type ToolDeps } from './common.ts';
import { propose, rulesShown, targetAsked } from './propose.ts';

const schema = z
  .strictObject({
    watch_id: Id.describe('A watch id from list_watches or create_watch.'),
    status: z.enum(['keep', 'pause', 'resume']),
    target_price: z
      .enum(['keep', 'ask', 'clear'])
      .describe(
        '"ask" when the person wants another target price: they type the amount on screen, whatever they wrote here.',
      ),
  })
  .refine((a) => a.status !== 'keep' || a.target_price !== 'keep', 'nothing to change');

export function updateWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'update_watch',
    description:
      'Proposes to pause or resume one watch, or to change or clear its target price, only when the person asks for it. Nothing changes until they confirm it on screen, so never say it is done. No amount can be passed: the person types it there. It cannot delete a watch or change anything else.',
    schema,
    sequential: true,
    execute({ watch_id: watchId, status, target_price: change }) {
      const { profileId } = scope;
      const before = services.watches.get(profileId, watchId);
      const { watch } = before;
      if (watch.status === 'archived') {
        throw new WatchError('archived', 'an archived watch cannot change');
      }
      const paused = status === 'keep' ? null : status === 'pause';
      const without = rulesShown(change === 'clear' ? null : watch.rules.targetPrice, watch.rules);
      const rules = change === 'ask' ? targetAsked(watchCurrency(before), without) : without;
      const targetPrice = { change };
      return propose(
        deps,
        { kind: 'update_watch', profileId, watchId, paused, targetPrice, before: heldBy(before) },
        {
          watch_id: watchId,
          status: paused === null ? watch.status : paused ? 'paused' : 'active',
          ...rules,
        },
      );
    },
  });
}
