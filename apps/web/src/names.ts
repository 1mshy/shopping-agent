/**
 * What tells `item` among `all`: its first part, and one part more for as long as another one reads
 * the same. Two that read the same by every part keep one name.
 */
export function nameAmong<T>(
  item: T,
  all: readonly T[],
  parts: (x: T) => readonly string[],
): string {
  const name = (x: T, n: number) => parts(x).slice(0, n).join(', ');
  const most = parts(item).length;
  let n = 1;
  while (n < most && all.filter((x) => name(x, n) === name(item, n)).length > 1) n += 1;
  return name(item, n);
}
