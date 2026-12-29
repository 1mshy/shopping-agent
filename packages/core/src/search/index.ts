// The pure core of a fast search (S§5.6 steps 1, 3 and 6; P2-6a1). The pipeline in apps/server
// does the I/O (saves the run, fans out, reads, matches) and hands what it gathered to these
// functions; everything here is a function of its arguments: no clock, no I/O, no model.
//
// Design note.
//
// Input (`rankResult`): the run's intent (its currency, market country, budget, conditions and
// must-haves: the hard constraints a SearchIntent carries) and every listing the run found, each
// with its store (id, host, trust tier), channel, condition, the matcher's verdict on what its own
// page states (null when the page was not read or not judged), the options it states, and its
// latest observation (null when no price was read).
//
// Output: three ordered groups (exact, substitute, used), a list of rows shown apart, and the
// headline. Every input listing is in exactly one place, with every reason it cannot headline.
// - used: a marketplace listing, a known condition other than new, or a title that carries a
//   condition word while the page states new or nothing (S§5.5 "Title signal"); else
// - exact: relation `exact` (a substitute is never shown as an exact match, S§5.4); else
// - substitute: variant, bundle, other_model, other_line, and `unknown` or no verdict
//   (identity unconfirmed, labelled so).
// - apart (group null), the first that applies: an invalid listing (a value of its own is
//   wrong, said in `problem`; the rest is still ranked, S§2.8); blocked store; not the product (accessory or
//   part); a price in another currency than the intent's (never converted, never interleaved);
//   over the budget; a condition the intent did not ask, for a row that would be exact (moved out
//   of the exact group with its reason, S§5.6 step 6); an outlier (S§5.5, shown separately; new
//   and unstated conditions form one comparison set, each other condition its own, retail and
//   marketplace together, out-of-stock listings in it; a row whose title carries a condition word
//   backs only the prices of that word's class, but still contradicts the others; stores are the voices, one price each: a
//   listing is judged only against other stores' prices, a price no other store backs is set
//   apart when another store contradicts it, and one other stores back only beyond a 4-times step
//   and when at least as many stores contradict it as hold it; see outlier.ts).
// - left out (counted in `leftOut`, nowhere else): a listing without a usable id, which nothing
//   could refer to (none, or a malformed listing's id that another listing also has); it does not
//   refuse the run.
//
// Ordering, within a group: verified price in the intent currency and not out of stock first
// ("ranked"), then out of stock, then found without a verified price. Ranked rows by item price
// (or, on the delivered basis, rows with a known delivered total first, by that total), then on a
// tie: a stated condition before an unstated one; in stock before unknown stock; trust known, unverified, caution; a known delivered total
// before an unknown one, lower first; a page that states new before any other; a title with no
// signal that counts before one with a signal (S§5.5 "Price ties"); the store's host in lower case;
// the listing's link; and, for listings given without links, the listing id. The last key is unique, so the order is total and
// does not depend on the input order; and with links given it depends neither on when a listing was
// read nor on its id, which follow the order of the reads (P2-F7). Apart rows: by reason in the
// order above, then by currency code, then as in a group.
//
// The headline is the first row, by that order, of those with no exclusion: relation `exact`, a
// verified price in the intent currency, not an outlier, a store neither caution nor blocked, not a
// marketplace listing (its seller is not the store whose trust tier is known, S§5.9), not
// out of stock (unknown stock is labelled, not excluded: the store asked that price, as the deal
// verdict counts it), a condition the intent asked (an unstated condition at a retail store counts
// as asked when new was asked, and the headline says `condition: 'unknown'`), a title whose
// condition word, where the page states new or nothing, was asked too, within the budget,
// and on the delivered basis a known delivered total. None qualifies: no headline, and the result
// says why (`no_listings` when nothing was left to place); it never falls back to an unverified
// offer.
//
// `buildCoverage` folds the pipeline's events into the S§2.8 coverage record; `clarifyChip` is the
// S§5.4 "Clarify in code" rule; `searchInputPath` decides when the interpret call is skipped.
export {
  CLARIFY_MAX_STEP,
  CLARIFY_MIN_GROUP,
  CLARIFY_SPREAD_BP,
  type ClarifyChip,
  type ClarifyDecision,
  type ClarifyInput,
  type ClarifyOption,
  COSMETIC_WORDS,
  clarifyChip,
  SIZING_WORDS,
} from './clarify.ts';
export {
  buildCoverage,
  COVERAGE_REFUSALS,
  type CoverageEvent,
  type CoverageFeed,
  type CoverageRefusal,
  type CoverageSourceRef,
  type CoverageState,
  coverageRecord,
  feedCoverage,
  startCoverage,
} from './coverage.ts';
export {
  type SearchInputDecision,
  searchInputPath,
} from './input.ts';
export type { SearchOutlier } from './outlier.ts';
export {
  APART_REASONS,
  type ApartReason,
  dealPeers,
  HEADLINE_EXCLUSIONS,
  type Headline,
  type HeadlineExclusion,
  type PriceBasis,
  type RankInput,
  type RankIntent,
  type RankListing,
  type RankObservation,
  type RankRefusal,
  type RankResult,
  type ResultRow,
  type RowSection,
  rankResult,
  type SearchResult,
} from './rank.ts';
export {
  askedConditionOf,
  statedConditionOf,
  TITLE_CONDITIONS,
  type TitleCondition,
  titleConditionOf,
} from './title-condition.ts';
