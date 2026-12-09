// The re-discovery ledger (search/purpose.ts): a watch's re-discovery runs at most daily (S§5.3),
// and one run makes up to 4 searches (S§5.6 step 2 makes two). Written as a contract, so a ledger
// on a table (P2-6a) can run the same cases.
import { describe, expect, it } from 'vitest';
import {
  MAX_REDISCOVERY_CALLS,
  memoryRediscoveryLedger,
  REDISCOVERY_INTERVAL_MS,
  type RediscoveryLedger,
} from '../../src/index.ts';
import { T0 } from './helpers.ts';

function contract(name: string, make: () => RediscoveryLedger): void {
  describe(name, () => {
    it('admits the calls of one run, at most 4, while another run is refused', () => {
      const ledger = make();
      expect(MAX_REDISCOVERY_CALLS).toBe(4);
      for (let i = 0; i < 4; i++) expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      expect(ledger.admit(1, 'a', T0)).toBe('run_cap');
      expect(ledger.admit(1, 'b', T0)).toBe('held');
      // Another watch is its own.
      expect(ledger.admit(2, 'b', T0)).toBe('admitted');
    });

    it('holds the watch for 24 hours from the start of a used run', () => {
      const ledger = make();
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      ledger.settle(1, 'a', true);
      expect(ledger.admit(1, 'b', T0 + REDISCOVERY_INTERVAL_MS - 1)).toBe('held');
      expect(ledger.admit(1, 'b', T0 - 1)).toBe('held');
      expect(ledger.admit(1, 'b', T0 + REDISCOVERY_INTERVAL_MS)).toBe('admitted');
    });

    it('releases the watch when the last call of a run that was not used ends', () => {
      const ledger = make();
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      ledger.settle(1, 'a', false);
      expect(ledger.admit(1, 'b', T0)).toBe('held');
      ledger.settle(1, 'a', false);
      expect(ledger.admit(1, 'b', T0 + 1)).toBe('admitted');
    });

    it('counts a run used when any of its calls was, whatever order they end in', () => {
      const ledger = make();
      ledger.admit(1, 'a', T0);
      ledger.admit(1, 'a', T0);
      ledger.settle(1, 'a', true);
      ledger.settle(1, 'a', false);
      expect(ledger.admit(1, 'b', T0 + 1)).toBe('held');
    });

    it('ignores a settle it did not admit', () => {
      const ledger = make();
      ledger.settle(1, 'a', true);
      expect(ledger.admit(1, 'b', T0)).toBe('admitted');
      ledger.settle(1, 'a', true);
      ledger.settle(1, 'b', false);
      ledger.settle(1, 'b', false);
      expect(ledger.admit(1, 'c', T0)).toBe('admitted');
    });
  });
}

contract('memoryRediscoveryLedger', () => memoryRediscoveryLedger());
