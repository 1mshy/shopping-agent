// "No Catalog payload written to the product database" (S§5.3), pinned on the module itself: what
// it loads at run time, what it exports, and what happens when a result is serialised.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as sources from '../../src/index.ts';
import { type CatalogLead, CatalogPriceHint } from '../../src/index.ts';
import { catalog, LINK_A, product, scripted, searchReply } from './fixtures.ts';

/** One lead with a price, from a search, and the outcome that carried it. */
async function oneLead() {
  const { door } = scripted({
    body: searchReply([
      product('a', 'Crew Sock', [
        {
          url: LINK_A,
          amount: 1899,
          seller: { name: 'Merino Co.', domain: 'merino-co.example' },
        },
      ]),
    ]),
  });
  const outcome = await catalog(door).once();
  if (outcome.kind !== 'leads') throw new Error('expected leads');
  return [outcome.leads[0] as CatalogLead, outcome] as const;
}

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
  const names = [...files].map((f) => relative(SRC, f).split('\\').join('/'));
  return { files: names.sort(), packages: [...packages].sort() };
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
    const [lead, outcome] = await oneLead();
    expect(lead.price?.at()).not.toBeNull();
    for (const value of [lead, outcome.leads, lead.price, outcome, { rows: outcome.leads }]) {
      expect(() => JSON.stringify(value)).toThrow(/never serialised/);
    }
  });

  describe('a lead does not serialise by accident: a copy carries no Catalog data', () => {
    // What would leak: the title, the outbound link, the seller, the price.
    const leaks = /Crew Sock|merino-co|Merino Co|1899|shopify_global_catalog/;

    it('a spread, of the lead and of the lead `withoutPrice()` returns', async () => {
      const [lead] = await oneLead();
      for (const copy of [{ ...lead }, { ...lead.withoutPrice() }]) {
        expect(Object.keys(copy)).toEqual([]);
        expect(JSON.stringify(copy)).not.toMatch(leaks);
      }
    });

    it('a rest-destructure', async () => {
      const [lead, outcome] = await oneLead();
      const { price: _price, ...rest } = lead;
      expect(JSON.stringify(rest)).not.toMatch(leaks);
      expect(JSON.stringify(outcome.leads.map(({ price: _p, ...l }) => l))).not.toMatch(leaks);
    });

    it('a structuredClone', async () => {
      const [lead] = await oneLead();
      const clone = structuredClone(lead);
      expect(JSON.stringify(clone)).not.toMatch(leaks);
      expect(clone).not.toBeInstanceOf(sources.CatalogLead);
    });

    it('util.inspect, as console.log prints it', async () => {
      const [lead, outcome] = await oneLead();
      for (const value of [lead, lead.price, outcome]) {
        expect(inspect(value, { depth: 10, showHidden: true })).not.toMatch(leaks);
      }
      expect(inspect(lead)).toBe('CatalogLead [Shopify Catalog lead, not shown]');
    });

    it('a price hint copies to nothing, and its figures are only read by asking', async () => {
      const [lead] = await oneLead();
      const hint = lead.price as CatalogPriceHint;
      expect(hint).toBeInstanceOf(CatalogPriceHint);
      expect(JSON.stringify({ ...hint })).toBe('{}');
      expect(JSON.stringify(structuredClone(hint))).toBe('{}');
      expect(hint.at()).toMatchObject({ unverifiedMinor: 1899 });
    });

    it('reading a field is a deliberate property access', async () => {
      const [lead] = await oneLead();
      expect(lead.title).toBe('Crew Sock');
      expect(lead.outboundUrl).toBe(LINK_A);
      expect(lead.withoutPrice()).not.toBe(lead);
      expect(lead.withoutPrice().title).toBe('Crew Sock');
      expect(lead.withoutPrice().price).toBeNull();
    });
  });

  it('keeps a lead and its hint frozen', async () => {
    const [, outcome] = await oneLead();
    const [lead] = outcome.leads;
    expect(Object.isFrozen(lead)).toBe(true);
    expect(Object.isFrozen(lead?.shop)).toBe(true);
    expect(Object.isFrozen(lead?.price)).toBe(true);
    expect(() => {
      (lead as { verified: boolean }).verified = true;
    }).toThrow(TypeError);
  });
});

// "Never called from watches, sweeps or scheduled jobs" holds by composition: one fetcher is built
// and its door claimed at the composition root, and only there is the source (and its ticket
// issuer) made. Not a defence against hostile code in the process; a check that the project's own
// code does not reach the Catalog by convenience.
describe('who may claim the door and build the source', () => {
  const ROOT = resolve(SRC, '../../..');
  const NAMES = /\b(?:claimGlobalCatalogDoor|createCatalogSource)\b/;
  const ALLOWED_DIRS = ['packages/fetch/src/', 'packages/sources/src/catalog/'];
  const ALLOWED_FILES = [
    'packages/fetch/src/index.ts',
    'packages/sources/src/index.ts',
    // The one composition file; it references neither today.
    'apps/server/src/runtime.ts',
  ];
  const CODE = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;

  /** Every code file under `apps/*\/src` and `packages/*\/src`, relative to the repository root. */
  function sourceFiles(): string[] {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules') walk(path);
        } else if (entry.isFile() && CODE.test(entry.name)) {
          files.push(relative(ROOT, path).split('\\').join('/'));
        }
      }
    };
    for (const group of ['apps', 'packages']) {
      for (const entry of readdirSync(join(ROOT, group), { withFileTypes: true })) {
        const src = join(ROOT, group, entry.name, 'src');
        if (entry.isDirectory() && existsSync(src)) walk(src);
      }
    }
    return files;
  }

  it('references claimGlobalCatalogDoor and createCatalogSource only where allowed', () => {
    const files = sourceFiles();
    // The walk sees the whole tree, the defining modules included.
    expect(files).toContain('packages/fetch/src/fetcher/fetcher.ts');
    expect(files).toContain('packages/sources/src/catalog/source.ts');
    expect(files).toContain('apps/server/src/runtime.ts');
    const referencing = files.filter((f) => NAMES.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(referencing).toContain('packages/fetch/src/fetcher/fetcher.ts');
    expect(referencing).toContain('packages/sources/src/catalog/source.ts');
    const outside = referencing.filter(
      (f) => !ALLOWED_FILES.includes(f) && !ALLOWED_DIRS.some((dir) => f.startsWith(dir)),
    );
    expect(outside).toEqual([]);
  });
});
