// The model key at write time (S§5.15): nothing under evals/out/ is written when it holds the key as
// given or the base64 of the key alone. Records are scrubbed before this; this is the check that the
// scrub worked. It does not see the key inside a larger base64 (`Bearer <key>`), in another case, or
// split by a JSON escape.
import { appendFileSync, chmodSync, existsSync, writeFileSync } from 'node:fs';

/** Refused before anything is written. Its message never holds the text or the key. */
export class KeyLeak extends Error {
  override name = 'KeyLeak';
  constructor(what: string) {
    super(`${what} holds the model key and was not written`);
  }
}

/** The key of an environment, without the space around it; null when it has none. */
export const keyFrom = (env: Readonly<Record<string, string | undefined>>): string | null =>
  env.CLAUDE_API_KEY?.trim() || null;

/** The key, its base64 and its URL-safe base64, unpadded so that both spellings are found. */
const forms = (key: string) => [
  key,
  Buffer.from(key).toString('base64').replaceAll('=', ''),
  Buffer.from(key).toString('base64url'),
];

export const holdsKey = (text: string, key: string | null): boolean =>
  key !== null && key !== '' && forms(key).some((form) => text.includes(form));

/** `ownerOnly`: nobody else on this machine can read it, one that is there already included. */
export function writeChecked(
  file: string,
  text: string,
  key: string | null,
  { ownerOnly = false }: { readonly ownerOnly?: boolean } = {},
): void {
  if (holdsKey(text, key)) throw new KeyLeak('a file');
  // Before the text is in it: `mode` below is only for a new file.
  if (ownerOnly && existsSync(file)) chmodSync(file, 0o600);
  writeFileSync(file, text, ownerOnly ? { mode: 0o600 } : {});
}

export function appendChecked(file: string, text: string, key: string | null): void {
  if (holdsKey(text, key)) throw new KeyLeak('a line');
  appendFileSync(file, text);
}
