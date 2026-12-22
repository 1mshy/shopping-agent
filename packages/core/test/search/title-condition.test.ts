// The reading rule of titleConditionOf, one block per clause (S§5.5 "Title signal"). The titles a
// store would write are the corpus area evals/corpus/areas/title-condition.
import { describe, expect, it } from 'vitest';
import { TITLE_CONDITIONS, titleConditionOf } from '../../src/index.ts';
import { TITLE_CONDITION_PHRASES } from '../../src/matching/vocabulary.ts';

const NAME = 'Acme X100';
const read = (title: string) => titleConditionOf(title);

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
    expect(n).toBe(3 * 54);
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
    // En dash, em dash, minus sign.
    for (const dash of ['\u2013', '\u2014', '\u2212']) {
      expect(read(`Acme Open${dash}Box`), dash).toBe('open_box');
      expect(read(`Acme un${dash}used`), dash).toBeNull();
      expect(read(`Acme not${dash}refurbished`), dash).toBeNull();
    }
  });

  it('reads through characters that show nothing, and an apostrophe of either kind', () => {
    for (const none of ['\u00ad', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff']) {
      expect(read(`Acme refur${none}bished`), none).toBe('refurbished');
    }
    // An emoji's variation selector stands between it and the word.
    expect(read('\u267b\ufe0fRefurbished Acme')).toBe('refurbished');
    expect(read("Acme d'occasion")).toBe('used');
    expect(read('Acme d\u2019occasion')).toBe('used');
  });

  it('folds the dotted capital I, composed or not', () => {
    expect(read('REFURB\u0130SHED Acme')).toBe('refurbished');
    expect(read('REFURBI\u0307SHED Acme')).toBe('refurbished');
  });

  it('takes a combining mark for a part of the word it is on', () => {
    // No composed letter exists for these, so the mark is still there after folding.
    expect(read('Acme used\u0301')).toBeNull();
    expect(read('Acme q\u0301used')).toBeNull();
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

  it('reads a word whatever a hyphen joins to it, before or after', () => {
    expect(read('Acme Openbox-style')).toBe('open_box');
    expect(read('Acme Open-Box-style')).toBe('open_box');
    expect(read('Acme B-Ware-Artikel')).toBe('open_box');
    expect(read('Acme Used-Like New')).toBe('used');
    for (const title of ['Factory-refurbished', 'Refurbished-Grade A', 'Refurbished-']) {
      expect(read(title), title).toBe('refurbished');
    }
  });

  it('reads the German words with an adjective ending, and no compound of them', () => {
    const words = {
      generalüberholt: 'refurbished',
      generalueberholt: 'refurbished',
      wiederaufbereitet: 'refurbished',
      gebraucht: 'used',
      defekt: 'for_parts',
    };
    for (const [word, c] of Object.entries(words)) {
      for (const ending of ['', 'e', 'er', 'es', 'en', 'em']) {
        expect(read(`${word}${ending} Acme`), word + ending).toBe(c);
      }
      for (const more of ['wagen', 'anzeige', 'ens', 'ere', 'et']) {
        expect(read(`${word}${more} Acme`), word + more).toBeNull();
      }
    }
    // The endings are German: no other word takes them.
    for (const title of ['refurbisheder', 'useden', 'renewede']) {
      expect(read(`${title} Acme`), title).toBeNull();
    }
  });

  it('does not read used with un or re joined to it, nor after be, been or being', () => {
    for (const before of ['un', 'un-', 're', 're-', 'be ', 'been ', 'being ', 'Can Be ']) {
      expect(read(`Acme ${before}used`), before).toBeNull();
    }
    // Only used: another word there is a condition still.
    expect(read('Acme to be refurbished')).toBe('refurbished');
    expect(read('Acme re-renewed')).toBe('refurbished');
    expect(read('Acme maybe used')).toBe('used');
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
    for (const no of ['not', 'never', 'non', 'no', 'nicht', 'kein', 'keine', 'keinen', 'keiner']) {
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
    expect(read('Acme non-working')).toBe('for_parts');
    expect(read('Acme NON WORKING')).toBe('for_parts');
    expect(read('Acme never non-working')).toBeNull();
    expect(read('Acme not working')).toBe('for_parts');
    expect(read('Acme not for parts')).toBeNull();
    expect(read('Acme not not working')).toBeNull();
    // The longer phrase is read whole, so its negation reaches the word inside it.
    expect(read('Acme not factory reconditioned')).toBeNull();
    expect(read('Acme not for spares or repair')).toBeNull();
  });

  it('negates the one word, not the title', () => {
    expect(read('Acme not used, refurbished')).toBe('refurbished');
    expect(read('Acme used, not refurbished')).toBe('used');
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
      'useda ',
      'un-',
      'be ',
      'gebrauchte',
      'non-',
      'é',
      '<',
      '𝐮',
      '\u200b',
      'scratch ',
      'spares or ',
      'İ',
    ]) {
      const title = `${fill(s)}; refurbished`;
      const t0 = Date.now();
      expect(titleConditionOf(title), s).toBe('refurbished');
      took[s] = Date.now() - t0;
    }
    // Tens of milliseconds each here; the bound leaves room for a loaded CI machine, and any
    // quadratic scan of 1 MB is far beyond it.
    expect(Math.max(...Object.values(took)), JSON.stringify(took)).toBeLessThan(1_000);
  });
});
