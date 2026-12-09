// S§3.3 and S§5.7: the SDK sits behind one module, so it can be swapped for raw fetch.
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));

describe('@anthropic-ai/sdk', () => {
  it('is imported by anthropic/transport.ts and nothing else in packages/llm/src', async () => {
    const files = (await readdir(SRC, { recursive: true })).filter((f) => f.endsWith('.ts'));
    const importers: string[] = [];
    for (const file of files) {
      const text = await readFile(join(SRC, file), 'utf8');
      if (/from\s+['"]@anthropic-ai\/sdk|import\(\s*['"]@anthropic-ai\/sdk/.test(text)) {
        importers.push(file.split('\\').join('/'));
      }
    }
    expect(importers).toEqual(['anthropic/transport.ts']);
  });
});
