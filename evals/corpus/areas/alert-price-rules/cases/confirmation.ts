// Which earlier read confirms a drop: across failed reads (P2-S5, PR 135), and on another read path.
import type { ListingRead, PriceAlertCase, PriceAlertInput } from '../contract.ts';
import { cad, daily, FLAT_100, observed, watch } from './fixtures.ts';

const ALERT_RULES = 'S§5.8 Alert rules';
/** The orchestrator's rulings of 2026-12-23 and 2026-12-29 (P2-S5), open to the owner, as the spec has them. */
const PASSED_OVER = {
  how: 'spec',
  ref: `${ALERT_RULES}: "The second read is compared with the last good one before it. Checks that failed between the two, for whatever reason, are passed over when the later price is within 1% of the earlier (inclusive); when it is not, the later read waits for the next." (P2-S5; the orchestrator, 2026-12-23 and 2026-12-29, open to the owner)`,
} as const;
const FAILED_CONFIRMS_NOTHING = {
  how: 'spec',
  ref: `${ALERT_RULES}: "A failed check never confirms or alerts by itself" (P2-S5)`,
} as const;
const CONFIRMED_BY = {
  how: 'spec',
  ref: `${ALERT_RULES}: "A drop fires when the price is below this baseline by more than 3 MAD (floor 1%) and by at least the user's threshold (inclusive), confirmed by a second read on the same read path and rung that itself meets the rule"`,
} as const;
const TWO_PATHS = {
  how: 'spec',
  ref: `${ALERT_RULES}: "Good reads on two read paths still never confirm each other, whether or not a check failed between."`,
} as const;

const at = (minute: number) => `2026-11-17T09:${String(minute).padStart(2, '0')}:00.000Z`;
const failed = (minute: number): ListingRead => ({ kind: 'failed', at: at(minute), rung: 'api' });
const low = (observationId: number, minute: number, price: number) =>
  observed(observationId, at(minute), price);

/** A 5% drop rule on a CA$100.00 reference; evaluated at the last of `reads`, 09:20 at the latest. */
const evaluated = (reads: readonly ListingRead[]): PriceAlertInput => ({
  now: at(20),
  watch: watch({ referencePrice: cad(10000), dropBasisPoints: 500 }),
  reads,
  lastAcceptedPriceAlert: null,
});
const drop = (observationId: number, price: number) =>
  ({
    fire: true,
    rules: ['drop'],
    observationId,
    price: cad(price),
    repeat: 'first',
  }) as const;
const WAITS = { fire: false, silence: 'awaiting_confirmation' } as const;

const BASE =
  'Seven flat CA$100.00 reads first, so the MAD is 0 and the floor is 10000 / 100 = 100; the 5% rule asks for 500.';

export const confirmationCases: readonly PriceAlertCase[] = [
  {
    id: 'failed-read-between-two-low-reads-is-passed-over',
    what: 'A low read, a failed one, the same low price again: the drop is confirmed',
    input: evaluated([...FLAT_100, low(201, 0, 9000), failed(5), low(202, 10, 9000)]),
    expected: drop(202, 9000),
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} Both low reads: 10000 − 9000 = 1000. A shop that refuses every second check never had a drop told before this rule.`,
  },
  {
    id: 'several-failed-reads-between-two-low-reads-are-passed-over',
    what: 'Three failed reads in a row between the two low ones do not stop the drop either',
    input: evaluated([
      ...FLAT_100,
      low(201, 0, 9000),
      failed(5),
      failed(6),
      failed(7),
      low(202, 10, 9000),
    ]),
    expected: drop(202, 9000),
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} The spec says "Checks that failed between the two", with no limit to how many.`,
  },
  {
    id: 'one-percent-apart-across-a-failed-read-confirms',
    what: 'Across a failed read, a later price exactly 1% above the earlier still confirms',
    input: evaluated([...FLAT_100, low(201, 0, 9000), failed(5), low(202, 10, 9090)]),
    expected: drop(202, 9090),
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 1% of the earlier 9000 is 90, and 9090 − 9000 = 90: inclusive. The later read meets the rule itself: 10000 − 9090 = 910.`,
  },
  {
    id: 'more-than-one-percent-apart-across-a-failed-read-waits',
    what: 'One minor unit more than 1% apart across a failed read: the later read waits',
    input: evaluated([...FLAT_100, low(201, 0, 9000), failed(5), low(202, 10, 9091)]),
    expected: WAITS,
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 9091 − 9000 = 91 > 90. Both reads meet the rule (1000 and 909), so only the failed read between them, and the limit it brings, stops this one. With nothing failed between, prices 5% apart confirm (confirming-read-with-smaller-drop-still-meeting-the-rule-fires).`,
  },
  {
    id: 'the-one-percent-is-of-the-earlier-price',
    what: 'A later price below the earlier by exactly 1% of the earlier confirms',
    input: evaluated([...FLAT_100, low(201, 0, 9000), failed(5), low(202, 10, 8910)]),
    expected: drop(202, 8910),
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 9000 − 8910 = 90 = 1% of the earlier 9000; 1% of the later would be 89.1 and refuse it.`,
  },
  {
    id: 'more-than-one-percent-cheaper-across-a-failed-read-waits',
    what: 'One minor unit more than 1% cheaper across a failed read: the later read waits',
    input: evaluated([...FLAT_100, low(201, 0, 9000), failed(5), low(202, 10, 8909)]),
    expected: WAITS,
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 9000 − 8909 = 91 > 90. Both reads meet the rule (1000 and 1091). The limit holds downwards too: a wrong, much lower price read after a failure is not told on its first sight.`,
  },
  {
    id: 'the-read-that-waited-is-confirmed-by-the-next-good-one',
    what: 'After a different low price had to wait, the next good read that agrees with it confirms',
    input: evaluated([
      ...FLAT_100,
      low(201, 0, 9000),
      failed(5),
      low(202, 10, 8000),
      failed(15),
      low(203, 20, 8000),
    ]),
    expected: drop(203, 8000),
    from: [PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 202 is 1000 away from 201, more than 90, and waits. 203 is compared with the last good read, 202 at the same price, and not with 201.`,
  },
  {
    id: 'good-read-at-the-old-price-between-failed-reads-breaks-the-pair',
    what: 'Low, failed, back at the old price, failed, low again: the last low read waits',
    input: evaluated([
      ...FLAT_100,
      low(201, 0, 9000),
      failed(5),
      observed(202, at(10), 10000),
      failed(15),
      low(203, 20, 9000),
    ]),
    expected: WAITS,
    from: [PASSED_OVER, CONFIRMED_BY],
    specDerived: true,
    notes: `${BASE} Only failed reads are passed over. The last good read before 203 is 202 at 10000, which is no drop; the equal price of 201 lies before it.`,
  },
  {
    id: 'failed-read-before-the-first-low-read-confirms-nothing',
    what: 'A failed read and then a first low read: the drop still needs a second one',
    input: evaluated([...FLAT_100, failed(5), low(202, 10, 9000)]),
    expected: WAITS,
    from: [FAILED_CONFIRMS_NOTHING, PASSED_OVER],
    specDerived: true,
    notes: `${BASE} The last good read before 202 is the CA$100.00 read of 2026-11-16, which is no drop. Without the failed read this is drop-without-second-read-awaits-confirmation.`,
  },
  {
    id: 'agreeing-read-short-of-the-threshold-does-not-confirm-across-a-failed-read',
    what: 'Two prices within 1% across a failed read, the earlier short of the threshold: it waits',
    input: evaluated([...FLAT_100, low(201, 0, 9501), failed(5), low(202, 10, 9500)]),
    expected: WAITS,
    from: [CONFIRMED_BY, PASSED_OVER],
    specDerived: true,
    notes: `${BASE} 10000 − 9501 = 499 < 500 and 10000 − 9500 = 500, inclusive: 202 is the first read that meets the rule, and a drop needs two. That the prices agree (1 apart) is asked besides, not instead. That the first read must meet the rule too is a reading of the spec and not its words: it says so of the second read only, and speaks of a drop "confirmed by a second read" and of "two low reads".`,
  },
  {
    id: 'confirming-read-on-another-read-path-of-the-same-rung-awaits-confirmation',
    what: 'Same price and same rung, but the first low read came by another read path: not confirmed',
    input: evaluated([
      ...daily([10000, 10000, 10000, 10000, 10000, 10000, 10000], 101, 'json_ld', 'http'),
      observed(201, at(0), 9000, { readPath: 'microdata', rung: 'http' }),
      observed(202, at(10), 9000, { readPath: 'json_ld', rung: 'http' }),
    ]),
    expected: WAITS,
    from: [CONFIRMED_BY, TWO_PATHS],
    specDerived: true,
    notes: `${BASE} The history and the evaluated read are json_ld on the http rung, the first low read is microdata on the http rung. In drop-confirmed-on-another-read-path-awaits-confirmation the rung differs too; here the path alone does. confirming-read-on-another-rung-awaits-confirmation isolates the rung.`,
  },
  {
    id: 'another-read-path-does-not-confirm-across-a-failed-read',
    what: 'The same two read paths with a failed read between them do not confirm each other either',
    input: evaluated([
      ...daily([10000, 10000, 10000, 10000, 10000, 10000, 10000], 101, 'json_ld', 'http'),
      observed(201, at(0), 9000, { readPath: 'microdata', rung: 'http' }),
      { kind: 'failed', at: at(5), rung: 'http' },
      observed(202, at(10), 9000, { readPath: 'json_ld', rung: 'http' }),
    ]),
    expected: WAITS,
    from: [TWO_PATHS, PASSED_OVER],
    specDerived: true,
    notes: `${BASE} The failed read is passed over and the prices agree, so the read path alone stops this one.`,
  },
];
