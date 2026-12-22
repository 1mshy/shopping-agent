// `update_watch`: pauses, resumes, or sets or clears the target price of one watch, through the
// function `PATCH /watches/:id` calls. Nothing else of that route is offered: a drop percentage, a
// cooldown and a reference price are figures the amount guard does not cover, and deleting a watch
// is a human-only door (S§5.15).
import {
  Id,
  type MinorUnitCurrency,
  UpdateWatchBody,
  type WatchDetail,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { asOf, chatTool, shownWatch, statedTarget, type ToolDeps } from './common.ts';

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

/** The watch's currency; before its first read, the one its tracked listings all have. */
function currencyOf({ watch, listings }: WatchDetail): MinorUnitCurrency | null {
  if (watch.currency !== null) return watch.currency;
  const tracked = listings.filter((l) => l.role === 'tracked').map((l) => l.currency);
  const [first] = tracked;
  return first === undefined || first === 'unknown' || tracked.some((c) => c !== first)
    ? null
    : first;
}

export function updateWatch(deps: ToolDeps) {
  const { services, scope } = deps;
  const { watches } = services;
  return chatTool(deps, {
    name: 'update_watch',
    description:
      'Pauses or resumes one watch, or sets or clears its target price, only when the person asks for it. It cannot delete a watch or change anything else. The result shows what is stored now; report that.',
    schema,
    sequential: true,
    execute({ watch_id: id, status, target_price: change, target_price_minor: amount }) {
      const { profileId } = scope;
      const before = watches.get(profileId, id);
      const input = UpdateWatchBody.parse({
        ...(status === 'keep' ? {} : { paused: status === 'pause' }),
        ...(change === 'clear' ? { targetPrice: null } : {}),
        ...(change === 'set' && amount !== null
          ? { targetPrice: statedTarget(scope, amount, currencyOf(before)) }
          : {}),
      });
      return { as_of: asOf(scope), watch: shownWatch(watches.update(profileId, id, input)) };
    },
  });
}
