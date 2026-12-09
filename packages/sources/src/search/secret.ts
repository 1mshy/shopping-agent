// A user-supplied API key (Tavily, Exa) as an opaque value (S§5.13: secrets are redacted in logs and
// never put in prompts). Printing, serialising or inspecting it shows `[redacted]`. The value is
// held in a module-private WeakMap, not on the object, so nothing outside this module can read it
// from the key; a provider reads it, to put it in a request header, through `revealSecret`, which
// the package index does not export. No error or report built in this directory carries it.

const REDACTED = '[redacted]';

/** Printable ASCII without white space, as a header value can carry it whole. */
const KEY_TEXT = /^[!-~]{1,512}$/;

const VALUES = new WeakMap<SecretKey, string>();

export class SecretKey {
  /** Use `secretKey`, which refuses a value that could not go into a header. */
  private constructor() {}

  /** The key, or null for a value that is empty, too long or not printable ASCII without spaces. */
  static from(value: string): SecretKey | null {
    if (typeof value !== 'string' || !KEY_TEXT.test(value)) return null;
    const key = new SecretKey();
    VALUES.set(key, value);
    return key;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `SecretKey(${REDACTED})`;
  }
}

/** The key, or null for a value that is empty, too long or not printable ASCII without spaces. */
export function secretKey(value: string): SecretKey | null {
  return SecretKey.from(value);
}

/** The key's value, for a request header only. Not exported from the package. */
export function revealSecret(key: SecretKey): string {
  const value = VALUES.get(key);
  if (value === undefined) throw new TypeError('not a SecretKey made by secretKey()');
  return value;
}
