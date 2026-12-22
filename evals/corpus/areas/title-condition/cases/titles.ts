// Titles written for this unit, real-looking, English and German. Every `expected` was worked out
// from the rule's text before the function existed. The first list has a condition word that
// counts, the second a look-alike, the third titles where the rule and a shopper disagree.
import type { TitleConditionCase } from '../contract.ts';

const withWord: readonly TitleConditionCase[] = [
  {
    id: 'bose-certified-refurbished',
    title: 'Bose QuietComfort 45 Headphones - Certified Refurbished',
    asked: 'Bose QuietComfort 45',
    expected: 'refurbished',
  },
  {
    id: 'latitude-renewed-premium',
    title: 'Dell Latitude 7420 14" i5 16GB 256GB SSD (Renewed Premium)',
    asked: 'Dell Latitude 7420',
    expected: 'refurbished',
  },
  {
    id: 'mixer-factory-reconditioned',
    title: 'KitchenAid Artisan Stand Mixer, Factory Reconditioned',
    asked: 'KitchenAid Artisan stand mixer',
    expected: 'refurbished',
  },
  {
    id: 'toner-remanufactured',
    title: 'Remanufactured HP 26X Toner Cartridge Black',
    asked: 'HP 26X toner',
    expected: 'refurbished',
  },
  {
    id: 'drive-recertified',
    title: 'Recertified Seagate Exos X16 14TB',
    asked: 'Seagate Exos X16 14TB',
    expected: 'refurbished',
  },
  {
    id: 'switch-open-box-excellent',
    title: 'Nintendo Switch OLED White | Open-Box Excellent',
    asked: 'Nintendo Switch OLED',
    expected: 'open_box',
  },
  {
    id: 'tv-openbox-capitals',
    title: 'OPENBOX LG C3 55" OLED TV',
    asked: 'LG C3 55',
    expected: 'open_box',
  },
  {
    id: 'camera-pre-owned-between-commas',
    title: 'Canon EOS R6 Body, pre-owned, 12k shutter count',
    asked: 'Canon EOS R6',
    expected: 'used',
  },
  {
    id: 'lens-second-hand',
    title: 'Canon EF 50mm f/1.8 STM Lens Second-Hand',
    asked: 'Canon EF 50mm f/1.8 STM',
    expected: 'used',
  },
  {
    id: 'macbook-cracked-for-parts',
    title: 'MacBook Air M1 2020 cracked screen - for parts',
    asked: 'MacBook Air M1',
    expected: 'for_parts',
  },
  {
    id: 'dyson-not-working',
    title: 'Dyson V10 Vacuum Not Working - Spares or Repair',
    asked: 'Dyson V10',
    expected: 'for_parts',
  },
  {
    id: 'iphone-generalueberholt-capital',
    title: 'Apple iPhone 12 64GB Schwarz - Generalüberholt',
    asked: 'iPhone 12 64GB',
    expected: 'refurbished',
  },
  {
    id: 'ipad-refurbed',
    title: 'refurbed iPad Air 4 64 GB Space Grau',
    asked: 'iPad Air 4',
    expected: 'refurbished',
  },
  {
    id: 'washer-b-ware',
    title: 'Miele WWD 320 Waschmaschine B-Ware',
    asked: 'Miele WWD 320',
    expected: 'open_box',
  },
  {
    id: 'rack-b-ware-with-a-space',
    title: 'Thule Fahrradträger B Ware mit Kratzern',
    asked: 'Thule Fahrradträger',
    expected: 'open_box',
  },
  {
    id: 'drill-gebraucht',
    title: 'Bosch GSR 12V-15 Akkuschrauber gebraucht, guter Zustand',
    asked: 'Bosch GSR 12V-15',
    expected: 'used',
  },
  {
    id: 'nikon-gebraucht-capitals',
    title: 'GEBRAUCHT: Nikon Z6 II Gehäuse',
    asked: 'Nikon Z6 II',
    expected: 'used',
  },
  {
    id: 'galaxy-display-defekt',
    title: 'Samsung Galaxy S21 Display defekt',
    asked: 'Samsung Galaxy S21',
    expected: 'for_parts',
  },
  {
    id: 'playstation-defekt-exclamation',
    title: 'Defekt! Sony PlayStation 5 ohne Bild',
    asked: 'PlayStation 5',
    expected: 'for_parts',
  },
  {
    id: 'router-refurbished-nicht-gebraucht',
    title: 'Fritz!Box 7590 refurbished, nicht gebraucht',
    asked: 'Fritz!Box 7590',
    expected: 'refurbished',
  },
];

const lookAlikes: readonly TitleConditionCase[] = [
  {
    id: 'dutch-oven-never-used',
    title: 'Never Used Le Creuset Dutch Oven 5.5 qt',
    asked: 'Le Creuset Dutch oven',
    expected: null,
  },
  {
    id: 'strap-unused-vintage',
    title: 'Unused Vintage Film Camera Strap',
    asked: 'camera strap',
    expected: null,
  },
  {
    id: 'fused-glass',
    title: 'Fused Glass Serving Bowl',
    asked: 'glass serving bowl',
    expected: null,
  },
  {
    id: 'infused-oil',
    title: 'Infused Olive Oil Gift Set 3 x 250 ml',
    asked: 'olive oil gift set',
    expected: null,
  },
  {
    id: 'renewable-bamboo',
    title: 'Renewable Bamboo Cutting Board',
    asked: 'bamboo cutting board',
    expected: null,
  },
  {
    id: 'open-front-storage-box',
    title: 'Open Front Storage Box 12 L',
    asked: 'storage box',
    expected: null,
  },
  {
    id: 'open-ear-charging-box',
    title: 'Open Ear Headphones with Charging Box',
    asked: 'open ear headphones',
    expected: null,
  },
  {
    id: 'spare-parts-kit',
    title: 'Spare Parts Kit for Karcher K5',
    asked: 'Karcher K5',
    expected: null,
  },
  {
    id: 'non-refurbished-adapter',
    title: 'Non-Refurbished Original HP 65W Adapter',
    asked: 'HP 65W adapter',
    expected: null,
  },
  {
    id: 'not-open-box',
    title: 'Sony WH-1000XM5 Brand New, Not Open Box',
    asked: 'Sony WH-1000XM5',
    expected: null,
  },
  {
    id: 'used-look-jacket',
    title: 'Used-Look Leather Jacket Men',
    asked: 'leather jacket',
    expected: null,
  },
  {
    id: 'second-handle',
    title: 'Second Handle for Makita Grinder',
    asked: 'Makita grinder',
    expected: null,
  },
  {
    id: 'renew-brand',
    title: 'Renew Life Probiotic 60 Capsules',
    asked: 'probiotic capsules',
    expected: null,
  },
  {
    id: 'kein-refurbished',
    title: 'Kein Refurbished: Apple iPhone 13 128GB Neuware',
    asked: 'iPhone 13 128GB',
    expected: null,
  },
  {
    id: 'gebrauchsanweisung',
    title: 'Gebrauchsanweisung Miele W1 Deutsch',
    asked: 'Miele W1',
    expected: null,
  },
  {
    id: 'unbenutzt-nicht-gebraucht',
    title: 'Unbenutzt: Bosch Stichsäge PST 700 E, nicht gebraucht',
    asked: 'Bosch PST 700 E',
    expected: null,
  },
  {
    id: 'defektsuchgeraet',
    title: 'Defektsuchgerät Kabeltester NF-8209',
    asked: 'Kabeltester NF-8209',
    expected: null,
  },
  {
    id: 'refurbish-paint-set',
    title: 'Möbel Refurbish Set Kreidefarbe 2,5 l',
    asked: 'Kreidefarbe',
    expected: null,
  },
  {
    id: 'second-hand-look-clock',
    title: 'Wanduhr Holz im Second-Hand-Look 30 cm',
    asked: 'Wanduhr Holz',
    expected: null,
  },
  {
    id: 'neuware-usb-ware',
    title: 'Neuware: USB Ware 5er Pack Sticks 32GB',
    asked: 'USB Stick 32GB',
    expected: null,
  },
];

const disagreements: readonly TitleConditionCase[] = [
  {
    id: 'limit-keine-b-ware',
    title: 'Neuware Philips OneBlade, keine B-Ware',
    asked: 'Philips OneBlade',
    expected: 'open_box',
    shopper: { answer: null, why: '"keine" is "kein" inflected, not on the negation list' },
  },
  {
    id: 'limit-generalueberholtes',
    title: 'Generalüberholtes iPhone 11 64GB',
    asked: 'iPhone 11 64GB',
    expected: null,
    shopper: { answer: 'refurbished', why: 'an inflected German adjective is another word' },
  },
  {
    id: 'limit-gebrauchte',
    title: 'Gebrauchte Canon EOS 80D',
    asked: 'Canon EOS 80D',
    expected: null,
    shopper: { answer: 'used', why: 'an inflected German adjective is another word' },
  },
  {
    id: 'limit-defekter',
    title: 'Defekter Thermomix TM5 für Bastler',
    asked: 'Thermomix TM5',
    expected: null,
    shopper: { answer: 'for_parts', why: 'an inflected German adjective is another word' },
  },
  {
    id: 'limit-sweep-second-hand',
    title: 'Wall Clock with Sweep Second Hand 30 cm',
    asked: 'wall clock',
    expected: 'used',
    shopper: { answer: null, why: 'the hand of a clock' },
  },
  {
    id: 'limit-can-be-used',
    title: 'Weber Lumin Electric Grill, Can Be Used Indoors',
    asked: 'Weber Lumin',
    expected: 'used',
    shopper: { answer: null, why: '"used" is the verb' },
  },
  {
    id: 'limit-re-used-plastic',
    title: 'Planter Made of Re-used Plastic 20 cm',
    asked: 'planter 20 cm',
    expected: 'used',
    shopper: { answer: null, why: 'the material was used before, not the planter' },
  },
  {
    id: 'limit-rack-for-parts-washer',
    title: 'Wall Rack for Parts Washer',
    asked: 'wall rack',
    expected: 'for_parts',
    shopper: { answer: null, why: '"parts washer" is a machine' },
  },
  {
    id: 'limit-used-like-new',
    title: 'Kindle Paperwhite 11th Gen Used-Like New',
    asked: 'Kindle Paperwhite',
    expected: null,
    shopper: { answer: 'used', why: 'a hyphen joins the word to the next, so it is not whole' },
  },
  {
    id: 'limit-refurbished-grade-a',
    title: 'Refurbished-Grade A iPhone SE 2020 64GB',
    asked: 'iPhone SE 2020',
    expected: null,
    shopper: { answer: 'refurbished', why: 'a hyphen joins the word to the next' },
  },
  {
    id: 'limit-non-working',
    title: 'Non-Working Xbox One S Console',
    asked: 'Xbox One S',
    expected: null,
    shopper: { answer: 'for_parts', why: '"non-working" is not on the list' },
  },
  {
    id: 'limit-asked-not-refurbished',
    title: 'Apple iPhone 13 128GB (Refurbished)',
    asked: 'iPhone 13 not refurbished',
    expected: null,
    shopper: {
      answer: 'refurbished',
      why: 'the asked text holds the word, negated, and that still silences the title',
    },
  },
  {
    id: 'limit-asked-in-another-spelling',
    title: 'Openbox Dyson V8 Absolute',
    asked: 'open box Dyson V8',
    expected: 'open_box',
    shopper: { answer: null, why: 'asked for, in the two-word spelling' },
  },
];

export const titleCases: readonly TitleConditionCase[] = [
  ...withWord,
  ...lookAlikes,
  ...disagreements,
];
