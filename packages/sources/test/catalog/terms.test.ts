// "No Catalog payload written to the product database" (S§5.3), pinned on the module itself: what
// it loads at run time, what it exports, and what happens when a result is serialised.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as sources from '../../src/index.ts';
import { createCatalogSource } from '../../src/index.ts';
import { clock, product, scripted, searchReply, searchRequest, T0, ticket } from './fixtures.ts';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const CATALOG = join(SRC, 'catalog');

interface Import {
  readonly specifier: string;
  readonly typeOnly: boolean;
}

/** Every import and re-export of a file, and whether it is erased at run time. */
function importsOf(file: string): Import[] {
  const text = readFileSync(file, 'utf8');
  const found: Import[] = [];
  const statement = /^\s*(import|export)\s+(type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
  for (const m of text.matchAll(statement)) {
    found.push({ specifier: m[3] as string, typeOnly: m[2] !== undefined });
  }
  for (const m of text.matchAll(/\bimport\s*\(\s*['"`]([^'"`]+)/g)) {
    found.push({ specifier: m[1] as string, typeOnly: false });
  }
  for (const m of text.matchAll(/\brequire\s*\(/g))
    found.push({ specifier: m[0], typeOnly: false });
  return found;
}

/** The files the catalog module loads at run time, following relative imports. */
function runtimeGraph(): { files: string[]; packages: string[] } {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = readdirSync(CATALOG).map((f) => join(CATALOG, f));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (files.has(file)) continue;
    files.add(file);
    for (const { specifier, typeOnly } of importsOf(file)) {
      if (typeOnly) continue;
      if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier));
      else packages.add(specifier);
    }
  }
  return { files: [...files].map((f) => relative(SRC, f)).sort(), packages: [...packages].sort() };
}

describe('no Catalog payload is persisted', () => {
  it('loads no database, file, process or network module at run time', () => {
    const { files, packages } = runtimeGraph();
    // Only zod schemas from packages/shared; packages/fetch (which loads the database) is types only.
    expect(packages).toEqual(['@agentic-dasher/shared']);
    expect(files).toEqual([
      'catalog/cache.ts',
      'catalog/index.ts',
      'catalog/lead.ts',
      'catalog/source.ts',
      'catalog/ticket.ts',
      'catalog/wire.ts',
      'platform/json.ts',
    ]);
    const shared = JSON.parse(readFileSync(join(SRC, '../../shared/package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(shared.dependencies)).toEqual(['zod']);
    for (const file of files) {
      const text = readFileSync(join(SRC, file), 'utf8');
      expect(text, file).not.toMatch(/@agentic-dasher\/db|drizzle|sqlite|node:fs|localStorage/);
      // The adapter reaches the network only through the transport it is given.
      expect(text, file).not.toMatch(/(?<![\w.])fetch\s*\(|XMLHttpRequest|node:http|WebSocket/);
    }
  });

  it('exports nothing that writes, saves, dumps or serialises a result', () => {
    const names = Object.keys(sources).filter((n) => /catalog|lead|ticket/i.test(n));
    expect(names.length).toBeGreaterThan(5);
    for (const name of names) {
      expect(name).not.toMatch(/serial|persist|save|store|write|dump|export|json|record/i);
    }
  });

  it('refuses to serialise a lead, a list of leads, a price hint or an outcome holding them', async () => {
    const c = clock();
    const { transport } = scripted({
      body: searchReply([product('a', 'Crew Sock', [{ amount: 1899 }])]),
    });
    const outcome = await createCatalogSource({ transport, now: c.now }).search(
      searchRequest(c.now()),
      ticket(c.now()),
    );
    if (outcome.kind !== 'leads') throw new Error('expected leads');
    const [lead] = outcome.leads;
    expect(lead?.price?.at(T0)).not.toBeNull();
    for (const value of [lead, outcome.leads, lead?.price, outcome, { rows: outcome.leads }]) {
      expect(() => JSON.stringify(value)).toThrow(/never serialised/);
    }
  });

  it('keeps a lead and its hint frozen', async () => {
    const c = clock();
    const { transport } = scripted({ body: searchReply([product('a', 'Sock', [{}])]) });
    const outcome = await createCatalogSource({ transport, now: c.now }).search(
      searchRequest(c.now()),
      ticket(c.now()),
    );
    if (outcome.kind !== 'leads') throw new Error('expected leads');
    const [lead] = outcome.leads;
    expect(Object.isFrozen(lead)).toBe(true);
    expect(Object.isFrozen(lead?.shop)).toBe(true);
    expect(Object.isFrozen(lead?.price)).toBe(true);
    expect(() => {
      (lead as { verified: boolean }).verified = true;
    }).toThrow(TypeError);
  });
});
