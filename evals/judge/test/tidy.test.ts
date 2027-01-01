// What an interrupted run leaves behind: nothing. The folder it deletes holds the endpoint's key.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/**
 * The child is a `node` process that loads the lab from its sources: under a second on a quiet
 * machine, 36 s at a load of 335. The test waits for its line and its exit, never for a time. A child
 * that does not end is killed before the test's own limit, so the test fails on its exit code.
 */
const CHILD_LIMIT_MS = 120_000;
const LIMIT_MS = 150_000;

it.each([
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['throw', 1],
] as const)(
  'on %s the temporary folder and the lock are gone',
  async (how, code) => {
    const own = mkdtempSync(join(tmpdir(), 'dasher-judge-tidy-'));
    const lock = join(own, 'running.lock');
    try {
      const file = join(import.meta.dirname, 'tidy-child.ts');
      const child = spawn(process.execPath, [file, lock, how], {
        stdio: ['pipe', 'pipe', 'ignore'],
        timeout: CHILD_LIMIT_MS,
        killSignal: 'SIGKILL',
      });
      // Listened for from the start: a child that throws may be gone before its line is read.
      const exited = once(child, 'exit');
      const [line] = (await once(child.stdout, 'data')) as [Buffer];
      const dir = line.toString().trim();
      expect(dir).toContain('dasher-judge-eval-');
      if (how !== 'throw') {
        expect([existsSync(dir), existsSync(lock)]).toEqual([true, true]);
        // Windows has no signal to send: `kill` ends the child at once. There the child raises its own.
        if (process.platform === 'win32') child.stdin.write('now\n');
        else child.kill(how);
      }
      expect((await exited)[0]).toBe(code);
      expect([existsSync(dir), existsSync(lock)]).toEqual([false, false]);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  },
  LIMIT_MS,
);
