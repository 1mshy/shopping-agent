// The re-discovery ledger (search/purpose.ts) against its five rules (S§5.3):
// - R1: a run (a watch and a run id) makes at most 4 searches within 24 h of its first search,
//   whatever their outcomes; once those 24 h are over and it has nothing in flight, the id starts
//   anew;
// - R2: a watch has at most one run with a search in flight;
// - R3: after a run was used (a search of it ended answered or empty), no other run of that watch
//   is admitted until 24 h after that run's first search;
// - R4: a watch makes at most 8 searches in a 24 h window, counted from the first search after the
//   previous window ended, whatever fails and however many run ids are used;
// - R5: a search admitted and never settled stops counting as in flight after 10 minutes, as a
//   failed, unused search.
// The reference model below is written from those sentences, over a log of admitted searches, and
// shares no code with purpose.ts. Random interleavings check the ledger against it.
import { describe, expect, it } from 'vitest';
import {
  MAX_REDISCOVERY_CALLS,
  MAX_REDISCOVERY_SEARCHES_PER_DAY,
  memoryRediscoveryLedger,
  REDISCOVERY_IN_FLIGHT_MS,
  REDISCOVERY_INTERVAL_MS,
  type RediscoveryAdmission,
  type RediscoveryLedger,
} from '../../src/index.ts';
import { T0 } from './helpers.ts';

const DAY = 86_400_000;
const TEN_MINUTES = 600_000;

/** One admitted search, as the model logs it. */
interface Logged {
  readonly watch: number;
  readonly run: string;
  /** Which run of this id it belongs to (R1: an id starts anew). */
  readonly instance: number;
  readonly at: number;
  state: 'in_flight' | 'done' | 'expired';
  used: boolean;
}

/** The five rules over a log of admitted searches. */
class Model implements RediscoveryLedger {
  readonly log: Logged[] = [];
  #instances = 0;
  readonly #latest = new Map<string, number>();

  #sweep(watch: number, now: number): void {
    for (const e of this.log) {
      if (e.watch === watch && e.state === 'in_flight' && now - e.at >= TEN_MINUTES) {
        e.state = 'expired';
      }
    }
  }

  #of(instance: number): Logged[] {
    return this.log.filter((e) => e.instance === instance);
  }

  #first(instance: number): number {
    return this.#of(instance)[0]?.at ?? Number.NaN;
  }

  admit(watch: number, run: string, now: number): RediscoveryAdmission {
    this.#sweep(watch, now);
    const latest = this.#latest.get(`${watch}/${run}`);
    const current =
      latest !== undefined &&
      (now < this.#first(latest) + DAY || this.#of(latest).some((e) => e.state === 'in_flight'))
        ? latest
        : undefined;
    // R1.
    if (current !== undefined && this.#of(current).length >= 4) return 'run_cap';
    const mine = this.log.filter((e) => e.watch === watch);
    // R2.
    if (mine.some((e) => e.instance !== current && e.state === 'in_flight')) return 'held';
    // R3.
    const others = new Set(mine.map((e) => e.instance).filter((i) => i !== current));
    for (const i of others) {
      if (this.#of(i).some((e) => e.used) && now < this.#first(i) + DAY) return 'held';
    }
    // R4: the windows, rebuilt from the watch's searches in the order they were admitted.
    let start: number | null = null;
    let count = 0;
    for (const e of mine) {
      if (start === null || e.at >= start + DAY) {
        start = e.at;
        count = 0;
      }
      count++;
    }
    if (start !== null && now < start + DAY && count >= 8) return 'held';
    const instance = current ?? ++this.#instances;
    this.#latest.set(`${watch}/${run}`, instance);
    this.log.push({ watch, run, instance, at: now, state: 'in_flight', used: false });
    return 'admitted';
  }

  settle(watch: number, run: string, used: boolean, now: number): void {
    this.#sweep(watch, now);
    const e = this.log.find((x) => x.watch === watch && x.run === run && x.state === 'in_flight');
    if (e === undefined) return;
    e.state = 'done';
    e.used = used;
  }
}

/** A small deterministic random source. */
function random(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s % n;
  };
}

/** Admits and settles in a random order against the ledger and the model; the first difference. */
function compare(make: () => RediscoveryLedger, trials: number, steps: number): string | null {
  for (let trial = 0; trial < trials; trial++) {
    const rnd = random(trial + 1);
    const ledger = make();
    const model = new Model();
    let now = T0;
    let highest = T0;
    const inFlight: Array<{ watch: number; run: string }> = [];
    for (let step = 0; step < steps; step++) {
      const op = rnd(10);
      if (op < 4 || inFlight.length === 0) {
        const watch = 1 + rnd(3);
        const run = `r${rnd(4)}`;
        const got = ledger.admit(watch, run, now);
        const want = model.admit(watch, run, now);
        if (got !== want) {
          return `trial ${trial} step ${step}: admit(${watch}, ${run}, T0+${now - T0}) gave ${got}, the rules say ${want}`;
        }
        if (got === 'admitted') inFlight.push({ watch, run });
      } else if (op < 7) {
        const [x] = inFlight.splice(rnd(inFlight.length), 1);
        if (x === undefined) continue;
        const used = rnd(3) === 0;
        ledger.settle(x.watch, x.run, used, now);
        model.settle(x.watch, x.run, used, now);
      } else {
        // Clock steps across the 10-minute and 24-hour boundaries, and back (at most 2 days
        // behind the furthest point reached; the ledger forgets a run 8 days after it began).
        const steps = [
          1,
          60_000,
          TEN_MINUTES - 1,
          TEN_MINUTES,
          DAY - 1,
          DAY,
          3 * DAY,
          -TEN_MINUTES,
          -DAY,
          -2 * DAY,
        ];
        now = Math.max(highest - 2 * DAY, now + (steps[rnd(steps.length)] ?? 0));
        highest = Math.max(highest, now);
      }
    }
  }
  return null;
}

function contract(name: string, make: () => RediscoveryLedger): void {
  describe(name, () => {
    it('keeps the five rules under random admits, settles and clock steps', () => {
      expect(compare(make, 400, 120)).toBeNull();
    });

    it('admits the calls of one run, at most 4, while another run is refused', () => {
      const ledger = make();
      expect(MAX_REDISCOVERY_CALLS).toBe(4);
      for (let i = 0; i < 4; i++) expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      expect(ledger.admit(1, 'a', T0)).toBe('run_cap');
      expect(ledger.admit(1, 'b', T0)).toBe('held');
      // Another watch is its own.
      expect(ledger.admit(2, 'b', T0)).toBe('admitted');
    });

    it('R1: a run that fails and is released does not get a fresh count of 4', () => {
      const ledger = make();
      let admitted = 0;
      for (let round = 0; round < 5; round++) {
        for (let i = 0; i < 4; i++) {
          if (ledger.admit(1, 'run-1', T0 + round) === 'admitted') admitted++;
        }
        for (let i = 0; i < 4; i++) ledger.settle(1, 'run-1', false, T0 + round);
      }
      expect(admitted).toBe(4);
      expect(ledger.admit(1, 'run-1', T0 + DAY - 1)).toBe('run_cap');
      expect(ledger.admit(1, 'run-1', T0 + DAY)).toBe('admitted');
    });

    it('R1: a stable run id per watch re-discovers again a week later', () => {
      const ledger = make();
      for (let i = 0; i < 4; i++) expect(ledger.admit(1, 'watch-1', T0)).toBe('admitted');
      for (let i = 0; i < 4; i++) ledger.settle(1, 'watch-1', true, T0);
      expect(ledger.admit(1, 'watch-1', T0 + 7 * DAY)).toBe('admitted');
    });

    it('R1 and R3: a used run asked again days later starts a new 24 h', () => {
      const ledger = make();
      expect(ledger.admit(1, 'r', T0)).toBe('admitted');
      ledger.settle(1, 'r', true, T0);
      expect(ledger.admit(1, 'r', T0 + 3 * DAY)).toBe('admitted');
      ledger.settle(1, 'r', true, T0 + 3 * DAY);
      expect(ledger.admit(1, 'other', T0 + 3 * DAY + 1)).toBe('held');
      expect(ledger.admit(1, 'other', T0 + 4 * DAY)).toBe('admitted');
    });

    it('R3: holds the watch for 24 hours from the first search of a used run', () => {
      const ledger = make();
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      ledger.settle(1, 'a', true, T0 + 20_000);
      expect(ledger.admit(1, 'b', T0 + REDISCOVERY_INTERVAL_MS - 1)).toBe('held');
      expect(ledger.admit(1, 'b', T0 - 10 * DAY)).toBe('held');
      expect(ledger.admit(1, 'b', T0 + REDISCOVERY_INTERVAL_MS)).toBe('admitted');
    });

    it('R3: a first run under a clock far ahead holds the watch once the clock is corrected', () => {
      const ledger = make();
      ledger.admit(1, 'a', T0 + 365 * DAY);
      ledger.settle(1, 'a', true, T0 + 365 * DAY);
      expect(ledger.admit(1, 'b', T0 + 2 * DAY)).toBe('held');
    });

    it('R2: releases the watch when the last search of an unused run ends', () => {
      const ledger = make();
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      ledger.settle(1, 'a', false, T0);
      expect(ledger.admit(1, 'b', T0)).toBe('held');
      ledger.settle(1, 'a', false, T0);
      expect(ledger.admit(1, 'b', T0 + 1)).toBe('admitted');
    });

    it('counts a run used when any of its searches was, whatever order they end in', () => {
      const ledger = make();
      ledger.admit(1, 'a', T0);
      ledger.admit(1, 'a', T0);
      ledger.settle(1, 'a', true, T0);
      ledger.settle(1, 'a', false, T0);
      expect(ledger.admit(1, 'b', T0 + 1)).toBe('held');
    });

    it('R4: at most 8 searches a day for a watch, across run ids, whatever fails', () => {
      const ledger = make();
      expect(MAX_REDISCOVERY_SEARCHES_PER_DAY).toBe(8);
      let admitted = 0;
      for (const run of ['a', 'b', 'c', 'd']) {
        for (let i = 0; i < 4; i++) {
          if (ledger.admit(1, run, T0 + 1_000) === 'admitted') admitted++;
        }
        for (let i = 0; i < 4; i++) ledger.settle(1, run, false, T0 + 1_000);
      }
      expect(admitted).toBe(8);
      expect(ledger.admit(1, 'e', T0 + 1_000 + DAY - 1)).toBe('held');
      // The window counts from its first search.
      expect(ledger.admit(1, 'e', T0 + 1_000 + DAY)).toBe('admitted');
    });

    it('R5: a search never settled stops holding the watch after 10 minutes, as a failed one', () => {
      expect(REDISCOVERY_IN_FLIGHT_MS).toBe(TEN_MINUTES);
      const ledger = make();
      expect(ledger.admit(1, 'a', T0)).toBe('admitted');
      expect(ledger.admit(1, 'b', T0 + TEN_MINUTES - 1)).toBe('held');
      expect(ledger.admit(1, 'b', T0 + TEN_MINUTES)).toBe('admitted');
      // Its late settle, even as used, changes nothing: it was taken as failed.
      ledger.settle(1, 'a', true, T0 + TEN_MINUTES + 1);
      ledger.settle(1, 'b', false, T0 + TEN_MINUTES + 1);
      expect(ledger.admit(1, 'c', T0 + TEN_MINUTES + 2)).toBe('admitted');
    });

    it('ignores a settle it did not admit', () => {
      const ledger = make();
      ledger.settle(1, 'a', true, T0);
      expect(ledger.admit(1, 'b', T0)).toBe('admitted');
      ledger.settle(1, 'a', true, T0);
      ledger.settle(1, 'b', false, T0);
      ledger.settle(1, 'b', false, T0);
      expect(ledger.admit(1, 'c', T0)).toBe('admitted');
    });
  });
}

contract('memoryRediscoveryLedger', () => memoryRediscoveryLedger());
contract('the reference model (a check of the test itself)', () => new Model());
