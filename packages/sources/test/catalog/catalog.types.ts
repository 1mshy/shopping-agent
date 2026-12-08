// Compile-time checks (tsc only): what the types refuse. Each `@ts-expect-error` fails the
// typecheck if the line below it ever compiles.

import type { Fetcher } from '@agentic-dasher/fetch';
import type { Money, PriceObservation } from '@agentic-dasher/shared';
import type { ListingRead } from '../../src/index.ts';
import {
  type CatalogFetchRequest,
  type CatalogLead,
  type CatalogPriceHint,
  type CatalogPriceReading,
  type CatalogSearchRequest,
  type CatalogSource,
  type CatalogSourceConfig,
  UserSearchTicket,
} from '../../src/index.ts';

declare const source: CatalogSource;
declare const request: CatalogSearchRequest;
declare const lead: CatalogLead;
declare const hint: CatalogPriceHint;
declare const reading: CatalogPriceReading;

// The job-path refusal: a search needs a ticket, and only `UserSearchTicket.issue` makes one.
// @ts-expect-error no ticket
void source.search(request);
// @ts-expect-error an object literal is not a ticket
void source.search(request, { searchRunId: 'r', runType: 'fast_search', deadline: 1 });
// @ts-expect-error the constructor is private
new UserSearchTicket({ trigger: 'user', searchRunId: 'r', runType: 'fast_search', deadline: 1 });
const scheduled = {
  trigger: 'scheduled',
  searchRunId: 'r',
  runType: 'fast_search',
  deadline: 1,
} as const;
const job = {
  trigger: 'user',
  searchRunId: 'r',
  runType: 'recommendation_job',
  deadline: 1,
} as const;
// @ts-expect-error a scheduled trigger is not a user
UserSearchTicket.issue(scheduled);
// @ts-expect-error a recommendation job is not a search a person started
UserSearchTicket.issue(job);

// Leads, not prices: nothing the Catalog gives passes where a price or a read is expected.
// @ts-expect-error a price hint is not Money
const m1: Money = hint;
// @ts-expect-error nor is what it reads while fresh
const m2: Money = reading;
// @ts-expect-error a lead is not an observation
const o1: PriceObservation = lead;
// @ts-expect-error a lead is not a read at the shop
const r1: ListingRead = lead;
// @ts-expect-error a lead is never verified
const v1: { verified: true } = lead;
// @ts-expect-error a lead has no sticker price to show
void lead.sticker;

// No default currency: the market's currency is required.
// @ts-expect-error the currency is missing
const q1: CatalogSearchRequest = { ...request, market: { country: 'CA', language: 'en-CA' } };

// The project's fetcher is the transport as it is: no wrapper, no cast.
declare const fetcher: Fetcher;
const bound: CatalogSourceConfig = { fetcher };
// @ts-expect-error the request names no method, headers or body: packages/fetch builds them
const sneaky: CatalogFetchRequest = { ...({} as CatalogFetchRequest), body: '{}' };

void [m1, m2, o1, r1, v1, q1, bound, sneaky];
