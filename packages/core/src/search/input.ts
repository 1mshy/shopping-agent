// S§5.6 step 1: the interpret call is skipped for an exact URL or a barcode alone. A name is always
// interpreted when a model is configured: a rule that guesses a name is clear loses what the user
// typed (a condition, a price, a quantity, a second product), and the call it saves costs a
// fraction of a cent (the orchestrator's decision in PR 70's second review, the owner's to
// overrule). What the pipeline does with a name when no model is configured is the pipeline
// unit's (P2-6a2), not this function's. Watch intake tells a link from a name
// (normaliseWatchInput); this adds only the barcode.
import { normaliseGtin } from '../matching/gtin.ts';
import { type NormalisedInput, normaliseWatchInput } from '../watches/intake.ts';

export type SearchInputDecision =
  | {
      readonly ok: true;
      readonly path: 'deterministic';
      readonly input:
        | { readonly kind: 'url'; readonly url: string }
        | { readonly kind: 'gtin'; readonly name: string; readonly gtin: string };
      /** As watch intake keys it (`url:` or `query:`). */
      readonly key: string;
    }
  | { readonly ok: true; readonly path: 'interpret'; readonly name: string; readonly key: string }
  | Extract<NormalisedInput, { readonly ok: false }>;

export function searchInputPath(raw: string): SearchInputDecision {
  const n = normaliseWatchInput(raw);
  if (!n.ok) return n;
  if (n.kind === 'product') {
    return { ok: true, path: 'deterministic', input: { kind: 'url', url: n.value }, key: n.key };
  }
  const name = n.value;
  // A barcode alone: GTIN-8, -12, -13 or -14 (spaces or dashes allowed) whose check digit holds.
  const gtin = /^[0-9][0-9 -]*$/.test(name) ? normaliseGtin(name) : null;
  if (gtin !== null) {
    return { ok: true, path: 'deterministic', input: { kind: 'gtin', name, gtin }, key: n.key };
  }
  return { ok: true, path: 'interpret', name, key: n.key };
}
