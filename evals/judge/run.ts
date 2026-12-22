// P2-J1's runner: sends the frozen rows and set B to the judge as a search does, one batch at a time,
// under a spend cap. Contacts the model provider and nothing else. A person or the unit's builder
// starts it; no test and no CI job does. README.md in this folder says how.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { SEARCH_JUDGE_PROMPT } from '@agentic-dasher/agent';
import { MATCHER_VERSION } from '@agentic-dasher/core';
import { STEP_LIMITS } from '../../apps/server/src/search/model/index.ts';
import { GoldId } from '../gold/lib/formats.ts';
import { commitOf } from '../search/lib/commit.ts';
import { PROBE_RESERVE_NANOS } from '../search/lib/live.ts';
import { treeProblem, UsageError } from '../search/lib/options.ts';
import { keyFrom } from '../search/lib/secret.ts';
import {
  appendLine,
  checkManifest,
  loadPlan,
  OUT_DIR,
  readRecords,
  writeText,
} from './lib/files.ts';
import { runBatches } from './lib/loop.ts';
import { buildReport, reportText } from './lib/report.ts';
import { baseUrlFrom, openLiveLab } from './lib/step.ts';

const USAGE = `usage: node --env-file=<.env> evals/judge/run.ts --run <id> --model <id> [--cap-usd 0.50] [--limit <n>]
       node evals/judge/run.ts --run <id> --model <id> --dry-run
  --limit <n>   start at most n batches in this invocation (the smoke is the first 3)
environment: CLAUDE_API_KEY, CLAUDE_API_URL`;
/** The most a run may spend, over all its invocations (the brief's cap). */
const MAX_CAP_USD = 0.5;

function options() {
  try {
    const { values } = parseArgs({
      options: {
        run: { type: 'string' },
        model: { type: 'string' },
        'cap-usd': { type: 'string', default: String(MAX_CAP_USD) },
        limit: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
      },
    });
    const run = GoldId.safeParse(values.run);
    if (!run.success) throw new UsageError('--run <id> is a lower-case slug');
    const model = values.model?.trim();
    if (!model) throw new UsageError('--model <id> is needed');
    const cap = Number(values['cap-usd']);
    if (!(cap > 0 && cap <= MAX_CAP_USD)) {
      throw new UsageError(`--cap-usd is above 0 and at most ${MAX_CAP_USD}`);
    }
    const limit = values.limit === undefined ? Number.POSITIVE_INFINITY : Number(values.limit);
    if (values.limit !== undefined && !(Number.isSafeInteger(limit) && limit > 0)) {
      throw new UsageError('--limit is a whole number above 0');
    }
    return { run: run.data, model, capNanos: Math.floor(cap * 1e9), limit, dry: values['dry-run'] };
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(error instanceof Error ? error.message : 'arguments');
  }
}

async function main(): Promise<void> {
  const o = options();
  const { frozen, sha, b, planned } = loadPlan();
  const dir = join(OUT_DIR, o.run);
  if (o.dry) {
    for (const p of planned) console.info(`${p.key}\t${p.rows.length}`);
    return;
  }
  if (process.env.CI) throw new UsageError('a run that spends is never part of CI');
  const commit = commitOf();
  const problem = treeProblem(commit, false);
  if (problem !== null || commit === null) throw new UsageError(problem ?? 'no commit');
  const key = keyFrom(process.env);
  if (key === null) throw new UsageError('CLAUDE_API_KEY is empty or unset');
  mkdirSync(OUT_DIR, { recursive: true });
  const lock = join(OUT_DIR, 'running.lock');
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch {
    throw new UsageError(`another invocation is running (or died): see, then delete, ${lock}`);
  }
  try {
    checkManifest(
      dir,
      {
        formatVersion: 1,
        runId: o.run,
        createdAt: new Date().toISOString(),
        commit,
        rowsSha256: sha,
        model: o.model,
        matcherVersion: MATCHER_VERSION,
        promptVersion: SEARCH_JUDGE_PROMPT.version,
        effort: STEP_LIMITS.judge.effort,
        capNanos: o.capNanos,
      },
      key,
    );
    const { records, probes } = readRecords(dir);
    const done = new Set(records.map((r) => r.key));
    const baseUrl = baseUrlFrom(process.env.CLAUDE_API_URL);
    console.info(
      `${planned.length} batches, ${done.size} recorded; the endpoint is ${baseUrl === undefined ? "the service's default" : 'the one CLAUDE_API_URL names'}`,
    );
    const lab = await openLiveLab({
      model: o.model,
      keyText: key,
      baseUrl,
      say: (line) => console.info(line),
    });
    try {
      const probe = { kind: 'probe', costNanos: lab.probeNanos } as const;
      appendLine(dir, probe, key);
      const end = await runBatches({
        todo: planned.filter((p) => !done.has(p.key)),
        before: records,
        probes: [...probes, probe].map((p) => p.costNanos),
        probeReserveNanos: PROBE_RESERVE_NANOS,
        capNanos: o.capNanos,
        limit: o.limit,
        judge: lab.judge,
        write: (record) => {
          appendLine(dir, record, key);
          console.info(
            `${record.key}: ${record.status}, ${record.rows.length} rows, ${record.costNanos === null ? 'cost unknown' : `USD ${(record.costNanos / 1e9).toFixed(6)}`}`,
          );
        },
      });
      console.info(
        `stopped: ${end.stopped}; ${end.started} batches started; the run has booked USD ${(end.spentNanos / 1e9).toFixed(6)} of its cap`,
      );
      if (end.stopped !== 'done' && end.stopped !== 'limit') process.exitCode = 1;
    } finally {
      lab.close();
    }
    const text = reportText(buildReport(frozen, b, planned, readRecords(dir).records));
    writeText(join(dir, 'report.txt'), text);
    console.info(text);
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
