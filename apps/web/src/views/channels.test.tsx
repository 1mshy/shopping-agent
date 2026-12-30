// @vitest-environment jsdom
// A notification channel's form (S§5.12, S§5.13): the stored credential goes with the server it was
// given for, and the form says so before a Save and the channel's card after it.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { t } from '../strings.ts';
import { type Channel, ChannelRow } from './Channels.tsx';

const STORED: Channel = {
  ...{ id: 3, name: 'Phone', type: 'ntfy', enabled: true, removedAt: null, hasSecret: true },
  config: { serverUrl: 'https://ntfy.example.org', topic: 'deals' },
};
const WARNED = t.channelSecretOtherServer('https://ntfy.example.org');
let root: Root;
let shown: Channel;
let sent: unknown[];
let answer: Channel;

const draw = () =>
  root.render(
    <ChannelRow
      channel={shown}
      changed={(next) => {
        shown = next;
        draw();
      }}
    />,
  );
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  sent = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ channel: answer });
  });
  await open(STORED);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function open(channel: Channel) {
  shown = channel;
  const place = document.createElement('div');
  document.body.replaceChildren(place);
  root = createRoot(place);
  await act(async () => draw());
  await press(t.editChannel);
}
const press = (name: string) =>
  act(async () => {
    [...document.querySelectorAll('button')].find((b) => b.textContent === name)?.click();
  });
const type = (name: string, value: string) =>
  act(async () => {
    const field = document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
    if (field === null) throw new Error(`no field ${name}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const says = (text: string) => document.body.textContent?.includes(text);

it('says so as soon as the address typed is on another server', async () => {
  expect(says(t.keepChannelSecret)).toBe(true);
  expect(says(WARNED)).toBe(false);
  await type('url', 'https://ntfy.example.org/base');
  expect(says(WARNED)).toBe(false);
  await type('url', 'https://ntfy.example.net');
  expect(says(WARNED)).toBe(true);
  // Half an address is none yet: nothing is said of it.
  await type('url', 'https:');
  expect(says(WARNED)).toBe(false);
  await type('url', 'https://ntfy.example.net');
  // The credential to go with it is typed: there is nothing left to say.
  await type('secret', 'tk_new');
  expect(says(WARNED)).toBe(false);
  await type('secret', '');
  expect(says(WARNED)).toBe(true);
});

it('says nothing of it for a channel that holds no credential', async () => {
  await act(async () => root.unmount());
  await open({ ...STORED, hasSecret: false });
  await type('url', 'https://ntfy.example.net');
  expect(says(WARNED)).toBe(false);
});

it('the card says after the Save that it has to be given again, until it is', async () => {
  const moved = { ...STORED.config, serverUrl: 'https://ntfy.example.net' };
  answer = { ...STORED, config: moved, hasSecret: false, secretCleared: true };
  await type('url', moved.serverUrl);
  await press(t.save);
  expect(sent).toEqual([{ name: 'Phone', config: moved }]);
  expect(document.querySelector('form')).toBeNull();
  const told = [...document.querySelectorAll('[role="status"]')].map((e) => e.textContent);
  expect(told).toContain(t.channelSecretCleared);

  answer = { ...STORED, config: moved };
  await press(t.editChannel);
  await type('secret', 'tk_new');
  await press(t.save);
  expect(sent.at(-1)).toMatchObject({ secret: 'tk_new' });
  expect(says(t.channelSecretCleared)).toBe(false);
});
