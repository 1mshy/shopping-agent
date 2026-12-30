// The Shopify Global Catalog lead source (S§5.3); see source.ts. What is not exported here
// (the ticket book, the reply reader, the cache) stays inside the module.
export type { CatalogReturned } from './cache.ts';
export {
  CATALOG_METADATA_HOLD_MS,
  CATALOG_PRICE_HOLD_MS,
  type CatalogIdentifiers,
  CatalogLead,
  CatalogPriceHint,
  type CatalogPriceReading,
  type CatalogShop,
} from './lead.ts';
export {
  CATALOG_PROFILE_REJECTION_HOLD_MS,
  CATALOG_PROFILE_UNREACHABLE_PAUSE_MS,
  CATALOG_RATE_LIMIT_PAUSE_MS,
  type CatalogCoverage,
  type CatalogDoor,
  type CatalogDoorRequest,
  type CatalogFailure,
  type CatalogMarket,
  type CatalogOutcome,
  type CatalogSearchRequest,
  type CatalogSettingsError,
  type CatalogSource,
  type CatalogSourceAndIssuer,
  type CatalogSourceConfig,
  catalogCoverageSource,
  createCatalogSource,
} from './source.ts';
export {
  CATALOG_CALLS_PER_SEARCH_RUN,
  CATALOG_MAX_TRACKED_RUNS,
  CATALOG_RUN_MEMORY_MS,
  CATALOG_TICKET_MAX_LIFETIME_MS,
  type CatalogTicketIssuer,
  USER_SEARCH_RUN_TYPES,
  type UserSearchRunType,
  type UserSearchStart,
  type UserSearchTicket,
} from './ticket.ts';
export {
  AGENT_PROFILE_URL,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_DROP_REASONS,
  CATALOG_ENDPOINT,
  CATALOG_MAX_LEADS,
  CATALOG_MAX_LIMIT,
  CATALOG_MAX_LINK_LENGTH,
  CATALOG_MAX_PROFILE_URL_LENGTH,
  CATALOG_MAX_RETRY_AFTER_MS,
  type CatalogDropCounts,
  type CatalogDropReason,
  validProfileUrl,
} from './wire.ts';
