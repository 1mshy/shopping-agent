// P2-8b2a-f1a, the reply check: what may stand against a figure (M1, M2) and a number word that a
// placeholder splits (L3). The rules first, then the same through a run and the read route.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type KnownIds, replyFault } from '../../src/chat/reply.ts';
import { SENTENCES } from '../../src/chat/sentences.ts';
import { asks, says, Talk, wordsOf } from './run-harness.ts';

const ALL: KnownIds = {
  listing: new Set([57, 58]),
  search: new Set([12]),
  watch: new Set([3]),
  proposal: new Set([8]),
  asked: new Set([12]),
  counted: new Set([12]),
};
const faults = (texts: readonly string[]) =>
  Object.fromEntries(texts.map((text) => [text, replyFault(text, ALL)]));
const all = (texts: readonly string[], fault: string | null) =>
  Object.fromEntries(texts.map((text) => [text, fault]));
/** The same text about a price and about a headline, which shows one too. */
const both = (texts: readonly string[]) =>
  texts.flatMap((text) => [text, text.replaceAll('{price:57}', '{headline:12}')]);

describe('what stands against a figure', () => {
  it('M1: a headline shows a price, and is guarded as one', () => {
    const refused = [
      ...['-{headline:12}', '{headline:12}K', '{headline:12}M', '\u2212{headline:12}'],
      ...['{headline:12}\u0338', '~{headline:12}', '{headline:12}k', 'x{headline:12}'],
    ];
    expect(faults(refused)).toEqual(all(refused, 'price_touched'));
    // As for a price; and a placeholder that shows no figure may be touched.
    const passes = [
      ...['{headline:12}/month', '{price:57}/month', '({headline:12}), {headline:12}.'],
      ...['-{listing:57}K', '-{store:57}K', '-{watch:3}K', '-{proposal:8}K'],
    ];
    expect(faults(passes)).toEqual(all(passes, null));
  });

  it('M2: a letter of a script written without spaces may touch it', () => {
    const passes = both([
      ...['最低价是{price:57}，来自{store:57}。', '{price:57}です', '{price:57}입니다'],
      ...['ราคา{price:57}ครับ', '{store:57}的价格为{price:57}。', '{store:57}で{price:57}です。'],
      ...['価格は{price:57}です。', '{price:57}から', 'ราคา{price:57}ที่{store:57}'],
      ...['가격은 {price:57}입니다.', '{price:57}에 판매합니다.', '价格是 {price:57}。'],
      ...['{store:57}：{price:57}（全新）。', 'ｶｶｸ{price:57}ﾃﾞｽ', 'ラーメン{price:57}より'],
      ...['ລາຄາ{price:57}ຢູ່', 'តម្លៃ{price:57}នៅ', 'ဈေး{price:57}မှာ'],
      // A listed word that does not touch the figure: "New Year price", "by all means".
      ...['元旦价{price:57}，千万别错过', '只要{price:57}就能买到，不是万元'],
    ]);
    expect(faults(passes)).toEqual(all(passes, null));
  });

  it('M2: but not one that scales it or names a currency, on either side', () => {
    const words = [
      ...['万', '億', '千', '元', '円', '만', '원', 'บาท', '亿', '萬', '兆', '百', '十', '倍'],
      ...['块', '塊', '圆', '圓', '억', '천', '백', '조', 'ล้าน', 'พัน', 'ร้อย', 'หมื่น', 'แสน'],
      ...['ドル', 'ﾄﾞﾙ', 'ユーロ', 'ポンド', '美元', '日元', '人民币', '달러', '유로', '엔'],
      ...['ກີບ', 'ພັນ', 'រៀល', 'ពាន់', 'ကျပ်', 'ထောင်', 'ໝື່ນ'],
    ];
    const refused = both(words.flatMap((w) => [`{price:57}${w}`, `${w}{price:57}`]));
    expect(faults(refused)).toEqual(all(refused, 'price_touched'));
    const hidden = both([
      ...[
        '{price:57}\u200B万',
        '{price:57}\u2060元。',
        '万\u0336{price:57}',
        'บ\u200Bาท{price:57}',
      ],
      ...['{price:57}บ\u0336าท', '这个价格是{price:57}元。', '{price:57}บาทครับ', '{price:57}만 원'],
      ...['共万{price:57}', '是美元{price:57}'],
      // A mark or a character that shows nothing in or after a word that has marks of its own.
      ...['ร้อย\u0336{price:57}', '{price:57}ร\uFE00้อย'],
    ]);
    expect(faults(hidden)).toEqual(all(hidden, 'price_touched'));
  });

  it('M2: nor a letter of another script, a sign, or a symbol drawn as letters', () => {
    const refused = both([
      ...['{price:57}K', '{price:57}к', 'α{price:57}', 'א{price:57}', '{price:57}م', '{price:57}क'],
      ...[
        '{price:57}Ｋ',
        '-{price:57}',
        '〜{price:57}',
        '{price:57}㌔',
        '{price:57}㌦',
        '㌫{price:57}',
      ],
      // The long-vowel mark is of no one script, and against a figure it reads as a minus.
      'ー{price:57}',
    ]);
    expect(faults(refused)).toEqual(all(refused, 'price_touched'));
  });
});

describe('a number word split by placeholders (L3)', () => {
  it('is read with them taken out', () => {
    const refused = [
      ...['It costs ni{proposal:8}nety dollars.', 'It costs hund{watch:3}red dollars.'],
      ...['It costs ni{store:57}nety dollars.', 'It costs tw{listing:57}enty.'],
      ...['It costs {proposal:8}{proposal:8}ni{proposal:8}ne{proposal:8}teen.'],
      ...['ni\u034F{proposal:8}n\u0332ety', 'ha{listing:57}{store:57}LF'],
    ];
    expect(faults(refused)).toEqual(all(refused, 'number_word'));
  });

  it('is only one that they split: words apart stay apart', () => {
    const passes = [
      ...[
        'Often{listing:57}, someone {store:57} attends.',
        'ni {proposal:8} nety',
        'to{store:57}n',
      ],
      ...['{listing:57}: at {store:57}, {price:57}.', 'si{listing:57}\nx{store:57}'],
    ];
    expect(faults(passes)).toEqual(all(passes, null));
    // Each part is still read by itself: joining may not hide a word.
    expect(replyFault('ten{listing:57}t', ALL)).toBe('number_word');
    // A fault of a reference is named before one of the joined words.
    expect(replyFault('ni{proposal:9}nety', ALL)).toBe('unknown_id');
  });
});

describe('through a run and the read route', () => {
  let t: Talk;
  let id: number;
  beforeEach(async () => {
    t = new Talk();
    id = await t.open();
  });
  afterEach(() => t.dispose());

  it('leaves out what touches a headline or splits a number word, and stores the rest', async () => {
    const l = await t.found({ sticker: 90_000 });
    const s = t.searchRows()[0]?.id;
    const look = asks([['get_listing', { listing_id: l }]]);
    const said: Record<string, string> = {};
    const rules: unknown[] = [];
    const texts = [
      `It costs {headline:${s}}K.`,
      `-{headline:${s}}`,
      `It costs ni{listing:${l}}nety dollars.`,
      `{price:${l}}万`,
      `最低价是{price:${l}}，来自{store:${l}}。`,
      `ราคา{headline:${s}}ครับ`,
    ];
    for (const text of texts) {
      said[text] = wordsOf(await t.ask(id, 'price?', look, says(text)));
      rules.push(t.runRows().at(-1)?.detail ?? null);
    }
    expect(Object.values(said)).toEqual([
      SENTENCES.price_touched,
      SENTENCES.price_touched,
      SENTENCES.figures,
      SENTENCES.price_touched,
      '最低价是<price>，来自<store>。',
      'ราคา<headline>ครับ',
    ]);
    expect(rules).toEqual([
      { reply_left_out: 'price_touched' },
      { reply_left_out: 'price_touched' },
      { reply_left_out: 'number_word' },
      { reply_left_out: 'price_touched' },
      null,
      null,
    ]);
    // The work: a search and six chat runs of two model steps each, on a scripted model that answers
    // at once. 5.5 s was seen on a starved machine, past vitest's own 5 s.
  }, 60_000);
});
