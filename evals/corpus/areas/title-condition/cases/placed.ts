// The words the review of PR 123 found missing (P2-J3a's fix round), since the judge no longer guards
// them. On the gold set's dev titles only `newopenbox` fires, so the look-alikes here, written for
// this list, are what each word's place was chosen by. What a word still over-reads is listed last.
import type { TitleConditionCase } from '../contract.ts';

const hits: readonly TitleConditionCase[] = [
  {
    id: 'placed-newopenbox',
    title: 'Newopenbox Philips Sonicare 6300 ProtectiveClean, White HX6463/50',
    expected: 'open_box',
  },
  { id: 'placed-kundenretoure', title: 'Makita DHP484 Kundenretoure', expected: 'open_box' },
  { id: 'placed-customer-return', title: 'Dyson V8 Customer Return', expected: 'open_box' },
  { id: 'placed-neuwertig', title: 'Neuwertiges iPhone 12 64GB Schwarz', expected: 'used' },
  { id: 'placed-cpo-in-brackets', title: 'Rolex Submariner (CPO) 40 mm', expected: 'used' },
  { id: 'placed-rfb', title: 'HP EliteBook 840 G5 RFB', expected: 'refurbished' },
  { id: 'placed-ricondizionato', title: 'iPhone 12 64GB Ricondizionato', expected: 'refurbished' },
  { id: 'placed-reacondicionado', title: 'iPhone 12 Reacondicionado', expected: 'refurbished' },
  { id: 'placed-aufbereitet', title: 'Thermomix TM31 - aufbereitet', expected: 'refurbished' },
  { id: 'placed-as-is', title: 'HP LaserJet 4250 (As-Is)', expected: 'for_parts' },
  { id: 'placed-occasion-after-a-size', title: 'iPhone 12 128 Go Occasion', expected: 'used' },
  { id: 'placed-usato', title: 'Canon EOS 700D - Usato', expected: 'used' },
  { id: 'placed-grade-after-a-dash', title: 'ThinkPad T480 14" i5 - Grade B', expected: 'used' },
  {
    id: 'placed-grade-in-brackets',
    title: 'Samsung Galaxy S21 128GB (Excellent)',
    expected: 'used',
  },
  {
    id: 'placed-class-over-grade',
    title: 'Refurbished (Good) Sony WH-1000XM5',
    expected: 'refurbished',
  },
];

const lookAlikes: readonly TitleConditionCase[] = [
  { id: 'placed-like-grade-a-syrup', title: 'Grade A Dark Maple Syrup 946 ml', expected: null },
  { id: 'placed-like-syrup-comma', title: 'Pure Maple Syrup, Grade A, 32 fl oz', expected: null },
  { id: 'placed-like-vanilla', title: 'Madagascar Vanilla Beans Grade A', expected: null },
  { id: 'placed-like-grade-b7', title: 'Threaded Rod - Grade B7 M12', expected: null },
  { id: 'placed-like-cpo-jacket', title: 'Schott CPO Wool Shirt Jacket Navy', expected: null },
  { id: 'placed-like-rfb-code', title: 'Acme RFB-200 Relay Board', expected: null },
  { id: 'placed-like-return-labels', title: 'Customer Return Labels 500 Roll', expected: null },
  { id: 'placed-like-as-is-book', title: 'Love Me As Is Women T-Shirt', expected: null },
  { id: 'placed-like-any-occasion', title: 'Greeting Cards for Any Occasion', expected: null },
  { id: 'placed-like-occasion-tags', title: 'Dress for Wedding, Occasion, Party', expected: null },
  { id: 'placed-like-feel-good', title: 'Feel Good Vitamin Gummies', expected: null },
  { id: 'placed-like-excellent', title: 'Bill and Ted: An Excellent Adventure', expected: null },
  { id: 'placed-like-concealer', title: 'Fit Me Concealer (Fair)', expected: null },
  { id: 'placed-like-book', title: 'Anatomie anschaulich aufbereitet', expected: null },
  { id: 'placed-like-polish', title: 'Politur für neuwertigen Glanz', expected: null },
  { id: 'placed-like-usato', title: 'Il dizionario più usato', expected: null },
  { id: 'placed-like-restored-film', title: 'Metropolis (Restored) Blu-ray', expected: null },
  { id: 'placed-like-display-unit', title: 'Glass Display Unit 4 Shelves', expected: null },
  { id: 'placed-like-manual', title: 'John Deere 4020 Manual - Parts/Repair', expected: null },
];

const disagreements: readonly TitleConditionCase[] = [
  {
    id: 'placed-over-cpo-garment',
    title: 'Heavyweight Wool CPO',
    expected: 'used',
    shopper: { answer: null, why: 'a CPO is a kind of shirt, too' },
  },
  {
    id: 'placed-over-grade-a-syrup',
    title: 'Pure Maple Syrup - Grade A',
    expected: 'used',
    shopper: { answer: null, why: 'the grade of a food, set off as a phone’s is' },
  },
  {
    id: 'placed-miss-grade-bare',
    title: 'ThinkPad T480 Grade A',
    expected: null,
    shopper: { answer: 'refurbished', why: 'nothing sets it off, as in "Vanilla Beans Grade A"' },
  },
  {
    id: 'placed-miss-fair',
    title: 'Samsung Galaxy S21 128GB (Fair)',
    expected: null,
    shopper: { answer: 'used', why: 'fair is a shade of make-up, too' },
  },
  {
    id: 'placed-miss-restored',
    title: 'Restored Apple iPhone 13 128GB',
    expected: null,
    shopper: { answer: 'refurbished', why: 'a film, a book or a record can be restored' },
  },
  {
    id: 'placed-miss-display-unit',
    title: 'Bose Soundbar 700 Display Unit',
    expected: null,
    shopper: { answer: 'open_box', why: 'a display unit is a piece of furniture or a screen, too' },
  },
];

export const placedCases: readonly TitleConditionCase[] = [
  ...hits,
  ...lookAlikes,
  ...disagreements,
];
