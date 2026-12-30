// @vitest-environment jsdom
// The app's pages allow no code made from text (S§5.15), so the app never tries to make any: not
// where it starts, and not where it reads an answer with the shared schemas.
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { t } from './strings.ts';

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
  // Drawn to its end here, so that nothing of it is left to run once the test is over.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await act(async () => {
    await import('./main.tsx');
  });
  expect(document.body.textContent).toContain(t.loading);
  const { AuthStatusResponse } = await import('@agentic-dasher/shared');
  const status = { passwordSet: true, signedIn: false };
  expect(AuthStatusResponse.parse(status)).toEqual(status);
  expect(made).toEqual([]);
});
