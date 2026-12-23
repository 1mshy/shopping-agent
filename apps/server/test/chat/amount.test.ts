// The barcode guard: a barcode counts only when the person wrote it.
import { describe, expect, it } from 'vitest';
import { barcodeStated } from '../../src/chat/amount.ts';

describe('barcodeStated', () => {
  it('wants the same digits, spaces and dashes aside', () => {
    expect(barcodeStated('4006381333931', ['code 4 006381-333931 please'])).toBe(true);
    expect(barcodeStated('4006381333931', ['code 400638133393'])).toBe(false);
    expect(barcodeStated('4006381333931', ['a Stabilo pen'])).toBe(false);
  });
});
