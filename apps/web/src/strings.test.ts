import {
  AVAILABILITIES,
  CHAT_REFERENCE_KINDS,
  type ChatJudged,
  CONDITIONS,
  DEAL_VERDICTS,
  GONE_REASONS,
  LOST_STEP_ENDS,
  MATCH_RELATIONS,
  MODEL_STEPS,
  NOTIFICATION_KINDS,
  ONLY_PASTED_REASONS,
  READ_FAILURE_CAUSES,
  REFERENCE_KINDS,
  STORE_READ_FAILURES,
  STORE_READ_STATES,
  TRUST_TIERS,
  WATCH_LISTING_ROLES,
  WATCH_LOOKUP_ERRORS,
  WATCH_LOOKUP_STATES,
} from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import { t, worded } from './strings.ts';

describe('the tracked variant line (S§5.12)', () => {
  it('says how the variant was chosen', () => {
    expect(t.trackingVariant('A1 mini', 'default')).toBe(
      'Tracking: A1 mini, picked as the plain product',
    );
    expect(t.trackingVariant('A1 mini Combo', 'person')).toBe(
      'Tracking: A1 mini Combo, chosen by you',
    );
    expect(t.trackingVariant('Red', 'link')).toBe('Tracking: Red');
    expect(t.trackingVariant(null, 'link')).toBe('Tracking: a variant not named yet');
  });
});

describe('a gone listing (S§5.8 gone listings)', () => {
  it('says why the page is gone and what the watch does about it', () => {
    expect(t.goneLine(t.goneReason.redirected_listing ?? null, 'Nov 29, 2026, 10:30 PM')).toBe(
      'Gone since Nov 29, 2026, 10:30 PM: the link now opens a list of products (a collection, category or search). It is checked once a week and comes back on its own if the page shows this product again; meanwhile the watch looks for the product again, on this store first.',
    );
    expect(t.goneLine(null, 'today')).toContain('the product page is gone');
  });
});

// The UI check of 2026-12-01 (M1) found raw codes on screen: `not_found`, `rate_limited`, `in`,
// `tracked`, "Lookup: queued", `mixed_currency`. Every value of each vocabulary the watch page shows
// has words of its own in strings.ts; a code added later falls back to a generic sentence.
/** Every code of a type that has no list of its own: one left out does not compile. */
const codesOf = <K extends string>(all: Record<K, true>) => Object.keys(all);

describe('every code the watch page shows has words (M1)', () => {
  const vocabularies: [string, readonly string[], Readonly<Record<string, string>>][] = [
    ['read failure causes', [...READ_FAILURE_CAUSES, 'fetch_failed'], t.readFailure],
    ['availability', AVAILABILITIES, t.availabilityLabel],
    ['conditions', CONDITIONS, t.conditionLabel],
    ['watch listing roles', WATCH_LISTING_ROLES, t.role],
    ['lookup states', WATCH_LOOKUP_STATES, t.lookupState],
    // Review of PR 59, item 2: the stored text ("fetch failed") reached the card.
    ['lookup errors', WATCH_LOOKUP_ERRORS, t.lookupErrorText],
    ['reference kinds', REFERENCE_KINDS, t.referenceKind],
    ['trust tiers', TRUST_TIERS, t.trustTier],
    ['kinds of notification', NOTIFICATION_KINDS, t.alertKind],
    ['gone reasons', GONE_REASONS, t.goneReason],
    ['deal verdicts', DEAL_VERDICTS, t.verdictLabel],
    ['store read states', STORE_READ_STATES, t.search.readState],
    ['store read failures', STORE_READ_FAILURES, t.search.readFailed],
    ['why only a pasted link was looked at', ONLY_PASTED_REASONS, t.search.onlyPasted],
    ['model steps', MODEL_STEPS, t.search.modelStep],
    ['ends of a model step', LOST_STEP_ENDS, t.search.modelStepEnded],
    ['what is missing from a chat reply', CHAT_REFERENCE_KINDS, t.chat.missing],
    ['what a search made of a listing', MATCH_RELATIONS, t.chat.relation],
    [
      'why a search set a listing apart',
      codesOf<NonNullable<ChatJudged['apart']>>({
        invalid_listing: true,
        blocked_store: true,
        not_the_product: true,
        other_currency: true,
        over_budget: true,
        condition_not_asked: true,
        outlier: true,
      }),
      t.chat.apart,
    ],
    [
      'the condition a title carries',
      codesOf<NonNullable<ChatJudged['titleCondition']>>({
        for_parts: true,
        used: true,
        refurbished: true,
        open_box: true,
      }),
      t.chat.titleClass,
    ],
    // apps/server chat/tools (the server is no runtime dependency of the web app).
    [
      'the chat’s tools',
      [
        'search_products',
        'get_listing',
        'list_watches',
        'create_watch',
        'update_watch',
        'dig_deeper',
        'suggest_profile_note',
      ],
      t.chat.tool,
    ],
    // packages/core prices/verdict.ts UnjudgedReason (core is not a dependency of the web app).
    [
      'unjudged reasons',
      [
        'no_current_price',
        'current_out_of_stock',
        'current_stale',
        'history_under_14_days',
        'history_under_35_days',
        'fewer_than_3_price_levels',
        'no_priced_time_in_window',
        'no_peers',
        'not_cheapest',
        'outlier',
      ],
      t.unjudgedReason,
    ],
  ];
  for (const [name, codes, words] of vocabularies) {
    it(name, () => {
      for (const code of codes) {
        const text = words[code];
        expect(text, `${name}: ${code}`).toBeTruthy();
        // Words, not the code again.
        expect(text, `${name}: ${code}`).not.toBe(code);
        expect(text, `${name}: ${code}`).not.toMatch(/\b[a-z]+_[a-z_]+\b/);
      }
    });
  }

  it('an unknown code gets a generic sentence with the code beside it, never the code alone', () => {
    expect(worded(t.readFailure, 'rate_limited', t.readFailureUnknown)).toEqual({
      text: t.readFailure.rate_limited,
      code: null,
    });
    expect(worded(t.readFailure, 'brand_new_code', t.readFailureUnknown)).toEqual({
      text: t.readFailureUnknown,
      code: 'brand_new_code',
    });
    // So an older page that meets the cause P2-W3b added says the same, with the code.
    const { too_much_work: words, ...before } = t.readFailure;
    expect(words).toBe(
      'the page is too large or too complex for this app to read, so no price was taken.',
    );
    expect(worded(before, 'too_much_work', t.readFailureUnknown)).toEqual({
      text: t.readFailureUnknown,
      code: 'too_much_work',
    });
    // P2-W7: true of a version that is gone, of one the page never had, and of several of which none
    // could be picked, so it says neither that there is no price nor which of these it was.
    expect(t.readFailure.variant_not_found).toBe(
      'this app found no version on the page that it can be sure is the one to follow, so no price was taken.',
    );
    // What helps names the controls of the card by their own words, and promises nothing: there may
    // be no version to choose, or none with an address of its own.
    expect(t.versionAdvice.choose).toBe(
      `The last read saw the variants offered here, but this app cannot tell which one to follow. Choose yours under “${t.otherVariant}” and press “${t.trackVariant}”.`,
    );
    expect(t.versionAdvice.open).toBe(
      'Open the link. If you can choose your version there and the address changes when you do, paste the new address on the Watches page to watch it there. If not, this app may not be able to follow that version at this store.',
    );
    // An inherited property name is not a word for a code.
    expect(worded(t.readFailure, 'toString', t.readFailureUnknown).code).toBe('toString');
  });
});
