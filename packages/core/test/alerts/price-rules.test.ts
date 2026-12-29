// The price-alert decision beyond the corpus: boundaries at ±1 minor unit, exactness near 2^53,
// other currency exponents, degenerate histories, the threshold's range, the cooldown's edges and
// the refusals.
import type { MinorUnitCurrency, Money } from '@agentic-dasher/shared';
import { describe, expect, it } from 'vitest';
import {
  type AlertListingRead,
  type AlertObservedRead,
  evaluatePriceAlert,
  type PriceAlertInput,
  type PriceAlertWatch,
} from '../../src/alerts/price-rules.ts';

const MAX = Number.MAX_SAFE_INTEGER;
const NOW = '2026-11-17T09:05:00.000Z';

function obs(
  id: number,
  minute: number,
  price: number | null,
  more: Partial<AlertObservedRead> = {},
): AlertObservedRead {
  return {
    kind: 'observation',
    observationId: id,
    observedAt: `2026-11-17T08:${String(minute).padStart(2, '0')}:00.000Z`,
    currency: 'CAD',
    price,
    availability: 'in',
    readPath: 'platform_json',
    rung: 'api',
    ...more,
  };
}

const money = (amountMinor: number, currency: MinorUnitCurrency = 'CAD'): Money => ({
  amountMinor,
  currency,
});

function watch(more: Partial<PriceAlertWatch> = {}): PriceAlertWatch {
  return {
    currency: 'CAD',
    referencePrice: null,
    targetPrice: null,
    dropBasisPoints: null,
    cooldownSeconds: 43200,
    ...more,
  };
}

/** A drop rule on reference `b` and a confirmed pair at `p` after `flat` reads at `b`. */
function drop(
  b: number,
  p: number,
  bp: number,
  currency: MinorUnitCurrency = 'CAD',
  flat = 3,
): PriceAlertInput {
  const history = Array.from({ length: flat }, (_, i) => obs(101 + i, i, b, { currency }));
  return {
    now: NOW,
    watch: watch({ currency, referencePrice: money(b, currency), dropBasisPoints: bp }),
    reads: [...history, obs(201, 30, p, { currency }), obs(202, 31, p, { currency })],
    lastAcceptedPriceAlert: null,
  };
}

const fired = (input: PriceAlertInput) => evaluatePriceAlert(input).fire;
const silence = (input: PriceAlertInput) => {
  const d = evaluatePriceAlert(input);
  return d.fire ? null : d.silence;
};

describe('drop rule arithmetic', () => {
  it('the user threshold is inclusive, exact without rounding (B = 10001, 5% = 500.05)', () => {
    expect(silence(drop(10001, 10001 - 500, 500))).toBe('below_threshold');
    expect(fired(drop(10001, 10001 - 501, 500))).toBe(true);
  });

  it('the 1% floor is strict and never rounded (B = 10150, 1% = 101.5)', () => {
    // 50 bp keeps the user threshold below the floor.
    expect(silence(drop(10150, 10150 - 101, 50))).toBe('within_noise');
    // 102 > 101.5: rounding B / 100 half up to 102 would wrongly stay silent.
    expect(fired(drop(10150, 10150 - 102, 50))).toBe(true);
  });

  it('the floor at a round reference: 1% is silent, 1% + 1 minor unit fires', () => {
    expect(silence(drop(10000, 9900, 50))).toBe('within_noise');
    expect(fired(drop(10000, 9899, 50))).toBe(true);
  });

  // Changed at review (2026-11-25): a read of 0 used to fire here. A price is above zero, so a
  // zero read is not comparable, and a reference of one minor unit has no lower price to drop to.
  it('a reference of one minor unit: a read of zero is no price, no drop does not fire', () => {
    expect(silence(drop(1, 0, 1))).toBe('currency_mismatch');
    expect(silence(drop(1, 1, 1))).toBe('below_threshold');
  });

  it('a price above the reference is below the threshold', () => {
    expect(silence(drop(10000, 10001, 1))).toBe('below_threshold');
  });

  it('a threshold of 1 bp leaves the 1% floor to decide', () => {
    expect(silence(drop(10000, 9999, 1))).toBe('within_noise');
    expect(silence(drop(10000, 9900, 1))).toBe('within_noise');
    expect(fired(drop(10000, 9899, 1))).toBe(true);
  });

  it('a threshold of 9999 bp needs a 99.99% drop', () => {
    expect(fired(drop(10000, 1, 9999))).toBe(true);
    expect(silence(drop(10000, 2, 9999))).toBe('below_threshold');
  });

  it('stays exact for a reference near 2^53', () => {
    const b = MAX;
    // 5% of MAX is 450359962737049.55; the smallest drop that meets it is 450359962737050.
    const need = Number((BigInt(b) * 500n + 9999n) / 10000n);
    expect(need).toBe(450359962737050);
    expect(fired(drop(b, b - need, 500))).toBe(true);
    expect(silence(drop(b, b - need + 1, 500))).toBe('below_threshold');
  });

  it('works the same in a zero-decimal and a three-decimal currency', () => {
    // JPY: ¥10,000 reference, 1% floor = ¥100.
    expect(silence(drop(10000, 9900, 50, 'JPY'))).toBe('within_noise');
    expect(fired(drop(10000, 9899, 50, 'JPY'))).toBe(true);
    // KWD: 10.000 KWD = 10000 minor units, threshold 5% = 0.500 KWD.
    expect(silence(drop(10000, 9501, 500, 'KWD'))).toBe('below_threshold');
    expect(fired(drop(10000, 9500, 500, 'KWD'))).toBe(true);
  });

  it('a drop of exactly 3 MAD is silent, one minor unit more fires', () => {
    // History 10000 ± 600 (MAD 600 with the pair included as long as it stays in the upper half).
    const noisy = [10000, 10600, 9400, 10000, 10700, 9300, 10000].map((p, i) => obs(101 + i, i, p));
    const at = (p: number): PriceAlertInput => ({
      now: NOW,
      watch: watch({ referencePrice: money(10000), dropBasisPoints: 500 }),
      reads: [...noisy, obs(201, 30, p), obs(202, 31, p)],
      lastAcceptedPriceAlert: null,
    });
    expect(silence(at(8200))).toBe('within_noise');
    expect(fired(at(8199))).toBe(true);
  });
});

describe('confirmation and the read history', () => {
  const base = { now: NOW, lastAcceptedPriceAlert: null } as const;
  const w = watch({ referencePrice: money(10000), dropBasisPoints: 500 });

  it('a history of one read cannot confirm', () => {
    expect(silence({ ...base, watch: w, reads: [obs(201, 30, 9000)] })).toBe(
      'awaiting_confirmation',
    );
  });

  it('a confirmed pair with no other history fires (MAD of the pair is zero)', () => {
    expect(fired({ ...base, watch: w, reads: [obs(201, 30, 9000), obs(202, 31, 9000)] })).toBe(
      true,
    );
  });

  it('an out-of-stock or foreign read before does not confirm', () => {
    const out = obs(201, 30, 9000, { availability: 'out' });
    const usd = obs(201, 30, 9000, { currency: 'USD' });
    for (const before of [out, usd]) {
      expect(silence({ ...base, watch: w, reads: [before, obs(202, 31, 9000)] })).toBe(
        'awaiting_confirmation',
      );
    }
  });

  it('only comparable reads enter the noise window', () => {
    // Sold-out and foreign reads on the same path at wild prices do not widen the noise band.
    const wild = [
      obs(101, 0, 20000, { availability: 'out' }),
      obs(102, 1, 1, { currency: 'USD' }),
      obs(103, 2, 30000, { availability: 'unknown' }),
      obs(104, 3, null, { availability: 'out' }),
    ];
    expect(
      fired({ ...base, watch: w, reads: [...wild, obs(201, 30, 9000), obs(202, 31, 9000)] }),
    ).toBe(true);
  });

  it('accepts reads at the same instant, the array order deciding the last', () => {
    const t = '2026-11-17T08:30:00.000Z';
    const pair = [obs(201, 30, 9000, { observedAt: t }), obs(202, 30, 9000, { observedAt: t })];
    expect(evaluatePriceAlert({ ...base, watch: w, reads: pair })).toMatchObject({
      fire: true,
      observationId: 202,
    });
  });

  it('refuses reads out of order and a read after now', () => {
    expect(() =>
      evaluatePriceAlert({ ...base, watch: w, reads: [obs(202, 31, 9000), obs(201, 30, 9000)] }),
    ).toThrow(RangeError);
    expect(() =>
      evaluatePriceAlert({
        ...base,
        now: '2026-11-17T08:00:00.000Z',
        watch: w,
        reads: [obs(1, 30, 9000)],
      }),
    ).toThrow(RangeError);
  });

  it('a failed read evaluated is silent before anything else', () => {
    const failed: AlertListingRead = {
      kind: 'failed',
      at: '2026-11-17T08:31:00.000Z',
      rung: 'api',
    };
    expect(silence({ ...base, watch: watch({ targetPrice: money(1) }), reads: [failed] })).toBe(
      'failed_read',
    );
  });

  it('an in-stock read without a price, or on a watch with no currency, is not compared', () => {
    expect(
      silence({ ...base, watch: watch({ targetPrice: money(5000) }), reads: [obs(1, 1, null)] }),
    ).toBe('currency_mismatch');
    expect(
      silence({
        ...base,
        watch: watch({ currency: null, targetPrice: money(5000) }),
        reads: [obs(1, 1, 10)],
      }),
    ).toBe('currency_mismatch');
  });

  it('a target or reference in another currency is never compared', () => {
    expect(
      silence({
        ...base,
        watch: watch({ targetPrice: money(5000, 'USD') }),
        reads: [obs(1, 1, 10)],
      }),
    ).toBe('below_threshold');
    const foreignRef = watch({ referencePrice: money(10000, 'USD'), dropBasisPoints: 500 });
    expect(silence({ ...base, watch: foreignRef, reads: [obs(1, 1, 10), obs(2, 2, 10)] })).toBe(
      'no_reference',
    );
  });

  it('with no rule at all nothing fires', () => {
    expect(silence({ ...base, watch: watch(), reads: [obs(1, 1, 10)] })).toBe('below_threshold');
  });

  it('a target met with a drop rule failing fires the target alone', () => {
    const both = watch({
      targetPrice: money(9500),
      referencePrice: money(10000),
      dropBasisPoints: 500,
    });
    expect(evaluatePriceAlert({ ...base, watch: both, reads: [obs(1, 1, 9000)] })).toEqual({
      fire: true,
      rules: ['target_reached'],
      observationId: 1,
      price: money(9000),
      repeat: 'first',
    });
  });
});

// P2-S5: a failed read says nothing of the price, so it no longer breaks a confirmation; across one
// the two prices must agree within 1% of the earlier. Until 2026-12-23 a test here said "a failed
// read between the pair breaks the confirmation".
describe('a failed read between two low reads', () => {
  const failed = (minute: number): AlertListingRead => ({
    kind: 'failed',
    at: `2026-11-17T08:${String(minute).padStart(2, '0')}:00.000Z`,
    rung: 'http',
  });
  const w = watch({ referencePrice: money(10000), dropBasisPoints: 500 });
  // Five reads at the reference first, so that the noise window's spread decides nothing here.
  const flat = Array.from({ length: 5 }, (_, i) =>
    obs(101 + i, 0, 10000, { observedAt: `2026-10-01T08:0${i}:00.000Z` }),
  );
  const of = (...reads: AlertListingRead[]): PriceAlertInput => ({
    now: NOW,
    watch: w,
    reads: [...flat, ...reads],
    lastAcceptedPriceAlert: null,
  });
  /** A low read, a failed one, and the read evaluated. */
  const across = (first: number, second: number) =>
    of(obs(201, 30, first), failed(31), obs(202, 32, second));

  it('the same low price on both sides fires, resting on the later read', () => {
    expect(evaluatePriceAlert(across(9000, 9000))).toEqual({
      fire: true,
      rules: ['drop'],
      observationId: 202,
      price: money(9000),
      repeat: 'first',
    });
  });

  it('however many reads failed between', () => {
    expect(
      fired(of(obs(201, 30, 9000), failed(31), failed(32), failed(33), obs(202, 34, 9000))),
    ).toBe(true);
  });

  it('exactly 1% of the earlier price apart confirms, one minor unit more does not', () => {
    expect(fired(across(9000, 9090))).toBe(true);
    expect(silence(across(9000, 9091))).toBe('awaiting_confirmation');
    // 1% of the later price (89.1) would refuse this one.
    expect(fired(across(9000, 8910))).toBe(true);
    expect(silence(across(9000, 8909))).toBe('awaiting_confirmation');
  });

  it('the 1% is never rounded (1% of 9050 is 90.5)', () => {
    expect(fired(across(9050, 9140))).toBe(true);
    expect(silence(across(9050, 9141))).toBe('awaiting_confirmation');
  });

  it('a different low price waits, and is confirmed by the next read that agrees with it', () => {
    const waiting = [obs(201, 30, 9000), failed(31), obs(202, 32, 8000)];
    expect(silence(of(...waiting))).toBe('awaiting_confirmation');
    expect(fired(of(...waiting, failed(33), obs(203, 34, 8000)))).toBe(true);
    expect(fired(of(...waiting, obs(203, 34, 8000)))).toBe(true);
  });

  it('with nothing failed between, two low reads need not agree', () => {
    expect(fired(of(obs(201, 30, 9000), obs(202, 32, 8000)))).toBe(true);
    // Nor does a failure before the pair ask it of them.
    expect(fired(of(obs(200, 29, 10000), failed(30), obs(201, 31, 9000), obs(202, 32, 8000)))).toBe(
      true,
    );
  });

  it('each of the two must itself meet the rule, however close they are', () => {
    // 9540 is 4.6% under the reference and within 1% of 9500.
    expect(silence(across(9540, 9500))).toBe('awaiting_confirmation');
    expect(silence(across(9500, 9540))).toBe('below_threshold');
  });

  it('the first of the two must be beyond the noise too, by the floor and by the spread', () => {
    const half = watch({ referencePrice: money(10000), dropBasisPoints: 50 });
    // 1% under the reference is not beyond it.
    expect(silence({ ...across(9900, 9899), watch: half })).toBe('awaiting_confirmation');
    expect(fired({ ...across(9899, 9899), watch: half })).toBe(true);
    // Reads whose median absolute deviation is 1.00 with the pair among them: 3.00 is not beyond it.
    const spread = [9900, 9950, 10000, 10050, 10100].map((price, i) =>
      obs(101 + i, 0, price, { observedAt: `2026-10-01T08:0${i}:00.000Z` }),
    );
    const wide = (first: number, second: number) => ({
      ...of(),
      watch: half,
      reads: [...spread, obs(201, 30, first), failed(31), obs(202, 32, second)],
    });
    expect(silence(wide(9700, 9650))).toBe('awaiting_confirmation');
    expect(fired(wide(9699, 9650))).toBe(true);
  });

  it('a good read that says otherwise between them still breaks the pair', () => {
    const between = [
      obs(150, 32, 10000),
      obs(150, 32, 9000, { availability: 'out' }),
      obs(150, 32, 9000, { availability: 'unknown' }),
      obs(150, 32, 9000, { currency: 'USD' }),
      obs(150, 32, null),
      obs(150, 32, 0),
      obs(150, 32, 9000, { readPath: 'json_ld' }),
      obs(150, 32, 9000, { rung: 'http' }),
    ];
    for (const read of between) {
      expect(
        silence(of(obs(201, 30, 9000), failed(31), read, failed(33), obs(202, 34, 9000))),
      ).toBe('awaiting_confirmation');
    }
  });

  it('a failed read alone confirms nothing', () => {
    expect(silence(of(failed(31), obs(202, 32, 9000)))).toBe('awaiting_confirmation');
    expect(silence(of(obs(100, 29, 10000), failed(31), obs(202, 32, 9000)))).toBe(
      'awaiting_confirmation',
    );
  });

  it('a failed read that is the one evaluated never fires, whatever stands before it', () => {
    expect(silence(of(obs(201, 30, 9000), failed(31)))).toBe('failed_read');
    expect(silence(of(obs(201, 30, 9000), obs(202, 31, 9000), failed(32)))).toBe('failed_read');
  });

  it('has no bound in time, as a pair with nothing failed between has none', () => {
    const old = obs(201, 30, 9000, { observedAt: '2026-10-20T08:30:00.000Z' });
    expect(fired(of(old, obs(202, 32, 9000)))).toBe(true);
    expect(fired(of(old, failed(31), obs(202, 32, 9000)))).toBe(true);
  });
});

describe('repeats and the cooldown', () => {
  const target = (cooldownSeconds: number) => watch({ targetPrice: money(5000), cooldownSeconds });
  const after = (
    acceptedAt: string,
    price: number,
    cooldownSeconds = 43200,
    last: Money = money(4500),
  ): PriceAlertInput => ({
    now: NOW,
    watch: target(cooldownSeconds),
    reads: [obs(401, 4, price)],
    lastAcceptedPriceAlert: { price: last, acceptedAt },
  });
  const repeat = (input: PriceAlertInput) => {
    const d = evaluatePriceAlert(input);
    return d.fire ? d.repeat : d.silence;
  };

  it('a cooldown of 0 is over at once: the same price is unchanged, a moved one fires', () => {
    expect(repeat(after(NOW, 4500, 0))).toBe('unchanged_price');
    expect(repeat(after(NOW, 4600, 0))).toBe('moved_after_cooldown');
    expect(repeat(after(NOW, 4499, 0))).toBe('further_drop');
  });

  it('a further drop of one minor unit bypasses the cooldown', () => {
    expect(repeat(after(NOW, 4499))).toBe('further_drop');
    expect(repeat(after(NOW, 4500))).toBe('cooldown');
  });

  it('an acceptance stamped after now is still inside the cooldown', () => {
    expect(repeat(after('2026-11-17T10:00:00.000Z', 4600))).toBe('cooldown');
  });

  it('a cooldown as long as the safe-integer range does not overflow', () => {
    expect(repeat(after('2000-01-01T00:00:00.000Z', 4600, MAX))).toBe('cooldown');
  });

  it('a last alert in another currency is neither undercut nor equalled', () => {
    expect(repeat(after(NOW, 1, 43200, money(4500, 'USD')))).toBe('cooldown');
    expect(repeat(after('2026-11-01T00:00:00.000Z', 4500, 43200, money(4500, 'USD')))).toBe(
      'moved_after_cooldown',
    );
  });
});

describe('refusals', () => {
  const ok: PriceAlertInput = {
    now: NOW,
    watch: watch({ targetPrice: money(5000) }),
    reads: [obs(1, 1, 4000)],
    lastAcceptedPriceAlert: null,
  };

  it('refuses no read', () => {
    expect(() => evaluatePriceAlert({ ...ok, reads: [] })).toThrow(RangeError);
  });

  it('refuses a drop threshold outside 0 < bp < 10000 and a fractional one', () => {
    for (const bp of [0, -1, 10000, 12.5]) {
      expect(() => evaluatePriceAlert({ ...ok, watch: watch({ dropBasisPoints: bp }) })).toThrow(
        RangeError,
      );
    }
  });

  it('refuses a negative or fractional cooldown', () => {
    expect(() => evaluatePriceAlert({ ...ok, watch: watch({ cooldownSeconds: -1 }) })).toThrow(
      RangeError,
    );
    expect(() => evaluatePriceAlert({ ...ok, watch: watch({ cooldownSeconds: 1.5 }) })).toThrow(
      RangeError,
    );
  });

  it('refuses a negative, fractional or unsafe price', () => {
    for (const price of [-1, 0.5, MAX + 1]) {
      expect(() => evaluatePriceAlert({ ...ok, reads: [obs(1, 1, price)] })).toThrow(RangeError);
    }
  });

  it('refuses a malformed timestamp', () => {
    expect(() => evaluatePriceAlert({ ...ok, now: '2026-11-17 09:05' })).toThrow(RangeError);
    expect(() =>
      evaluatePriceAlert({
        ...ok,
        lastAcceptedPriceAlert: { price: money(4500), acceptedAt: 'yesterday' },
      }),
    ).toThrow(RangeError);
  });
});

describe('a zero price is no price', () => {
  const watch: PriceAlertWatch = {
    currency: 'CAD',
    referencePrice: money(10_000),
    targetPrice: money(5_000),
    dropBasisPoints: 500,
    cooldownSeconds: 43_200,
  };
  const input = (reads: readonly AlertListingRead[]): PriceAlertInput => ({
    now: NOW,
    watch,
    reads,
    lastAcceptedPriceAlert: null,
  });

  it('never fires on a read whose price is 0, though it is under the target and the drop rule', () => {
    expect(evaluatePriceAlert(input([obs(1, 0, 0), obs(2, 5, 0)]))).toEqual({
      fire: false,
      silence: 'currency_mismatch',
    });
  });

  it('does not let a zero read confirm a real drop', () => {
    expect(evaluatePriceAlert(input([obs(1, 0, 0), obs(2, 5, 9_000)]))).toEqual({
      fire: false,
      silence: 'awaiting_confirmation',
    });
  });
});
