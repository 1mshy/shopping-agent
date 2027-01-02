// No form of the home folder's path gets into a written file: its last part is a person's user name,
// and this repository is public. Every name here is made up. The forms are texts, so they read the
// same on every system; the two scripts are run with a made-up home folder.
import { spawnSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { homeProblem, tildePath, withoutHome } from '../lib/home.ts';

const WINDOWS = 'C:\\Users\\janeroe';
const MAC = '/Users/janeroe';
const LINUX = '/home/janeroe';

describe('withoutHome', () => {
  it.each([
    ['backslashes', WINDOWS, 'C:\\Users\\janeroe\\pred', '~\\pred'],
    ['forward slashes', WINDOWS, 'C:/Users/janeroe/pred', '~/pred'],
    ['both', WINDOWS, 'C:\\Users/janeroe\\pred', '~\\pred'],
    ['escaped once in JSON', WINDOWS, '"C:\\\\Users\\\\janeroe\\\\pred"', '"~\\\\pred"'],
    ['escaped twice', WINDOWS, 'C:\\\\\\\\Users\\\\\\\\janeroe\\\\\\\\pred', '~\\\\\\\\pred'],
    ['slashes escaped in JSON', MAC, '\\/Users\\/janeroe\\/pred', '~\\/pred'],
    ['a small drive letter', WINDOWS, 'c:\\Users\\janeroe\\pred', '~\\pred'],
    ['another letter case', WINDOWS, 'C:\\USERS\\JaneRoe\\pred', '~\\pred'],
    ['another letter case on a Mac', MAC, '/users/JANEROE/pred', '~/pred'],
    ['a file URL', WINDOWS, 'file:///C:/Users/janeroe/pred', '~/pred'],
    ['a file URL with a host', MAC, 'file://localhost/Users/janeroe/pred', '~/pred'],
    ['a file URL on a Mac', MAC, 'file:///Users/janeroe/pred', '~/pred'],
    ['percent-encoded', WINDOWS, 'C%3A%5CUsers%5Cjaneroe%5Cpred', '~%5Cpred'],
    ['a long path', WINDOWS, '\\\\?\\C:\\Users\\janeroe\\pred', '~\\pred'],
    ['a share of the drive', WINDOWS, '\\\\pc\\C$\\Users\\janeroe\\pred', '\\\\pc~\\pred'],
    ['Git Bash', WINDOWS, '/c/Users/janeroe/pred', '~/pred'],
    ['WSL', WINDOWS, '/mnt/c/Users/janeroe/pred', '~/pred'],
    ['a name with signs', '/home/jane-roe_2.x', '/home/jane-roe_2.x/pred', '~/pred'],
    ['no drive', WINDOWS, '\\Users\\janeroe\\pred', '~\\pred'],
    ['the folder itself', LINUX, '/home/janeroe', '~'],
    ['in quotes', LINUX, 'cd "/home/janeroe" && ls', 'cd "~" && ls'],
    ['after an option', WINDOWS, '--out=C:\\Users\\janeroe\\x.json', '--out=~\\x.json'],
    ['more than one', LINUX, '/home/janeroe/one:/home/janeroe/two', '~/one:~/two'],
    ['a home folder written with /', 'C:/Users/janeroe/', 'C:\\Users\\janeroe\\x', '~\\x'],
  ])('takes out the path: %s', (_form, home, text, expected) => {
    expect(withoutHome(text, home)).toBe(expected);
  });

  it('takes out a name with a space, an accent or a sign of its own', () => {
    const home = 'C:\\Users\\Zoë (R.) Quill';
    for (const text of [
      `${home}\\x`,
      `${home.normalize('NFD')}\\x`,
      JSON.stringify(`${home}\\x`),
      `file:///C:/Users/${encodeURIComponent('Zoë (R.) Quill')}/x`,
      `file:///C:/Users/${encodeURI('Zoë (R.) Quill')}/x`,
      'C:\\Users\\ZOË(R)~1\\x',
    ]) {
      expect(withoutHome(text, home)).toMatch(/^"?~[\\/]+x"?$/);
    }
    expect(withoutHome('C:\\Users\\JANERO~1\\AppData', WINDOWS)).toBe('~\\AppData');
  });

  it('leaves what is not the home folder', () => {
    for (const text of ['/home/janeroes/x', 'D:\\work\\pred', 'https://shop.example/home/tools']) {
      expect(withoutHome(text, LINUX)).toBe(text);
      expect(withoutHome(text, WINDOWS)).toBe(text);
    }
    // A container's home folder can be the root: everything would be "in" it.
    for (const root of ['/', 'C:\\', '']) expect(withoutHome('/srv/x', root)).toBe('/srv/x');
  });

  it('reads a long run of separators in a moment', () => {
    const t0 = performance.now();
    for (const run of ['/'.repeat(20_000), '\\'.repeat(20_000)]) {
      expect(withoutHome(run, WINDOWS)).toBe(run);
    }
    // 34 ms a run here; without a bound on it, 31 s for the two.
    expect(performance.now() - t0).toBeLessThan(4_000);
  });
});

describe('homeProblem', () => {
  const held = (text: string) => JSON.stringify({ about: text });
  it.each([
    ['the path', 'see C:\\Users\\janeroe\\pred'],
    ['a path as the name of a folder', 'projects/C--Users-janeroe-Documents/x'],
    ['the home folder of a user', '~janeroe/x'],
    ['a home folder of another system', '/home/janeroe/x'],
    ['a slash as an escape', '\\u002fUsers\\u002fjaneroe\\u002fx'],
    ['percent-encoded twice', 'C%253A%255CUsers%255Cjaneroe%255Cx'],
    ['more separators than a path has', `/Users${'/'.repeat(40)}janeroe`],
    ['behind a line break', 'by\njaneroe'],
    ['the name alone, in another letter case', 'Reviewed by JaneRoe.'],
  ])('refuses %s', (_form, text) => {
    expect(homeProblem(held(text), WINDOWS)).toMatch(/home folder/);
  });

  it('refuses a name with a space or an accent, however it is joined', () => {
    const home = '/Users/Zoë Quill';
    for (const text of [
      'cd /home/Zoë\\ Quill/x',
      '-Users-Zoë-Quill-x',
      'zoë quill'.normalize('NFD'),
      encodeURIComponent('/x/Zoë Quill'),
    ]) {
      expect(homeProblem(held(text), home), text).not.toBeNull();
    }
  });

  it('does not repeat the name', () => {
    expect(homeProblem(held('~janeroe'), WINDOWS)).not.toMatch(/janeroe/i);
  });

  it('lets a longer word pass, and a name too short to be told from other words', () => {
    expect(homeProblem(held('janeroes and mjaneroe'), WINDOWS)).toBeNull();
    expect(homeProblem(held('a joe of all trades'), '/home/joe')).toBeNull();
    expect(homeProblem(held('see /home/joe/x'), '/home/joe')).not.toBeNull();
    for (const root of ['/', 'C:\\', '']) expect(homeProblem(held('/srv/x'), root)).toBeNull();
  });

  it('lets every committed file pass', () => {
    const dir = join(import.meta.dirname, '../predecessor');
    const files = globSync('{*,golden/*.figures}.json', { cwd: dir });
    expect(files).toHaveLength(4);
    for (const file of files) {
      expect(homeProblem(readFileSync(join(dir, file), 'utf8'), MAC), file).toBeNull();
    }
  });
});

describe('tildePath', () => {
  it('writes the same on every system', () => {
    expect(tildePath('C:\\Users\\janeroe\\Documents\\pred', WINDOWS)).toBe('~/Documents/pred');
    expect(tildePath('/Users/janeroe/Documents/pred', MAC)).toBe('~/Documents/pred');
  });
  it('names no other person either', () => {
    expect(tildePath('D:\\Users\\johnpoe\\pred', WINDOWS)).toBe('~/pred');
    expect(tildePath('/home/johnpoe/pred', '/root')).toBe('~/pred');
  });
  it('keeps a path outside a home folder', () => {
    expect(tildePath('D:\\work\\pred', WINDOWS)).toBe('D:\\work\\pred');
    expect(tildePath('/srv/pred', LINUX)).toBe('/srv/pred');
  });
});

describe('the scripts', () => {
  const NAME = 'janeroe';
  let dir = '';
  let home = '';
  let pred = '';
  const script = (name: string) => join(import.meta.dirname, '..', name);
  const env = () => ({ ...process.env, HOME: home, USERPROFILE: home });
  const write = (path: string, value: unknown) =>
    writeFileSync(join(pred, path), JSON.stringify(value));
  const RUN = {
    started_at: '2026-01-02T03:04:05+00:00',
    finished_at: '2026-01-02T03:30:00+00:00',
    product_list: 'scripts/eval/list.json',
    locale: { preferred_currency: 'CAD', preferred_region: 'CA' },
    summary: {},
    products: [],
  };
  const convert = (out: string) =>
    spawnSync(
      process.execPath,
      [
        script('convert.ts'),
        ...['--predecessor', pred, '--review', 'scripts/eval/x-review.json'],
        ...['--run', 'reports/x.json', '--commit', 'abc1234', '--branch', 'b', '--out', out],
      ],
      { env: env(), encoding: 'utf8' },
    );

  const golden = (command: string, over: { python?: string; branch?: string } = {}) => {
    const out = join(pred, 'rescored.json');
    writeFileSync(out, JSON.stringify({ summary: {}, products: [] }));
    return spawnSync(
      process.execPath,
      [
        script('golden.ts'),
        ...['--script-output', out, '--predecessor', pred, '--run', 'reports/x.json'],
        ...['--review', 'scripts/eval/x-review.json', '--command', command],
        ...['--python', over.python ?? '3', '--commit', 'abc1234', '--branch', over.branch ?? 'b'],
      ],
      { env: env(), encoding: 'utf8' },
    );
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'review-home-'));
    home = join(dir, 'Users', NAME);
    pred = join(home, 'Documents', 'pred');
    mkdirSync(join(pred, 'scripts', 'eval'), { recursive: true });
    mkdirSync(join(pred, 'reports'));
    writeFileSync(join(pred, 'scripts', 'web-discovery-eval.py'), '');
    write('scripts/eval/x-review.json', { about: 'A rule.' });
    write('reports/x.json', RUN);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('convert.ts writes the repository with ~', () => {
    const out = join(dir, 'converted.json');
    const r = convert(out);
    expect([r.status, r.stderr]).toEqual([0, '']);
    const text = readFileSync(out, 'utf8');
    expect(JSON.parse(text).conversion.repository).toBe('~/Documents/pred');
    expect(text.includes(NAME)).toBe(false);
  });

  it.each([
    ['path', () => join(pred, 'notes.md')],
    ['name', () => `-Users-${NAME}-notes`],
  ])('convert.ts writes nothing when a text of the review holds the %s', (_what, held) => {
    const out = join(dir, 'refused.json');
    write('scripts/eval/x-review.json', { about: `See ${held()}` });
    const r = convert(out);
    write('scripts/eval/x-review.json', { about: 'A rule.' });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^refused: .*home folder/);
    expect(r.stderr.includes(NAME)).toBe(false);
    expect(() => readFileSync(out)).toThrow();
  });

  it('golden.ts writes the repository and the command with ~', () => {
    const out = join(pred, 'rescored.json');
    const r = golden(`python x.py --json ${out} --list ${pathToFileURL(out).href}`);
    expect([r.status, r.stderr]).toEqual([0, '']);
    const { obtainedBy } = JSON.parse(r.stdout);
    expect(obtainedBy.repository).toBe('~/Documents/pred');
    expect(obtainedBy.command).toMatch(/--json ~[\\/]Documents\S+ --list ~\/Documents\S+$/);
    expect(r.stdout.includes(NAME)).toBe(false);
  });

  it.each([
    ['--python the path', () => golden('x', { python: join(home, 'venv', 'python') })],
    ['--branch the name', () => golden('x', { branch: `${NAME}/rescoring` })],
    ['--command the name', () => golden(`sh x.sh -Users-${NAME}-pred`)],
  ])('golden.ts writes nothing with in %s', (_what, run) => {
    const r = run();
    expect([r.status, r.stdout]).toEqual([1, '']);
    expect(r.stderr).toMatch(/^refused: .*home folder/);
    expect(r.stderr.includes(NAME)).toBe(false);
  });
});
