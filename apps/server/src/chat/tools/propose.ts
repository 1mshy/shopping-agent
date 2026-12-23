// How the two watch tools record a proposal (../proposals.ts): at most MAX_PROPOSALS a run, counted
// once kept, while the profile has room for one more to wait, and a result that says nothing was done
// and what would be stored if confirmed.
import { checkWatchRules } from '@agentic-dasher/core';
import type { MinorUnitCurrency, Money, WatchRules } from '@agentic-dasher/shared';
import { MAX_PROPOSALS, ProposalsFull, type WatchProposal } from '../proposals.ts';
import { asOf, noCurrencyYet, shownPrice, type ToolDeps, ToolRefused } from './common.ts';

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

/**
 * What a proposal that asks for a target price shows of the rules: that the person types the amount
 * on screen, in which currency, and the rules that hold when they give none. Refused while no price
 * was read, since then no currency can be named beside the field.
 */
export function targetAsked(
  currency: MinorUnitCurrency | null,
  without: ReturnType<typeof rulesShown>,
) {
  if (currency === null) throw noCurrencyYet();
  return { target_price: { asked_on_screen: true, currency }, with_none_given: without };
}

const limit = (saw: string) =>
  new ToolRefused(
    'proposal_limit',
    saw,
    'Ask the person to confirm or dismiss the proposals already on screen first.',
  );

/** Keeps the proposal and returns its id, or refuses when too many of the person's wait already. */
function keep({ services }: ToolDeps, proposal: WatchProposal): number {
  try {
    return services.proposals.add(proposal);
  } catch (error) {
    if (!(error instanceof ProposalsFull)) throw error;
    throw limit(
      'a further proposal while as many as may wait for this person do; nothing was proposed',
    );
  }
}

export function propose(deps: ToolDeps, proposal: WatchProposal, wouldStore: object): object {
  const { scope } = deps;
  if (scope.counts.proposals >= MAX_PROPOSALS) {
    throw limit('a further proposal in a run that has made all it may; nothing was proposed');
  }
  const id = keep(deps, proposal);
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
