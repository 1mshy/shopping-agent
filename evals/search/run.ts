// The live search eval's runner (P2-9a, S§5.16 "a paid live suite"): runs searches of the gold
// search set one at a time, records each as a JSON line, then grades the records. A person starts
// it; no test and no CI job does. It contacts stores, the Shopify Catalog, the search engines and,
// unless --rules-only, the model provider. README.md in this folder says how to run it.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { MATCHER_VERSION } from '@agentic-dasher/core';
import { commitOf } from './lib/commit.ts';
import {
  checkSetup,
  MANIFEST_VERSION,
  Manifest,
  markHeldOut,
  OUT_DIR,
  readEntries,
  readHeldOut,
  resumeEntries,
  writeManifest,
  writeReport,
} from './lib/files.ts';
import { openLive, PROBE_RESERVE_NANOS } from './lib/live.ts';
import { runSearches, usd } from './lib/loop.ts';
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
import { keyFrom } from './lib/secret.ts';
import { loadSearchSet } from './lib/set.ts';

const manifestOf = (options: Options, head: string | null): Manifest =>
  Manifest.parse({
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
    paceMs: [options.paceMs],
    keepQueryCache: options.keepQueryCache,
    cancelAfterMs: options.cancelAfterMs,
    allowDirty: options.allowDirty,
    allowUnknownCost: options.allowUnknownCost,
  });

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
  const head = commitOf();
  refuse(treeProblem(head, options.allowDirty));
  // The guard at write time looks for the key whenever the environment has one, model or not.
  const key = keyFrom(process.env);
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
    const manifest = checkSetup(dir, manifestOf(options, head));
    const { entries, partial } = resumeEntries(dir, key);
    if (partial) {
      console.info('the last line was half-written: moved to searches.jsonl.partial, and going on');
    }
    const todo = left(entries);
    if (todo.length > 0) {
      const say = (line: string) => console.info(line);
      const { stoppedForEvidence } = await runSearches({
        ...{ dir, todo, heldOut, key, guard, say },
        worstNanos: worst,
        probeReserveNanos: PROBE_RESERVE_NANOS,
        maxSearches: options.maxSearches,
        paceMs: options.paceMs,
        engineWait: options.engineWait,
        open: () =>
          openLive({
            runId: options.run,
            model: options.model,
            keyText: options.model === null ? null : key,
            guardKey: key,
            searxngUrl,
            keepQueryCache: options.keepQueryCache,
            cancelAfterMs: options.cancelAfterMs,
            allowUnknownCost: options.allowUnknownCost,
            politenessFile: join(OUT_DIR, 'politeness.json'),
            say,
          }),
        // Only then: a start refused for an unread price must not bind the run id to its setup.
        begin: () => writeManifest(dir, manifest, key),
        markHeldOut: () => markHeldOut(options.run, new Date().toISOString(), key),
        stopped: () => stop,
        sleep,
      });
      if (stoppedForEvidence) process.exitCode = 1;
    }
    console.info(writeReport(dir, { key, samples: options.samples, commit: head }).text);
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
