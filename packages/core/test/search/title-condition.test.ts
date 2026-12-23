// The reading rule of titleConditionOf, one block per clause (S§5.5 "Title signal"). The titles a
// store would write are the corpus area evals/corpus/areas/title-condition.
import { describe, expect, it } from 'vitest';
import { statedConditionOf, TITLE_CONDITIONS, titleConditionOf } from '../../src/index.ts';
import {
  TITLE_CONDITION_PHRASES,
  TITLE_CONDITION_PLACED,
  TITLE_GRADES,
} from '../../src/matching/vocabulary.ts';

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
    expect(n).toBe(3 * 79);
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
    // The English word, not "usagé" without its accent.
    expect(read('Low Water Usage Acme')).toBeNull();
    expect(read('Openboxes Acme')).toBeNull();
    expect(read('Reopen Box Acme')).toBeNull();
  });

  it('reads a decomposed umlaut, a full-width word and a Unicode hyphen as the plain ones', () => {
    expect(read('Acme generalu\u0308berholt')).toBe('refurbished');
    expect(read('Acme ｕｓｅｄ')).toBe('used');
    expect(read('Acme Open\u2011Box')).toBe('open_box');
    expect(read('Acme Open\u00a0 Box')).toBe('open_box');
  });

  it('takes every dash inside a phrase, and only a hyphen or a minus after a negation or prefix', () => {
    for (const hyphen of ['-', '\u2010', '\u2011', '\u2212']) {
      expect(read(`Acme Open${hyphen}Box`), hyphen).toBe('open_box');
      for (const before of ['un', 're', 'not', 'be']) {
        expect(read(`Acme ${before}${hyphen}used`), before + hyphen).toBeNull();
      }
    }
    // Figure dash, en dash, em dash, horizontal bar: punctuation there, not a join.
    for (const dash of ['\u2012', '\u2013', '\u2014', '\u2015']) {
      expect(read(`Acme Open${dash}Box`), dash).toBe('open_box');
      for (const before of ['un', 're', 'not', 'be']) {
        expect(read(`Acme ${before}${dash}used`), before + dash).toBe('used');
      }
    }
    expect(read('New? No\u2014Refurbished')).toBe('refurbished');
    expect(read('Warranty: Non\u2014used')).toBe('used');
    expect(read('Bosch RE\u2013Used Drill')).toBe('used');
    expect(read('Pre\u2014Owned Acme')).toBe('used');
    expect(read('Acme Non\u2014Working')).toBe('for_parts');
  });

  it('reads through characters that show nothing, and an apostrophe of either kind', () => {
    for (const none of ['\u00ad', '\u200b', '\u200c', '\u200d', '\u2060', '\ufeff']) {
      expect(read(`Acme refur${none}bished`), none).toBe('refurbished');
    }
    // An emoji's variation selector stands between it and the word.
    expect(read('\u267b\ufe0fRefurbished Acme')).toBe('refurbished');
    for (const quote of ["'", '\u2018', '\u2019']) {
      expect(read(`Acme d${quote}occasion`), quote).toBe('used');
    }
  });

  it('and takes one that shows nothing for a space too, whichever reading has a word', () => {
    expect(read('Sony WH-1000XM5\u200bRefurbished')).toBe('refurbished');
    expect(read('Used\u200cGood')).toBe('used');
    expect(read('Refurbished\u00adGrade A')).toBe('refurbished');
    expect(read('Pre-Owned\u200b128GB')).toBe('used');
    expect(read('Refur\u00adbished iPhone')).toBe('refurbished');
    expect(read('Open\u200bBox Acme')).toBe('open_box');
    expect(read('Acme not\u200brefurbished')).toBeNull();
    // Both readings have one: the usual order decides.
    expect(read('Refur\u00adbished Acme\u200bused')).toBe('used');
  });

  it('takes a mark or a footnote number for no part of the word it follows', () => {
    for (const mark of ['\u2122', '\u2120', '\u00ae', '\u00b9', '\u00b2', '\u2074', '\u2460']) {
      expect(read(`Acme (Certified Refurbished${mark})`), mark).toBe('refurbished');
      expect(read(`Acme Refurbished${mark}`), mark).toBe('refurbished');
      expect(read(`Renewed${mark} Acme`), mark).toBe('refurbished');
      // It joins nothing, so it cannot make a phrase or a denial.
      expect(read(`Acme Open${mark}Box`), mark).toBeNull();
      expect(read(`Acme No${mark} Used`), mark).toBe('used');
    }
    expect(read('ＵＳＥＤ Acme')).toBe('used');
    expect(read('Acme ２nd hand')).toBe('used');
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

describe('titleConditionOf: words that count by where they stand', () => {
  const pieces = (w: string) => [
    `${NAME} - ${w}`,
    `${NAME} (${w})`,
    `${NAME} [${w}] Black`,
    `【${w}】${NAME}`,
    `${NAME} | ${w} | Black`,
    `${NAME} – ${w}, 64GB`,
    `${NAME}: ${w}.`,
  ];
  const sizes = (w: string) => ['64GB', '1 TB', '128 Go'].map((s) => `${NAME} ${s} ${w}`);

  it('a closing one counts where nothing of the name follows it', () => {
    for (const [c, words] of Object.entries(TITLE_CONDITION_PLACED.closing)) {
      for (const w of words) {
        for (const title of [w, `${NAME} ${w.toUpperCase()}`, ...pieces(w), ...sizes(w)]) {
          expect(read(title), title).toBe(c);
        }
        for (const title of [`${NAME} ${w} jacket`, `${w} ${NAME}`, `${NAME} ${w}-200`]) {
          expect(read(title), title).toBeNull();
        }
        expect(read(`${NAME} not ${w}`), w).toBeNull();
      }
    }
  });

  it('one that must stand alone counts set off on both sides, or after a storage size', () => {
    const alone = [
      ...Object.entries(TITLE_CONDITION_PLACED.alone).flatMap(([c, ws]) => ws.map((w) => [w, c])),
      ...TITLE_GRADES.alone.map((w) => [w, 'used']),
    ];
    for (const [w = '', c] of alone) {
      for (const title of [...pieces(w), ...sizes(w)]) expect(read(title), title).toBe(c);
      for (const title of [w, `${NAME} ${w}`, `${NAME}, ${w}, Black`, `${NAME} - ${w} syrup`]) {
        expect(read(title), title).toBeNull();
      }
    }
  });

  it('a bare grade counts as all that a bracket holds, and only there', () => {
    for (const w of TITLE_GRADES.bracketed) {
      for (const title of [`${NAME} (${w})`, `[${w.toUpperCase()}] ${NAME}`, `【 ${w} 】${NAME}`]) {
        expect(read(title), title).toBe('used');
      }
      for (const title of [`${NAME} - ${w}`, `${NAME} (${w} sound)`, `${NAME} (feel ${w})`]) {
        expect(read(title), title).toBeNull();
      }
    }
  });

  it('a grade gives way to a word that says what the listing is', () => {
    expect(read('Refurbished (Good) - Acme X100')).toBe('refurbished');
    expect(read('Acme X100 64GB Grade A - Open Box')).toBe('open_box');
  });
});

describe('statedConditionOf: the options read of a listing', () => {
  const option = (name: string, value: string) => statedConditionOf([NAME], { [name]: value });

  it('reads a value as a title, whatever the option is called', () => {
    expect(option('Version', 'Refurbished')).toBe('refurbished');
    expect(option('Color', 'Black (Renewed)')).toBe('refurbished');
    expect(option('Condition Level', 'Open-box')).toBe('open_box');
    expect(option('Condition', 'Like New')).toBe('used');
    expect(option('Condition', 'New - Open Box')).toBe('open_box');
    expect(option('Color', 'Black')).toBeNull();
  });

  it('takes what is not new under a name that means condition for used', () => {
    for (const name of [
      ...['Condition', 'CONDITION:', 'Condition Level', 'Item Condition', 'product_condition'],
      ...['Acme X100 (Condition)', 'Zustand', 'Zustandsstufe der Maschine', 'Produktzustand'],
      ...['État', 'Etat du produit', 'État'],
    ]) {
      for (const value of [
        'Good',
        'Sehr gut',
        'Hervorragender Zustand',
        'Grade B',
        'Comme neuf',
        'Newish',
        'Fair',
      ]) {
        expect(option(name, value), `${name}: ${value}`).toBe('used');
      }
    }
  });

  it('and gives nothing for a value there that says new, or that says nothing', () => {
    for (const value of [
      ...['New', 'Brand New', 'brand-new', 'New (sealed)', 'New other', 'Factory Sealed', 'Unused'],
      ...[
        'Never used',
        'Neu',
        'Neu & OVP',
        'Neuware',
        'Fabrikneu',
        'Neuf',
        '100% new',
        '',
        '-',
        '1',
      ],
    ]) {
      expect(option('Condition', value), value).toBeNull();
    }
  });

  it('takes no other name for a condition’s', () => {
    for (const name of [
      ...[
        'Skin Condition',
        'Hair Condition',
        'Conditioner',
        'Air Conditioning',
        'Quality',
        'Grade',
      ],
      ...['Statut', 'Edition', 'Zustandekommen', 'Size', 'Precondition'],
    ]) {
      expect(option(name, 'Good'), name).toBeNull();
    }
  });

  it('takes titles and options together, the first class of the order, a grade last', () => {
    expect(statedConditionOf([], {})).toBeNull();
    expect(statedConditionOf([NAME, 'Acme open box'], { Version: 'Refurbished' })).toBe(
      'refurbished',
    );
    expect(statedConditionOf(['Acme Refurbished'], { Color: 'Used Look' })).toBe('used');
    expect(statedConditionOf(['[Generalüberholt] Acme'], { Zustand: 'Gut' })).toBe('refurbished');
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
      'not\u200b',
      'open\u00ad',
      '\u2122',
      '\u00b9',
      '\u2014',
      'not\u2014',
      'scratch ',
      'spares or ',
      'İ',
      '(',
      '( good ',
      '64gb ',
      ' - ',
      'grade a',
      '- grade a ',
      'cpo x ',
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
