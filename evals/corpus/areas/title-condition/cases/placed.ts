// The words the review of PR 123 found missing (P2-J3a's fix round), since the judge no longer guards
// them. Only `newopenbox` was read on a real listing. For each other word a new product's title was
// looked for that holds it (`placed-new-`, all written for this list), and the word counts only where
// none was found: directly after a storage size, in a title that sells no storage itself. The price
// is the offers that say it elsewhere (`placed-miss-`), which can headline a search for new.
import type { TitleConditionCase } from '../contract.ts';

const hits: readonly TitleConditionCase[] = [
  {
    id: 'placed-newopenbox',
    title: 'Newopenbox Philips Sonicare 6300 ProtectiveClean, White HX6463/50',
    expected: 'open_box',
  },
  // CPO is no word of the list; written out it holds one.
  {
    id: 'placed-certified-pre-owned',
    title: 'Rolex Datejust 36 Certified Pre-Owned',
    expected: 'used',
  },
  { id: 'placed-size-grade-a', title: 'Galaxy S21 128GB Grade A', expected: 'used' },
  { id: 'placed-size-grade-b-dash', title: 'iPhone 12 64GB - Grade B, Black', expected: 'used' },
  { id: 'placed-size-grade-c-bracket', title: 'iPhone 12 64 GB (Grade C)', expected: 'used' },
  { id: 'placed-size-excellent', title: 'Galaxy S21 128GB (Excellent)', expected: 'used' },
  { id: 'placed-size-as-is', title: 'iPhone 11 64GB (As-Is)', expected: 'for_parts' },
  { id: 'placed-size-occasion', title: 'iPhone 12 128 Go Occasion', expected: 'used' },
  { id: 'placed-size-usata', title: 'Console PS4 500GB Usata', expected: 'used' },
  { id: 'placed-size-neuwertig', title: 'iPhone 12 64GB neuwertig', expected: 'used' },
  { id: 'placed-size-rfb', title: 'HP EliteBook 840 G5 256GB RFB', expected: 'refurbished' },
  { id: 'placed-size-aufbereitet', title: 'iPhone 12 64GB, aufbereitet', expected: 'refurbished' },
  {
    id: 'placed-size-ricondizionato',
    title: 'iPhone 12 64GB Ricondizionato',
    expected: 'refurbished',
  },
  {
    id: 'placed-size-reacondicionado',
    title: 'iPhone 12 128GB Reacondicionado',
    expected: 'refurbished',
  },
  { id: 'placed-size-customer-return', title: 'iPad 9 64GB Customer Return', expected: 'open_box' },
  { id: 'placed-size-kundenretoure', title: 'iPad 9 64GB Kundenretoure', expected: 'open_box' },
  {
    id: 'placed-class-over-grade',
    title: 'Refurbished iPhone 12 64GB (Good)',
    expected: 'refurbished',
  },
];

const newProducts: readonly TitleConditionCase[] = [
  { id: 'placed-new-syrup-dash', title: 'Pure Maple Syrup - Grade A', expected: null },
  { id: 'placed-new-syrup-comma', title: 'Pure Maple Syrup, Grade A, 32 fl oz', expected: null },
  { id: 'placed-new-vanilla-bracket', title: 'Vanilla Beans (Grade A) 10 Count', expected: null },
  { id: 'placed-new-rod-grade-b', title: 'Threaded Rod M12 (Grade B)', expected: null },
  { id: 'placed-new-cpo-garment', title: 'Heavyweight Wool CPO', expected: null },
  { id: 'placed-new-usb-grade-a', title: 'USB Flash Drive 64GB Grade A', expected: null },
  { id: 'placed-new-card-grade-a', title: 'Micro SD Card 128GB (Grade A)', expected: null },
  { id: 'placed-new-memory-grade-a', title: 'DDR4 Laptop Memory 16GB Grade A', expected: null },
  { id: 'placed-new-reward-sticker', title: 'Teacher Reward Stickers (Excellent)', expected: null },
  { id: 'placed-new-stamp-good', title: 'Self-Inking Teacher Stamp (Very Good)', expected: null },
  { id: 'placed-new-stamp-return', title: 'Warehouse Stamp - CUSTOMER RETURN', expected: null },
  { id: 'placed-new-stempel', title: 'Stempel Kundenretoure selbstfärbend', expected: null },
  { id: 'placed-new-book-as-is', title: 'As Is (Paperback)', expected: null },
  { id: 'placed-new-album-as-is', title: 'Live Album - As Is', expected: null },
  { id: 'placed-new-robe-occasion', title: 'Robe longue - Occasion', expected: null },
  { id: 'placed-new-card-occasion', title: 'Greeting Card | Occasion | Blank', expected: null },
  { id: 'placed-new-jeans-usato', title: 'Jeans Slim, Lavaggio: Usato', expected: null },
  { id: 'placed-new-care-neuwertig', title: 'Pflege für neuwertiges Aussehen', expected: null },
  { id: 'placed-new-polish-neuwertig', title: 'Macht Leder wieder neuwertig', expected: null },
  { id: 'placed-new-water', title: 'Trinkwasser (aufbereitet) 5 Liter', expected: null },
  { id: 'placed-new-fan-rfb', title: 'Industrial Exhaust Fan 24 in RFB', expected: null },
  {
    id: 'placed-new-label-ricondizionato',
    title: 'Etichette Prodotto Ricondizionato 500 pezzi',
    expected: null,
  },
  {
    id: 'placed-new-label-reacondicionado',
    title: 'Etiquetas Producto Reacondicionado 500 uds',
    expected: null,
  },
];

const missed = (
  id: string,
  title: string,
  answer: NonNullable<TitleConditionCase['expected']>,
  why: string,
): TitleConditionCase => ({ id, title, expected: null, shopper: { answer, why } });
const misses: readonly TitleConditionCase[] = [
  missed(
    'placed-miss-grade-bare',
    'ThinkPad T480 - Grade A',
    'refurbished',
    'as on a new syrup: no size',
  ),
  missed(
    'placed-miss-grade-ram',
    'Galaxy S21 8GB RAM 128GB Grade A',
    'refurbished',
    'a word of memory',
  ),
  missed(
    'placed-miss-colour',
    'Galaxy S21 128GB Gray (Excellent)',
    'used',
    'a colour after the size',
  ),
  missed('placed-miss-cpo-size', 'iPhone 13 128GB CPO', 'used', 'CPO is left out as a title word'),
  missed('placed-miss-fair', 'Galaxy S21 128GB (Fair)', 'used', 'left out: also a shade'),
  missed(
    'placed-miss-restored',
    'Restored Apple iPhone 13 128GB',
    'refurbished',
    'left out: also films',
  ),
  missed(
    'placed-miss-display-unit',
    'Bose Soundbar 700 Display Unit',
    'open_box',
    'left out: also furniture',
  ),
];

export const placedCases: readonly TitleConditionCase[] = [...hits, ...newProducts, ...misses];
