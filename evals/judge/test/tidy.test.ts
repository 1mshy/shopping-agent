// What an interrupted run leaves behind: nothing. The folder it deletes holds the endpoint's key.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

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
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const [line] = (await once(child.stdout, 'data')) as [Buffer];
      const dir = line.toString().trim();
      expect(dir).toContain('dasher-judge-eval-');
      if (how !== 'throw') {
        expect([existsSync(dir), existsSync(lock)]).toEqual([true, true]);
        child.kill(how);
      }
      expect((await once(child, 'exit'))[0]).toBe(code);
      expect([existsSync(dir), existsSync(lock)]).toEqual([false, false]);
    } finally {
      rmSync(own, { recursive: true, force: true });
    }
  },
  30_000,
);
