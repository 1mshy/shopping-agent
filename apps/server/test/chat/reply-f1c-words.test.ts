// P2-8b2a-f1c, two word rules of the reply check: a listed scale word after white space, and the
// words for minus and "times", each on the side of a figure where it changes it. Every case is
// asked of a price and of a headline, which shows one too. And the characters that show nothing.
import { describe, expect, it } from 'vitest';
import { type KnownIds, replyFault } from '../../src/chat/reply.ts';

const ALL: KnownIds = {
  listing: new Set([57]),
  search: new Set([12]),
  watch: new Set(),
  proposal: new Set(),
  asked: new Set([12]),
  counted: new Set([12]),
};
function expectAll(texts: readonly string[], fault: 'price_touched' | null) {
  const both = texts.flatMap((t) => [t, t.replaceAll('{price:57}', '{headline:12}')]);
  expect(Object.fromEntries(both.map((t) => [t, replyFault(t, ALL)]))).toEqual(
    Object.fromEntries(both.map((t) => [t, fault])),
  );
}

describe('a scale word after white space', () => {
  it('is refused when it stands as a word after a figure', () => {
    expectAll(
      [
        ...['{price:57} 万', '{price:57} 만', '{price:57} ล้าน', '{price:57} 千', '{price:57} พัน'],
        ...['{price:57} 万。', '约 {price:57} 万', '{price:57}\u2009万', '{price:57}\u00A0万'],
        ...['{price:57}  \n万', '{price:57} 千万', '{price:57} ລ້ານ', '{price:57} ពាន់'],
        // With a currency word after it, and with characters that show nothing.
        ...['{price:57} 万元', '{price:57} 億円', '{price:57} 만 원', '{price:57} ล้านบาท.'],
        ...['{price:57} \u200B万', '{price:57} 万\u0336', '{price:57} သိန်း'],
      ],
      'price_touched',
    );
  });

  it('is let through as part of a longer word, before a figure, and as a currency alone', () => {
    expectAll(
      [
        ...['{price:57} 十分划算', '{price:57} 千万别错过', '{price:57} 만약 필요하면'],
        ...['{price:57} 조금', '{price:57} พันธุ์', '{price:57} រយៈពេល', '하지만 {price:57}'],
        ...['万 {price:57}', '{price:57} 元', 'ราคา {price:57} บาท', '{price:57} 원'],
        '{price:57}，万一缺货',
      ],
      null,
    );
  });

  it('is refused with a currency word after it, whatever follows, in an opening bracket or not', () => {
    expectAll(
      [
        ...[
          '価格は {price:57} 万円です。',
          '最安値は {price:57} 万円でした。',
          '{price:57} 万円から',
        ],
        ...['{price:57} 億円ほど', '가격은 {price:57} 만원입니다.', '{price:57} 만원이에요'],
        ...['{price:57} 천원부터', '{price:57} 억원대', '价格是 {price:57} 万元起。'],
        ...['{price:57} 千元左右', '{price:57} 百块钱', '{price:57} 万人民币'],
        ...['ราคา {price:57} ล้านบาทครับ', '{price:57} พันบาทค่ะ', '{price:57} แสนบาทเท่านั้น'],
        ...['{price:57} (万円)', '{price:57} 万ドルです'],
        // Other brackets, a space or something unseen between the words, several scale words.
        ...[
          '{price:57} （万円）',
          '{price:57} 「万円」',
          '{price:57} [만 원]',
          '{price:57} 만 원입니다',
        ],
        ...['{price:57} 万\u200B円です', '{price:57} 万\u0336円です', '{price:57} 百万円です'],
      ],
      'price_touched',
    );
    // The stated cost: an honest word that begins with both.
    expectAll(['{price:57} 千元机', '{price:57} 百円ショップで販売'], 'price_touched');
  });

  it('keeps the gaps the spec states: alone with letters after it, and brackets', () => {
    expectAll(
      [
        ...['{price:57} 万です', '{price:57} 万起', '{price:57} 억이에요', '{price:57} 만이에요'],
        ...['{price:57} ล้านครับ', '{price:57} 千左右', '{price:57} (万)', '{price:57}(万円)'],
        // A currency word alone, and one that does not follow the scale word directly.
        ...[
          '{price:57} (円)',
          '{price:57} 円です',
          '{price:57} 万能充电器，美元',
          '万円 {price:57}',
        ],
      ],
      null,
    );
  });
});

describe('words for minus and "times"', () => {
  it('minus is refused against a figure before it only', () => {
    expectAll(
      [
        ...['负{price:57}', '負{price:57}', 'マイナス{price:57}', 'ﾏｲﾅｽ{price:57}'],
        ...['마이너스{price:57}', 'ลบ{price:57}', '是负\u0336{price:57}', '约负\u200B{price:57}'],
      ],
      'price_touched',
    );
    expectAll(
      ['{price:57}负担得起', '{price:57}마이너스', '负担{price:57}', '负 {price:57}'],
      null,
    );
  });

  it('배 is refused against a figure after it when no letter follows; เท่า is a stated gap', () => {
    const times = ['{price:57}배', '{price:57}배 비싸요', '{price:57}배.', '{price:57}\u200B배'];
    expectAll(times, 'price_touched');
    const others = [
      '{price:57}배송',
      '{price:57}배송비 별도',
      '배{price:57}',
      '{price:57} 배 세트',
      '{price:57} 배 비싸요',
    ];
    expectAll([...others, '{price:57}เท่านั้น'], null);
  });
});

describe('a character that shows nothing', () => {
  // The blank Braille cell is a symbol to Unicode; the others it calls ignorable.
  it.each([
    ...['\u2800', '\u3164', '\uFFA0', '\u115F', '\u1160', '\u17B4', '\u17B5', '\u180E', '\u200B'],
  ])('%j hides no number word and no letter against a figure, and alone is a blank reply', (c) => {
    expect(replyFault(`It costs ni${c}nety dollars.`, ALL)).toBe('number_word');
    expect(replyFault(`${c}ninety${c}`, ALL)).toBe('number_word');
    expectAll([`{price:57}${c}K`, `-${c}{price:57}`], 'price_touched');
    expect(replyFault(c, ALL)).toBe(replyFault('', ALL));
  });

  it('a Braille cell with a dot in it shows something', () => {
    expect(replyFault('ni\u2801nety', ALL)).toBeNull();
  });
});
