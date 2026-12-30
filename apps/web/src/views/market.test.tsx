// @vitest-environment jsdom
// The market step: a country typed out in full is refused whole, never cut to another country's code,
// and a refused code is told in plain words with what to type instead.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocaleStep } from './Locale.tsx';

let root: Root;
let sent: string[];
/** What each PUT is answered, by the setting's name. */
let refuses: Record<string, () => Response>;
const done = vi.fn();
const invalid = () =>
  Response.json({ error: { code: 'invalid', message: 'invalid value' } }, { status: 400 });

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sent = [];
  refuses = {};
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    if (init.method === 'GET') return Response.json({ settings: [] });
    sent.push(`${url} ${init.body}`);
    return refuses[url.split('.')[1] ?? '']?.() ?? Response.json({});
  });
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
  await act(async () => root.render(<LocaleStep onDone={done} />));
});
afterEach(async () => {
  await act(async () => root.unmount());
  done.mockReset();
  vi.unstubAllGlobals();
});

const field = (id: string) => document.querySelector(`#${id}`) as HTMLInputElement;
async function save(country: string, currency: string, language: string) {
  await act(async () => {
    for (const [id, value] of Object.entries({ country, currency, language })) {
      const put = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      put?.call(field(id), value);
      field(id).dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await act(async () => {
    document
      .querySelector('form')
      ?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}
const alert = () => document.querySelector('[role="alert"]')?.textContent;

it('sends a country as it was typed: "Germany" is not GE, Georgia', async () => {
  // jsdom, as a browser, cuts only what a person types: the attribute is what does it.
  expect(field('country').maxLength).toBe(-1);
  refuses = { country: invalid };
  await save('Germany', 'EUR', 'de');
  expect(sent).toEqual(['/api/settings/market.country {"value":"GERMANY"}']);
  expect(done).not.toHaveBeenCalled();
});

it.each([
  [
    'country',
    ['USA', 'DOL', 'x_y'],
    '“USA” is not a country code. Type its two letters, such as US, CA or DE (the United Kingdom is GB).',
  ],
  [
    'currency',
    ['US', 'dol', 'x_y'],
    '“dol” is not a currency code. Press one above, or type its three letters, such as USD, CAD or EUR.',
  ],
  [
    'language',
    ['US', 'USD', ' x_y '],
    '“x_y” is not a language code. Type one such as en, fr-CA or de.',
  ],
] as const)('says what to type where the %s is refused', async (name, [a, b, c], words) => {
  refuses = { [name]: invalid };
  await save(a, b, c);
  expect(alert()).toBe(words);
  expect(done).not.toHaveBeenCalled();
});

it('keeps the words of any other failure, and goes on where there is none', async () => {
  refuses = {
    country: () =>
      Response.json({ error: { code: 'internal', message: 'the disk is full' } }, { status: 500 }),
  };
  await save('US', 'USD', 'en');
  expect(alert()).toBe('Country (ISO 3166-1 alpha-2, e.g. DE, CA, US): the disk is full');
  refuses = {};
  await save('US', 'USD', 'en');
  expect(alert()).toBe('');
  expect(done).toHaveBeenCalledTimes(1);
});
