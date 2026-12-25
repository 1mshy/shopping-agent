// P2-8d-f29: whose wording a search has, from what the person typed before it. A false "person" or
// "assistant" is said to the person beside the words, so where the rule is not sure it says nothing.
import { describe, expect, it } from 'vitest';
import { Typed } from '../../src/chat/wording.ts';

function of(query: string, ...messages: string[]) {
  const typed = new Typed();
  for (const message of messages) typed.add(message);
  return typed.wordingOf(query);
}

describe('whose wording a search has', () => {
  it('is the person’s where the words stand together in one message', () => {
    for (const [query, ...messages] of [
      ['Acme ZX100', 'Find me the best price for an Acme ZX100, please.'],
      ['Acme ZX100', 'hello', 'and an ACME zx100?', 'thanks'],
      // Typed, whatever was meant by it.
      ['Acme ZX100', 'anything but the Acme ZX100'],
      // Case, accents, dashes, and how letters and digits are spaced.
      ['Sony WH-1000XM5', 'sony wh 1000 xm5'],
      ['Sony WH 1000XM5', 'the Sony WH1000XM5'],
      ['café press', 'a cafe press'],
      ['Levi’s 501', 'levis 501'],
      ['Acme 1\u200b000', 'Acme 1000'],
      ['Black & Decker drill', 'a black and decker drill'],
      ['Galaxy S24 Plus', 'the Galaxy S24+'],
      ['Acme 7.5 inch', 'acme 7,5 inch'],
      ['012345678905', 'find 012345678905.'],
      // In quotes, before a sentence's marks, and with the same signs as the query's.
      ['Acme ZX100', 'the "Acme ZX100", please', 'or the ‘Acme ZX100’!'],
      ['Acme ZX100', 'Acme ZX100🎧'],
      ['C# book', 'a C# book'],
      ['10² candles', 'the 10² candles'],
      ['27" monitor', 'a 27" monitor'],
      ['Black, Decker drill', 'a Black, Decker drill'],
    ] as const) {
      expect(of(query, ...messages), query).toBe('person');
    }
  });

  it('is the assistant’s where a word of it was not typed', () => {
    for (const [query, ...messages] of [
      ['Hario V60 dripper', 'a gift for someone who loves coffee'],
      // Named loosely: the wording is the assistant's, whoever thought of the product.
      ['Sony WH-1000XM5', 'find me the XM5 headphones'],
      ['Sony WH-1000XM4', 'the Sony WH-1000XM5'],
      ['Galaxy S24+', 'the Galaxy S24'],
      ['Acme 7.5', 'the Acme 75'],
      // Not nearly typed: a short word, a longer rest, a digit, a word begun in one message only.
      ['Acme cup', 'an Acme cap'],
      ['Sony headphones', 'a Sony head'],
      ['Acme Watch5', 'the Acme Watch6'],
      ['Sony headphones', 'a Sony head', 'phones'],
      ['Sony headphones', '我想买索尼耳机'],
      ['Acme ZX100'],
    ] as const) {
      expect(of(query, ...messages), query).toBe('assistant');
    }
  });

  it('is nobody’s where neither is certain', () => {
    for (const [query, ...messages] of [
      // All typed, but apart, in another order, or over two messages.
      ['Acme ZX100', 'the ZX100 from Acme'],
      ['Acme ZX200', 'not the Acme ZX100, the ZX200'],
      ['Acme ZX100 kettle', 'the Acme ZX100', 'the kettle'],
      ['Acme ZX100', 'look at Acme', 'ZX100 please'],
      // Something stands between the words that parts them.
      ['Canon R5', 'Canon R, 5 lenses for it'],
      ['Canon R5', 'a Canon R - 5 lenses'],
      ['Galaxy S24', 'the Galaxy S\n24 cables'],
      ['Canon R5', 'the "Canon R" 5 lenses'],
      // A sign that says something is lost, between the words or against one end of them.
      ['C book', 'a C# book'],
      ['C# book', 'a C book'],
      ['a book on C', 'a book on C#'],
      ['102 candles', '10² candles'],
      ['5 degrees sleeping bag', 'a -5 degrees sleeping bag'],
      ['5 shoes', '4-5 shoes'],
      ['size 4', 'size 4-5'],
      ['size 4 5', 'size 4-5'],
      ['Galaxy 5 7', 'a Galaxy 5\n7 cables'],
      ['50 kettle', 'a $50 kettle'],
      ['a 27', 'a 27" monitor'],
      ['a 27', 'a 27” monitor'],
      ['a 6', "a 6' ladder"],
      ['510 mirror', "a 5'10 mirror"],
      ["a 5'", "a 5'10 mirror"],
      ['shop', 'shop.example'],
      ['example', 'shop.example'],
      ['5 inch pan', 'a .5 inch pan'],
      // Nearly typed: an ending, a letter wrong, one missing, one too many, two the wrong way round.
      ['Sony headphones', 'a Sony headphone'],
      ['Sony watch', 'Sony watches'],
      ['Sony watches', 'a Sony watch'],
      ['Sony headphones', 'Soni headphones'],
      ['Sony headphones', 'Sony hedphones'],
      ['Sony headphones', 'Sony heaadphones'],
      ['Logitech mouse', 'a Logitehc mouse'],
      ['Logitech mouse', 'a Kogitech mouse'],
      ['Acme mugs', 'Acme mgus'],
      // Inside another word or number, which is another thing.
      ['Pixel 8', 'the Pixel 80'],
      ['Acme 7', 'the Acme 7.5'],
      ['Acme 12', 'Acme 1 2'],
      ['Galaxy S24', 'the Galaxy S24+'],
      ['索尼 耳机', '我想买索尼耳机'],
      // No word at all.
      ['', 'hi'],
      ['…', '…'],
    ] as const) {
      expect(of(query, ...messages), query).toBeNull();
    }
  });

  it('has marks of other scripts for letters, which they are there', () => {
    expect(of('किताब', 'एक कुताब')).toBe('assistant');
    expect(of('किताब', 'एक किताब चाहिए')).toBe('person');
  });

  it('is asked anew as messages come, and changes nothing said before', () => {
    const typed = new Typed();
    typed.add('a gift for someone who loves coffee');
    expect(typed.wordingOf('Hario dripper')).toBe('assistant');
    typed.add('is a drippers-and-Harios shop near?');
    expect(typed.wordingOf('Hario dripper')).toBeNull();
    typed.add('the Hario dripper');
    expect(typed.wordingOf('Hario dripper')).toBe('person');
    expect(typed.wordingOf('索尼')).toBe('assistant');
    typed.add('我想买索尼耳机');
    expect(typed.wordingOf('索尼')).toBeNull();
  });
});
