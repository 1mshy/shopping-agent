// The Shopify Global Catalog lead source (S§5.3); see source.ts. What is not exported here
// (spending a ticket, the reply reader, the cache) stays inside the module.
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
  CATALOG_PROFILE_UNREACHABLE_PAUSE_MS,
  CATALOG_RATE_LIMIT_PAUSE_MS,
  type CatalogCoverage,
  type CatalogFailure,
  type CatalogFetcher,
  type CatalogFetchRequest,
  type CatalogMarket,
  type CatalogOutcome,
  type CatalogSearchRequest,
  type CatalogSettingsError,
  type CatalogSource,
  type CatalogSourceConfig,
  catalogCoverageSource,
  createCatalogSource,
} from './source.ts';
export {
  CATALOG_CALLS_PER_TICKET,
  CATALOG_TICKET_MAX_LIFETIME_MS,
  USER_SEARCH_RUN_TYPES,
  type UserSearchRunType,
  type UserSearchStart,
  UserSearchTicket,
} from './ticket.ts';
export {
  AGENT_PROFILE_URL,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_DROP_REASONS,
  CATALOG_ENDPOINT,
  CATALOG_MAX_LEADS,
  CATALOG_MAX_LIMIT,
  type CatalogDropCounts,
  type CatalogDropReason,
  validProfileUrl,
} from './wire.ts';
