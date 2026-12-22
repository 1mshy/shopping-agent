// The amount guard of the chat's watch tools (S§5.7 "Chat tools", S§2.1): an amount a model passes is
// used only when the person wrote it. It guards against an invented or mis-copied figure; it is not
// a price parser. A number token of the person's own messages has every value its separators allow
// (`,` `.` a space or `'` grouping thousands; `,` or `.` before the decimals), and the amount must
// equal one of them exactly, scaled by the currency's exponent. Digit strings only, never a float.
//
// Known limits, kept on purpose:
// - every reading of a separator the currency's decimals allow stands, whatever the person's locale:
//   "1.200" is 1200 in USD, and both 1200 and 1.2 in KWD;
// - the number may be about something else ("the 900 W model", a number three messages ago), and
//   numbers a space apart are read both apart and as one ("15 900" is 15, 900 and 15900);
// - a currency the person names is not read ("under 900 USD" on a CAD listing is 900 CAD), nor what
//   a number is about (a year, a model number): the proposal the person confirms shows the amount
//   with its currency;
// - a number in words, or shortened ("2k"), is not read: the person is asked for digits.
import { asciiDigits } from '../search/model/steps.ts';

/** A number as its digits: the integer part and the decimals. */
interface Reading {
  readonly whole: string;
  readonly fraction: string;
}

/** Digits with single separators inside, no space. */
interface Atom {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** Written ".99": only its decimals are written. */
  readonly bare: boolean;
  /** Followed by a k or an m ("2k"): its digits are not its value. */
  readonly shortened: boolean;
}

/** The most groups of three a safe integer can hold: a longer run is no amount. */
const MAX_GROUPS = 6;

/** A message with every digit by its value, and one form of each separator. */
function plain(message: string): string {
  // A fraction or a circled number is no digit of the number beside it ("2½").
  const text = asciiDigits(message.replace(/[\p{No}\p{Nl}]/gu, 'x'));
  return text.replaceAll('٫', '.').replaceAll('٬', ',').replace(/[’‘`]/g, "'");
}

function atomsOf(text: string): Atom[] {
  return [...text.matchAll(/[0-9]+(?:[.,'][0-9]+)*/g)].map((m) => {
    const end = m.index + m[0].length;
    return {
      text: m[0],
      start: m.index,
      end,
      bare: text[m.index - 1] === '.' && !/[\p{L}.]/u.test(text[m.index - 2] ?? ' '),
      shortened: /^[km](?!\p{L})/iu.test(text.slice(end, end + 3)),
    };
  });
}

/** Whether digit groups are thousands: one to three digits, then threes (twos between, "1,23,456"). */
function grouped(groups: readonly string[], separator: string): boolean {
  const [first = '', ...rest] = groups;
  if (rest.length === 0) return true;
  if (first.length > 3 || first.startsWith('0')) return false;
  return rest.every(
    (g, i) => g.length === 3 || (separator === ',' && g.length === 2 && i < rest.length - 1),
  );
}

function readingsOf(atom: Atom): Reading[] {
  if (atom.shortened) return [];
  if (atom.bare) return /^[0-9]+$/.test(atom.text) ? [{ whole: '0', fraction: atom.text }] : [];
  const groups = atom.text.split(/[.,']/);
  const marks = atom.text.match(/[.,']/g) ?? [];
  const same = (list: readonly string[]) => list.every((s) => s === list[0]);
  const out: Reading[] = [];
  if (same(marks) && grouped(groups, marks[0] ?? '')) {
    out.push({ whole: groups.join(''), fraction: '' });
  }
  const decimal = marks.at(-1);
  if (decimal === '.' || decimal === ',') {
    const before = marks.slice(0, -1);
    const whole = groups.slice(0, -1);
    if (same(before) && before[0] !== decimal && grouped(whole, before[0] ?? '')) {
      out.push({ whole: whole.join(''), fraction: groups.at(-1) ?? '' });
    }
  }
  return out;
}

/** The numbers whose thousands a space groups, starting at `atoms[at]` ("1 200", "1 200,50"). */
function spaced(text: string, atoms: readonly Atom[], at: number): Reading[] {
  const first = atoms[at] as Atom;
  if (first.bare || !/^[1-9][0-9]{0,2}$/.test(first.text)) return [];
  const out: Reading[] = [];
  let whole = first.text;
  let end = first.end;
  for (const next of atoms.slice(at + 1, at + MAX_GROUPS)) {
    const m = /^([0-9]{3})(?:[.,]([0-9]+))?$/.exec(next.text);
    if (m === null || next.start !== end + 1 || text[end] !== ' ') break;
    whole += m[1];
    if (!next.shortened) out.push({ whole, fraction: m[2] ?? '' });
    if (m[2] !== undefined) break;
    end = next.end;
  }
  return out;
}

/** The reading in minor units as digits; null with more decimals than the currency: no reading. */
function minorDigits({ whole, fraction }: Reading, exponent: number): string | null {
  if (fraction.length > exponent) return null;
  const digits = whole + fraction.padEnd(exponent, '0');
  return digits.replace(/^0+(?=[0-9])/, '');
}

/**
 * Whether a number in the person's own messages equals `amountMinor` in a currency with `exponent`
 * decimals. `messages` holds only what the person wrote: never a tool result or model text.
 */
export function amountStated(
  amountMinor: number,
  exponent: number,
  messages: readonly string[],
): boolean {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return false;
  const wanted = String(amountMinor);
  return messages.some((message) => {
    const text = plain(message);
    const atoms = atomsOf(text);
    return atoms.some((atom, i) =>
      [...readingsOf(atom), ...spaced(text, atoms, i)].some(
        (reading) => minorDigits(reading, exponent) === wanted,
      ),
    );
  });
}

/** Whether the person wrote this barcode: the same digits, spaces and dashes aside. */
export function barcodeStated(barcode: string, messages: readonly string[]): boolean {
  const wanted = barcode.replace(/[ -]/g, '');
  return messages.some((message) =>
    (asciiDigits(message).match(/[0-9]+(?:[ -][0-9]+)*/g) ?? []).some(
      (run) => run.replace(/[ -]/g, '') === wanted,
    ),
  );
}
