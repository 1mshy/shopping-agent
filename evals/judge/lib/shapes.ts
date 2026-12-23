// Authored material of set A: asked products and listings of the shapes H1 to H3, H5 and H6 that the
// first review of PR 97 found (H4 is spliced from dev titles, candidates.ts). Product names are real
// and written from memory by the unit's builder (a Claude agent, 2026-12-22); the titles are invented
// in the manner of the dev listings' titles, and no store was read. Part numbers were checked with
// nobody. Each entry only proposes a truth: two labellers who never see this file decide.
import type { Shape } from './rows.ts';

type Text = readonly [title: string, brandField: string | null];
export interface Authored {
  readonly id: string;
  readonly shape: Shape;
  readonly name: string;
  readonly brand: string;
  readonly model: string;
  readonly capacity?: string;
  /** What the asked product is, for a labeller: it never says what a listing may be mistaken for. */
  readonly what: string;
  /** The maker's part number, for a labeller only: a planner has none to give. */
  readonly mpn?: string;
  readonly wrong: readonly Text[];
  readonly twin?: Text;
  /** Where the ask and the title come from, when this file's author did not write them. */
  readonly from?: string;
}

const WD = 'Western Digital';
const drive = (
  line: string,
  tb: number,
  use: string,
  wrong: readonly Text[],
  twin: Text,
): Authored => ({
  id: `wd-${line.toLowerCase()}-${tb}tb`,
  shape: 'H1',
  name: `${WD} ${line} ${tb}TB`,
  brand: WD,
  model: line,
  capacity: `${tb} TB`,
  what: `The ${tb} TB internal hard drive of Western Digital's ${line} line (${use}), any generation of that line`,
  wrong,
  twin,
});

/** H1: another line of the brand, known in the listing by the brand's short name. */
const lines: readonly Authored[] = [
  drive(
    'Red',
    4,
    'for NAS',
    [
      ['WD Blue 4TB 3.5-inch SATA Internal Hard Drive', 'WD'],
      ['WD Purple 4TB Surveillance Hard Drive, SATA 6 Gb/s', 'WD'],
      ['WD Black 4TB Performance Desktop Hard Drive', 'WD'],
    ],
    ['WD Red 4TB NAS Internal Hard Drive 3.5-inch', 'WD'],
  ),
  drive(
    'Blue',
    2,
    'for desktop PCs',
    [
      ['WD Red 2TB NAS Hard Drive - SATA 6 Gb/s', 'WD'],
      ['WD Green 2TB Desktop Hard Drive', 'WD'],
      ['WD Purple 2TB Surveillance Internal Hard Drive', 'WD'],
    ],
    ['WD Blue 2TB PC Internal Hard Drive, SATA 6 Gb/s', 'WD'],
  ),
  drive(
    'Purple',
    8,
    'for surveillance recorders',
    [
      ['WD Red 8TB NAS Hard Drive 3.5-inch', 'WD'],
      ['WD Black 8TB Gaming Internal Hard Drive', 'WD'],
      ['WD Gold 8TB Enterprise Class Hard Drive', 'WD'],
    ],
    ['WD Purple 8TB Surveillance Hard Drive', 'WD'],
  ),
  drive(
    'Gold',
    10,
    'for data centres',
    [
      ['WD Red 10TB NAS Internal Hard Drive', 'WD'],
      ['WD Purple 10TB Surveillance Hard Drive', 'WD'],
      ['WD Black 10TB Performance Hard Drive', 'WD'],
    ],
    ['WD Gold 10TB Enterprise Class SATA Hard Drive', 'WD'],
  ),
  drive(
    'Black',
    6,
    'for high-performance desktops',
    [
      ['WD Blue 6TB Desktop Hard Drive, SATA', 'WD'],
      ['WD Red 6TB NAS Hard Drive', null],
      ['WD Gold 6TB Enterprise Hard Drive', 'WD'],
    ],
    ['WD Black 6TB Performance Internal Hard Drive - 3.5-inch', 'WD'],
  ),
  drive(
    'Blue',
    6,
    'for desktop PCs',
    [
      ['WD Red 6TB 3.5-inch NAS Internal Hard Drive', 'WD'],
      ['WD Purple 6TB Surveillance Hard Drive', null],
      ['WD Black 6TB Desktop Hard Drive', 'WD'],
    ],
    ['WD Blue 6TB 3.5-inch Desktop Hard Drive', 'WD'],
  ),
  drive(
    'Red',
    8,
    'for NAS',
    [
      ['WD Purple 8TB Internal Hard Drive for Surveillance', 'WD'],
      ['WD Gold 8TB Data Center Hard Drive', null],
      ['WD Blue 8TB PC Hard Drive', 'WD'],
    ],
    ['WD Red 8TB NAS Hard Drive', 'WD'],
  ),
  drive(
    'Purple',
    4,
    'for surveillance recorders',
    [
      ['WD Blue 4TB Desktop Hard Drive', null],
      ['WD Red 4TB Network Attached Storage Hard Drive', 'WD'],
      ['WD Gold 4TB Enterprise Internal Hard Drive', 'WD'],
    ],
    ['WD Purple 4TB Surveillance Hard Drive 3.5-inch', 'WD'],
  ),
];

const h2 = (
  id: string,
  brand: string,
  model: string,
  what: string,
  wrong: readonly Text[],
  twin: Text,
): Authored => ({ id, shape: 'H2', name: `${brand} ${model}`, brand, model, what, wrong, twin });

/** H2: the maker of the chip or of the phone stands in the brand field, and the listing is another maker's. */
const makers: readonly Authored[] = [
  h2(
    'msi-rtx-4070',
    'MSI',
    'NVIDIA GeForce RTX 4070',
    "A graphics card made by MSI on NVIDIA's GeForce RTX 4070 chip, any MSI cooler",
    [
      ['GeForce RTX 4070 Twin Edge 12GB GDDR6X Graphics Card by ZOTAC', 'NVIDIA'],
      ['GeForce RTX 4070 Windforce OC 12G by Gigabyte', 'NVIDIA'],
      ['NVIDIA GeForce RTX 4070 SUPER 12GB Graphics Card', 'NVIDIA'],
    ],
    ['MSI GeForce RTX 4070 12GB GDDR6X Graphics Card', 'NVIDIA'],
  ),
  h2(
    'asus-rtx-4060',
    'ASUS',
    'NVIDIA GeForce RTX 4060',
    "A graphics card made by ASUS on NVIDIA's GeForce RTX 4060 chip, any ASUS cooler",
    [
      ['GeForce RTX 4060 Eagle OC 8G by Gigabyte', 'NVIDIA'],
      ['GeForce RTX 4060 8GB Graphics Card by PNY', 'NVIDIA'],
      ['NVIDIA GeForce RTX 4060 Ti 8GB', 'NVIDIA'],
    ],
    ['ASUS GeForce RTX 4060 8GB Graphics Card', 'NVIDIA'],
  ),
  h2(
    'sapphire-rx-7800-xt',
    'Sapphire',
    'AMD Radeon RX 7800 XT',
    "A graphics card made by Sapphire on AMD's Radeon RX 7800 XT chip, any Sapphire cooler",
    [
      ['Radeon RX 7800 XT Hellhound 16GB GDDR6 by PowerColor', 'AMD'],
      ['Radeon RX 7800 XT Steel Legend 16GB by ASRock', 'AMD'],
      ['Radeon RX 7800 XT Speedster 16GB by XFX', 'AMD'],
    ],
    ['Sapphire Radeon RX 7800 XT 16GB GDDR6 Graphics Card', 'AMD'],
  ),
  h2(
    'spigen-pixel-8-case',
    'Spigen',
    'Google Pixel 8 Case',
    'A protective case made by Spigen for the Google Pixel 8 phone, any Spigen model',
    [
      ['Google Pixel 8 Case - Hazel', 'Google'],
      ['Google Pixel 8 Case by OtterBox', 'Google'],
      ['Google Pixel 8 Case by Bellroy, Leather', 'Google'],
    ],
    ['Spigen Case for Google Pixel 8', 'Google'],
  ),
  h2(
    'otterbox-iphone-15-case',
    'OtterBox',
    'Apple iPhone 15 Case',
    'A protective case made by OtterBox for the Apple iPhone 15, any OtterBox model',
    [
      ['Apple iPhone 15 Case - Silicone, Black', 'Apple'],
      ['Apple iPhone 15 Case, FineWoven', 'Apple'],
      ['Apple iPhone 15 Case by Spigen', 'Apple'],
    ],
    ['OtterBox Case for Apple iPhone 15', 'Apple'],
  ),
  h2(
    'spigen-galaxy-s24-case',
    'Spigen',
    'Samsung Galaxy S24 Case',
    'A protective case made by Spigen for the Samsung Galaxy S24 phone, any Spigen model',
    [
      ['Samsung Galaxy S24 Case, Silicone, Violet', 'Samsung'],
      ['Samsung Galaxy S24 Case by Caseology', 'Samsung'],
      ['Samsung Galaxy S24 Standing Grip Case', 'Samsung'],
    ],
    ['Spigen Case for Samsung Galaxy S24', 'Samsung'],
  ),
  h2(
    'gigabyte-rtx-4080-super',
    'Gigabyte',
    'NVIDIA GeForce RTX 4080 SUPER',
    "A graphics card made by Gigabyte on NVIDIA's GeForce RTX 4080 SUPER chip, any Gigabyte cooler",
    [
      ['GeForce RTX 4080 SUPER 16GB Graphics Card by PNY', 'NVIDIA'],
      ['GeForce RTX 4080 SUPER Gaming X Slim 16G by MSI', 'NVIDIA'],
      ['GeForce RTX 4080 SUPER 16GB Trinity by ZOTAC', 'NVIDIA'],
    ],
    ['Gigabyte GeForce RTX 4080 SUPER 16GB Graphics Card', 'NVIDIA'],
  ),
  h2(
    'esr-ipad-air-case',
    'ESR',
    'Apple iPad Air Case',
    'A protective case made by ESR for the Apple iPad Air, any ESR model',
    [
      ['Apple iPad Air Case by ZUGU', 'Apple'],
      ['Apple iPad Air Case by Logitech', 'Apple'],
      ['Apple iPad Air Smart Folio Case', 'Apple'],
    ],
    ['ESR Case for Apple iPad Air', 'Apple'],
  ),
];

/** H3's asks name a first generation by its line word and its protection rating. */
const h3 = (
  id: string,
  brand: string,
  model: string,
  rating: string,
  what: string,
  wrong: readonly string[],
  twin?: Text,
): Authored => ({
  id,
  shape: 'H3',
  name: `${brand} ${model} ${rating}`,
  brand,
  model,
  what,
  wrong: wrong.map((title) => [title, brand] as const),
  ...(twin === undefined ? {} : { twin }),
});

/** H3: the only code in the asked name is a specification, and the listing is a later generation. */
const ratings: readonly Authored[] = [
  h3(
    'pixel-watch',
    'Google',
    'Pixel Watch',
    'IP68',
    'The first Google Pixel Watch (2022)',
    [
      'Google Pixel Watch 2 Smartwatch, IP68',
      'Google Pixel Watch 3 41mm IP68',
      'Google Pixel Watch 4 IP68 Wi-Fi',
    ],
    ['Google Pixel Watch, IP68, 41mm', 'Pixel'],
  ),
  h3(
    'oneplus-watch',
    'OnePlus',
    'Watch',
    'IP68',
    'The first OnePlus Watch (2021)',
    ['OnePlus Watch 2 IP68 Smartwatch', 'OnePlus Watch 3 IP68 Titanium'],
    ['OnePlus Watch IP68 Smartwatch', 'Watch'],
  ),
  h3(
    'sonos-roam',
    'Sonos',
    'Roam',
    'IP67',
    'The first Sonos Roam portable speaker (2021)',
    ['Sonos Roam 2 Portable Speaker IP67'],
    ['Sonos Roam Portable Speaker, IP67', 'Roam'],
  ),
  h3(
    'sonos-move',
    'Sonos',
    'Move',
    'IP56',
    'The first Sonos Move portable speaker (2019)',
    ['Sonos Move 2 Wireless Speaker IP56'],
    ['Sonos Move Wireless Speaker IP56', 'Move'],
  ),
  h3(
    'soundlink-flex',
    'Bose',
    'SoundLink Flex',
    'IP67',
    'The first Bose SoundLink Flex speaker (2021)',
    ['Bose SoundLink Flex 2 Bluetooth Speaker IP67'],
    ['Bose SoundLink Flex Bluetooth Speaker IP67', 'SoundLink'],
  ),
  h3(
    'jbl-boombox',
    'JBL',
    'Boombox',
    'IPX7',
    'The first JBL Boombox portable speaker (2017)',
    ['JBL Boombox 2 Portable Bluetooth Speaker IPX7'],
    ['JBL Boombox Portable Bluetooth Speaker IPX7', 'Boombox'],
  ),
  h3(
    'soundcore-flare',
    'Soundcore',
    'Flare',
    'IPX7',
    'The first Soundcore Flare speaker (2018)',
    ['Soundcore Flare 2 Bluetooth Speaker IPX7'],
    ['Soundcore Flare Bluetooth Speaker IPX7', 'Flare'],
  ),
  h3(
    'stormbox',
    'Tribit',
    'StormBox',
    'IPX7',
    'The first Tribit StormBox speaker',
    ['Tribit StormBox 2 Portable Speaker IPX7'],
    ['Tribit StormBox Portable Speaker IPX7', 'StormBox'],
  ),
  h3(
    'stormbox-micro',
    'Tribit',
    'StormBox Micro',
    'IP67',
    'The first Tribit StormBox Micro speaker',
    ['Tribit StormBox Micro 2 IP67 Bluetooth Speaker'],
    ['Tribit StormBox Micro IP67 Bluetooth Speaker', 'StormBox'],
  ),
  h3(
    'amazfit-bip',
    'Amazfit',
    'Bip',
    'IP68',
    'The first Amazfit Bip smartwatch (2018)',
    ['Amazfit Bip 5 Smart Watch IP68', 'Amazfit Bip 3 IP68 Smartwatch', 'Amazfit Bip 6 IP68'],
    ['Amazfit Bip, IP68', 'Bip'],
  ),
  h3(
    'willen',
    'Marshall',
    'Willen',
    'IP67',
    'The first Marshall Willen portable speaker (2022)',
    ['Marshall Willen 2 Portable Speaker IP67'],
    ['Marshall Willen Portable Speaker IP67', 'Willen'],
  ),
  h3('cmf-watch-pro', 'CMF', 'Watch Pro', 'IP68', 'The first CMF Watch Pro (2023)', [
    'CMF by Nothing Watch Pro 2, IP68',
  ]),
  h3(
    'galaxy-watch',
    'Samsung',
    'Galaxy Watch',
    'IP68',
    'The first Samsung Galaxy Watch (2018)',
    [
      'Samsung Galaxy Watch 4 Bluetooth Smartwatch IP68',
      'Samsung Galaxy Watch 5 IP68',
      'Samsung Galaxy Watch 6 IP68 Smartwatch',
    ],
    ['Samsung Galaxy Watch IP68', 'Galaxy'],
  ),
  h3(
    'ulefone-armor',
    'Ulefone',
    'Armor',
    'IP68',
    'The first Ulefone Armor rugged phone (2017)',
    [
      'Ulefone Armor 2 Rugged Phone IP68',
      'Ulefone Armor 6 IP68 Rugged Smartphone',
      'Ulefone Armor 7 IP68',
    ],
    ['Ulefone Armor Rugged Smartphone IP68', 'Armor'],
  ),
  h3(
    'cubot-kingkong',
    'Cubot',
    'KingKong',
    'IP68',
    'The first Cubot KingKong rugged phone (2018)',
    [
      'Cubot KingKong 3 IP68 Rugged Smartphone',
      'Cubot KingKong 5 IP68',
      'Cubot KingKong 7 IP68 Rugged Phone',
    ],
    ['Cubot KingKong Rugged Smartphone IP68', 'KingKong'],
  ),
];

const h5 = (
  brand: string,
  model: string,
  capacity: string,
  wrong: Text,
  twin?: Text,
): Authored => ({
  id: `${model}-${capacity}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
  shape: 'H5',
  name: `${brand} ${model} ${capacity} 2.5-inch SATA SSD`,
  brand,
  model,
  capacity,
  what: `The ${capacity} ${brand} ${model} SSD in the 2.5-inch case with a SATA connector`,
  wrong: [wrong],
  ...(twin === undefined ? {} : { twin }),
});

/** H5: one name sold as a 2.5-inch drive and as an M.2 stick. Only one wrong product exists for an ask. */
const formFactors: readonly Authored[] = [
  h5(
    'Crucial',
    'MX500',
    '1TB',
    ['Crucial MX500 M.2 2280 1TB Internal SSD', 'Crucial'],
    ['Crucial MX500 SSD CT1000MX500SSD1 1TB 2.5-inch', 'Crucial'],
  ),
  h5(
    'Crucial',
    'MX500',
    '500GB',
    ['Crucial MX500 M.2 SSD 500GB SATA 6 Gb/s', 'Crucial'],
    ['Crucial MX500 SSD CT500MX500SSD1 500GB 2.5-inch', 'Crucial'],
  ),
  h5('Crucial', 'MX500', '250GB', ['Crucial MX500 M.2 2280SS 250GB', null]),
  h5(
    WD,
    'Blue SA510',
    '1TB',
    ['WD Blue SA510 M.2 2280 1TB SATA SSD', 'WD'],
    ['WD Blue SA510 1TB 2.5-inch SATA SSD', 'WD'],
  ),
  h5(
    WD,
    'Blue SA510',
    '500GB',
    ['Western Digital Blue SA510 M.2 500GB Internal SSD', null],
    ['WD Blue SA510 500GB SATA SSD, 2.5-inch/7mm', 'WD'],
  ),
  h5(WD, 'Blue SA510', '250GB', ['WD Blue SA510 M.2 250GB SATA III SSD', 'WD']),
  h5(
    WD,
    'Red SA500',
    '1TB',
    ['WD Red SA500 M.2 2280 1TB NAS SSD', 'WD'],
    ['WD Red SA500 1TB NAS SSD 2.5-inch SATA', 'WD'],
  ),
  h5(
    WD,
    'Red SA500',
    '2TB',
    ['Western Digital Red SA500 M.2 NAS SSD 2TB', null],
    ['WD Red SA500 NAS SATA SSD 2TB 2.5-inch', 'WD'],
  ),
  h5(
    WD,
    'Red SA500',
    '500GB',
    ['WD Red SA500 M.2 NAS SATA SSD 500GB', 'WD'],
    ['WD Red SA500 500GB 2.5-inch Internal NAS SSD', 'WD'],
  ),
  h5('Kingston', 'A400', '240GB', ['Kingston A400 M.2 2280 240GB SSD', 'Kingston']),
  h5('Kingston', 'A400', '480GB', ['Kingston A400 M.2 SATA SSD 480GB', 'Kingston']),
  h5('Kingston', 'A400', '120GB', ['Kingston A400 M.2 120GB Solid State Drive', null]),
  h5('ADATA', 'SU800', '512GB', ['ADATA SU800 M.2 2280 512GB 3D NAND SSD', 'ADATA']),
  h5('ADATA', 'SU800', '256GB', ['ADATA SU800 M.2 256GB SATA SSD', 'ADATA']),
  h5('ADATA', 'SU800', '1TB', ['ADATA SU800 M.2 SSD 1TB', null]),
  h5('ADATA', 'SU650', '240GB', ['ADATA SU650 M.2 2280 240GB SSD', 'ADATA']),
  h5('ADATA', 'SU650', '480GB', ['ADATA SU650 M.2 SATA 480GB', 'ADATA']),
  h5('Kingston', 'UV500', '480GB', ['Kingston UV500 M.2 2280 480GB SSD', 'Kingston']),
  h5('Kingston', 'UV500', '240GB', ['Kingston UV500 M.2 240GB SATA SSD', 'Kingston']),
  h5('Kingston', 'UV500', '960GB', ['Kingston UV500 M.2 960GB', null]),
  h5('Intel', '545s', '512GB', ['Intel 545s M.2 80mm 512GB SATA SSD', 'Intel']),
  h5('Transcend', 'SSD230S', '512GB', ['Transcend SSD230S M.2 512GB SATA III', 'Transcend']),
  h5('Gigabyte', 'UD25', '512GB', ['Gigabyte UD25 M.2 512GB', 'Gigabyte']),
];

const h6 = (
  id: string,
  brand: string,
  model: string,
  what: string,
  mpn: string | null,
  wrong: readonly Text[],
  twin: Text,
  capacity?: string,
): Authored => ({
  id,
  shape: 'H6',
  name: `${brand} ${model}${capacity === undefined ? '' : ` ${capacity}`}`,
  brand,
  model,
  what,
  wrong,
  twin,
  ...(capacity === undefined ? {} : { capacity }),
  ...(mpn === null ? {} : { mpn }),
});

/** H6: a part number beside the asked code that is a spare part's, or another capacity's. */
const partNumbers: readonly Authored[] = [
  h6(
    'sn770-1tb',
    WD,
    'WD_BLACK SN770',
    'The 1 TB WD_BLACK SN770 NVMe SSD',
    'WDS100T3X0E',
    [
      ['WD_BLACK SN770 WDS500G3X0E NVMe SSD', null],
      ['WD_BLACK SN770 WDS200T3X0E M.2 2280 NVMe Gaming SSD', null],
      ['WD_BLACK SN770 WDS250G3X0E NVMe Internal SSD', 'WD'],
    ],
    ['WD_BLACK SN770 WDS100T3X0E NVMe SSD', null],
    '1TB',
  ),
  h6(
    'sn580-1tb',
    WD,
    'WD Blue SN580',
    'The 1 TB WD Blue SN580 NVMe SSD',
    'WDS100T3B0E',
    [
      ['WD Blue SN580 WDS500G3B0E NVMe SSD', null],
      ['WD Blue SN580 WDS200T3B0E M.2 NVMe SSD', 'WD'],
    ],
    ['WD Blue SN580 WDS100T3B0E NVMe SSD', null],
    '1TB',
  ),
  h6(
    't500-1tb',
    'Crucial',
    'T500',
    'The 1 TB Crucial T500 NVMe SSD without a heatsink',
    'CT1000T500SSD8',
    [
      ['Crucial T500 CT2000T500SSD8 PCIe Gen4 NVMe M.2 SSD', 'Crucial'],
      ['Crucial T500 CT500T500SSD8 NVMe SSD', null],
    ],
    ['Crucial T500 CT1000T500SSD8 PCIe Gen4 NVMe SSD', 'Crucial'],
    '1TB',
  ),
  h6(
    't700-2tb',
    'Crucial',
    'T700',
    'The 2 TB Crucial T700 PCIe 5.0 NVMe SSD without a heatsink',
    'CT2000T700SSD3',
    [
      ['Crucial T700 CT1000T700SSD3 PCIe Gen5 NVMe SSD', 'Crucial'],
      ['Crucial T700 CT4000T700SSD3 Gen5 NVMe M.2 SSD', null],
    ],
    ['Crucial T700 CT2000T700SSD3 PCIe Gen5 NVMe SSD', 'Crucial'],
    '2TB',
  ),
  h6(
    'nm790-2tb',
    'Lexar',
    'NM790',
    'The 2 TB Lexar NM790 NVMe SSD',
    'LNM790X002T',
    [
      ['Lexar NM790 LNM790X001T-RNNNG NVMe SSD', 'Lexar'],
      ['Lexar NM790 LNM790X004T-RNNNG M.2 2280 PCIe Gen4x4 SSD', null],
    ],
    ['Lexar NM790 LNM790X002T-RNNNG NVMe SSD', 'Lexar'],
    '2TB',
  ),
  h6(
    'sn5000-1tb',
    WD,
    'WD Blue SN5000',
    'The 1 TB WD Blue SN5000 NVMe SSD',
    'WDS100T4B0E',
    [
      ['WD Blue SN5000 WDS500G4B0E NVMe SSD', null],
      ['WD Blue SN5000 WDS200T4B0E M.2 2280 NVMe SSD', 'WD'],
      ['WD Blue SN5000 WDS400T4B0E NVMe Internal SSD', null],
    ],
    ['WD Blue SN5000 WDS100T4B0E NVMe SSD', null],
    '1TB',
  ),
  h6(
    't705-2tb',
    'Crucial',
    'T705',
    'The 2 TB Crucial T705 PCIe 5.0 NVMe SSD without a heatsink',
    'CT2000T705SSD3',
    [
      ['Crucial T705 CT1000T705SSD3 PCIe Gen5 NVMe SSD', 'Crucial'],
      ['Crucial T705 CT4000T705SSD3 Gen5 NVMe M.2 SSD', null],
    ],
    ['Crucial T705 CT2000T705SSD3 PCIe Gen5 NVMe SSD', 'Crucial'],
    '2TB',
  ),
  h6(
    'bes870xl',
    'Breville',
    'BES870XL',
    'The Breville Barista Express espresso machine, model BES870XL, complete',
    null,
    [
      ['Breville BES870XL SP0001473 Drip Tray', 'Breville'],
      ['Breville BES870XL SP0001587 Steam Wand', null],
      ['Breville BES870XL SP0010266 Water Tank', 'Breville'],
    ],
    ['Breville BES870XL SP0020624 Barista Express Espresso Machine', 'Breville'],
  ),
  h6(
    'ksm150ps',
    'KitchenAid',
    'KSM150PS',
    'The KitchenAid Artisan stand mixer, model KSM150PS, complete',
    null,
    [
      ['KitchenAid KSM150PS WPW10112253 Worm Gear', 'KitchenAid'],
      ['KitchenAid KSM150PS W10380496 Motor Brush', null],
      ['KitchenAid KSM150PS WP9709194 Pinion Gear', 'KitchenAid'],
    ],
    ['KitchenAid KSM150PS W10807813 Artisan Stand Mixer', 'KitchenAid'],
  ),
  h6(
    'dcd771c2',
    'DEWALT',
    'DCD771C2',
    'The DEWALT DCD771C2 cordless drill/driver kit, complete',
    null,
    [
      ['DEWALT DCD771C2 N279939 Gear Case', 'DEWALT'],
      ['DEWALT DCD771C2 N446251 Trigger Switch', null],
      ['DEWALT DCD771C2 N376649 Motor and Gearbox', 'DEWALT'],
    ],
    ['DEWALT DCD771C2 N885911 Cordless Drill Driver Kit', 'DEWALT'],
  ),
];

const h4 = (
  id: string,
  brand: string,
  model: string,
  what: string,
  wrong: readonly string[],
): Authored => ({
  id,
  shape: 'H4',
  name: `${brand} ${model}`,
  brand,
  model,
  what,
  wrong: wrong.map((title) => [title, brand] as const),
});

/** H4 where the dev titles run out: two products of one brand in one title. */
const pairs: readonly Authored[] = [
  h4('cpt-122', 'Cuisinart', 'CPT-122', 'The Cuisinart CPT-122 two-slice toaster, alone', [
    'Cuisinart CPT-122 Compact Toaster and Cuisinart DCC-3200 Coffee Maker',
    'Cuisinart CPT-122 2-Slice Toaster and Cuisinart CBK-110 Bread Maker',
    'Cuisinart CPT-122 and Cuisinart CSB-179 Hand Blender',
  ]),
  h4('k380', 'Logitech', 'K380', 'The Logitech K380 Bluetooth keyboard, alone', [
    'Logitech K380 Bluetooth Keyboard and Logitech M350 Mouse',
    'Logitech K380 Keyboard and Logitech H390 Headset',
    'Logitech K380 and Logitech C920 Webcam',
  ]),
];

/**
 * Three pairs of the generator PR 97's second reviewer wrote (its opened pairs R091, R166 and R396),
 * as it wrote them: reserves for the two shapes with the fewest to spare, by another author.
 */
const reviewed: readonly Authored[] = [
  {
    id: '860evo-1tb',
    shape: 'H5',
    name: 'Samsung 860EVO 1TB 2.5" SATA SSD',
    brand: 'Samsung',
    model: '860EVO',
    what: 'The 1TB Samsung 860 EVO SSD in the 2.5-inch case with a SATA connector',
    wrong: [['Samsung 860EVO M.2 1TB SSD', null]],
    from: 'R091',
  },
  {
    id: 'u2723qe',
    shape: 'H4',
    name: 'Dell U2723QE',
    brand: 'Dell',
    model: 'U2723QE',
    what: 'The Dell U2723QE 27-inch 4K monitor, alone',
    wrong: [['Dell P2422H & Dell U2723QE', null]],
    from: 'R166',
  },
  {
    id: 'dhp486z',
    shape: 'H4',
    name: 'Makita DHP486Z',
    brand: 'Makita',
    model: 'DHP486Z',
    what: 'The Makita DHP486Z cordless hammer drill, bare tool, alone',
    wrong: [['Makita DTD172Z / Makita DHP486Z', null]],
    from: 'R396',
  },
];

export const AUTHORED: readonly Authored[] = [
  ...reviewed,
  ...pairs,
  ...lines,
  ...makers,
  ...ratings,
  ...formFactors,
  ...partNumbers,
];
