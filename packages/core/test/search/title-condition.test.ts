// The reading rule of titleConditionOf, one block per clause (S§5.5 "Title signal"). The titles a
// store would write are the corpus area evals/corpus/areas/title-condition.
import { describe, expect, it } from 'vitest';
import { TITLE_CONDITIONS, titleConditionOf } from '../../src/index.ts';
import { TITLE_CONDITION_PHRASES } from '../../src/matching/vocabulary.ts';

const NAME = 'Acme X100';
const read = (title: string, asked = NAME) => titleConditionOf(title, asked);

describe('titleConditionOf: the words (T1, T2)', () => {
  it('reads every phrase of every class, in any case, with a hyphen or a space', () => {
    let n = 0;
    for (const c of TITLE_CONDITIONS) {
      for (const phrase of TITLE_CONDITION_PHRASES[c]) {
        for (const written of [phrase, phrase.toUpperCase(), phrase.replaceAll(' ', '-')]) {
          expect(read(`${NAME} ${written}`), written).toBe(c);
          expect(read(`${written}: ${NAME}`), written).toBe(c);
          expect(read(`${NAME} (${written})`), written).toBe(c);
          n++;
        }
      }
    }
    expect(n).toBe(3 * 19);
  });

  it('never reads new', () => {
    for (const title of ['Brand New Acme X100', 'New Acme X100', 'Acme X100 neu', 'NEW']) {
      expect(read(title)).toBeNull();
    }
  });

  it('reads whole words only, in any script', () => {
    for (const title of [
      'Unused',
      'Reused',
      'Usedom',
      'Refurbishedly',
      'used2',
      'éused',
      'usedé',
    ]) {
      expect(read(`${title} ${NAME}`), title).toBeNull();
    }
    expect(read('Openboxes Acme')).toBeNull();
    expect(read('Reopen Box Acme')).toBeNull();
  });

  it('reads a decomposed umlaut, a full-width word and a Unicode hyphen as the plain ones', () => {
    expect(read('Acme generalu\u0308berholt')).toBe('refurbished');
    expect(read('Acme ｕｓｅｄ')).toBe('used');
    expect(read('Acme Open\u2011Box')).toBe('open_box');
    expect(read('Acme Open\u00a0 Box')).toBe('open_box');
  });

  it('wants the words of a phrase side by side', () => {
    for (const title of [
      'Open, Box',
      'Open - Box',
      'Open the Box',
      'Box Open',
      'For Spare Parts',
    ]) {
      expect(read(`Acme ${title}`), title).toBeNull();
    }
  });

  it('does not read a word a hyphen joins to a following word', () => {
    for (const title of ['Openbox-style', 'Used-look', 'Open-Box-style', 'B-Ware-Artikel']) {
      expect(read(`Acme ${title}`), title).toBeNull();
    }
    // A hyphen before it, or one that joins nothing, leaves the word whole.
    for (const title of ['Factory-refurbished', 'Refurbished - Acme', 'Refurbished-']) {
      expect(read(title), title).toBe('refurbished');
    }
    // The word it is joined to can be a condition word of its own.
    expect(read('Acme used-refurbished')).toBe('refurbished');
  });
});

describe('titleConditionOf: a relation phrase cuts nothing', () => {
  it('reads a word after for, fits and works with', () => {
    expect(read('Battery for refurbished Acme X100')).toBe('refurbished');
    expect(read('Case fits Acme X100, open box')).toBe('open_box');
    expect(read('Hub works with used Acme X100')).toBe('used');
  });
});

describe('titleConditionOf: negation (T4)', () => {
  it('does not read a word directly after a negation', () => {
    for (const no of ['not', 'never', 'non', 'no', 'nicht', 'kein']) {
      expect(read(`Acme ${no} used`), no).toBeNull();
      expect(read(`Acme ${no}-refurbished`), no).toBeNull();
      expect(read(`Acme ${no.toUpperCase()} OPEN BOX`), no).toBeNull();
    }
    expect(read('Acme un-used')).toBeNull();
  });

  it('reads one that is not directly before it, or only ends like a negation', () => {
    expect(read('Not cheap, used Acme')).toBe('used');
    expect(read('Acme? No. Used')).toBe('used');
    expect(read('Piano used')).toBe('used');
    expect(read('Acme un used')).toBe('used');
  });

  it('reads the not of "not working" as the phrase, and its own negation as one', () => {
    expect(read('Acme not working')).toBe('for_parts');
    expect(read('Acme not for parts')).toBeNull();
    expect(read('Acme not not working')).toBeNull();
  });

  it('negates the one word, not the title', () => {
    expect(read('Acme not used, refurbished')).toBe('refurbished');
    expect(read('Acme used, not refurbished')).toBe('used');
  });
});

describe('titleConditionOf: what was asked (T5)', () => {
  it('does not read a word the asked text has, in any case, hyphen or space', () => {
    expect(read('Refurbished Acme X100', 'refurbished acme x100')).toBeNull();
    expect(read('Acme X100 Open-Box', 'OPEN BOX acme')).toBeNull();
  });

  it('still reads another word of the same class, and of another class', () => {
    expect(read('Refurbished Acme X100 (renewed)', 'refurbished acme')).toBe('refurbished');
    expect(read('Used, refurbished Acme X100', 'refurbished acme')).toBe('used');
    expect(read('Used, refurbished Acme X100', 'used acme')).toBe('refurbished');
  });

  it('wants the whole word in the asked text too', () => {
    expect(read('Used Acme', 'unused acme')).toBe('used');
    expect(read('Openbox Acme', 'openbox-style acme')).toBe('open_box');
  });
});

describe('titleConditionOf: several classes (T6)', () => {
  it('takes for parts, then used, then refurbished, then open box, wherever they stand', () => {
    expect(TITLE_CONDITIONS).toEqual(['for_parts', 'used', 'refurbished', 'open_box']);
    const word = { for_parts: 'defekt', used: 'used', refurbished: 'renewed', open_box: 'openbox' };
    TITLE_CONDITIONS.forEach((first, i) => {
      for (const later of TITLE_CONDITIONS.slice(i + 1)) {
        expect(read(`${word[first]} ${word[later]} Acme`)).toBe(first);
        expect(read(`${word[later]} ${word[first]} Acme`)).toBe(first);
      }
    });
  });
});

describe('titleConditionOf: cost', () => {
  it('reads a 1 MB title in linear time, whatever fills it', () => {
    const MB = 1_000_000;
    const fill = (s: string) => s.repeat(Math.ceil(MB / s.length));
    const took: Record<string, number> = {};
    for (const s of [
      'a',
      ' ',
      '-',
      'not ',
      'not-',
      'open ',
      'open-',
      'used-a ',
      'un-',
      'é',
      '<',
      '𝐮',
    ]) {
      const title = `${fill(s)}; refurbished`;
      const t0 = Date.now();
      expect(titleConditionOf(title, NAME), s).toBe('refurbished');
      took[s] = Date.now() - t0;
    }
    const asked = fill('used ');
    expect(titleConditionOf('Used Acme', asked)).toBeNull();
    // Tens of milliseconds each here; the bound leaves room for a loaded CI machine, and any
    // quadratic scan of 1 MB is far beyond it.
    expect(Math.max(...Object.values(took)), JSON.stringify(took)).toBeLessThan(1_000);
  });
});
