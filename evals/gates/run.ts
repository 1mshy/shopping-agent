// The Phase 2 gate drills (README.md beside it). `outage` and `corpus` ask no model and contact
// nothing outside this machine.
//   node evals/gates/run.ts corpus [--run <id>] [--allow-dirty]
//   node evals/gates/run.ts corpus --write-baseline --ruling "<why>"
//   node evals/gates/run.ts outage [--run <id>] [--real-time] [--allow-dirty]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { commitOf } from '../search/lib/commit.ts';
import { gateOf, verdictText } from './lib/checks.ts';
import {
  BASELINE_FILE,
  BASELINE_VERSION,
  type Baseline,
  compareCorpus,
  corpusText,
  fingerprintOf,
  readCorpus,
  readResults,
} from './lib/corpus.ts';
import { type ArmPlan, type ArmRecord, drillStart, PLANS, runArm } from './lib/outage.ts';
import { judgeOutage, outageText, outageVerdict } from './lib/outage-checks.ts';
import { openRun, writeRun } from './lib/record.ts';

const ROOT = join(import.meta.dirname, '../..');
const USAGE = 'usage: node evals/gates/run.ts corpus | outage (evals/gates/README.md)';

class UsageError extends Error {}

/** Runs the corpus's own tests, this checkout's, and gives the runner's JSON report. */
function corpusResults(): unknown {
  const dir = mkdtempSync(join(tmpdir(), 'dasher-gate-corpus-'));
  try {
    const file = join(dir, 'report.json');
    const args = ['run', '--project', '@agentic-dasher/evals', 'evals/corpus/areas'];
    const run = spawnSync(
      process.execPath,
      [
        join(ROOT, 'node_modules/vitest/vitest.mjs'),
        ...args,
        '--reporter=json',
        `--outputFile=${file}`,
      ],
      { cwd: ROOT, stdio: ['ignore', 'ignore', 'inherit'] },
    );
    // A failed case is an exit of 1 and still a report; no report is an error of the run.
    if (run.error !== undefined) throw run.error;
    return JSON.parse(readFileSync(file, 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const runIdFor = (drill: string): string =>
  `${drill}-${new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').toLowerCase()}`;

async function corpus(options: Options): Promise<number> {
  const { print } = await readCorpus();
  if (options.writeBaseline) {
    if (options.ruling === undefined) throw new UsageError('--write-baseline needs --ruling');
    const commit = commitOf();
    if (commit === null) throw new UsageError('git did not say which commit this is');
    const baseline: Baseline = {
      formatVersion: BASELINE_VERSION,
      commit,
      ruling: options.ruling,
      fingerprint: fingerprintOf(print),
      ...print,
    };
    writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
    console.info(`baseline ${baseline.fingerprint} written at ${commit}`);
    return 0;
  }
  const baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
  if (baseline.formatVersion !== BASELINE_VERSION) {
    throw new UsageError(
      `baseline.json has format ${baseline.formatVersion}, not ${BASELINE_VERSION}`,
    );
  }
  const startedAt = new Date().toISOString();
  const runId = options.run ?? runIdFor('corpus');
  const dir = openRun(runId);
  const report = compareCorpus(baseline, print, readResults(corpusResults()));
  const verdict = gateOf(report.checks);
  const text = corpusText(report);
  writeRun(
    dir,
    {
      drill: 'corpus',
      runId,
      startedAt,
      endedAt: new Date().toISOString(),
      commit: commitOf(),
      node: process.version,
      verdict: verdictText(verdict),
    },
    [report],
    text,
  );
  console.info(`${text}\nrecord: ${dir}`);
  return verdict === 'pass' ? 0 : 1;
}

/** Five health slots and two of recovery: about 96 minutes waited, after the jumped baseline. */
const inRealTime = (plan: ArmPlan): ArmPlan => ({ ...plan, slots: 5, recoverySlots: 2 });

async function outage(options: Options): Promise<number> {
  const startedAt = new Date().toISOString();
  const runId = options.run ?? runIdFor('outage');
  const dir = openRun(runId);
  const startAt = drillStart();
  const log = (line: string) => console.info(line);
  const records: ArmRecord[] = [];
  if (options.realTime) {
    const plans = [PLANS.control, PLANS.refused].map(inRealTime);
    records.push(
      ...(await Promise.all(plans.map((p) => runArm(p, { startAt, realTime: true, log })))),
    );
  } else {
    for (const plan of Object.values(PLANS)) records.push(await runArm(plan, { startAt, log }));
  }
  const report = judgeOutage(records);
  const verdict = outageVerdict(report);
  const text = outageText(records, report);
  writeRun(
    dir,
    {
      drill: 'outage',
      runId,
      startedAt,
      endedAt: new Date().toISOString(),
      commit: commitOf(),
      node: process.version,
      verdict: verdictText(verdict),
      clock: options.realTime ? 'real' : 'offset',
      report,
    },
    records,
    text,
  );
  console.info(`${text}\nrecord: ${dir}`);
  return verdict === 'pass' ? 0 : 1;
}

interface Options {
  readonly run: string | undefined;
  readonly ruling: string | undefined;
  readonly writeBaseline: boolean;
  readonly realTime: boolean;
}

async function main(argv: readonly string[]): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      run: { type: 'string' },
      ruling: { type: 'string' },
      'write-baseline': { type: 'boolean', default: false },
      'real-time': { type: 'boolean', default: false },
      'allow-dirty': { type: 'boolean', default: false },
    },
  });
  const [drill, ...rest] = positionals;
  if (rest.length > 0) throw new UsageError(USAGE);
  // A record names the commit it ran on; a changed tree has none.
  if (!values['allow-dirty'] && commitOf()?.endsWith('-dirty') !== false) {
    throw new UsageError('the tree has uncommitted changes: commit them, or pass --allow-dirty');
  }
  const options: Options = {
    run: values.run,
    ruling: values.ruling,
    writeBaseline: values['write-baseline'],
    realTime: values['real-time'],
  };
  if (drill === 'corpus') return corpus(options);
  if (drill === 'outage') return outage(options);
  throw new UsageError(USAGE);
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof UsageError ? error.message : error);
  process.exitCode = 2;
}
