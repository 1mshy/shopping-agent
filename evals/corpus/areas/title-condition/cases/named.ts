// The cases the ruling names (P2-C1, 2026-12-22). The first is the title that took the headline of
// a search for new on 2026-12-16 and again on 2026-12-22.
import type { TitleConditionCase } from '../contract.ts';

const XM5 = 'Sony WH-1000XM5';

export const namedCases: readonly TitleConditionCase[] = [
  {
    id: 'seen-live-refurbished-after-a-dash',
    title: 'Sony WH-1000XM5 Wireless Noise Cancelling Headphones - Refurbished (90 Day Warranty)',
    asked: 'Sony WH-1000XM5 headphones black',
    expected: 'refurbished',
  },
  {
    id: 'renewed-in-brackets',
    title: 'Apple iPhone 14 128GB (Renewed)',
    asked: 'Apple iPhone 14 128GB',
    expected: 'refurbished',
  },
  {
    id: 'open-box-with-a-space',
    title: 'Open Box - Dyson V8 Absolute',
    asked: 'Dyson V8 Absolute',
    expected: 'open_box',
  },
  {
    id: 'open-box-with-a-hyphen',
    title: 'Dyson V8 Absolute [Open-Box]',
    asked: 'Dyson V8 Absolute',
    expected: 'open_box',
  },
  {
    id: 'openbox-joined-to-another-word',
    title: 'Openbox-style Shelf',
    asked: 'shelf',
    expected: 'open_box',
    shopper: { answer: null, why: 'a style of shelf; a hyphen after the word does not unmake it' },
  },
  {
    id: 'certified-pre-owned',
    title: 'Certified Pre-Owned Garmin Fenix 7',
    asked: 'Garmin Fenix 7',
    expected: 'used',
  },
  { id: 'used-first', title: 'Used Garmin Fenix 7', asked: 'Garmin Fenix 7', expected: 'used' },
  { id: 'brand-new', title: 'Brand New Sony WH-1000XM5', asked: XM5, expected: null },
  {
    id: 'new-balance',
    title: 'New Balance 990v6',
    asked: 'New Balance 990v6',
    expected: null,
  },
  { id: 'never-used', title: 'Never used Sony WH-1000XM5', asked: XM5, expected: null },
  { id: 'unused', title: 'Unused Sony WH-1000XM5', asked: XM5, expected: null },
  { id: 'not-refurbished', title: 'Sony WH-1000XM5 (not refurbished)', asked: XM5, expected: null },
  { id: 'reused', title: 'Reused Cotton Tote Bag', asked: 'cotton tote bag', expected: null },
  {
    id: 'refurbishment-kit',
    title: 'Refurbishment Kit for Dyson',
    asked: 'Dyson V8',
    expected: null,
  },
  {
    id: 'word-that-was-asked',
    title: 'Refurbished iPhone 13 128GB',
    asked: 'refurbished iphone 13',
    expected: null,
  },
  {
    id: 'same-title-word-not-asked',
    title: 'Refurbished iPhone 13 128GB',
    asked: 'iPhone 13 128GB',
    expected: 'refurbished',
  },
  {
    id: 'german-generalueberholt',
    title: 'Sony WH-1000XM5 generalüberholt',
    asked: XM5,
    expected: 'refurbished',
  },
  { id: 'german-b-ware', title: 'Sony WH-1000XM5 B-Ware', asked: XM5, expected: 'open_box' },
  { id: 'german-gebraucht', title: 'Sony WH-1000XM5 gebraucht', asked: XM5, expected: 'used' },
  {
    id: 'used-before-refurbished',
    title: 'Used / Refurbished ThinkPad T14',
    asked: 'ThinkPad T14',
    expected: 'used',
  },
  {
    id: 'for-parts-or-not-working',
    title: 'ThinkPad T14 for parts or not working',
    asked: 'ThinkPad T14',
    expected: 'for_parts',
  },
  {
    id: 'word-after-a-relation-phrase',
    title: 'Headset for PS5 (Renewed)',
    asked: 'PS5 headset',
    expected: 'refurbished',
  },
  {
    id: 'over-reading-battery-for-refurbished',
    title: 'Battery for refurbished MacBook Pro',
    asked: 'MacBook Pro battery',
    expected: 'refurbished',
    shopper: { answer: null, why: 'the word describes the MacBook, not the battery' },
  },
  {
    id: 'over-reading-works-with-refurbished',
    title: 'USB-C Hub (works with refurbished and new MacBooks)',
    asked: 'USB-C hub',
    expected: 'refurbished',
    shopper: { answer: null, why: 'the word describes the MacBooks, not the hub' },
  },
  {
    id: 'over-reading-storage-bin-for-parts',
    title: 'Storage Bin for Parts',
    asked: 'storage bin',
    expected: 'for_parts',
    shopper: { answer: null, why: 'the bin holds parts; it is not sold for parts' },
  },
];
