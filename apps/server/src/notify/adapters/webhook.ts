// The generic webhook (S§5.11): one POST of a versioned JSON body. 2xx is acceptance.
//
// Body, version 1 (a receiver should check `schema` and `version`, and ignore keys it does not
// know; a later version adds keys or bumps `version`):
//
//   {
//     "schema": "agentic-dasher.notification",
//     "version": 1,
//     "test": false,                       // true for a Test button send
//     "event": { "key": "price_drop:watch:1:observation:9", "kind": "price_drop",
//                "createdAt": "2026-11-17T09:30:00.000Z" },
//     "title": "Price alert: Sony WH-1000XM5 …",
//     "text": "…plain text, the same as the push body…",
//     "url": "https://shop.example.ca/products/…" | null,
//     "alert": {                           // null unless kind is price_drop, restock, new_listing
//       "watchId": 1, "listingId": 1, "observationId": 9,
//       "listingTitle": "…", "storeHost": "shop.example.ca",
//       "price": { "amountMinor": 44999, "currency": "CAD" } | null,
//       "sticker": { "amountMinor": 49999, "currency": "CAD" } | null,
//       "observedAt": "2026-11-17T09:29:00.000Z",   // when the price was read (added in version 1)
//       "laterRead": {                   // optional (added in version 1): the listing's last read,
//                                        // where it said something else; `price` is then past
//         "price": { "amountMinor": 47999, "currency": "CAD" } | null,
//         "availability": "in" | "out" | "unknown",   // unknown: not confirmed, whatever it said
//         "condition": "new" | "open_box" | "refurbished" | "used" | "for_parts" | null,
//         "fitsWatch": true | false,     // always there; false: the watch does not take goods of
//                                        // this condition, so `price` is no deal of it
//         "observedAt": "2026-11-17T09:59:00.000Z"    // a page found gone: null, "unknown", when
//       },
//       "labels": ["caution" | "unconfirmed", …]
//     }
//   }
//
// Amounts are integer minor units with their ISO 4217 currency, never converted (S§2.2).
// Headers: `Content-Type: application/json`; `Idempotency-Key: <event key>:<channel id>`, stable
// across retries, because delivery is at least once and a receiver may see a message twice; the
// secret, when one is set, in the configured header (default `X-Agentic-Dasher-Secret`).
// The words, and `laterRead`, can differ between two tries under one key, since they say what is so
// when each is sent: a receiver should tell a repeat by the key alone, never by comparing bodies. One
// that refuses a changed body under a known key (422) loses the alert to this channel.
import type { WebhookConfig } from '../config.ts';
import { postOnce } from './http.ts';
import type { ChannelAdapter, NotifyMessage } from './types.ts';

export const WEBHOOK_SCHEMA = 'agentic-dasher.notification';
export const WEBHOOK_VERSION = 1;

export function webhookBody(message: NotifyMessage): Record<string, unknown> {
  const a = message.alert;
  return {
    schema: WEBHOOK_SCHEMA,
    version: WEBHOOK_VERSION,
    test: message.kind === 'test',
    event: { key: message.eventKey, kind: message.kind, createdAt: message.createdAt },
    title: message.title,
    text: message.body,
    url: message.url,
    alert:
      a === null
        ? null
        : {
            watchId: a.watchId,
            listingId: a.listingId,
            observationId: a.observationId,
            listingTitle: a.listingTitle,
            storeHost: a.storeHost,
            price: a.price,
            sticker: a.sticker,
            observedAt: a.observedAt,
            ...(a.laterRead === undefined ? {} : { laterRead: a.laterRead }),
            labels: a.labels,
          },
  };
}

export const webhookAdapter: ChannelAdapter<WebhookConfig> = {
  type: 'webhook',
  send(message, target, context) {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'idempotency-key': `${message.eventKey}:${target.id}`,
    };
    if (target.secret !== null) headers[target.config.secretHeader.toLowerCase()] = target.secret;
    // The target is the owner's configured URL (see http.ts), never a URL from the message.
    return postOnce(
      {
        url: target.config.url,
        headers,
        body: JSON.stringify(webhookBody(message)),
        secrets: [target.secret],
      },
      context,
    );
  },
};
