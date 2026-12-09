// S§5.6 step 1: "Skipped for exact URLs and clear names" (S§5.4: "An exact URL or a clear product
// name takes a deterministic path with no planning call"). Watch intake already tells a link from
// a name (normaliseWatchInput); this adds only what makes a name clear.
import type { NormalisedInput } from '../watches/intake.ts';

export type SearchInputDecision =
  | {
      readonly ok: true;
      readonly path: 'deterministic';
      readonly input:
        | { readonly kind: 'url'; readonly url: string }
        | { readonly kind: 'gtin'; readonly name: string; readonly gtin: string }
        | { readonly kind: 'model_name'; readonly name: string; readonly codes: readonly string[] };
      /** As watch intake keys it (`url:` or `query:`). */
      readonly key: string;
    }
  | { readonly ok: true; readonly path: 'interpret'; readonly name: string; readonly key: string }
  | Extract<NormalisedInput, { readonly ok: false }>;

export function searchInputPath(_raw: string): SearchInputDecision {
  throw new Error('not implemented');
}
