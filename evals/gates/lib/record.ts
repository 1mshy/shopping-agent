// What a drill leaves behind: evals/out/gates/<run id>/ (gitignored), with a manifest, one JSON line
// for each thing recorded, and the report as text. A run id is used once.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const OUT_DIR = join(import.meta.dirname, '../../out/gates');
const RUN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface Manifest {
  readonly drill: string;
  readonly runId: string;
  readonly startedAt: string;
  readonly endedAt: string;
  /** The checkout's commit, `-dirty` when the tree had changes; null when git did not say. */
  readonly commit: string | null;
  readonly node: string;
  readonly verdict: string;
  readonly [more: string]: unknown;
}

export const runIdProblem = (id: string): string | null =>
  RUN_ID.test(id) ? null : 'a run id is lower-case letters, digits and dashes, at most 64';

/** Makes the run's folder; throws when it exists, so no run is written over another. */
export function openRun(runId: string, outDir: string = OUT_DIR): string {
  const problem = runIdProblem(runId);
  if (problem !== null) throw new Error(problem);
  mkdirSync(outDir, { recursive: true });
  const dir = join(outDir, runId);
  mkdirSync(dir);
  return dir;
}

/** Writes the run's files; the report's text as written, its commit with it. */
export function writeRun(
  dir: string,
  manifest: Manifest,
  lines: readonly unknown[],
  text: string,
): string {
  writeFileSync(
    join(dir, `${manifest.drill}.jsonl`),
    lines.map((l) => `${JSON.stringify(l)}\n`).join(''),
  );
  // Said in the report too: it is what gets copied.
  const full = `${text}\nCommit ${manifest.commit ?? 'unknown (git did not say)'}, node ${manifest.node}`;
  writeFileSync(join(dir, 'report.txt'), `${full}\n`);
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return full;
}
