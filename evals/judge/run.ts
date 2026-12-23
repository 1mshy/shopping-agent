// P2-J1's runner: sends the frozen rows and set B to the judge as a search does, one batch at a time,
// under a spend cap. Contacts the model provider with the key, and, through the endpoint service's
// probe at each invocation, a public model list (models.dev) for prices and limits, without it. No
// shop is contacted. A person starts it; no test and no CI job does. README.md says how.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SEARCH_JUDGE_PROMPT } from '@agentic-dasher/agent';
import { MATCHER_VERSION } from '@agentic-dasher/core';
import { STEP_LIMITS } from '../../apps/server/src/search/model/index.ts';
import { commitOf } from '../search/lib/commit.ts';
import { treeProblem, UsageError } from '../search/lib/options.ts';
import { keyFrom } from '../search/lib/secret.ts';
import { MODEL, planText, runOptions } from './lib/args.ts';
import { loadPlan, OUT_DIR, readRecords, writeText } from './lib/files.ts';
import { buildReport, reportText } from './lib/report.ts';
import { runSession } from './lib/session.ts';
import { baseUrlFrom, openLiveLab } from './lib/step.ts';
import { atEnd, tidyOnSignals } from './lib/tidy.ts';

const USAGE = `usage: node --env-file=<.env> evals/judge/run.ts --run <id> --model ${MODEL} [--cap-usd 0.50] [--limit <n>]
       node evals/judge/run.ts --run <id> --model ${MODEL} --dry-run
  --limit <n>   start at most n batches in this invocation (the smoke is the first 3)
environment: CLAUDE_API_KEY, CLAUDE_API_URL`;

async function main(): Promise<void> {
  const o = runOptions(process.argv.slice(2));
  const { frozen, sha, b, planned } = await loadPlan();
  const dir = join(OUT_DIR, o.run);
  if (o.dry) {
    for (const p of planned) console.info(`${p.key}\t${p.rows.length}`);
    console.info(`rows ${sha}, model ${o.model}\n${planText(planned, o.capNanos)}`);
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
  tidyOnSignals();
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' });
  } catch {
    throw new UsageError(`another invocation is running (or was killed): see README.md, ${lock}`);
  }
  const unlock = atEnd(() => rmSync(lock, { force: true }));
  try {
    const baseUrl = baseUrlFrom(process.env.CLAUDE_API_URL);
    const say = (line: string) => console.info(line);
    say(
      `the endpoint is ${baseUrl === undefined ? "the service's default" : 'the one CLAUDE_API_URL names'}`,
    );
    const end = await runSession({
      dir,
      manifest: {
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
      planned,
      limit: o.limit,
      key,
      openLab: () => openLiveLab({ model: o.model, keyText: key, baseUrl, say }),
      say,
    });
    say(
      `stopped: ${end.stopped}; ${end.started} batches started; the run has booked USD ${(end.spentNanos / 1e9).toFixed(6)} of its cap`,
    );
    if (end.stopped !== 'done' && end.stopped !== 'limit') process.exitCode = 1;
    const { records, open } = readRecords(dir);
    const text = reportText(buildReport(frozen, b, planned, records, open));
    writeText(join(dir, 'report.txt'), text);
    say(text);
  } finally {
    unlock();
  }
}

try {
  await main();
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(`${error.message}\n\n${USAGE}`);
  process.exitCode = 2;
}
