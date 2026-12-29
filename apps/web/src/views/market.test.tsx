// @vitest-environment jsdom
// The market step: a country typed out in full is refused whole, never cut to another country's code.
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { LocaleStep } from './Locale.tsx';

afterEach(() => vi.unstubAllGlobals());

it('sends a country as it was typed, and shows the refusal ("Germany" is not GE, Georgia)', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    if (init.method === 'GET') return Response.json({ settings: [] });
    sent.push(`${url} ${init.body}`);
    return Response.json(
      { error: { code: 'invalid', message: 'invalid value for market.country' } },
      { status: 400 },
    );
  });
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  const root = createRoot(place);
  const done = vi.fn();
  await act(async () => root.render(<LocaleStep onDone={done} />));
  const country = document.querySelector('#country') as HTMLInputElement;
  // jsdom, as a browser, cuts only what a person types: the attribute is what does it.
  expect(country.maxLength).toBe(-1);
  await act(async () => {
    const put = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    put?.call(country, 'Germany');
    country.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => {
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(sent).toEqual(['/api/settings/market.country {"value":"GERMANY"}']);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('invalid value');
  expect(done).not.toHaveBeenCalled();
  await act(async () => root.unmount());
});
