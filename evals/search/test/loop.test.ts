// The runner's own step: every search leaves its record and what the stores answered, and a run that
// cannot keep the second says so, before its first search where it can.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readEntries } from '../lib/files.ts';
import { type Live, openLive, type Searched } from '../lib/live.ts';
import { type RunSteps, runSearches } from '../lib/loop.ts';
import { type Planned, SpendGuard, UsageError } from '../lib/options.ts';
import { type KeptPages, pagesFile, readPages } from '../lib/pages.ts';
import { loadSearchSet } from '../lib/set.ts';
import { shops } from './shops.ts';
import { record, unrecordable } from './synthetic.ts';

const KEY = 'sk-fake-0123456789-abcdefgh?>?>';
const query = loadSearchSet().queries.find((q) => q.id === 'a1-mini.ca');
if (query === undefined) throw new Error('no query');
const planned = [1, 2, 3].map((trial): Planned => ({ key: `a1-mini.ca#${trial}`, query, trial }));

const pagesOf = (key: string, text = '<p>$1.00</p>'): KeptPages => ({
  ...{ formatVersion: 1, kind: 'search_pages', runId: 'r1', key, reads: [] },
  answers: [
    {
      ...{ url: 'https://a.example/', finalUrl: 'https://a.example/', status: 200 },
      ...{ contentType: 'text/html', at: '2026-12-01T10:00:00.000Z', cartCurrency: null },
      ...{ bytes: text.length, text, omitted: null },
    },
  ],
});
const searched = ({ key, trial }: Planned): Searched => ({
  entry: { ...record({ query: 'a1-mini', trial }), runId: 'r1' },
  pages: pagesOf(key),
});

let dir = '';
let said: string[] = [];
let log: string[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'search-loop-test-'));
  said = [];
  log = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const live = (search: (p: Planned) => Searched | Promise<Searched> = searched): Live => ({
  probeCosts: [],
  engineWaitMs: () => 0,
  search: async (p) => {
    log.push(`search ${p.trial}`);
    return search(p);
  },
  close: () => void log.push('close'),
});
const steps = (over: Partial<RunSteps> = {}): RunSteps => ({
  ...{ dir, todo: planned, heldOut: false, key: KEY, guard: new SpendGuard(1e9) },
  ...{ worstNanos: 0, probeReserveNanos: 0, maxSearches: 30, paceMs: 7, engineWait: true },
  open: async () => {
    log.push('open');
    return live();
  },
  begin: () => void log.push('begin'),
  markHeldOut: () => void log.push('mark'),
  stopped: () => false,
  sleep: async (ms) => void log.push(`sleep ${ms}`),
  say: (line) => void said.push(line),
  ...over,
});
const recorded = () => readEntries(dir).searches.map((s) => s.key);
const kept = () =>
  planned.filter(({ key }) => readPages(dir, 'r1', key) !== null).map((p) => p.key);
const keys = planned.map((p) => p.key);
/** Puts something in the way of one search's file. */
const block = (key: string) => mkdirSync(`${join(dir, pagesFile(key))}.part`, { recursive: true });

describe('a run of searches', () => {
  it('leaves for each its record and its answers', async () => {
    expect(await runSearches(steps())).toEqual({ evidenceLost: 0, stoppedForEvidence: false });
    expect([recorded(), kept()]).toEqual([keys, keys]);
    expect(log).toEqual([
      ...['open', 'begin', 'search 1', 'sleep 7', 'search 2', 'sleep 7', 'search 3', 'close'],
    ]);
    expect(readdirSync(join(dir, 'pages'))).toHaveLength(3);
  });
  it('does so with the searches the runner makes', { timeout: 60_000 }, async () => {
    const open = () =>
      openLive({
        ...{ runId: 'r1', model: null, keyText: null, guardKey: null, searxngUrl: null },
        ...{ keepQueryCache: false, cancelAfterMs: null, allowUnknownCost: false },
        ...{ politenessFile: join(dir, 'politeness.json'), say: () => {}, network: shops() },
      });
    await runSearches(steps({ todo: planned.slice(0, 1), open }));
    const [entry] = readEntries(dir).searches;
    const pages = readPages(dir, 'r1', 'a1-mini.ca#1');
    expect(entry?.listings).toHaveLength(3);
    expect(pages?.reads.map((r) => [r.reproduced, r.place === null])).toEqual(
      Array.from({ length: 3 }, () => [true, false]),
    );
  });
  it('contacts nobody, and spends no held-out product, when no answers can be kept', async () => {
    writeFileSync(join(dir, 'pages'), 'in the way');
    for (const heldOut of [false, true]) {
      await expect(runSearches(steps({ heldOut }))).rejects.toThrow(UsageError);
      await expect(runSearches(steps({ heldOut }))).rejects.toThrow('nothing was searched');
    }
    expect(log).toEqual([]);
    expect(existsSync(join(dir, 'searches.jsonl'))).toBe(false);
    expect(readFileSync(join(dir, 'pages'), 'utf8')).toBe('in the way');
  });
  it('stops at the first answers lost of a held-out run, after recording that search', async () => {
    block('a1-mini.ca#2');
    const done = await runSearches(steps({ heldOut: true }));
    expect(done).toEqual({ evidenceLost: 1, stoppedForEvidence: true });
    expect([recorded(), kept()]).toEqual([keys.slice(0, 2), keys.slice(0, 1)]);
    expect(log.filter((l) => l === 'mark')).toHaveLength(2);
    expect(log.at(-1)).toBe('close');
    expect(said.join('\n')).toContain('a1-mini.ca#2: its pages were not kept');
    expect(said.join('\n')).toContain('stopped: ');
  });
  it('goes on with a dev run then, and counts them', async () => {
    block('a1-mini.ca#2');
    const done = await runSearches(steps());
    expect(done).toEqual({ evidenceLost: 1, stoppedForEvidence: false });
    expect([recorded(), kept()]).toEqual([keys, [keys[0], keys[2]]]);
    expect(said.join('\n')).toContain('1 of the 3 searches of this invocation');
  });
  it('takes a search whose answers could not be read again as lost, and one with none as not', async () => {
    const lost = (p: Planned): Searched => ({ ...searched(p), pages: null });
    const stopped = steps({ heldOut: true, open: async () => live(lost) });
    expect(await runSearches(stopped)).toEqual({ evidenceLost: 1, stoppedForEvidence: true });
    // A search that left no record has nothing for a person to check.
    const broken = ({ key, trial }: Planned): Searched => ({
      entry: unrecordable({ runId: 'r1', key, queryId: 'a1-mini.ca', trial }),
      pages: null,
    });
    const todo = planned.slice(1);
    const went = steps({ heldOut: true, todo, open: async () => live(broken) });
    expect(await runSearches(went)).toEqual({ evidenceLost: 0, stoppedForEvidence: false });
    expect(readEntries(dir).unrecordable).toHaveLength(2);
  });
  it('takes answers that hold the model key as lost, and writes neither them nor the key', async () => {
    const leaky = (p: Planned) => ({ ...searched(p), pages: pagesOf(p.key, `<p>${KEY}</p>`) });
    const done = await runSearches(steps({ heldOut: true, open: async () => live(leaky) }));
    expect(done).toEqual({ evidenceLost: 1, stoppedForEvidence: true });
    expect([kept(), said.join('\n').includes(KEY)]).toEqual([[], false]);
  });
  it('starts no search past its number, its money or a stop, and always closes', async () => {
    await runSearches(steps({ maxSearches: 2 }));
    expect(recorded()).toEqual(keys.slice(0, 2));
    const todo = planned.slice(2);
    await runSearches(steps({ todo, guard: new SpendGuard(5), worstNanos: 6 }));
    await runSearches(steps({ todo, stopped: () => true }));
    expect(recorded()).toEqual(keys.slice(0, 2));
    const broken = steps({
      todo,
      begin: () => {
        throw new Error('no manifest');
      },
    });
    await expect(runSearches(broken)).rejects.toThrow('no manifest');
    expect(log.filter((l) => l === 'open')).toHaveLength(4);
    expect(log.filter((l) => l === 'close')).toHaveLength(4);
  });
});
