import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitOf } from '../lib/commit.ts';

let dir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'search-eval-test-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the commit of a checkout', () => {
  it('is its head, marked when a file is changed or new, and null where there is none', () => {
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    expect(commitOf(dir)).toBeNull();
    git('init', '-q');
    expect(commitOf(dir)).toBeNull();
    const who = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    git(...who, '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'one');
    const head = git('rev-parse', 'HEAD');
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(commitOf(dir)).toBe(head);
    writeFileSync(join(dir, 'new.txt'), 'x');
    expect(commitOf(dir)).toBe(`${head}-dirty`);
  });
});
