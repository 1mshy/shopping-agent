// P2-8d-f29: whose wording a search has, from what the person typed before it. A false "person" or
// "assistant" is said to the person beside the words, so where the rule is not sure it says nothing.
import { describe, expect, it } from 'vitest';
import { wordingOf, wordsIn } from '../../src/chat/wording.ts';

const of = (query: string, ...messages: string[]) => wordingOf(query, messages.map(wordsIn));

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
      // Nearly typed: an ending, a letter wrong, one missing, one too many, two the wrong way round.
      ['Sony headphones', 'a Sony headphone'],
      ['Sony watch', 'Sony watches'],
      ['Sony watches', 'a Sony watch'],
      ['Sony headphones', 'Soni headphones'],
      ['Sony headphones', 'Sony hedphones'],
      ['Sony headphones', 'Sony heaadphones'],
      ['Logitech mouse', 'a Logitehc mouse'],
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
});
