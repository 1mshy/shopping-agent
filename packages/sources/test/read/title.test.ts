// A listing's title as text (S§5.2 "Titles"): the listed inline formatting tags removed, everything
// else that looks like markup kept as it is.
import { describe, expect, it } from 'vitest';
import { titleText } from '../../src/read/title.ts';

describe('titleText: the named cases', () => {
  it.each([
    ['Anker <b>737</b> Power Bank', 'Anker 737 Power Bank'],
    ['Anker <B CLASS="x">737</B> Power Bank', 'Anker 737 Power Bank'],
    ['Line one<br/>Line two', 'Line one Line two'],
    // An accepted loss: a well-formed listed tag is a tag wherever it stands.
    ['A<B>C', 'AC'],
  ])('%s becomes %s', (title, text) => {
    expect(titleText(title)).toBe(text);
  });

  it.each([
    'USB-C <-> USB-A cable, 5 < 6',
    'Widget <script>x</script>',
    'Open <b tag',
    'Anker &lt;b&gt;737&lt;/b&gt;',
  ])('%s is unchanged', (title) => {
    expect(titleText(title)).toBe(title);
  });
});

describe('titleText: tags', () => {
  it.each(['b', 'i', 'em', 'strong', 'u', 's', 'small', 'sub', 'sup', 'span', 'mark', 'font'])(
    'removes <%s>: opening, closing, self-closing, in any case',
    (name) => {
      expect(titleText(`x<${name}>y</${name}>z`)).toBe('xyz');
      expect(titleText(`x<${name.toUpperCase()} >y</${name.toUpperCase()} >z`)).toBe('xyz');
      expect(titleText(`x<${name}/>y<${name} />z`)).toBe('xyz');
    },
  );

  it.each(['br', 'wbr'])('<%s> becomes one space, in every form', (name) => {
    for (const tag of [`<${name}>`, `<${name}/>`, `<${name.toUpperCase()} />`, `</${name}>`]) {
      expect(titleText(`x${tag}y`)).toBe('x y');
    }
    expect(titleText(`x<${name} class="wide">y`)).toBe('x y');
  });

  it.each([
    '<span style=\'color:red\' data-a="1">Lamp</span>',
    '<span hidden>Lamp</span>',
    '<span class=big id = "x">Lamp</span>',
    '<font color=red size=2>Lamp</font>',
    '<span title="a>b">Lamp</span>',
    '<span title="a<b">Lamp</span>',
    "<span title='<b>'>Lamp</span>",
    '<span\n\tclass="x"\n>Lamp</span>',
  ])('reads attributes as HTML writes them: %s', (title) => {
    expect(titleText(title)).toBe('Lamp');
  });

  it('removes nested tags and a tag without its partner', () => {
    expect(titleText('<b><i>Deep</i></b> Fryer')).toBe('Deep Fryer');
    expect(titleText('<b>Kettle')).toBe('Kettle');
    expect(titleText('Kettle</b>')).toBe('Kettle');
  });

  it('removes a tag that follows an unclosed one, and keeps the unclosed one', () => {
    expect(titleText('Pen <b <i>blue</i>')).toBe('Pen <b blue');
  });

  it('reads what a removal leaves behind once only', () => {
    expect(titleText('<<b>b>Pen')).toBe('<b>Pen');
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
    'Pen <b class="x"id="y">',
    'Pen <b class=>',
    'Pen <b / >',
    'Pen </b class="x">',
    'Pen < b>bold</ b>',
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
    ['<b>', filled('<b>')],
  ])('a title of 1 MB is read in linear time: %s', (_, title) => {
    const started = performance.now();
    titleText(title);
    // Tens of milliseconds; quadratic time would be minutes.
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
