// How the two watch tools record a proposal (../proposals.ts): at most MAX_PROPOSALS a run, counted
// once kept, and a result that says nothing was done and what would be stored if confirmed.
import { checkWatchRules } from '@agentic-dasher/core';
import type { Money, WatchRules } from '@agentic-dasher/shared';
import { MAX_PROPOSALS, type WatchProposal } from '../proposals.ts';
import { asOf, shownPrice, type ToolDeps, ToolRefused } from './common.ts';

/** The rules as the watch service would store them: with none left, its default drop. */
export function rulesShown(targetPrice: Money | null, rest?: WatchRules) {
  const checked = checkWatchRules({
    targetPrice,
    dropBasisPoints: rest?.dropBasisPoints ?? null,
    restock: rest?.restock ?? false,
    cooldownSeconds: null,
  });
  if (!checked.ok) throw new Error(`watch rules: ${checked.refusal}`);
  const { rules } = checked;
  return {
    target_price: rules.targetPrice === null ? null : shownPrice(rules.targetPrice),
    drop_basis_points: rules.dropBasisPoints,
    restock_alert: rules.restock,
  };
}

export function propose(
  { services, scope }: ToolDeps,
  proposal: WatchProposal,
  wouldStore: object,
): object {
  if (scope.counts.proposals >= MAX_PROPOSALS) {
    throw new ToolRefused(
      'proposal_limit',
      'a further proposal in a run that has made all it may; nothing was proposed',
      'Ask the person to confirm or dismiss the proposals already on screen first.',
    );
  }
  const id = services.proposals.add(proposal);
  scope.counts.proposals += 1;
  return {
    proposal_id: id,
    status: 'awaiting_confirmation',
    done: false,
    meaning: 'Nothing has changed. The person must confirm this on screen; do not say it is done.',
    as_of: asOf(scope),
    would_store: wouldStore,
  };
}
