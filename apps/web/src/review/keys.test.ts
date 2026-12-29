import { expect, it } from 'vitest';
import { actionOf, type KeyPress, RELATIONS } from './keys.ts';

const on = (tagName: string, over: object = {}) => ({ tagName, isContentEditable: false, ...over });
const press = (key: string, over: Partial<KeyPress> = {}): KeyPress => ({
  key,
  repeat: false,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  isComposing: false,
  defaultPrevented: false,
  target: on('BODY'),
  ...over,
});

it('answers a relation with 1 to 7 and nothing else', () => {
  expect(['1', '2', '3', '4', '5', '6', '7'].map((k) => actionOf(press(k), 'relation'))).toEqual(
    ['exact', 'variant', 'bundle', 'accessory_or_part', 'other_model', 'other_line', 'unknown'].map(
      (value) => ({ do: 'answer', value }),
    ),
  );
  for (const k of ['0', '8', 'y', 'n', 'u', '!', 'Enter', ' ']) {
    expect(actionOf(press(k), 'relation'), k).toBeNull();
  }
});

it('answers a price and a headline with y, n and u, a capital of the caps lock too', () => {
  for (const question of ['price', 'headline'] as const) {
    expect(['y', 'N', 'u'].map((k) => actionOf(press(k), question))).toEqual(
      ['yes', 'no', 'unclear'].map((value) => ({ do: 'answer', value })),
    );
    expect(actionOf(press('1'), question)).toBeNull();
  }
  for (const k of ['1', 'y', 'n', 'u']) {
    expect(actionOf(press(k), 'best'), k).toBeNull();
    expect(actionOf(press(k), null), k).toBeNull();
  }
});

it('leaves a price and a headline blank with b, and nothing else', () => {
  const blank = { do: 'blank' };
  expect([actionOf(press('b'), 'price'), actionOf(press('B'), 'headline')]).toEqual([blank, blank]);
  for (const question of ['relation', 'best', null] as const) {
    expect(actionOf(press('b'), question), String(question)).toBeNull();
  }
  expect(actionOf(press('b', { target: on('TEXTAREA') }), 'price')).toBeNull();
});

it('opens the page, undoes, changes and moves at every question', () => {
  for (const question of ['relation', 'price', 'best', 'headline', null] as const) {
    expect(
      ['o', 'z', 'c', 'ArrowLeft', 'ArrowRight'].map((k) => actionOf(press(k), question)?.do),
    ).toEqual(['open', 'undo', 'change', 'back', 'on']);
  }
});

/** What the digit row gives without Shift and with it. */
const ROWS = {
  us: { plain: '1234567', shifted: '!@#$%^&' },
  french: { plain: '&é"\'(-è', shifted: '1234567' },
} as const;

it.each(Object.entries(ROWS))('hears a digit however it is typed: the %s keyboard', (_, row) => {
  for (const [keys, shiftKey] of [
    [row.plain, false],
    [row.shifted, true],
  ] as const) {
    const isDigits = keys === '1234567';
    [...keys].forEach((k, i) => {
      const action = actionOf(press(k, { shiftKey }), 'relation');
      expect(action, k).toEqual(isDigits ? { do: 'answer', value: RELATIONS[i] } : null);
    });
  }
});

it('hears a letter with Shift too, and leaves the arrows and Tab to the browser then', () => {
  const shifted = (k: string) => actionOf(press(k, { shiftKey: true }), 'price')?.do ?? null;
  expect(['Y', 'N', 'U', 'B', 'O', 'Z', 'C'].map(shifted)).toEqual([
    'answer',
    'answer',
    'answer',
    'blank',
    'open',
    'undo',
    'change',
  ]);
  expect(['ArrowLeft', 'ArrowRight', 'Tab', 'Enter', 'Shift'].map(shifted)).toEqual(
    Array(5).fill(null),
  );
});

it('does nothing while something is typed, with Ctrl, Alt or Meta, or for a key held down', () => {
  const field = { target: on('INPUT', { type: 'text' }) };
  for (const over of [
    field,
    { target: on('INPUT', { type: 'file' }) },
    { target: on('TEXTAREA') },
    { target: on('SELECT') },
    { target: on('DIV', { isContentEditable: true }) },
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    // As AltGr is told by Windows.
    { ctrlKey: true, altKey: true },
    { ctrlKey: true, shiftKey: true },
    { repeat: true },
    { isComposing: true },
    { defaultPrevented: true },
  ]) {
    for (const k of ['1', 'z', 'ArrowLeft', 'ArrowRight']) {
      expect(actionOf(press(k, over), 'relation'), JSON.stringify([k, over])).toBeNull();
    }
  }
  // A button or a box to tick takes no letters, so the keys go on working beside it.
  for (const target of [on('BUTTON'), on('INPUT', { type: 'checkbox' }), on('A'), null]) {
    expect(actionOf(press('1', { target }), 'relation')?.do).toBe('answer');
  }
});
