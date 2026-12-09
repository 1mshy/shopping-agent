// Compile-time checks (tsc only): what the types refuse. Each `@ts-expect-error` fails the
// typecheck if the line below it ever compiles.

import type { Fetcher, GlobalCatalogDoor } from '@agentic-dasher/fetch';
import type { Money, PriceObservation } from '@agentic-dasher/shared';
import type {
  CatalogDoorRequest,
  CatalogLead,
  CatalogPriceHint,
  CatalogPriceReading,
  CatalogSearchRequest,
  CatalogSource,
  CatalogSourceConfig,
  CatalogTicketIssuer,
  ListingRead,
  UserSearchTicket,
} from '../../src/index.ts';
import * as sources from '../../src/index.ts';

declare const source: CatalogSource;
declare const issuer: CatalogTicketIssuer;
declare const request: CatalogSearchRequest;
declare const lead: CatalogLead;
declare const hint: CatalogPriceHint;
declare const reading: CatalogPriceReading;
declare const ticket: UserSearchTicket;

// The job-path refusal: a search needs a ticket, and only the source's issuer makes one.
// @ts-expect-error no ticket
void source.search(request);
// @ts-expect-error an object literal is not a ticket
void source.search(request, { searchRunId: 'r', runType: 'fast_search', deadline: 1 });
// @ts-expect-error a structural copy is not a ticket either
void source.search(request, { ...ticket });
// @ts-expect-error no constructor or static is exported: the ticket is a type only
void sources.UserSearchTicket;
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
const user = { trigger: 'user', searchRunId: 'r', runType: 'fast_search', deadline: 1 } as const;
// @ts-expect-error a scheduled trigger is not a user
issuer.issue(scheduled);
// @ts-expect-error a recommendation job is not a search a person started
issuer.issue(job);
// @ts-expect-error the issuer takes no time from its caller
issuer.issue(user, 0);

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
// @ts-expect-error the hold takes no time from its caller
void hint.at(0);

// No default currency: the market's currency is required.
// @ts-expect-error the currency is missing
const q1: CatalogSearchRequest = { ...request, market: { country: 'CA', language: 'en-CA' } };

// The Catalog is reached through packages/fetch's door as it is: no wrapper, no cast. The project's
// fetcher is not a door.
declare const door: GlobalCatalogDoor;
declare const fetcher: Fetcher;
const bound: CatalogSourceConfig = { door };
// @ts-expect-error a Fetcher is not the Global Catalog door
const raw: CatalogSourceConfig = { door: fetcher };
// @ts-expect-error the request names no URL, method, headers or body: packages/fetch builds them
const sneaky: CatalogDoorRequest = { ...({} as CatalogDoorRequest), body: '{}' };
// @ts-expect-error the fetcher's own request has no Global Catalog field
void fetcher.get({ ...({} as Parameters<Fetcher['get']>[0]), globalCatalogSearch: {} });

void [m1, m2, o1, r1, v1, q1, bound, raw, sneaky];
