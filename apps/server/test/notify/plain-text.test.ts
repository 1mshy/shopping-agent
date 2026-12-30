// A shop's text in a notice (S§5.11, S§5.15): plain text of one direction, whatever it holds. What
// needs no change is sent byte for byte as it is, a title written from right to left included.
import { describe, expect, it } from 'vitest';
import { webhookBody } from '../../src/notify/adapters/webhook.ts';
import { type AlertRecords, buildMessage, testMessage } from '../../src/notify/message.ts';
import { plainText } from '../../src/notify/plain-text.ts';

const AT = '2026-11-17T09:29:00.000Z';
const records = (listingTitle: string): AlertRecords => ({
  ...{ listingTitle, listingUrl: 'https://shop.example.ca/p', storeHost: 'shop.example.ca' },
  ...{ trustTier: 'known', currency: 'CAD', effective: 9000, sticker: 9000, observedAt: AT },
  notNew: null,
});
const alert = (title: string, now?: number) =>
  buildMessage(
    {
      ...{ id: 1, profileId: 1, key: 'k', kind: 'price_drop', createdAt: AT },
      ...{ watchId: 1, listingId: 1, observationId: 1 },
    },
    records(title),
    [],
    now,
  );
const notice = (kind: 'agent' | 'system', text: string) =>
  buildMessage(
    kind === 'agent'
      ? { id: 1, profileId: 1, key: 'k', kind, createdAt: AT, runId: 1, text }
      : { id: 1, profileId: 1, key: 'k', kind, createdAt: AT, text },
    null,
  );
/** Every character of a message's three texts, as a push and as a webhook's body. */
const written = (title: string) => {
  const m = alert(title, Date.parse(AT));
  const body = webhookBody(m) as { title: string; text: string; alert: { listingTitle: string } };
  return [m.title, m.body, body.title, body.text, body.alert.listingTitle, alert(title).title];
};

/** The code points that turn or end a line of text: every control, and the direction controls. */
const TAKEN_OUT = [
  ...Array.from({ length: 0xa0 }, (_, i) => i).filter((i) => i < 0x20 || i >= 0x7f),
  ...[0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069],
].filter((i) => i !== 0x09 && i !== 0x0a);

describe('a listing’s title in an alert', () => {
  it('holds no control character and nothing that turns the direction of the text', () => {
    for (const code of TAKEN_OUT) {
      const sign = String.fromCodePoint(code);
      for (const text of written(`Widget ${sign}10.00${sign} Pro`)) {
        expect(text.includes(sign), `U+${code.toString(16)}`).toBe(false);
      }
    }
  });

  it('keeps its words, one space where a line or a control stood', () => {
    expect(alert('Widget \u202eA\u202c \u2066B\u2069\u0007C\u2028D').title).toBe(
      'Price alert: Widget A B C D',
    );
  });

  it('is cut to its length after that, not before', () => {
    const word = 'x'.repeat(100);
    expect(alert(`\u202e${word}\u202c`).title).toBe(`Price alert: ${word}`);
  });

  it('is sent as it is where it holds none of them', () => {
    for (const title of [
      'Sony WH-1000XM5 Wireless Noise Cancelling Headphones, Black',
      'אוזניות Sony WH-1000XM5 שחור',
      'سماعات سوني \u200fWH-1000XM5\u200f أسود',
      'هدفون بی\u200cسیم سونی',
      'Famille 👨\u200d👩\u200d👧, « été » – 5\u00a0% · 日本語 ไทย\u200bไทย',
    ]) {
      const m = alert(title, Date.parse(AT));
      expect(m.title).toBe(`Price alert: ${title.replace(/\s+/g, ' ')}`);
      expect((webhookBody(m) as { alert: { listingTitle: string } }).alert.listingTitle).toBe(
        title,
      );
    }
  });
});

describe('the text of a notice', () => {
  it('keeps its lines and loses the same characters', () => {
    for (const kind of ['agent', 'system'] as const) {
      expect(notice(kind, 'One\n\tTwo').body).toBe('One\n\tTwo');
      expect(notice(kind, 'One \u202eowT\u202c\u001b[31m\nThree').body).toBe('One owT [31m\nThree');
    }
  });

  it('the name of a channel in a test message is plain too', () => {
    expect(testMessage('Pho\u202ene', AT).body).toContain('the channel "Phone"');
  });

  it('is the same text again when it is made plain twice', () => {
    const odd = String.fromCodePoint(...TAKEN_OUT, 0x61, 0x5d0);
    expect(plainText(plainText(odd))).toBe(plainText(odd));
  });
});
