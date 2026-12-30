// @vitest-environment jsdom
// The app's pages allow no code made from text (S§5.15), so the app never tries to make any: not
// where it starts, and not where it reads an answer with the shared schemas.
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it('starts, and reads an answer, without making code from text', async () => {
  const made: unknown[][] = [];
  vi.stubGlobal(
    'Function',
    new Proxy(Function, {
      construct(target, args) {
        made.push(args);
        return Reflect.construct(target, args);
      },
    }),
  );
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  document.body.innerHTML = '<div id="root"></div>';
  await import('./main.tsx');
  const { AuthStatusResponse } = await import('@agentic-dasher/shared');
  const status = { passwordSet: true, signedIn: false };
  expect(AuthStatusResponse.parse(status)).toEqual(status);
  expect(made).toEqual([]);
});
