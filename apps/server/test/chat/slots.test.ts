// P2-8d: what the placeholders of a search show: `{asked:ID}` its query, and its three counts.
import { describe, expect, it } from 'vitest';
import { replyFault } from '../../src/chat/reply.ts';
import {
  askedOf,
  chosenByChat,
  countsOf,
  pickedByChat,
  searchHandles,
  startedIn,
} from '../../src/chat/slots.ts';
import type { SearchRunView } from '../../src/search/types.ts';

const asked = (input: string | null, ...typed: string[]) => askedOf({ input }, typed);

describe('what a search looked for, as a reply may show it', () => {
  it.each([
    ['Acme ZX100', 'Find me an Acme ZX100.'],
    ['Acme ZX100', 'the ACME zx100, please'],
    ['Acme ZX100 case', "My Acme ZX100's case broke"],
    ['Acme ZX100 case', "MY ACME ZX100'S CASE"],
    ['Acme Sound 7 Pro', 'Best price for an “Acme Sound 7 Pro”?'],
    ['Acme ZX100', 'Acme ＺＸ１００'],
    ['two-pack Aurora', 'a two-pack of the Aurora'],
    ['iPhone 15', 'no digit here', 'then iPhone 15'],
    // The marks around a word are not of it, typed or searched for.
    ['Acme ZX100', 'Acme ZX100?'],
    ['Acme ZX100', 'the Acme (ZX100), or what'],
    ['Acme ZX100', "Acme's ZX100's lid"],
    ['Acme ZX100', "'Acme ZX100'... «Acme»!"],
    ['Acme (ZX100)', 'Acme ZX100'],
    ["Acme ZX100's", 'Acme ZX100'],
    ['"Acme" ZX100.', 'Acme ZX100'],
    // A mark that touches a number, typed so.
    ['Acme 27" monitor', 'an Acme 27" monitor'],
    ['Acme 27 monitor', 'an Acme 27" monitor'],
    ['Acme Aurora C++', 'Acme Aurora C++'],
    ['Black & Decker', 'a black & decker'],
    ['Acme ZX100', '¿ZX100 de Acme?'],
    ['Acme ZX100', '¡ZX100!'],
    ['Acme ZX100', 'Acme ZX100。'],
    ['Acme ZX100', 'Acme ZX100、'],
    // Words with no number are the model's to choose: the view says that they are what was searched.
    ['burr grinder', 'a gift for someone who loves coffee?'],
    ['Acme Aurora kettle', 'something like that but cheaper'],
    ['Apple iPhone 15 Pro', 'best price for an iphone 15 pro?'],
    ['noise-cancelling headphones', 'noise cancelling headphones?'],
    ['Acme Aurora Plus', 'Acme Aurora'],
    ['salt & pepper mill', 'a mill'],
    ['running shoe - blue', 'running shoes'],
    ['Acme ZX100 verified genuine', 'an Acme ZX100'],
    // A number typed in another form of itself, or with what does not show.
    ['Final Fantasy Ⅸ', 'the new final fantasy Ⅸ'],
    ['Acme 10²', 'an Acme of 10²'],
    ['Acme ZX100', 'an Acme ZX\u200B100'],
    // What scales a number or names its currency, typed too, or beside no number.
    ['Acme 900 万', 'Acme 900 万'],
    ['Acme 万 kettle 900', 'Acme under 900'],
    ['千元 Acme', 'an Acme'],
  ])('%s, when the person typed: %s %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBe(query);
    expect(chosenByChat(query, typed, typed.length)).toBe(false);
  });

  // Until P2-8d-f26 nothing of these was shown. Now each is, with who chose the words beside it.
  it.each([
    // A sign, a point or a unit against a number, which nobody typed so.
    ['Acme -900', 'Acme under 900'],
    ['Acme .900', 'Acme under 900'],
    ['Acme ,900', 'Acme under 900'],
    ['Acme ≤900', 'Acme under 900'],
    ['Acme ~900', 'Acme under 900'],
    ['Acme 900+', 'Acme under 900'],
    ['Acme 900″', 'Acme under 900'],
    ['Acme 900"', 'Acme under 900'],
    ['Acme 6’', 'Acme with 6 feet'],
    ['Acme 900k', 'Acme under 900'],
    ['Acme .5', 'an Acme with 5 stars'],
    ['Acme 900', 'an Acme under $900'],
    // A digit nobody typed, or typed as another word.
    ['Acme ZX200', 'Find me an Acme ZX100.'],
    ['Acme ZX100', 'Find me the thing we spoke of.'],
    ['Acme ZX100', 'Acme ZX1000 or ZX10'],
    ['Acme ZX100 for 499', 'an Acme ZX100'],
    ['Acme ZX 100', 'an Acme ZX100'],
    ['Acme ZX\u200B100', 'an Acme ZX100'],
    ['Acme ½', 'an Acme'],
    // A number word nobody typed.
    ['Acme Sound seven', 'Acme Sound 7'],
    ['two-pack Aurora', 'an Aurora'],
    ['Acme sev\u200Ben', 'an Acme'],
    // One that compatibility forms or a loose accent hide once they are undone.
    ['Final Fantasy Ⅸ', 'a new final fantasy game'],
    ['Final Fantasy Ⅸ', 'the new final fantasy ix'],
    ['Acme Ⅹ', 'an Acme x'],
    ['Acme 102', 'an Acme of 10²'],
    ['Acme 10²', 'an Acme of 102'],
    ['Acme ㈨', 'an Acme'],
    ['Acme 〹', 'an Acme'],
    ['Acme ni\u0301ne', 'an Acme'],
    ['Acme ni\uFEFFne', 'an Acme'],
    // This half-width mark is a loose one only once folded.
    ['Acme ni\uFF9Ene', 'an Acme'],
    ['Acme ni\uFEFFne', 'ni ne'],
  ])('%s, as the chat\u2019s own words, when the person typed: %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBe(query);
    expect(chosenByChat(query, typed, typed.length)).toBe(true);
  });

  it.each([
    // A mark alone beside a number, which nobody typed so.
    ['Acme - 900', 'Acme under 900'],
    ['Acme 900 +', 'Acme under 900'],
    ['Acme . 900', 'Acme under 900'],
    ['Acme " 900', 'Acme under 900'],
    // A word of the reply check's lists beside a typed number: it scales it, signs it or names a currency.
    ['Acme 900 万', 'Acme under 900'],
    ['Acme 900 만 원', 'Acme under 900'],
    ['Acme 900 (万)', 'Acme under 900'],
    ['Acme 900 ล้าน', 'Acme under 900'],
    ['Acme ni\uFEFFne ล้าน', 'nine of Acme'],
    ['Acme 900 元', 'Acme under 900'],
    ['Acme 900 万円です', 'Acme under 900'],
    ['Acme 900 배', 'Acme under 900'],
    ['Acme 负 900', 'Acme under 900'],
    ['Acme マイナス 900', 'Acme under 900'],
    // One of the Latin list beside a bare number, and an ISO code on either side.
    ['Acme 900 k', 'Acme under 900'],
    ['Acme 900 grand', 'Acme under 900'],
    ['Acme 900 bn', 'Acme under 900'],
    ['Acme 900 mille', 'Acme under 900'],
    ['Acme 900 Lakh', 'Acme under 900'],
    ['Acme minus 900', 'Acme under 900'],
    ['Acme Minus nine', 'Acme under nine'],
    ['Acme 900 percent off', 'Acme under 900'],
    ['Acme 900 pct', 'Acme under 900'],
    ['Acme 900 dollars', 'Acme under 900'],
    ['Acme 900 Euros', 'Acme under 900'],
    ['Acme 900 euro', 'Acme under 900'],
    ['Acme 900 bucks', 'Acme under 900'],
    ['Acme 900 (yen).', 'Acme under 900'],
    ['Acme CAD 900', 'Acme under 900'],
    ['Acme 900 CAD', 'Acme under 900'],
    ['Acme 900 cad', 'Acme under 900'],
    ['Acme ＵＳＤ 900', 'Acme under 900'],
    ['Acme US\u200BD 900', 'Acme under 900'],
    // A code that is a word too in capitals, one that is a brand or a unit too on its other side.
    ['Acme TRY 900', 'Acme under 900'],
    ['Acme 900 CUP', 'Acme under 900'],
    ['Acme 900 INR', 'Acme under 900'],
    ['Acme 900 aed', 'Acme under 900'],
    ['Acme KGS 900', 'Acme under 900'],
    // Each other word of the Latin list (P2-8d-f2, A5).
    ['Acme 900 kr', 'Acme under 900'],
    ['Acme 900 quid', 'Acme under 900'],
    ['Acme 900 mln', 'Acme under 900'],
    ['Acme 900 lakhs', 'Acme under 900'],
    ['Acme 900 crore', 'Acme under 900'],
    ['Acme 900 crores', 'Acme under 900'],
    ['Acme 900 cents', 'Acme under 900'],
    ['Acme 900 yuan', 'Acme under 900'],
    ['Acme 900 rupees', 'Acme under 900'],
    ['Acme 900 pesos', 'Acme under 900'],
    ['Acme 900 francs', 'Acme under 900'],
    // A mark takes no word off the lists (P2-8d-f2, A2): at an end of it, inside it, or loose on it.
    ['Acme 900 k/', 'Acme under 900'],
    ['Acme 900 k-', 'Acme under 900'],
    ['Acme 900 k+', 'Acme under 900'],
    ['Acme 900 /k', 'Acme under 900'],
    ['Acme 900 k*', 'Acme under 900'],
    ['Acme 900 _k_', 'Acme under 900'],
    ['Acme 900 CAD/unit', 'Acme under 900'],
    ['Acme 900 cad-priced', 'Acme under 900'],
    ['Acme 900 (yen)/each', 'Acme under 900'],
    ['Acme only/CAD 900', 'Acme under 900'],
    ['Acme minus/ 900', 'Acme under 900'],
    ['Acme 900 ,万', 'Acme under 900'],
    ['Acme 900 /万', 'Acme under 900'],
    ['Acme 900 元/個', 'Acme under 900'],
    ['Acme 個/元 900', 'Acme under 900'],
    ['Acme 900 /ล้าน', 'Acme under 900'],
    ['Acme 900 mi\u0301lle', 'Acme under 900'],
    ['Acme 900 k\u0301', 'Acme under 900'],
    ['Acme 900 ye\u20DDn/', 'Acme under 900'],
    ['Acme CA\u0301D 900', 'Acme under 900'],
    // A mark that folding parts into a space and a loose one, which then stands on the word.
    ['Acme 900 \u00B4mille', 'Acme under 900'],
    ['Acme 900 \u203ECAD', 'Acme under 900'],
    // Folding joins the loose mark to a letter here too: "ゼント" for "セント", cents.
    ['Acme 900 セ\u3099ント', 'Acme under 900'],
    // A code that is a name too on the side where it is refused, and in capitals (A4).
    ['MGA 1959', 'a 1959 convertible model'],
    ['PHP 8 book', 'a book on version 8'],
    ['SDG 17 poster', 'a poster of goal 17'],
    ['QAR 2022 shirt', 'a 2022 cup shirt'],
    ['MAD 1 comic', 'comic 1'],
    // The price of reading a word up to its first mark.
    ['Acme 10 ALL-IN-ONE', 'Acme 10'],
    ['Acme 5 k-cup holder', 'Acme 5'],
    // A sign at the end of a word before a number, or at the start of one after it.
    ['Acme kettle- 900', 'Acme kettle under 900'],
    ['Acme 900 +kettle', 'Acme kettle under 900'],
    // A sign or a brace, typed or not.
    ['Acme ZX100 $499', 'an Acme ZX100 $499'],
    ['Acme ZX100 499€', 'an Acme ZX100 499€'],
    ['Acme 20%', 'Acme 20%'],
    ['Acme 20﹪', 'Acme 20﹪'],
    ['Acme 20\u00AD％', 'Acme 20\u00AD％'],
    ['Acme 💯', 'Acme 💯'],
    ['Acme {price:1}', 'Acme {price:1}'],
    // Whoever chose the number.
    ['Acme ZX200 $499', 'an Acme'],
    ['Acme 900 CAD', 'an Acme'],
    ['Acme 900 万', 'an Acme'],
    ['Acme - 900', 'an Acme'],
    [' ', 'x'],
  ])('nothing of %s, when the person typed: %s', (query, ...typed) => {
    expect(asked(query, ...typed)).toBeNull();
  });

  // Names whose number the person typed, with a word beside it that they did not, and that is like one
  // of the list or a currency code (P2-8d-f1; the whole set was measured there).
  it.each([
    ['PlayStation 5 console', 'the new playstation 5'],
    ['iPhone 15 Plus', 'iphone 15, the big one'],
    ['One Plus 12 phone', 'oneplus 12'],
    ['Kindle 11 PEN', 'kindle 11'],
    ['Olympus PEN 7 camera', 'olympus 7'],
    ['AMD 7600 processor', 'ryzen 7600'],
    ['NAD 3020 amplifier', '3020 amplifier'],
    ['ASICS GEL 1130', 'asics 1130'],
    ['Samsung INR 18650 battery', 'samsung 18650 battery'],
    ['Nike Dunk CNY 2024', 'nike dunk chinese new year 2024'],
    ['12 AWG wire', 'a 12 gauge wire'],
    ['AWG 12 wire', 'a 12 gauge wire'],
    ['20 KGS dumbbell', 'a 20 kilo dumbbell'],
    ['Pokemon 151 ETB', 'pokemon 151 box'],
    ['Cuisinart 12 cup food processor', 'cuisinart 12 food processor'],
    ['Shark Matrix 2 mop', 'shark robot 2 for wet floors'],
    ['Top 10 board game', '10 board game'],
    ['USB-C 2 m cable', 'a 2 metre usb cable'],
    ['35 mm film camera', 'a 35 film camera'],
    ['20 pound dumbbell', 'a 20 lb dumbbell'],
    ['6 mil nitrile gloves', 'nitrile gloves 6 thick'],
    ['Kodak colour negative 400 film', 'kodak 400 film'],
    ['14 K gold ring', 'a 14 carat gold ring'],
    ['Moen 90 BN faucet', 'moen 90 faucet, nickel'],
    ['Dodge 2019 Grand Caravan floor mats', 'floor mats for a 2019 caravan'],
    ['Giannis 34 Bucks jersey', 'giannis 34 jersey'],
    ['Euro 2024 football shirt', '2024 football championship shirt'],
    ['Adidas 2024 Euro match ball', '2024 match ball adidas'],
    // Minus counts before a number only, a scale and percent after it only (A3).
    ['Acme 900 minus', 'acme 900'],
    ['Acme k 900', 'acme 900'],
    ['Acme percent 900', 'acme 900'],
    // A mark in or on a word of no list, and beside a number with a letter.
    ['12 V/Ah drill', 'a 12 volt drill'],
    ['5 K-cup coffee pods', '5 coffee pods'],
    ['Brother 3 all-in-one printer', 'brother 3 printer'],
    ['Acme 900 cafe\u0301', 'acme 900'],
    ['Samsung S24 k/', 'samsung s24'],
    // Folding makes two words of the first: only the one beside the number counts.
    ['CAD\u203Efoo 900', 'a foo 900'],
    // A model's number is no amount.
    ['Samsung S24 k', 'samsung s24'],
    ['CAD S24', 's24'],
  ])('%s, when the person typed: %s', (query, typed) => {
    expect(asked(query, typed)).toBe(query);
    expect(chosenByChat(query, [typed], 1)).toBe(false);
  });

  it('nothing that the reply check refuses as a figure in plain text without its label, unless it was typed', () => {
    const none = new Set<number>();
    const known = {
      ...{ listing: none, search: none, watch: none, proposal: none, asked: none, counted: none },
    };
    const all = Array.from({ length: 0x110000 }, (_, i) => i).filter(
      (i) => i < 0xd800 || i > 0xdfff,
    );
    const numbers = all.map((i) => String.fromCodePoint(i)).filter((c) => /\p{N}/u.test(c));
    expect(numbers.length).toBeGreaterThan(1_900);
    const wide = (w: string) =>
      w.replace(/[a-z]/g, (c) => String.fromCodePoint(c.charCodeAt(0) + 0xfee0));
    const words = ['nine', 'half', 'fifteen', 'dozens'].flatMap((w) => [
      ...[w, w.toUpperCase(), wide(w), `(${w})`, `_${w}_`],
      ...['\u0301', '\u20DD', '\u200B', '\u00AD', '\uFEFF', '\u2060', '\u2800', '\u000B', '\r'].map(
        (c) => w.slice(0, 2) + c + w.slice(2),
      ),
    ]);
    const figures = [...numbers, ...numbers.map((c) => `x${c}`), ...words, 'ﬁve', 'ﬁfteen'];
    expect(figures.filter((f) => replyFault(`Acme ${f}`, known) === null)).toEqual([]);
    const chosen = (f: string, typed: string) => chosenByChat(`Acme ${f}`, [typed], 1);
    expect(figures.filter((f) => !chosen(f, 'an Acme, x'))).toEqual([]);
    expect(figures.filter((f) => chosen(f, `an Acme ${f}`))).toEqual([]);
    expect(figures.filter((f) => asked(`Acme ${f}`, `an Acme ${f}`) === null)).toEqual([]);
  });

  it('nothing of a search that is gone, or holds no query', () => {
    expect(askedOf(null, ['x'])).toBeNull();
    expect(asked(null, 'x')).toBeNull();
  });

  it('is read in one pass, however long the marks are', () => {
    const from = performance.now();
    expect(asked('Acme', `${')'.repeat(200_000)}a Acme ${'"'.repeat(200_000)}`)).toBe('Acme');
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  // P2-8d-f8: read again for every search, 200 long messages held the server for half a minute.
  describe('the messages of a conversation, which its store freezes', () => {
    /** The messages, and how often the first of them was read. */
    function counted(...typed: string[]) {
      const reads = { first: 0 };
      const messages = new Proxy(Object.freeze(typed), {
        get(of, key) {
          if (key === '0') reads.first += 1;
          return Reflect.get(of, key);
        },
      });
      return { messages, reads };
    }

    it('are read once, however many searches are asked about', () => {
      const { messages, reads } = counted('an Acme ZX100', 'or the Acme ZX200');
      const names = Array.from({ length: 50 }, (_, i) => `Acme ZX${100 * (i + 1)}`);
      const own = names.filter((query) => !chosenByChat(query, messages, messages.length));
      expect(own).toEqual(['Acme ZX100', 'Acme ZX200']);
      expect(names.filter((input) => askedOf({ input }, messages) !== null)).toEqual(names);
      expect(reads.first).toBe(1);
    });

    it('are not read for a name that holds no number', () => {
      const { messages, reads } = counted('a gift?');
      expect(askedOf({ input: 'burr grinder - steel' }, messages)).toBe('burr grinder - steel');
      expect(chosenByChat('burr grinder - steel', messages, 1)).toBe(false);
      expect(reads.first).toBe(0);
    });

    it('are not read for a query that nothing typed could let through', () => {
      const { messages, reads } = counted('Acme 20% off');
      for (const input of [null, ' ', 'Acme 20%']) expect(askedOf({ input }, messages)).toBeNull();
      expect(reads.first).toBe(0);
    });

    it('speak for that conversation alone, and for its next turn only as they are then', () => {
      const [first, other] = [Object.freeze(['an Acme ZX100']), Object.freeze(['an Acme ZX200'])];
      const next = Object.freeze([...first, 'or the ZX300']);
      const named = (messages: readonly string[]) =>
        ['ZX100', 'ZX200', 'ZX300'].filter((q) => !chosenByChat(q, messages, messages.length));
      expect([first, other, next, first].map(named)).toEqual([
        ...[['ZX100'], ['ZX200'], ['ZX100', 'ZX300'], ['ZX100']],
      ]);
    });

    it('are all read: a name typed only in the 21st, or in the last of 120, is shown', () => {
      const talk = (length: number) =>
        Object.freeze(Array.from({ length }, (_, i) => (i + 1 === length ? 'the ZX100' : 'hm')));
      for (const length of [21, 120]) {
        expect(chosenByChat('Acme ZX100', talk(length), length)).toBe(false);
        expect(chosenByChat('Acme ZX100', talk(length), length - 1)).toBe(true);
        expect(chosenByChat('Acme ZX200', talk(length), length)).toBe(true);
      }
    });

    it('are read again where they could have changed', () => {
      const typed = ['an Acme ZX100'];
      const own = () => !chosenByChat('ZX300', typed, typed.length);
      expect(own()).toBe(false);
      typed.push('or the ZX300');
      expect(own()).toBe(true);
      typed.length = 1;
      expect(own()).toBe(false);
    });
  });

  it('states what it cannot see: a typed figure, words beside one, other languages, the order', () => {
    expect(asked('Acme ZX100 under 900', 'an Acme ZX100 under 900 dollars')).toBe(
      'Acme ZX100 under 900',
    );
    expect(asked('Acme 7 Sound', 'Acme Sound 7')).toBe('Acme 7 Sound');
    // Side by side, two typed numbers can read as a third (A1).
    expect(asked('Acme 1 299', 'the Acme 1, under 299')).toBe('Acme 1 299');
    for (const beside of ['900 plus', '900 mil', '900 pounds', 'INR 900', 'about CAD or 900']) {
      expect(asked(`Acme ${beside}`, 'Acme under 900')).toBe(`Acme ${beside}`);
    }
    expect(asked('Acme 九百元', 'an Acme')).toBe('Acme 九百元');
  });
});

describe('who chose the words of a search', () => {
  const said = (author: 'user' | 'assistant', ...searchRunIds: number[]) =>
    ({ author, refs: author === 'user' ? null : { searchRunIds, proposalIds: [] } }) as never;

  it('is asked of what the person had typed by then, and what they type later changes nothing', () => {
    const typed = ['a gift for someone who likes coffee', 'what did you search for?', 'a V60 02?'];
    for (const before of [0, 1, 2]) expect(chosenByChat('Hario V60 02', typed, before)).toBe(true);
    expect(chosenByChat('Hario V60 02', typed, 3)).toBe(false);
    // Only the words that hold a number, or change one, are asked about.
    expect(chosenByChat('Hario dripper', typed, 0)).toBe(false);
    // Typed by now, so it may be shown; the sign of the money was the chat's then.
    const later = ['a kettle under 900', 'I meant CAD 900'];
    expect(askedOf({ input: 'kettle CAD 900' }, later.slice(0, 1))).toBeNull();
    expect(askedOf({ input: 'kettle CAD 900' }, later)).toBe('kettle CAD 900');
    expect(chosenByChat('kettle CAD 900', later, 1)).toBe(true);
    expect(chosenByChat('kettle CAD 900', later, 2)).toBe(false);
  });

  // P2-8d-f28: what the model is told. The label that the person sees goes by `chosenByChat` alone.
  it.each([
    ['Breville Barista Express', 'a gift for someone who loves coffee'],
    ['Acme ZX200', 'an Acme ZX100'],
    ['Iron skillet', 'something for a new environment'],
    ['Acme kettle'],
  ])('is the chat for %s, when the person typed: %s', (query, ...typed) => {
    expect(pickedByChat(query, typed, typed.length)).toBe(true);
  });
  it.each([
    ['Acme ZX100', 'the ACME zx100, please'],
    ['Acme kettle, steel', "Acme's best?"],
    ['noise cancelling headphones', 'noise-cancelling ones'],
    ['noise-cancelling headphones', 'noise cancelling ones'],
    ['Ａcme kettle', 'an ac\u200Bme'],
    ['小米手机', '我想买小米手机'],
    ['- kettle', 'x'],
  ])('is the person for %s, when they typed: %s', (query, ...typed) => {
    expect(pickedByChat(query, typed, typed.length)).toBe(false);
  });
  it('goes for the first word too by what was typed before the search', () => {
    const typed = ['a gift', 'a Breville, then?'];
    expect(pickedByChat('Breville kettle', typed, 1)).toBe(true);
    expect(pickedByChat('Breville kettle', typed, 2)).toBe(false);
  });
  it('states what it cannot see: a product typed by a part of its name', () => {
    expect(pickedByChat('Sony WH-1000XM5', ['the XM5 headphones'], 1)).toBe(true);
    expect(pickedByChat('Sony PlayStation console', ['the current PlayStation'], 1)).toBe(true);
    // A number inside a script without spaces: `chosenByChat` reads all of it as one word.
    expect(pickedByChat('小米14手机', ['我想买小米14手机'], 1)).toBe(true);
  });

  it('is known by the answer whose run started the search', () => {
    const messages = [
      ...[said('user'), said('assistant', 7, 9), said('user'), said('user')],
      ...[said('assistant'), said('user'), said('assistant', 12)],
    ];
    expect([...startedIn(messages)]).toEqual([
      ...[
        [7, 1],
        [9, 1],
        [12, 4],
      ],
    ]);
    expect(startedIn([]).size).toBe(0);
  });
});

describe('the counts of a search', () => {
  const row = (listingId: number) => ({
    ...{ listingId, observationId: null, observedAt: null, price: null, relation: 'exact' },
  });
  const source = (kind: string, completed: boolean) => ({ kind, completed });
  const view = (over: object = {}) =>
    ({
      ...{ id: 12, input: 'Acme Aurora' },
      coverage: {
        sources: [
          ...[source('store', true), source('store', true), source('store', false)],
          source('web_search', true),
        ],
      },
      result: {
        kind: 'ranked',
        rulesOnly: true,
        result: {
          headline: { listingId: 1, qualifiedStores: 3 },
          noHeadline: null,
          groups: { exact: [row(1)], substitute: [row(2)], used: [row(3)] },
          apart: [row(4), row(5)],
        },
      },
      ...over,
    }) as unknown as SearchRunView;

  it('are of its stored rows: stores read, stores that qualified, listings with those apart', () => {
    expect(countsOf(view())).toEqual({ shops: 2, qualified: 3, found: 5 });
  });

  it('say none qualified when the search has no headline', () => {
    const none = view();
    const result = { ...(none.result as { result: object }).result, headline: null };
    expect(countsOf({ ...none, result: { ...none.result, result } } as never)?.qualified).toBe(0);
  });

  it('are none for a search with no ranked result, no coverage, or no row', () => {
    expect(countsOf(null)).toBeNull();
    for (const over of [{ result: null }, { result: { kind: 'failed' } }, { coverage: null }]) {
      expect(countsOf(view(over))).toBeNull();
    }
  });

  it('are none for a ranked result this version cannot read whole', () => {
    const whole = view().result as unknown as { result: { groups: object } };
    for (const groups of [
      { ...whole.result.groups, used: [{ listingId: 'x' }] },
      { ...whole.result.groups, used: undefined },
    ]) {
      const result = { ...whole, result: { ...whole.result, groups } };
      expect(countsOf(view({ result }))).toBeNull();
      expect(searchHandles(view({ result }), [])).not.toHaveProperty('counts');
    }
  });

  it('are offered beside its result, by its id, and only what may be named', () => {
    const counts = {
      shops_read: '{shops:12}',
      shops_that_qualified: '{qualified:12}',
      // The model is told that this counts what was set apart too, other products among it.
      listings_found_other_products_included: '{found:12}',
    };
    const only = 'is the only way to name what this search looked for';
    const typed = ['an acme aurora'];
    expect(searchHandles(view(), typed)).toEqual({ asked_for: `{asked:12} ${only}`, counts });
    // The chat's own, by a number nobody typed or by a first word nobody typed.
    for (const input of ['Acme 5', 'Bolt Aurora']) {
      expect(searchHandles(view({ input }), typed)).toEqual({
        asked_for: '{asked:12} is its only name; you chose it, not the person',
        counts,
      });
    }
    // By what was typed before that search, not since.
    const since = [...typed, 'the Acme 5'];
    const own = { asked_for: `{asked:12} ${only}`, counts };
    expect(searchHandles(view({ input: 'Acme 5' }), since)).toEqual(own);
    expect(searchHandles(view({ input: 'Acme 5' }), since, 1)).not.toEqual(own);
    expect(searchHandles(view({ input: 'Acme $5' }), typed)).toEqual({
      asked_for:
        'no placeholder for this search: say "my search", or what kind of product it was for, with no number',
      counts,
    });
    expect(searchHandles(view({ result: null }), typed)).toEqual({
      asked_for: `{asked:12} ${only}`,
    });
    expect(searchHandles(null, [])).toEqual({});
  });
});
