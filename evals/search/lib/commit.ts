// The commit of a checkout, as git gives it: what a run ran on, and what graded it.
import { execFileSync } from 'node:child_process';

/**
 * The head of the checkout a folder is in (`git rev-parse HEAD`), `-dirty` when `git status` lists
 * anything changed or new; null when git does not say. The default is the checkout of this code.
 */
export function commitOf(dir: string = import.meta.dirname): string | null {
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    const head = git('rev-parse', 'HEAD');
    return git('status', '--porcelain') === '' ? head : `${head}-dirty`;
  } catch {
    return null;
  }
}
