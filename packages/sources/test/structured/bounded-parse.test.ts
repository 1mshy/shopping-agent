// The bounded parse itself (src/structured/bounded-parse.ts): where each bound falls, that the
// attribute scan over-counts rather than misses, that a page within the bounds gets exactly the
// tree parse5 gives it, and that parse5 is imported nowhere else.
import { readdirSync, readFileSync } from 'node:fs';
import { parse, serialize } from 'parse5';
import { describe, expect, it } from 'vitest';
import { attributePairs, PARSE_LIMITS, parseDocument } from '../../src/structured/bounded-parse.ts';

const doc = (body: string) => `<!DOCTYPE html><html><head></head><body>${body}</body></html>`;
const names = (n: number) => Array.from({ length: n }, (_, i) => `a${i}`).join(' ');
const pairs = (text: string) => attributePairs(text, Number.POSITIVE_INFINITY);

describe('the depth bound', () => {
  // <html> and <body> are open too.
  it('parses elements open to the bound and refuses one more', () => {
    expect(parseDocument(doc('<div>'.repeat(PARSE_LIMITS.depth - 2))).ok).toBe(true);
    expect(parseDocument(doc('<div>'.repeat(PARSE_LIMITS.depth - 1)))).toEqual({
      ok: false,
      refusal: 'too_deep',
      detail: 'the page was not read: its elements nest more than 512 deep',
    });
  });

  it('counts elements the parser opens without a tag in the text', () => {
    // </p> closes 300 <b>, which stay active: the text after 250 <div> reopens all 300 of them.
    // No more than 303 tags of the text are ever open at once.
    const bold = Array.from({ length: 300 }, (_, i) => `<b c${i}>`).join('');
    const reopened = doc(`<p>${bold}</p>${'<div>'.repeat(250)}x`);
    expect(parseDocument(reopened)).toMatchObject({ ok: false, refusal: 'too_deep' });
  });

  it('lets elements closed again stay within it, however many there are', () => {
    expect(parseDocument(doc('<div><span>x</span></div>'.repeat(20_000))).ok).toBe(true);
  });
});

describe('the attribute bound', () => {
  it('counts the comparisons of each tag, end tags and an unfinished tag included', () => {
    expect(pairs('<a b c d>')).toBe(3);
    expect(pairs('<a b c d></a e f>')).toBe(4);
    expect(pairs('<a b="x y z" c=\'1 2\' d=e f>')).toBe(6);
    expect(pairs('<a/b/c/d/>')).toBe(3);
    expect(pairs('<a b c d')).toBe(3);
    expect(pairs('<p>1 < 2 and 3 > 2</p>')).toBe(0);
  });

  it('counts a tag the tree builder would read as script text rather than miss one', () => {
    // A "tag" inside a script holds a quote that runs past </script>: the real tag after it must
    // still be counted, whichever way the text is read.
    const desync = `<script>var s = '<a x="';</script><div ${names(50)}>"</div>`;
    expect(pairs(desync)).toBeGreaterThanOrEqual((50 * 49) / 2);
    expect(pairs(`<!-- <a ${names(10)}> -->`)).toBe(45);
    expect(pairs(`<svg><style><b ${names(10)}></b></style></svg>`)).toBe(45);
  });

  it('stops counting once past the limit', () => {
    const one = `<div ${names(100_000)}>`;
    const started = performance.now();
    expect(attributePairs(one, 1000)).toBeGreaterThan(1000);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('parses a tag with as many attributes as any real page and refuses a far larger one', () => {
    expect(parseDocument(doc(`<div ${names(43)}></div>`)).ok).toBe(true);
    expect(parseDocument(doc(`<div ${names(6000)}></div>`))).toMatchObject({
      ok: false,
      refusal: 'too_many_attributes',
    });
  });
});

describe('the work bound', () => {
  it('charges the parser for merging attributes into the first <body>', () => {
    const merged = Array.from({ length: 8000 }, (_, i) => `<body b${i}>`).join('');
    expect(parseDocument(doc(merged))).toMatchObject({ ok: false, refusal: 'too_much_work' });
  });

  it('charges a scope check by the open elements it walks', () => {
    // 450 open <div> (within the depth bound), then block elements that each look for an open
    // <p> through all of them.
    const walks = doc(`${'<div>'.repeat(450)}${'<p></p>'.repeat(20_000)}`);
    expect(parseDocument(walks)).toMatchObject({ ok: false, refusal: 'too_much_work' });
  });

  it('charges an insertion by the siblings it is placed among', () => {
    // An element misplaced in a table is moved before the table, among its 60,000 siblings.
    const foster = doc(
      `<div>${'<i></i>'.repeat(60_000)}<table>${'<b>x</b>'.repeat(5000)}</table></div>`,
    );
    expect(parseDocument(foster)).toMatchObject({ ok: false, refusal: 'too_much_work' });
  });
});

describe('a page within the bounds', () => {
  const dir = new URL('./fixtures/', import.meta.url);
  const fixtures = readdirSync(dir).filter((f) => f.endsWith('.html'));

  it.each(fixtures)('gets the tree parse5 gives it: %s', (name) => {
    const text = readFileSync(new URL(name, dir), 'utf8');
    const parsed = parseDocument(text);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(serialize(parsed.document)).toBe(serialize(parse(text)));
  });

  it('gets the same tree when it is broken in the ways real pages are', () => {
    const broken = [
      '<p>one<p>two<li>three<table><tr><td>x</div>',
      '<b><i>misnested</b> formatting</i><p><b>again</p></b>',
      '<table>text<b>foster</b><tr><td>cell</table>',
      '<svg><title><a>x</a></title><foreignObject><p>y</p></foreignObject></svg><math><mi>z',
      '<template><div><script type="application/ld+json">{}</script></div></template>',
      '<body a=1><body b=2><select><option>1<option>2</select><frameset>',
    ];
    for (const text of broken) {
      const parsed = parseDocument(text);
      expect(parsed.ok).toBe(true);
      if (parsed.ok) expect(serialize(parsed.document)).toBe(serialize(parse(text)));
    }
  });
});

it('is the only module that imports parse5 (S§3.3)', () => {
  const src = new URL('../../src/', import.meta.url);
  const importers = (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => /from 'parse5'/.test(readFileSync(new URL(f, src), 'utf8')))
    .map((f) => f.split('\\').join('/'));
  expect(importers).toEqual(['structured/bounded-parse.ts']);
});
