// The bundler decides which of the built files runs first. One that makes schemas before
// `@agentic-dasher/shared/no-eval` has run asks for what the pages' policy refuses (S§5.15), though the
// sources import that first (no-eval.test.tsx). So the web app is built here, in memory.
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { expect, it } from 'vitest';

it('the built app runs no-eval before every other file of the shared schemas', async () => {
  const root = fileURLToPath(new URL('..', import.meta.url));
  const built = await build({ root, logLevel: 'error', build: { write: false } });
  if (!('output' in built)) throw new Error('one build, with its files');
  const chunks = built.output.flatMap((f) => (f.type === 'chunk' ? [f] : []));
  /** The sources of a file, after those of the files it imports: the order in which they run. */
  const seen = new Set<string>();
  const run = (fileName: string | undefined): string[] => {
    const chunk = chunks.find((c) => c.fileName === fileName);
    if (chunk === undefined || seen.has(chunk.fileName)) return [];
    seen.add(chunk.fileName);
    return [...chunk.imports.flatMap(run), ...chunk.moduleIds];
  };
  const entry = chunks.find((c) => c.isEntry);
  const shared = run(entry?.fileName).filter((id) =>
    /[\\/]packages[\\/]shared[\\/]src[\\/]/.test(id),
  );
  expect(shared.length).toBeGreaterThan(2);
  expect(shared[0]).toMatch(/no-eval\.ts$/);
}, 60_000);
