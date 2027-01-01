// Keeps the home folder's path out of what the scripts here write: its last part is a person's user
// name, and the repository is public. One path has many spellings: `\` or `/`, each also escaped in
// JSON or percent-encoded, any letter case, a `file:` URL, a drive as `C:`, `/c` or `/mnt/c`.
const SEP = String.raw`(?:[\\/]|%5c|%2f)+`;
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

/** Any spelling of the home folder's path; null when that is the root, which every path is in. */
function pathOf(home: string): RegExp | null {
  const folders = home
    .replace(/^[\\/]{2}[?.](?=[\\/])/, '')
    .replace(/^[a-z]:/i, '')
    .split(/[\\/]+/)
    .filter((f) => f !== '');
  if (folders.length === 0) return null;
  const path = folders.map((f) => SEP + folder(f)).join('');
  return new RegExp(`${BEFORE}${path}(?![\\p{L}\\p{N}\\p{M}])`, 'giu');
}

/** The text with `~` for the home folder's path, wherever and however it is written. */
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
