// Titles written for this unit, real-looking, English and German. Every `expected` was worked out
// from the rule's text before the function existed, and again for the ruling's last adjustment
// (PR 92), before the code followed it. The first list has a condition word that counts, the second
// a look-alike; the third was written where the rule and a shopper disagreed, and the adjustment
// settled those named `once-wrong-`.
import type { TitleConditionCase } from '../contract.ts';

const withWord: readonly TitleConditionCase[] = [
  {
    id: 'bose-certified-refurbished',
    title: 'Bose QuietComfort 45 Headphones - Certified Refurbished',
    expected: 'refurbished',
  },
  {
    id: 'latitude-renewed-premium',
    title: 'Dell Latitude 7420 14" i5 16GB 256GB SSD (Renewed Premium)',
    expected: 'refurbished',
  },
  {
    id: 'mixer-factory-reconditioned',
    title: 'KitchenAid Artisan Stand Mixer, Factory Reconditioned',
    expected: 'refurbished',
  },
  {
    id: 'toner-remanufactured',
    title: 'Remanufactured HP 26X Toner Cartridge Black',
    expected: 'refurbished',
  },
  {
    id: 'drive-recertified',
    title: 'Recertified Seagate Exos X16 14TB',
    expected: 'refurbished',
  },
  {
    id: 'switch-open-box-excellent',
    title: 'Nintendo Switch OLED White | Open-Box Excellent',
    expected: 'open_box',
  },
  {
    id: 'tv-openbox-capitals',
    title: 'OPENBOX LG C3 55" OLED TV',
    expected: 'open_box',
  },
  {
    id: 'camera-pre-owned-between-commas',
    title: 'Canon EOS R6 Body, pre-owned, 12k shutter count',
    expected: 'used',
  },
  {
    id: 'lens-second-hand',
    title: 'Canon EF 50mm f/1.8 STM Lens Second-Hand',
    expected: 'used',
  },
  {
    id: 'macbook-cracked-for-parts',
    title: 'MacBook Air M1 2020 cracked screen - for parts',
    expected: 'for_parts',
  },
  {
    id: 'dyson-not-working',
    title: 'Dyson V10 Vacuum Not Working - Spares or Repair',
    expected: 'for_parts',
  },
  {
    id: 'iphone-generalueberholt-capital',
    title: 'Apple iPhone 12 64GB Schwarz - Generalüberholt',
    expected: 'refurbished',
  },
  {
    id: 'ipad-refurbed',
    title: 'refurbed iPad Air 4 64 GB Space Grau',
    expected: 'refurbished',
  },
  {
    id: 'washer-b-ware',
    title: 'Miele WWD 320 Waschmaschine B-Ware',
    expected: 'open_box',
  },
  {
    id: 'rack-b-ware-with-a-space',
    title: 'Thule Fahrradträger B Ware mit Kratzern',
    expected: 'open_box',
  },
  {
    id: 'drill-gebraucht',
    title: 'Bosch GSR 12V-15 Akkuschrauber gebraucht, guter Zustand',
    expected: 'used',
  },
  {
    id: 'nikon-gebraucht-capitals',
    title: 'GEBRAUCHT: Nikon Z6 II Gehäuse',
    expected: 'used',
  },
  {
    id: 'galaxy-display-defekt',
    title: 'Samsung Galaxy S21 Display defekt',
    expected: 'for_parts',
  },
  {
    id: 'playstation-defekt-exclamation',
    title: 'Defekt! Sony PlayStation 5 ohne Bild',
    expected: 'for_parts',
  },
  {
    id: 'router-refurbished-nicht-gebraucht',
    title: 'Fritz!Box 7590 refurbished, nicht gebraucht',
    expected: 'refurbished',
  },
];

const lookAlikes: readonly TitleConditionCase[] = [
  {
    id: 'dutch-oven-never-used',
    title: 'Never Used Le Creuset Dutch Oven 5.5 qt',
    expected: null,
  },
  {
    id: 'strap-unused-vintage',
    title: 'Unused Vintage Film Camera Strap',
    expected: null,
  },
  {
    id: 'fused-glass',
    title: 'Fused Glass Serving Bowl',
    expected: null,
  },
  {
    id: 'infused-oil',
    title: 'Infused Olive Oil Gift Set 3 x 250 ml',
    expected: null,
  },
  {
    id: 'renewable-bamboo',
    title: 'Renewable Bamboo Cutting Board',
    expected: null,
  },
  {
    id: 'open-front-storage-box',
    title: 'Open Front Storage Box 12 L',
    expected: null,
  },
  {
    id: 'open-ear-charging-box',
    title: 'Open Ear Headphones with Charging Box',
    expected: null,
  },
  {
    id: 'spare-parts-kit',
    title: 'Spare Parts Kit for Karcher K5',
    expected: null,
  },
  {
    id: 'non-refurbished-adapter',
    title: 'Non-Refurbished Original HP 65W Adapter',
    expected: null,
  },
  {
    id: 'not-open-box',
    title: 'Sony WH-1000XM5 Brand New, Not Open Box',
    expected: null,
  },
  {
    id: 'used-look-jacket',
    title: 'Used-Look Leather Jacket Men',
    expected: 'used',
    shopper: { answer: null, why: 'a look, not a condition' },
  },
  {
    id: 'second-handle',
    title: 'Second Handle for Makita Grinder',
    expected: null,
  },
  {
    id: 'renew-brand',
    title: 'Renew Life Probiotic 60 Capsules',
    expected: null,
  },
  {
    id: 'kein-refurbished',
    title: 'Kein Refurbished: Apple iPhone 13 128GB Neuware',
    expected: null,
  },
  {
    id: 'gebrauchsanweisung',
    title: 'Gebrauchsanweisung Miele W1 Deutsch',
    expected: null,
  },
  {
    id: 'unbenutzt-nicht-gebraucht',
    title: 'Unbenutzt: Bosch Stichsäge PST 700 E, nicht gebraucht',
    expected: null,
  },
  {
    id: 'defektsuchgeraet',
    title: 'Defektsuchgerät Kabeltester NF-8209',
    expected: null,
  },
  {
    id: 'refurbish-paint-set',
    title: 'Möbel Refurbish Set Kreidefarbe 2,5 l',
    expected: null,
  },
  {
    id: 'second-hand-look-clock',
    title: 'Wanduhr Holz im Second-Hand-Look 30 cm',
    expected: 'used',
    shopper: { answer: null, why: 'a look, not a condition' },
  },
  {
    id: 'neuware-usb-ware',
    title: 'Neuware: USB Ware 5er Pack Sticks 32GB',
    expected: null,
  },
];

const disagreements: readonly TitleConditionCase[] = [
  {
    id: 'once-wrong-keine-b-ware',
    title: 'Neuware Philips OneBlade, keine B-Ware',
    expected: null,
  },
  {
    id: 'once-wrong-generalueberholtes',
    title: 'Generalüberholtes iPhone 11 64GB',
    expected: 'refurbished',
  },
  {
    id: 'once-wrong-gebrauchte',
    title: 'Gebrauchte Canon EOS 80D',
    expected: 'used',
  },
  {
    id: 'once-wrong-defekter',
    title: 'Defekter Thermomix TM5 für Bastler',
    expected: 'for_parts',
  },
  {
    id: 'limit-sweep-second-hand',
    title: 'Wall Clock with Sweep Second Hand 30 cm',
    expected: 'used',
    shopper: { answer: null, why: 'the hand of a clock' },
  },
  {
    id: 'once-wrong-can-be-used',
    title: 'Weber Lumin Electric Grill, Can Be Used Indoors',
    expected: null,
  },
  {
    id: 'once-wrong-re-used-plastic',
    title: 'Planter Made of Re-used Plastic 20 cm',
    expected: null,
  },
  {
    id: 'limit-rack-for-parts-washer',
    title: 'Wall Rack for Parts Washer',
    expected: 'for_parts',
    shopper: { answer: null, why: '"parts washer" is a machine' },
  },
  {
    id: 'once-wrong-used-like-new',
    title: 'Kindle Paperwhite 11th Gen Used-Like New',
    expected: 'used',
  },
  {
    id: 'once-wrong-refurbished-grade-a',
    title: 'Refurbished-Grade A iPhone SE 2020 64GB',
    expected: 'refurbished',
  },
  {
    id: 'once-wrong-non-working',
    title: 'Non-Working Xbox One S Console',
    expected: 'for_parts',
  },
  {
    id: 'once-wrong-asked-not-refurbished',
    title: 'Apple iPhone 13 128GB (Refurbished)',
    asked: 'iPhone 13 not refurbished',
    expected: 'refurbished',
  },
  {
    id: 'once-wrong-asked-in-another-spelling',
    title: 'Openbox Dyson V8 Absolute',
    asked: 'open box Dyson V8',
    expected: 'open_box',
  },
];

export const titleCases: readonly TitleConditionCase[] = [
  ...withWord,
  ...lookAlikes,
  ...disagreements,
];
