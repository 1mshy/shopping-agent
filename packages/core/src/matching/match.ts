// The matcher's code tiers (S§5.4 tiers 1-2): identifiers, then title rules, then the must-have
// check. Pure: no I/O, no clock, no model. `unknown` means the code tiers cannot decide, and the
// listing goes to the model judge (tier 3) or stays "unconfirmed".
import type { MatchRelation } from '@agentic-dasher/shared';
import { analyseAsked, analyseListing } from './analyse.ts';
import { writtenApart } from './apart.ts';
import { mpnConflict, tier1 } from './identifiers.ts';
import { attributeKey, checkMustHave } from './must-have.ts';
import { applyRules } from './rules.ts';
import type { MatchDecision, MatchInput, MatchOptions, MatchOutput, Reading } from './types.ts';

/** Title relations that deny identity outright (a variant still names the product). */
const REJECTIONS: ReadonlySet<MatchRelation> = new Set([
  'accessory_or_part',
  'other_line',
  'other_model',
  'bundle',
]);

/**
 * Bumped whenever a rule, a word class or the precedence changes, so that cached verdicts made
 * by an older matcher are not reused (S§5.4 verdict cache key).
 */
export const MATCHER_VERSION = 'matcher-t12.6';

const decision = (
  relation: MatchRelation,
  attrs: readonly string[],
  decidedBy: MatchDecision['decidedBy'],
  rule: string,
): MatchDecision => ({
  relation,
  differingAttrs: relation === 'exact' ? [] : [...new Set(attrs.map(attributeKey))],
  decidedBy,
  rule,
});

/**
 * One pass: the decision with the tier that made it and the rule that fired:
 * 1. identifiers and title rules agree, or one is silent: the title's label, or `exact` when an
 *    identifier confirms a title that names nothing against it;
 * 2. an identifier match against a title the rules reject: `unknown` (neither decides);
 * 3. an `exact` is then checked against the must-have attributes (a stated conflict is a
 *    `variant`), and, when no identifier confirmed it, against the page's own identifiers: two
 *    valid GTINs that differ, or another part number, leave it `unknown`.
 * `apart`: a code the listing writes together is read as the asked name writes it (`writtenApart`).
 */
function decideAs(input: MatchInput, reading: Reading, apart = false): MatchDecision {
  const { asked } = input;
  const listing = apart ? writtenApart(asked, input.listing) : input.listing;
  const a = analyseAsked(asked, reading);
  const l = analyseListing(listing, reading);
  const title = applyRules(a, l, asked, listing);
  // The asked MPN when the intent has one; otherwise the model codes its name states (a name such
  // as "dewalt dcd793d1" carries its model number, and the brand still has to be confirmed).
  const askedMpns = typeof asked.mpn === 'string' && asked.mpn !== '' ? [asked.mpn] : a.codes;
  const ids = tier1({
    askedGtin: asked.gtin,
    askedMpns,
    brandConfirmed: title.brandConfirmed,
    listingGtin: listing.gtin,
    listingMpn: listing.mpn,
  });
  const byIdentifier = ids.kind === 'gtin' || ids.kind === 'mpn';

  if (byIdentifier && REJECTIONS.has(title.relation)) {
    return decision('unknown', [], 'rules', `${ids.kind}_vs_${title.rule}`);
  }
  const exact = title.relation === 'exact' || (byIdentifier && title.relation === 'unknown');
  if (!exact) return decision(title.relation, title.differingAttrs, 'rules', title.rule);

  const decidedBy = byIdentifier ? 'identifier' : 'rules';
  const check = checkMustHave(asked.mustHave, l.own, l.prepared, l.variantTokens, listing.variant);
  if (check.kind === 'conflict') return decision('variant', check.attrs, decidedBy, 'must_have');
  if (check.kind === 'incomparable') {
    return decision('unknown', [], decidedBy, 'must_have_incomparable');
  }
  if (!byIdentifier) {
    // The title names the product, but the page's own identifiers say another item. A match
    // needs positive evidence, and here the evidence disagrees, so the code tiers do not decide.
    if (ids.kind === 'gtin_differs') return decision('unknown', [], 'rules', 'gtin_differs');
    if (mpnConflict(asked.mpn, a.codes, listing.mpn)) {
      return decision('unknown', [], 'rules', 'mpn_differs');
    }
  }
  return decision('exact', [], decidedBy, byIdentifier ? ids.kind : title.rule);
}

/** The lenient pass's two rules that only restrict (both say `unknown`): they take an `exact` back. */
const RESTRICTING: ReadonlySet<string> = new Set(['code_shorter', 'loosely_named']);

/**
 * The matcher's decision (S§5.4 tiers 1-2): the strict pass's, with two exceptions.
 * - An `exact` whose code is shorter than the asked one, or is not the asked one letter for letter
 *   where only a lenient reading names the product, is `unknown`. For every caller.
 * - With `openRejections`, another model or line, or a Combo (rule `combo`), that the lenient pass
 *   takes for the product is `unknown` (`lenient_only`).
 * So no lenient reading ever makes a listing `exact`: the lenient pass can only move a verdict to
 * `unknown`. The two passes meet here and not in the title rules, because an equal MPN or GTIN
 * turns a title's `unknown` into `exact` (`decideAs`), and would do so with an opened rejection.
 */
export function decideMatch(input: MatchInput, options: MatchOptions = {}): MatchDecision {
  const strict = decideAs(input, 'strict');
  if (strict.relation === 'exact') {
    // Not `apart`: read as "DCD 791D2", the "DCD791D2" a title mentions beside its own "DCD-791" would
    // state the asked code in full, and the `exact` would stand, for a watch too.
    const { rule } = decideAs(input, 'lenient');
    return RESTRICTING.has(rule) ? decision('unknown', [], 'rules', rule) : strict;
  }
  const rejected =
    strict.relation === 'other_model' ||
    strict.relation === 'other_line' ||
    strict.rule === 'combo';
  if (options.openRejections !== true || !rejected) return strict;
  return decideAs(input, 'lenient', true).relation === 'exact'
    ? decision('unknown', [], 'rules', 'lenient_only')
    : strict;
}

/** `exact` by the title rules alone, no identifier confirming it: a search asks the judge (S§5.4). */
export function isRulesOnlyExact(verdict: {
  readonly relation: MatchRelation;
  readonly decidedBy: string;
}): boolean {
  return verdict.relation === 'exact' && verdict.decidedBy === 'rules';
}

/** The matcher of S§5.4 tiers 1-2: a relation label and the attributes that differ. */
export function matchListing(input: MatchInput, options: MatchOptions = {}): MatchOutput {
  const d = decideMatch(input, options);
  return { relation: d.relation, differingAttrs: d.differingAttrs };
}
