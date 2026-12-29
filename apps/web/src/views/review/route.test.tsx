// The review queue's address, and the way to it.
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { hashOf, viewFromHash } from '../../App.tsx';
import { DiagnosticsView } from '../Settings.tsx';

it('has an address for the list and one for each file, and takes no other id', () => {
  const file = { name: 'review', id: '0123456789abcdef' } as const;
  expect(viewFromHash('#/review')).toEqual({ name: 'review', id: null });
  expect(viewFromHash('#/review/0123456789abcdef')).toEqual(file);
  for (const id of ['', '12', '0123456789ABCDEF', '../../auth/logout', '0123456789abcdef0']) {
    expect(viewFromHash(`#/review/${id}`), id).toEqual({ name: 'review', id: null });
  }
  expect(hashOf(file)).toBe('#/review/0123456789abcdef');
  expect(hashOf({ name: 'review', id: null })).toBe('#/review');
});

it('is linked from Diagnostics', () => {
  expect(renderToStaticMarkup(<DiagnosticsView />)).toContain('<a href="#/review">');
});
