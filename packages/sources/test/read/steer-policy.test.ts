// The parts of currency steering that are policy rather than reading (review of PR 55): which
// currency a read is steered to (H2), which kinds of store switch are used and on what evidence
// (one function: the owner's ruling of 2026-11-29, "proven billing only"), and the memory of
// failed steers (L2).
import { describe, expect, it } from 'vitest';
import type { ReadRequest } from '../../src/read/contract.ts';
import {
  acceptStoreSwitch,
  createSteeringMemory,
  STEERING_HOLD_MS,
  STORE_SWITCH_KINDS,
  targetCurrency,
} from '../../src/read/steer.ts';
import { CA, request } from '../structured/helpers.ts';

const URL_ = 'https://www.canakit.com/raspberry-pi-5-8gb.html';

describe('targetCurrency', () => {
  it("is the listing's adopted currency when it has one, else the desired currency", () => {
    expect(targetCurrency(request(URL_))).toBe('CAD');
    expect(targetCurrency({ ...request(URL_), listingCurrency: 'unknown' })).toBe('CAD');
    expect(targetCurrency({ ...request(URL_), listingCurrency: 'USD' })).toBe('USD');
    const desiring: ReadRequest = request(URL_, null, null, { ...CA, desiredCurrency: 'EUR' });
    expect(targetCurrency(desiring)).toBe('EUR');
    expect(targetCurrency({ ...desiring, listingCurrency: 'USD' })).toBe('USD');
  });
});

describe('acceptStoreSwitch: proven billing only', () => {
  it('Shopify Markets on its platform answer; a page switch has none, so it is unproven; converting switchers are not used', () => {
    expect(Object.fromEntries(STORE_SWITCH_KINDS.map((k) => [k, acceptStoreSwitch(k)]))).toEqual({
      shopify_markets: 'platform_answer',
      page_switch: 'unproven',
      woo_plugin: 'not_used',
      magento: 'not_used',
      oscommerce: 'not_used',
    });
  });
});

describe('createSteeringMemory', () => {
  it('holds a failed steer for 7 days, per key, then forgets it', () => {
    expect(STEERING_HOLD_MS).toBe(7 * 24 * 3600_000);
    const memory = createSteeringMemory();
    const t0 = Date.UTC(2026, 10, 29);
    memory.remember('a', t0, 'the switch did not take');
    expect(memory.held('a', t0 + STEERING_HOLD_MS - 1)).toEqual({
      at: t0,
      detail: 'the switch did not take',
    });
    expect(memory.held('b', t0)).toBeNull();
    expect(memory.held('a', t0 + STEERING_HOLD_MS)).toBeNull();
  });

  it('a clock stepped back before the failure holds nothing', () => {
    const memory = createSteeringMemory();
    memory.remember('a', 1000, 'x');
    expect(memory.held('a', 999)).toBeNull();
  });

  it('keeps at most its limit of entries, the oldest going first', () => {
    const memory = createSteeringMemory(2);
    memory.remember('a', 1, 'x');
    memory.remember('b', 2, 'x');
    memory.remember('c', 3, 'x');
    expect(memory.held('a', 4)).toBeNull();
    expect(memory.held('b', 4)).not.toBeNull();
    expect(memory.held('c', 4)).not.toBeNull();
  });
});
