// Scripted shops and a scripted search engine. The shops are the runtime's own injection point (its
// `network`), so the guard, the pacing, the playbook and the real readers run over them and nothing
// leaves the machine; the engine is a SearXNG on 127.0.0.1, which the search service may ask.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HttpNetwork } from '../../../packages/fetch/src/index.ts';

/** A public address, so the guard lets it pass; nothing is ever sent to it. */
const ADDRESS = '93.184.215.14';

export interface Product {
  readonly title: string;
  readonly brand: string;
  readonly mpn: string;
  /** As the page states it: `100.00`. */
  price: string;
}

const pageOf = (p: Product): string => {
  const data = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.title,
    brand: { '@type': 'Brand', name: p.brand },
    mpn: p.mpn,
    offers: {
      '@type': 'Offer',
      price: p.price,
      priceCurrency: 'CAD',
      availability: 'https://schema.org/InStock',
      itemCondition: 'https://schema.org/NewCondition',
    },
  };
  return `<!DOCTYPE html><html lang="en"><head><title>${p.title}</title><script type="application/ld+json">${JSON.stringify(data)}</script></head><body><h1>${p.title}</h1><p>${'Words of the shop about it. '.repeat(40)}</p></body></html>`;
};

export interface Shops {
  readonly network: HttpNetwork;
  /** By address; change a price to change what the next read sees. */
  readonly pages: Map<string, Product>;
  /** Every address asked for, in order. */
  readonly asked: string[];
}

export function createShops(pages: Readonly<Record<string, Product>>): Shops {
  const held = new Map(Object.entries(pages));
  const asked: string[] = [];
  const reply = (status: number, html: string) => ({
    status,
    headers: [['content-type', 'text/html; charset=utf-8']] as const,
    location: undefined,
    contentLength: null,
    body: (async function* () {
      yield new TextEncoder().encode(html);
    })(),
  });
  return {
    pages: held,
    asked,
    network: {
      open: () => ({
        lookup: async () => [ADDRESS],
        exchange: async (_address, _port, url) => {
          asked.push(url);
          const product = held.get(url);
          return product === undefined
            ? reply(404, '<!DOCTYPE html><title>Not found</title><p>No such page.</p>')
            : reply(200, pageOf(product));
        },
      }),
    },
  };
}

export interface Engine {
  readonly url: string;
  close(): Promise<void>;
}

/** A SearXNG that answers every query with the same links. */
export async function startEngine(
  links: readonly { url: string; title: string }[],
): Promise<Engine> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const engine = url.searchParams.get('engines')?.split(',')[0] ?? 'duckduckgo';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        query: url.searchParams.get('q'),
        results: links.map((l) => ({ ...l, content: '', engine, engines: [engine] })),
        unresponsive_engines: [],
      }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
