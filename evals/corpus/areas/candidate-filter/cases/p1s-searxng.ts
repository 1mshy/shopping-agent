// The predecessor's SearXNG answers for "Bambu Lab P1S Combo" and "Bambu Lab P1S Combo Canada"
// (pricewatch/tests/fixtures/searxng_p1s.json and searxng_p1s_canada.json: real answers from its
// own instance on 2026-10-15, language=en-CA, bing + duckduckgo + yahoo), interleaved one from
// each as test_at_most_two_pages_per_store_and_the_users_country_first merges them (zip). Trimmed
// to the fields a hit carries here: url as given, title, snippet (SearXNG `content`, cut to 80
// characters) and the first engine SearXNG named (`engine`). 19 + 19 results; the files are 11.3 KB
// and 11.2 KB. The filter reads only the url.
import type { SearchHit } from '../contract.ts';

export const P1S_HITS: readonly SearchHit[] = [
  // 0
  {
    url: 'https://ca.store.bambulab.com/products/p1s',
    title: 'Bambu Lab P1S | 3D Printer with Enclosure and Filter',
    snippet: 'Enjoy trouble-free printing every time with your P1S. Get the AMS combo to unle…',
    engine: 'yahoo',
  },
  // 1
  {
    url: 'https://ca.store.bambulab.com/products/p1s',
    title: 'Bambu Lab P1S | 3D Printer with Enclosure and Filter',
    snippet: 'Bambu Lab P1S is a fully enclosed 3D printer with fans and carbon filters for a…',
    engine: 'duckduckgo',
  },
  // 2
  {
    url: 'https://www.bestbuy.ca/en-ca/product/bambu-lab-p1s-combo-enclosed-fdm-3d-printer-multi-colour-printing-built-in-camera-auto-bed-leveling-500mm-s-300c-256-x-256-x-256mm-build-volume/19854442',
    title: 'Bambu Lab P1S Combo Enclosed FDM 3D Printer – Multi-Colour ...',
    snippet: 'The Bambu Lab P1S Combo Multi-Colour Multi-Material Wireless 3D Printer simplif…',
    engine: 'yahoo',
  },
  // 3
  {
    url: 'https://www.canadacomputers.com/en/fdm-3d-printer/280601/bambu-lab-p1s-combo-3d-printer-bilingual-packaging-pf001-usa001-ca.html',
    title: 'Bambu Lab P1S Combo 3D Printer, Bilingual packaging - Canada Computers',
    snippet: 'Bambu Lab P1S Combo Official Unboxing - YouTube ... For Quebec Residents - Disc…',
    engine: 'bing',
  },
  // 4
  {
    url: 'https://www.canadacomputers.com/en/fdm-3d-printer/280601/bambu-lab-p1s-combo-3d-printer-bilingual-packaging-pf001-usa001-ca.html',
    title: 'Bambu Lab P1S Combo 3D Printer, Bilingual packaging',
    snippet: 'Bambu Lab P1S Combo Official Unboxing - YouTube ... For Quebec Residents - Disc…',
    engine: 'bing',
  },
  // 5
  {
    url: 'https://www.bestbuy.ca/en-ca/product/bambu-lab-p1s-combo-enclosed-fdm-3d-printer-multi-colour-printing-built-in-camera-auto-bed-leveling-500mm-s-300c-256-x-256-x-256mm-build-volume/19854442',
    title: 'Bambu Lab P1S Combo Enclosed FDM 3D Printer - Best Buy Canada',
    snippet: 'The Bambu Lab P1S Combo Multi-Colour Multi-Material Wireless 3D Printer simplif…',
    engine: 'duckduckgo',
  },
  // 6
  {
    url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9',
    title: 'Bambu Lab P1S + AMS (Combo) 3D Printer - P1SC, Bivolt - Amazon',
    snippet: 'Bambu Lab P1S + AMS (Combo) 3D Printer - P1SC, Bivolt : Amazon.ca: Industrial &…',
    engine: 'yahoo',
  },
  // 7
  {
    url: 'https://bambulab.com/en-ca',
    title: 'Bambu Lab | Unleash Your Creativity with Bambu Lab 3D Printers | Bambu ...',
    snippet: 'Now, instead of making it easier, Bambu is building its biggest and most sophis…',
    engine: 'bing',
  },
  // 8
  {
    url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Materials/dp/B0CHDS1DMC',
    title: 'Bambu Lab P1S Combo, P1S 3D Printer and AMS, Multi-Color 3D Printing',
    snippet: 'Lightning-fast printing speed lets you focus on creating, not waiting. Enclosed…',
    engine: 'yahoo',
  },
  // 9
  {
    url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-combo-3d-bundle',
    title: 'Bambu Lab P1S Combo 3D Printer - 3D Printing Canada',
    snippet: 'The Bambu Lab P1S Combo suits makers, educators, designers, and small businesse…',
    engine: 'duckduckgo',
  },
  // 10
  {
    url: 'https://bambulab.com/en-ca',
    title: 'Bambu Lab | Unleash Your Creativity with Bambu Lab 3D Printers | Bambu ...',
    snippet: 'Now, instead of making it easier, Bambu is building its biggest and most sophis…',
    engine: 'bing',
  },
  // 11
  {
    url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Printer/dp/B0DMQ9SKP9',
    title: 'Bambu Lab P1S + AMS (Combo) 3D Printer - P1SC, Bivolt - Amazon.ca',
    snippet: 'Bambu Lab P1S + AMS (Combo) 3D Printer - P1SC, Bivolt : Amazon.ca: Industrial &…',
    engine: 'duckduckgo',
  },
  // 12
  {
    url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-combo-3d-bundle',
    title: 'Bambu Lab P1S Combo 3D Printer - 3D Printing Canada',
    snippet: 'The Bambu Lab P1S Combo is an enclosed 3D printer package built for fast, autom…',
    engine: 'yahoo',
  },
  // 13
  {
    url: 'https://www.memoryexpress.com/Products/MX00132711',
    title: 'Bambu Lab P1S Combo Enclosed CoreXY 3D Printer w/ AMS - FDM (Filament ...',
    snippet: 'Shop for the P1S Combo Enclosed CoreXY 3D Printer w/ AMS from Bambu Lab with th…',
    engine: 'duckduckgo',
  },
  // 14
  {
    url: 'https://ca.store.bambulab.com/collections/p1-series',
    title: 'P1 Series | Bambu Lab CA Store',
    snippet: 'Shop 3D printers, filaments, and accessories from the official Bambu Lab CA sto…',
    engine: 'yahoo',
  },
  // 15
  {
    url: 'https://www.amazon.ca/Bambu-Lab-P1S-Combo-Materials/dp/B0CHDS1DMC',
    title: 'Bambu Lab P1S Combo, P1S 3D Printer and AMS, Multi-Color 3D Printing',
    snippet: 'Lightning-fast printing speed lets you focus on creating, not waiting. Enclosed…',
    engine: 'duckduckgo',
  },
  // 16
  {
    url: 'https://ca.store.bambulab.com/',
    title: "Bambu Lab CA - Shop from the World's Most Chosen 3D Printer Brand",
    snippet: 'Shop 3D printers, filaments, and accessories from the official Bambu Lab CA sto…',
    engine: 'bing',
  },
  // 17
  {
    url: 'https://ca.store.bambulab.com/',
    title: "Bambu Lab CA - Shop from the World's Most Chosen 3D Printer Brand",
    snippet: 'Shop 3D printers, filaments, and accessories from the official Bambu Lab CA sto…',
    engine: 'bing',
  },
  // 18
  {
    url: 'https://bambulab.com/en/download/studio',
    title: 'Software Bambu Studio | Bambu Lab',
    snippet: 'Bambu Studio is an open-source, cutting-edge, feature-rich slicing software. It…',
    engine: 'bing',
  },
  // 19
  {
    url: 'https://bambulab.com/en/download/studio',
    title: 'Software Bambu Studio | Bambu Lab',
    snippet: 'Bambu Studio is an open-source, cutting-edge, feature-rich slicing software. It…',
    engine: 'bing',
  },
  // 20
  {
    url: 'https://makerworld.com/en/@BambuLab',
    title: 'Bambu Lab | Home - MakerWorld',
    snippet: "7 models with Maker's Supply Model Kit achieves 500 successful prints. 23 model…",
    engine: 'bing',
  },
  // 21
  {
    url: 'https://makerworld.com/en/@BambuLab',
    title: 'Bambu Lab | Home - MakerWorld',
    snippet: "7 models with Maker's Supply Model Kit achieves 500 successful prints. 23 model…",
    engine: 'bing',
  },
  // 22
  {
    url: 'https://ca.store.bambulab.com/collections/3d-printer',
    title: 'The #1 Best-Selling 3D Printer Brand - Bambu Lab CA Store',
    snippet: 'Shop the full range of Bambu Lab 3D printers. Free shipping, 30-day price prote…',
    engine: 'bing',
  },
  // 23
  {
    url: 'https://ca.store.bambulab.com/collections/3d-printer',
    title: 'The #1 Best-Selling 3D Printer Brand - Bambu Lab CA Store',
    snippet: 'Shop the full range of Bambu Lab 3D printers. Free shipping, 30-day price prote…',
    engine: 'bing',
  },
  // 24
  {
    url: 'https://www.bestbuy.ca/en-ca/collection/bambu-lab/bltb5efbf45d7a60e1c',
    title: 'Bambu Lab 3D Printers & Accessories - Best Buy Canada',
    snippet: 'Bambu Lab: A Smarter 3D Printing Ecosystem for Creators, Makers, and Innovators…',
    engine: 'bing',
  },
  // 25
  {
    url: 'https://www.bestbuy.ca/en-ca/collection/bambu-lab/bltb5efbf45d7a60e1c',
    title: 'Bambu Lab 3D Printers & Accessories - Best Buy Canada',
    snippet: 'Bambu Lab: A Smarter 3D Printing Ecosystem for Creators, Makers, and Innovators…',
    engine: 'bing',
  },
  // 26
  {
    url: 'https://3dprintingcanada.com/collections/bambu-lab-3d-printers-canada',
    title: 'Bambu Lab 3D Printers Canada',
    snippet: 'Shop Bambu Lab 3D printers in Canada from a leading Canadian reseller. Fast shi…',
    engine: 'bing',
  },
  // 27
  {
    url: 'https://3dprintingcanada.com/collections/bambu-lab-3d-printers-canada',
    title: 'Bambu Lab 3D Printers Canada',
    snippet: 'Shop Bambu Lab 3D printers in Canada from a leading Canadian reseller. Fast shi…',
    engine: 'bing',
  },
  // 28
  {
    url: 'https://us.store.bambulab.com/products/a1',
    title: 'Buy Bambu Lab A1: Full-Size Multi-Color 3D Printer for Beginners',
    snippet: 'Not only can you connect your A1 to any device you prefer through Bambu Cloud S…',
    engine: 'bing',
  },
  // 29
  {
    url: 'https://us.store.bambulab.com/products/a1',
    title: 'Buy Bambu Lab A1: Full-Size Multi-Color 3D Printer for Beginners',
    snippet: 'Not only can you connect your A1 to any device you prefer through Bambu Cloud S…',
    engine: 'bing',
  },
  // 30
  {
    url: 'https://3dprintingcanada.com/products/bambu-lab-p1s-ams-2-pro-combo',
    title: 'Bambu Lab P1S with AMS 2 Pro Combo 3D Printer',
    snippet: 'Enclosed Bambu Lab P1S 3D printer combo with AMS 2 Pro for high-temperature mat…',
    engine: 'duckduckgo',
  },
  // 31
  {
    url: 'https://3dprintingcanada.com/products/bambu-lab-p1s',
    title: 'Bambu Lab P1S 3D Printer - 3D Printing Canada',
    snippet: 'Enclosed Bambu Lab P1S 3D printer with automatic calibration, high-speed printi…',
    engine: 'duckduckgo',
  },
  // 32
  {
    url: 'https://wiki.bambulab.com/',
    title: 'Bambu Lab Wiki Homepage',
    snippet: 'Designed for beginners and advanced users alike, it offers a clear and structur…',
    engine: 'bing',
  },
  // 33
  {
    url: 'https://wiki.bambulab.com/',
    title: 'Bambu Lab Wiki Homepage',
    snippet: 'Designed for beginners and advanced users alike, it offers a clear and structur…',
    engine: 'bing',
  },
  // 34
  {
    url: 'https://us.store.bambulab.com/products/p1s',
    title: 'Buy Bambu Lab P1S: High-Speed Enclosed 3D Printer',
    snippet: 'High-speed enclosed 3D printer from the No.1 best-selling brand. 2M+ free model…',
    engine: 'duckduckgo',
  },
  // 35
  {
    url: 'https://ca.store.bambulab.com/collections/p1-series',
    title: 'P1 Series | Bambu Lab CA Store',
    snippet: 'Shop 3D printers, filaments, and accessories from the official Bambu Lab CA sto…',
    engine: 'duckduckgo',
  },
  // 36
  {
    url: 'https://www.digitmakers.ca/products/bambu-lab-p1s-combo-3d-printer',
    title: 'Bambu Lab P1S Combo 3D Printer - Digitmakers.ca',
    snippet: 'Bambu Lab 3D Printer Starter Kit Bundle Bambu Lab P1S Combo 3D Printer Product…',
    engine: 'duckduckgo',
  },
  // 37
  {
    url: 'https://bambulab.com/en-ca/p1',
    title: 'Bambu Lab P1 Series | Reliable Out-of-the-Box Performance | Bambu Lab CA',
    snippet: 'Bambu Lab P1S Well-polished and matured hardware and software based on real-wor…',
    engine: 'duckduckgo',
  },
];
