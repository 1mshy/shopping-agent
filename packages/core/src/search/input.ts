// S§5.6 step 1: "Skipped for exact URLs and clear names" (S§5.4: "An exact URL or a clear product
// name takes a deterministic path with no planning call"). Watch intake already tells a link from
// a name (normaliseWatchInput); this adds only what makes a name clear. The spec does not define a
// clear name; here it is one the matcher can judge listings against without a planner:
// - a barcode alone (GTIN-8/12/13/14 whose check digit holds), or
// - a name with a model code of at least 4 letters and digits (as the matcher reads codes, so
//   "DCD793D1", "WH-1000XM5") beside at least one word (a brand or line the matcher confirms),
//   that does not ask for a part or accessory ("case for ...").
// Anything else ("iphone 15 pro", "cheap headphones", a bare code) goes to the interpret call.
import { analyseAsked } from '../matching/analyse.ts';
import { normaliseGtin } from '../matching/gtin.ts';
import { type NormalisedInput, normaliseWatchInput } from '../watches/intake.ts';

export type SearchInputDecision =
  | {
      readonly ok: true;
      readonly path: 'deterministic';
      readonly input:
        | { readonly kind: 'url'; readonly url: string }
        | { readonly kind: 'gtin'; readonly name: string; readonly gtin: string }
        | { readonly kind: 'model_name'; readonly name: string; readonly code: string };
      /** As watch intake keys it (`url:` or `query:`). */
      readonly key: string;
    }
  | { readonly ok: true; readonly path: 'interpret'; readonly name: string; readonly key: string }
  | Extract<NormalisedInput, { readonly ok: false }>;

/** The shortest model code that makes a name clear. */
const MIN_CODE_LENGTH = 4;

export function searchInputPath(raw: string): SearchInputDecision {
  const n = normaliseWatchInput(raw);
  if (!n.ok) return n;
  if (n.kind === 'product') {
    return { ok: true, path: 'deterministic', input: { kind: 'url', url: n.value }, key: n.key };
  }
  const name = n.value;
  const gtin = /^[0-9][0-9 -]*$/.test(name) ? normaliseGtin(name) : null;
  if (gtin !== null) {
    return { ok: true, path: 'deterministic', input: { kind: 'gtin', name, gtin }, key: n.key };
  }
  const asked = analyseAsked({
    name,
    brand: null,
    model: null,
    mpn: null,
    gtin: null,
    mustHave: [],
    packQuantity: null,
  });
  const codes = asked.codes.filter((c) => c.length >= MIN_CODE_LENGTH);
  const hasWord = asked.tokens.some((t) => t.kind === 'word');
  if (codes.length > 0 && hasWord && !asked.isPart) {
    return {
      ok: true,
      path: 'deterministic',
      input: { kind: 'model_name', name, code: codes[0] ?? '' },
      key: n.key,
    };
  }
  return { ok: true, path: 'interpret', name, key: n.key };
}
