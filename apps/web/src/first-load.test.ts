// The app's first load holds neither the chat (S§5.12) nor the review queue (S§5.16): the code of each
// is reached from main.tsx only through the `import()` of its route. Read from the sources' own import statements, as the bundler follows
// them; type-only imports are gone before it looks.
import { expect, it } from 'vitest';

const sources: Record<string, string> = import.meta.glob('./**/*.{ts,tsx}', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const STATIC = /^(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?'(\.[^']+)'/gm;
const LAZY = /\bimport\('(\.[^']+)'\)/g;

const imports = (file: string, statement: RegExp) =>
  [...(sources[file] ?? '').matchAll(statement)].map((m) => {
    const { pathname } = new URL(m[1] ?? '', `file:///${file.slice(2)}`);
    return `.${pathname}`;
  });

function reached(from: string): Set<string> {
  const seen = new Set([from]);
  // A Set hands out what is added while it is walked.
  for (const file of seen) for (const next of imports(file, STATIC)) seen.add(next);
  return seen;
}
const ofChat = (file: string) => file.startsWith('./chat/') || file.startsWith('./views/chat/');
const ofReview = (file: string) =>
  file.startsWith('./review/') || file.startsWith('./views/review/');

it('reaches no file of the chat from main.tsx but by the import() of its route', () => {
  const first = reached('./main.tsx');
  // The walk sees the app at all, through more than one step.
  for (const file of ['./App.tsx', './views/search/RunView.tsx', './search/follow.ts']) {
    expect(first).toContain(file);
  }
  expect([...first].filter(ofChat)).toEqual([]);
  expect([...first].flatMap((file) => imports(file, LAZY)).filter(ofChat)).toEqual([
    './views/chat/ChatView.tsx',
  ]);
  expect(reached('./views/chat/ChatView.tsx')).toContain('./chat/conversation.ts');
});

it('reaches no file of the review queue from main.tsx but by the import() of its route', () => {
  const first = reached('./main.tsx');
  expect([...first].filter(ofReview)).toEqual([]);
  expect([...first].flatMap((file) => imports(file, LAZY)).filter(ofReview)).toEqual([
    './views/review/ReviewView.tsx',
  ]);
  expect(reached('./views/review/ReviewView.tsx')).toContain('./review/words.ts');
});
