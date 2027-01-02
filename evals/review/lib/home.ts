// Keeps the home folder's path out of what the scripts here write: its last part is a person's user
// name, and the repository is public. Two steps:
// - `withoutHome` writes `~` for the path's usual spellings: `\` or `/`, each also escaped in JSON or
//   percent-encoded, any letter case, a `file:` URL, a drive as `C:`, `/c` or `/mnt/c`.
// - `homeProblem` then refuses a file in which the name still stands as a word of its own, whatever is
//   around it. It errs towards refusing: that costs a rewording, a miss is public.
// Not covered: a name of fewer than 4 characters in any other spelling than those, a name within a
// longer word, Windows' short form of a name outside the path, and encodings such as base64 or hex.
import { views } from '../../wire/leak-check.ts';

// Bounded, or a long run of slashes takes minutes.
const SEP = String.raw`(?:[\\/]|%5c|%2f){1,32}`;
const DRIVE = String.raw`(?<![\p{L}\p{N}])[a-z](?::|%3a|\$)`;
/** What can stand before the folders of a path: a URL's scheme, a long path's `\\?\`, a drive. */
const BEFORE = `(?:file:(?:${SEP}localhost(?=${SEP}))?)?(?:${SEP}[?.](?=${SEP}))?(?:${SEP}${DRIVE}|${DRIVE}|${SEP}(?:mnt${SEP})?[a-z](?=${SEP}))?`;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/** One folder's name: as it is, composed or decomposed, percent-encoded, or Windows' short form. */
function folder(name: string): string {
  const forms = [name, name.normalize('NFC'), name.normalize('NFD')];
  const all = forms.flatMap((f) => [f, encodeURI(f), encodeURIComponent(f)]).map(escaped);
  const short = escaped(name.normalize('NFC').replace(/[ .]/g, '').slice(0, 6));
  return `(?:${[...new Set(all)].join('|')}|${short}~\\d)`;
}

/** The folders of the home folder's path, without the drive; none when it is the root. */
const foldersOf = (home: string): string[] =>
  home
    .replace(/^[\\/]{2}[?.](?=[\\/])/, '')
    .replace(/^[a-z]:/i, '')
    .split(/[\\/]+/)
    .filter((f) => f !== '');

/** The usual spellings of the home folder's path; null when that is the root, which every path is in. */
function pathOf(home: string): RegExp | null {
  const folders = foldersOf(home);
  if (folders.length === 0) return null;
  const path = folders.map((f) => SEP + folder(f)).join('');
  return new RegExp(`${BEFORE}${path}(?![\\p{L}\\p{N}\\p{M}])`, 'giu');
}

/** The text with `~` for the home folder's path, wherever it stands in one of its usual spellings. */
export function withoutHome(text: string, home: string): string {
  const path = pathOf(home);
  return path === null ? text : text.replace(path, '~');
}

/** Another person's home folder, or this one's by another name, at the start of a path. */
const ANY_HOME =
  /^(?:[\\/]{2}[?.](?=[\\/]))?(?:[\\/]*[a-z]:|[\\/]+(?:mnt[\\/]+)?[a-z](?=[\\/]))?[\\/]+(?:users|home)[\\/]+[^\\/]+/i;

/** A folder's path as it is written down: with `~` and `/` in a home folder, else as it is. */
export function tildePath(path: string, home: string): string {
  const short = withoutHome(path, home).replace(ANY_HOME, '~');
  return short.startsWith('~') ? short.replaceAll('\\', '/') : short;
}

/** As evals/wire/review.ts has it: a shorter name is too often a part of other text. */
const MIN_NAME = 4;

/** The home folder's name as a word of its own, its parts joined by anything; null for a short one. */
function nameOf(home: string): RegExp | null {
  const name = foldersOf(home).at(-1) ?? '';
  if (name.length < MIN_NAME) return null;
  const forms = [name.normalize('NFC'), name.normalize('NFD')].map((f) => f.toLowerCase());
  // `views` decodes percent-encoded bytes one by one.
  const bytes = forms.map((f) => Buffer.from(f, 'utf8').toString('latin1').toLowerCase());
  const spelled = (f: string) => f.split(/[^\p{L}\p{N}\p{M}]+/u).filter((p) => p !== '');
  const all = [
    ...forms.map((f) => spelled(f).join('[^\\p{L}\\p{N}]+')),
    ...bytes.map(escaped),
  ].filter((f) => f !== '');
  return new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${[...new Set(all)].join('|')})(?![\\p{L}\\p{N}\\p{M}])`,
    'u',
  );
}

/** Why a text may not be written, in words that do not repeat the name; null when it may. */
export function homeProblem(text: string, home: string): string | null {
  const name = nameOf(home);
  const stands =
    withoutHome(text, home) !== text || (name && views(text).some((v) => name.test(v)));
  return stands
    ? 'the path or the name of your home folder stands in what would be written, and the file is ' +
        'public. Look for it in the files read and in the options, in any spelling, reword that and ' +
        'run this again'
    : null;
}
