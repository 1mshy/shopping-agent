// `update_watch`: proposes to pause or resume one watch, or to set or clear its target price
// (../proposals.ts); it writes nothing. Nothing else of the UI's route is offered: a drop percentage,
// a cooldown and a reference price are figures the amount guard does not cover, and deleting a
// watch is a human-only door (S§5.15).
import { Id } from '@agentic-dasher/shared';
import { z } from 'zod';
import { WatchError } from '../../watches/service.ts';
import { heldBy, type WatchProposal, watchCurrency } from '../proposals.ts';
import { chatTool, statedTarget, type ToolDeps } from './common.ts';
import { propose, rulesShown } from './propose.ts';

const schema = z
  .strictObject({
    watch_id: Id.describe('A watch id from list_watches or create_watch.'),
    status: z.enum(['keep', 'pause', 'resume']),
    target_price: z.enum(['keep', 'set', 'clear']),
    target_price_minor: z
      .int()
      .positive()
      .nullable()
      .describe(
        'With target_price "set": the amount the person wrote, in minor units of the watch’s currency (cents for dollars). Otherwise null.',
      ),
  })
  .refine((a) => (a.target_price === 'set') === (a.target_price_minor !== null), {
    path: ['target_price_minor'],
    message: 'an amount exactly when target_price is "set"',
  })
  .refine((a) => a.status !== 'keep' || a.target_price !== 'keep', 'nothing to change');

export function updateWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  return chatTool(deps, {
    name: 'update_watch',
    description:
      'Proposes to pause or resume one watch, or to set or clear its target price, only when the person asks for it. Nothing changes until they confirm it on screen, so never say it is done. It cannot delete a watch or change anything else.',
    schema,
    sequential: true,
    execute({ watch_id: watchId, status, target_price: change, target_price_minor: amount }) {
      const { profileId } = scope;
      const before = services.watches.get(profileId, watchId);
      const { watch } = before;
      if (watch.status === 'archived') {
        throw new WatchError('archived', 'an archived watch cannot change');
      }
      const paused = status === 'keep' ? null : status === 'pause';
      const targetPrice: Extract<WatchProposal, { kind: 'update_watch' }>['targetPrice'] =
        change === 'set' && amount !== null
          ? { change: 'set', price: statedTarget(scope, amount, watchCurrency(before)) }
          : { change: change === 'clear' ? 'clear' : 'keep' };
      const target =
        targetPrice.change === 'set'
          ? targetPrice.price
          : targetPrice.change === 'clear'
            ? null
            : watch.rules.targetPrice;
      return propose(
        deps,
        { kind: 'update_watch', profileId, watchId, paused, targetPrice, before: heldBy(before) },
        {
          watch_id: watchId,
          status: paused === null ? watch.status : paused ? 'paused' : 'active',
          ...rulesShown(target, watch.rules),
        },
      );
    },
  });
}
