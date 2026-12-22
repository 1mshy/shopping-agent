// A listing's title as text (S§5.2 "Titles"): the listed inline formatting tags removed, everything
// else that looks like markup kept as it is.
import { decideMatch } from '@agentic-dasher/core';
import { describe, expect, it } from 'vitest';
import { titleText } from '../../src/read/title.ts';

describe('titleText: the named cases', () => {
  it.each([
    ['Anker <b>737</b> Power Bank', 'Anker 737 Power Bank'],
    ['Anker <B CLASS="x">737</b> Power Bank', 'Anker 737 Power Bank'],
    // The second opening tag has no closing tag after it.
    ['<b>Anker</b> <B> 737', 'Anker <B> 737'],
    // Two elements that do not nest properly are still two pairs.
    ['<b>bold <i>both</b> italic</i>', 'bold both italic'],
    // A closing tag takes the nearest opening tag before it, so the outer one is left unpaired.
    ['<b><b>x</b>', '<b> x'],
    ['Line one<br/>Line two', 'Line one Line two'],
    ['Sony WH-<wbr>1000XM5', 'Sony WH-1000XM5'],
    // Words a tag held apart stay apart, by one space however many tags stood there.
    ['Apple iPhone 15<b>Pro</b>', 'Apple iPhone 15 Pro'],
    ['AirPods Pro<small>2</small>', 'AirPods Pro 2'],
    ['3<b>S</b>', '3 S'],
    ['x<b/>y', 'x y'],
    ['x<b><i>y</i></b>z', 'x y z'],
    // `wbr` is no gap, and does not close one that another tag leaves.
    ['a<wbr><b>b</b>', 'a b'],
    ['a<b></b><wbr>b', 'a b'],
    // White space already there is left as it is, and none is added to it.
    ['Line one <br> Line two', 'Line one  Line two'],
    ['Anker <b> 737</b>\u00a0Power', 'Anker  737\u00a0Power'],
    ['<br>Anker 737<br>', 'Anker 737'],
  ])('%s becomes %s', (title, text) => {
    expect(titleText(title)).toBe(text);
  });

  it.each([
    // A listed name in angle brackets with no partner: the store's text, not formatting.
    'A<B>C',
    'Vitamin <B> Komplex',
    'Trägertop <S> schwarz',
    'Type <I>',
    'Câble <U> 2 m',
    'Regal <b 80 cm> weiß',
    'Understanding <span> and <div>',
    '<font> The Typography Book',
    'Anker </b> 737 <b>',
    // A tag's partner has its own name.
    '<b>x</i>',
    // Elements whose content means something else without the tag.
    'AirPods Pro<sup>2</sup>',
    'H<sub>2</sub>O',
    '<s>735</s> 737',
    '<del>735</del> 737',
    // Not in the list.
    '<big>737</big>',
    'USB-C <-> USB-A cable, 5 < 6',
    'Widget <script>x</script>',
    'Open <b tag',
    'Anker &lt;b&gt;737&lt;/b&gt;',
  ])('%s is unchanged', (title) => {
    expect(titleText(title)).toBe(title);
  });
});

describe('titleText: tags', () => {
  it.each(['b', 'i', 'em', 'strong', 'u', 'small', 'span', 'mark', 'font'])(
    'removes a pair of <%s>, and a self-closing one, in any case',
    (name) => {
      const upper = name.toUpperCase();
      expect(titleText(`x<${name}>y</${name}>z`)).toBe('x y z');
      expect(titleText(`x<${upper} >y</${name} >z`)).toBe('x y z');
      expect(titleText(`x<${name}/>y<${upper} />z`)).toBe('x y z');
      expect(titleText(`x<${name}>y`)).toBe(`x<${name}>y`);
      expect(titleText(`x</${name}>y`)).toBe(`x</${name}>y`);
    },
  );

  it.each([
    ['br', 'x y'],
    ['wbr', 'xy'],
  ])('<%s> needs no partner: it leaves %j, in every form', (name, text) => {
    for (const tag of [`<${name}>`, `<${name}/>`, `<${name.toUpperCase()} />`, `</${name}>`]) {
      expect(titleText(`x${tag}y`)).toBe(text);
    }
    expect(titleText(`x<${name} class="wide">y`)).toBe(text);
  });

  it.each([
    '<span style=\'color:red\' data-a="1">Lamp</span>',
    '<span hidden>Lamp</span>',
    '<span class=big id = "x">Lamp</span>',
    '<font color=red size=2>Lamp</font>',
    // The slash belongs to the unquoted value: an opening tag, not a self-closing one.
    '<font face=a/>Lamp</font>',
    '<span title="a>b">Lamp</span>',
    '<span title="a<b">Lamp</span>',
    "<span title='</span>'>Lamp</span>",
    '<span\n\tclass="x"\r\n>Lamp</span>',
    '<span\fclass="x">Lamp</span>',
  ])('reads attributes as HTML writes them: %j', (title) => {
    expect(titleText(title)).toBe('Lamp');
  });

  it('removes nested pairs, of one name and of several', () => {
    expect(titleText('<b><i>Deep</i></b> Fryer')).toBe('Deep Fryer');
    expect(titleText('<b><b>Deep</b> Fryer</b>')).toBe('Deep Fryer');
  });

  it('a self-closing tag is no partner', () => {
    expect(titleText('x<b/>y</b>')).toBe('x y</b>');
  });

  it('removes a pair that follows an unclosed tag, and keeps the unclosed one', () => {
    expect(titleText('Pen <b <i>blue</i>')).toBe('Pen <b blue');
  });

  it('reads the title once: what a removal joins is not read again', () => {
    expect(titleText('<<wbr>b>Pen</b>')).toBe('<b>Pen</b>');
  });
});

describe('titleText: everything else is text', () => {
  it.each([
    '5 < 6 > 4',
    'Cable <3 m',
    'Shelf <div>oak</div>',
    'Lamp <a href="x">link</a>',
    'Bag <!-- note -->',
    'Bolt <b2> M4',
    'Pen <bdi>x</bdi>',
    'Pen <b',
    'Pen <b class="x',
    // Malformed, so no tag; its partner is then unpaired.
    '<b class="x"id="y">Pen</b>',
    '<b class=>Pen</b>',
    '<b class=a`b>Pen</b>',
    '<b / >Pen</b>',
    '<b>Pen</b class="x">',
    '< b>Pen</ b>',
    // A no-break space is no white space in a tag.
    '<b\u00a0class=x>Pen</b>',
    '<b \u00a0>Pen</b\u00a0>',
    '<>',
    '</>',
    '<',
    '',
    '  Test   Pennant – Felt  ',
  ])('%j is unchanged', (title) => {
    expect(titleText(title)).toBe(title);
  });

  it('no title is no title', () => {
    expect(titleText(null)).toBeNull();
  });
});

describe('titleText: what the matcher reads', () => {
  // The matcher (packages/core `prepare`) takes every `<…>` for a space, so a cleaned title must say
  // what the raw one did once its tags are spaces. Left out of the titles: `wbr`, which joins; a
  // stray `<` before a tag and a `>` inside an attribute, where `<…>` is not the tag HTML reads.
  const asSpaces = (title: string) =>
    title
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const WORDS = [
    'Acme',
    'X1',
    'Carbon',
    'Pro',
    '15',
    '2',
    '3',
    'S',
    '10,',
    '000',
    '(',
    ')',
    '-',
    ' ',
  ];
  const TAGS = ['<b>', '</b>', '<B>', '<i>', '</i>', '<span class="x">', '</span>', '<b/>', '<br>'];
  const OTHERS = ['<sup>', '</sup>', '<div>', '<a href="x">', '</a>'];
  const PIECES = [...WORDS, ' ', ' ', ...TAGS, ...OTHERS];

  it('a cleaned title is the raw one with its tags as spaces, over 50,000 titles', () => {
    let seed = 7;
    const next = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * below);
    };
    const different: string[] = [];
    let cleaned = 0;
    for (let n = 0; n < 50_000; n++) {
      const title = Array.from({ length: 2 + next(10) }, () => PIECES[next(PIECES.length)]).join(
        '',
      );
      const text = titleText(title);
      if (text !== title) cleaned += 1;
      if (asSpaces(text) !== asSpaces(title)) different.push(title);
    }
    expect(different).toEqual([]);
    expect(cleaned).toBeGreaterThan(10_000);
  });

  const relation = (name: string, title: string) =>
    decideMatch({
      asked: {
        name,
        brand: null,
        model: null,
        mpn: null,
        gtin: null,
        mustHave: [],
        packQuantity: null,
      },
      listing: {
        title,
        brand: null,
        mpn: null,
        gtin: null,
        variant: {},
        url: 'https://shop.example.com/products/x',
      },
    }).relation;

  it.each([
    ['Apple iPhone 15 Pro', 'Apple iPhone 15<b>Pro</b>'],
    ['AirPods Pro 2', 'AirPods Pro<small>2</small>'],
  ])('%s is still found in %s', (name, title) => {
    expect(relation(name, title)).toBe('exact');
    expect(relation(name, titleText(title))).toBe('exact');
  });

  // The matcher makes two spaces of a tag beside a space, and its aliases ("X1 Carbon" is "X1C",
  // "with AMS Lite" is the Combo) allow one: the raw title is misread, the cleaned one is not.
  it.each([
    ['Bambu Lab X1 Carbon', 'Bambu Lab X1 <b>Carbon</b>'],
    ['Bambu Lab P1S Combo', 'Bambu Lab P1S with AMS <b>Lite</b>'],
  ])('%s is found in %s once cleaned', (name, title) => {
    expect(relation(name, titleText(title))).toBe('exact');
  });
});

describe('titleText: time', () => {
  const MB = 1_000_000;
  const filled = (unit: string) => unit.repeat(Math.ceil(MB / unit.length));

  it.each([
    ['<', filled('<')],
    ['<b', filled('<b')],
    ['an unclosed quote', filled('<b a="')],
    ['quotes of both kinds', filled(`<b a="<b a='`)],
    ['values that hold tags', filled(`<b a="<b a=" b="`)],
    ['three attempts at once', filled(`<b a="<b a='<b a=" b="' c='`)],
    ['one long tag, unclosed', `<b ${filled('a ')}`],
    ['one long run of spaces', `<b${filled(' ')}`],
    ['one long name', `<${filled('b')}`],
    ['opening tags only', filled('<b>')],
    ['closing tags only', filled('</b>')],
    ['pairs', filled('<b></b>')],
    ['a gap after every letter', filled('x<b/>')],
    ['one deep nest', filled('<b>') + filled('</b>')],
  ])('a title of 1 MB is read in linear time: %s', (_, title) => {
    const started = performance.now();
    titleText(title);
    // Tens of milliseconds; quadratic time would be minutes.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
