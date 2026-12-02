// The user's market (S§2.3) as one value, for the watches, the sweep and the search: all three
// market settings, or null while any is missing (the first-run wizard's locale step is not done).
// There is no default for any of them (S§2.2: no default currency).
//
// The desired currency (S§5.2 "Currency steering", the owner's ruling of 2026-11-29: "The user will
// eventually be able to set his desired currency") has no setting yet: a listing with no currency
// of its own yet is steered to the market's currency (a listing's adopted one comes first). The seam for a later setting is packages/sources `Market.desiredCurrency`:
// a market the sweep is given with `desiredCurrency` set is steered to it, and the readers need no
// change. Give it only to the sweep's market (apps/server/src/index.ts → createRuntime): this
// `UserMarket` also goes to the directory, which stores it under a strict schema
// (directory/triage.ts `marketSchema`), so a field added here breaks every fingerprint.
import type { MinorUnitCurrency } from '@agentic-dasher/shared';
import type { SettingsReader } from './registry.ts';

export interface UserMarket {
  readonly country: string;
  readonly currency: MinorUnitCurrency;
  readonly language: string;
}

export function userMarket(settings: SettingsReader): UserMarket | null {
  const country = settings.get('market.country');
  const currency = settings.get('market.currency');
  const language = settings.get('market.language');
  if (country === undefined || currency === undefined || language === undefined) return null;
  return { country, currency, language };
}
