// The live search eval's runner (P2-9a, S§5.16 "a paid live suite"): runs searches of the gold
// search set one at a time, records each as a JSON line, then grades the records. A person starts
// it; no test and no CI job does. It contacts stores, the Shopify Catalog, the search engines and,
// unless --rules-only, the model provider. README.md in this folder says how to run it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MATCHER_VERSION } from '@agentic-dasher/core';
import {
  appendEntry,
  changedSetup,
  MANIFEST_VERSION,
  Manifest,
  markHeldOut,
  OUT_DIR,
  readEntries,
  readHeldOut,
  readManifest,
  resumeEntries,
  writeReport,
} from './lib/files.ts';
import { costOf } from './lib/graders.ts';
import { openLive, PROBE_RESERVE_NANOS } from './lib/live.ts';
import {
  heldOutProblem,
  type Options,
  parseOptions,
  plan,
  SpendGuard,
  treeProblem,
  USAGE,
  UsageError,
  WORST_SEARCH_NANOS,
} from './lib/options.ts';
import type { Entries } from './lib/record.ts';
import { writeChecked } from './lib/secret.ts';
import { loadSearchSet } from './lib/set.ts';

const usd = (nanos: number) => `USD ${(nanos / 1e9).toFixed(6)}`;

function commit(): string | null {
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: import.meta.dirname, encoding: 'utf8' }).trim();
    const head = git('rev-parse', 'HEAD');
    return git('status', '--porcelain') === '' ? head : `${head}-dirty`;
  } catch {
    return null;
  }
}

/** The run's manifest, written once; a later invocation must have the same setup. */
function openManifest(dir: string, options: Options, head: string | null, key: string | null) {
  const now = Manifest.parse({
    formatVersion: MANIFEST_VERSION,
    runId: options.run,
    createdAt: new Date().toISOString(),
    commit: head,
    setSha256: createHash('sha256').update(JSON.stringify(loadSearchSet())).digest('hex'),
    split: options.split,
    products: options.products,
    markets: options.markets,
    trials: options.trials,
    model: options.model,
    matcherVersion: MATCHER_VERSION,
    webSearch: options.webSearch,
    engineWait: options.engineWait,
    keepQueryCache: options.keepQueryCache,
    cancelAfterMs: options.cancelAfterMs,
    allowDirty: options.allowDirty,
    allowUnknownCost: options.allowUnknownCost,
  });
  const was = readManifest(dir);
  if (was === null) {
    writeChecked(join(dir, 'manifest.json'), `${JSON.stringify(now, null, 2)}\n`, key);
    return;
  }
  const changed = changedSetup(was, now);
  if (changed.length > 0) {
    throw new UsageError(
      `run ${options.run} was started with another ${changed.join(', ')}: use a new --run id`,
    );
  }
}

const refuse = (problem: string | null) => {
  if (problem !== null) throw new UsageError(problem);
};

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const planned = plan(loadSearchSet(), options);
  const dir = join(OUT_DIR, options.run);
  const left = ({ searches, unrecordable }: Entries) => {
    const done = new Set([...searches, ...unrecordable].map((r) => r.key));
    const todo = planned.filter((p) => !done.has(p.key));
    console.info(
      `${planned.length} searches selected, ${planned.length - todo.length} already recorded; this invocation starts at most ${options.maxSearches}, cap ${usd(options.capNanos)}`,
    );
    return todo;
  };
  if (options.dryRun) {
    for (const p of left(readEntries(dir))) console.info(`${p.key}\t${p.query.query}`);
    return;
  }
  if (process.env.CI) throw new UsageError('a live run is never part of CI');
  const head = commit();
  refuse(treeProblem(head, options.allowDirty));
  // The guard at write time looks for the key whenever the environment has one, model or not.
  const key = process.env.CLAUDE_API_KEY || null;
  if (options.model !== null && key === null) {
    throw new UsageError('CLAUDE_API_KEY is empty or unset');
  }
  const searxngUrl = options.webSearch ? process.env.SEARXNG_URL?.trim() || null : null;
  if (options.webSearch && searxngUrl === null) {
    throw new UsageError('SEARXNG_URL is unset: start the add-on (README.md) or --no-web-search');
  }
  const guard = new SpendGuard(options.capNanos);
  const probes = options.model === null ? 0 : 2;
  const worst = options.model === null ? 0 : WORST_SEARCH_NANOS;
  if (!guard.fits(probes * PROBE_RESERVE_NANOS + worst)) {
    throw new UsageError(
      `the cap does not cover two endpoint probes and one search (${usd(probes * PROBE_RESERVE_NANOS + worst)})`,
    );
  }
  mkdirSync(OUT_DIR, { recursive: true });
  // One invocation at a time on this machine: two would overlap searches and share no spend cap.
  const lock = join(OUT_DIR, 'running.lock');
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch {
    throw new UsageError(`another invocation is running (or died): see, then delete, ${lock}`);
  }
  let stop = false;
  process.on('SIGINT', () => {
    console.info('stopping after the search that is running');
    stop = true;
  });
  try {
    // Everything of the run is read under the lock: another invocation may just have added to it.
    const heldOut = options.split === 'held_out';
    if (heldOut) refuse(heldOutProblem(readHeldOut(), options.run, options.heldOutAgain));
    mkdirSync(dir, { recursive: true });
    openManifest(dir, options, head, key);
    const { entries, partial } = resumeEntries(dir, key);
    if (partial) {
      console.info('the last line was half-written: moved to searches.jsonl.partial, and going on');
    }
    const todo = left(entries);
    if (todo.length > 0) {
      const live = await openLive({
        runId: options.run,
        model: options.model,
        keyText: options.model === null ? null : key,
        searxngUrl,
        keepQueryCache: options.keepQueryCache,
        cancelAfterMs: options.cancelAfterMs,
        allowUnknownCost: options.allowUnknownCost,
        politenessFile: join(OUT_DIR, 'politeness.json'),
        say: (line) => console.info(line),
      });
      try {
        for (const cost of live.probeCosts) guard.book(cost, PROBE_RESERVE_NANOS);
        let started = 0;
        for (const p of todo) {
          if (stop) break;
          if (started >= options.maxSearches) {
            console.info(`stopped: --max-searches ${options.maxSearches} reached`);
            break;
          }
          if (!guard.fits(worst)) {
            console.info(
              `stopped: ${usd(guard.spentNanos)} spent; one more search could pass the cap`,
            );
            break;
          }
          if (started > 0) await sleep(options.paceMs);
          const wait = options.engineWait ? live.engineWaitMs() : 0;
          if (wait > 0) {
            console.info(`waiting ${Math.ceil(wait / 1000)} s for the search engines' buckets`);
            for (const until = Date.now() + wait; !stop && Date.now() < until; ) await sleep(1_000);
            if (stop) break;
          }
          if (heldOut) markHeldOut(options.run, new Date().toISOString());
          started += 1;
          const entry = await live.search(p);
          appendEntry(dir, entry, key);
          if (entry.kind === 'unrecordable') {
            guard.book(null, worst);
            console.info(`${p.key}: could not be recorded (${entry.error})`);
            continue;
          }
          const cost = costOf(entry);
          if (cost !== 'no_run') guard.book(cost === 'unknown' ? null : cost, worst);
          console.info(
            `${p.key}: ${entry.status} in ${Math.round(entry.wallMs)} ms, ${typeof cost === 'number' ? usd(cost) : cost}, ${entry.requests.store} store requests`,
          );
        }
        console.info(
          `model spend of this invocation: ${usd(guard.spentNanos)}, of it ${live.probeCosts.map((c) => (c === null ? 'unknown' : usd(c))).join(' and ') || 'nothing'} for the endpoint probes (an unknown cost is booked at its worst case)`,
        );
      } finally {
        live.close();
      }
    }
    console.info(writeReport(dir, { key }).text);
  } finally {
    rmSync(lock, { force: true });
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`${error.message}\n\n${USAGE}`);
  process.exitCode = 2;
}
