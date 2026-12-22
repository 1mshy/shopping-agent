// A listing's title as text (P2-R1): listed inline formatting tags removed, everything else
// that looks like markup kept as text, byte for byte.
import { describe, expect, it } from 'vitest';
import { titleText } from '../../src/read/title.ts';

describe('titleText', () => {
  it('A: removes a bold tag around a model number', () => {
    expect(titleText('Anker <b>737</b> Power Bank')).toBe('Anker 737 Power Bank');
  });

  it('B: removes listed tags with attributes, in any ASCII case', () => {
    expect(titleText('<strong class="x">Sony</strong> WH-1000XM5 <em>Black</em>')).toBe(
      'Sony WH-1000XM5 Black',
    );
    expect(titleText("<SPAN style='color:red'>Sale</SPAN> Mouse")).toBe('Sale Mouse');
    expect(titleText('<span title="a>b">Lamp</span>')).toBe('Lamp');
    for (const tag of ['b', 'i', 'em', 'strong', 'u', 's', 'mark', 'small', 'sub', 'sup', 'span', 'font']) {
      expect(titleText(`x<${tag}>y</${tag}>z`)).toBe('xyz');
    }
  });

  it('C: keeps everything else that looks like markup as text, byte for byte', () => {
    for (const kept of [
      'Cable <3 m',
      '5 > 4 and 3 < 4',
      'USB <-> HDMI',
      'Vacuum <script>alert(1)</script>',
      'Shelf <div>oak</div>',
      'Lamp <a href="x">link</a>',
      'Bag <!-- note -->',
      'Pen <b',
      'Pen <b class="',
      '<>',
      // `<` followed by a space is text in HTML, so this is not a tag.
      '< b>bold</ b>',
      'Bolt <b2> M4',
      'Pen <bdi>x</bdi>',
      'Mug <br class="x"> blue',
      'Cup </br> red',
      'Bowl <b/> grey',
    ]) {
      expect(titleText(kept)).toBe(kept);
    }
  });

  it('C: a well-formed listed tag between letters is removed (A<B>C)', () => {
    expect(titleText('A<B>C')).toBe('AC');
  });

  it('D: br and wbr become one space', () => {
    expect(titleText('Anker<br>737')).toBe('Anker 737');
    expect(titleText('Anker<br/>737')).toBe('Anker 737');
    expect(titleText('Anker<BR />737')).toBe('Anker 737');
    expect(titleText('Long<wbr>word')).toBe('Long word');
  });

  it('D: removing a listed tag joins what it alone separated', () => {
    expect(titleText('An<b>ker</b>')).toBe('Anker');
  });

  it('E: escaped markup is not a tag', () => {
    expect(titleText('Anker &lt;b&gt;737&lt;/b&gt;')).toBe('Anker &lt;b&gt;737&lt;/b&gt;');
  });

  it('F: nested and unbalanced tags', () => {
    expect(titleText('<b><i>Deep</i></b> Fryer')).toBe('Deep Fryer');
    expect(titleText('<b>Unclosed bold Kettle')).toBe('Unclosed bold Kettle');
    expect(titleText('Kettle</b>')).toBe('Kettle');
  });

  it('G: a title with no listed tag is returned as it is', () => {
    expect(titleText('Test Pennant – Felt')).toBe('Test Pennant – Felt');
    expect(titleText('  spaced   out  ')).toBe('  spaced   out  ');
    expect(titleText(null)).toBeNull();
  });

  it('runs in linear time on hostile input', () => {
    const inputs = [
      '<'.repeat(100_000),
      '<b'.repeat(50_000),
      '<b '.repeat(50_000),
      '<b class="'.repeat(50_000),
      `<span ${'"'.repeat(100_000)}`,
      `<b ${' '.repeat(100_000)}`,
      '<b>'.repeat(50_000),
    ];
    const started = performance.now();
    for (const input of inputs) titleText(input);
    expect(performance.now() - started).toBeLessThan(2000);
    expect(titleText('<b>'.repeat(50_000))).toBe('');
    expect(titleText('<'.repeat(100_000))).toBe('<'.repeat(100_000));
  });
});
