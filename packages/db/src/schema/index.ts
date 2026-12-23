// These definitions type queries; they are not the schema's source. Migrations are hand-written
// SQL (migrations/README.md) and are never generated from them: Drizzle does not hold the CHECKs,
// the triggers or STRICT, so a generated migration would silently drop every one of them.
import { ownerPassword, session } from './auth.ts';
import {
  dealFeedItem,
  domainRegistration,
  fxRate,
  hostAccess,
  listing,
  listingCheck,
  listingTitle,
  matchVerdict,
  priceObservation,
  product,
  store,
  trancoList,
  trancoRank,
} from './catalogue.ts';
import { chatConversation, chatMessage, chatProposal } from './chat.ts';
import { searchEvent, searchRun, watch, watchBlockedUrl, watchListing } from './intent.ts';
import {
  channel,
  delivery,
  hostPacing,
  job,
  jobRun,
  llmEndpoint,
  notificationEvent,
  rdapRequestStart,
  restockCoverage,
  run,
  runStep,
  searchEngineBucket,
  searchQueryCache,
  setting,
} from './operations.ts';
import { candidate, event, feedCard } from './personalisation.ts';
import { profile } from './profile.ts';

export * from './auth.ts';
export * from './catalogue.ts';
export * from './chat.ts';
export * from './intent.ts';
export * from './operations.ts';
export * from './personalisation.ts';
export { profile } from './profile.ts';

/** Every table of the schema, in migration order (the drift test compares it with the database). */
export const TABLES = [
  profile,
  store,
  hostAccess,
  product,
  listing,
  priceObservation,
  matchVerdict,
  fxRate,
  watch,
  watchListing,
  searchRun,
  event,
  candidate,
  feedCard,
  dealFeedItem,
  job,
  jobRun,
  run,
  runStep,
  notificationEvent,
  delivery,
  channel,
  llmEndpoint,
  setting,
  // 0002_phase1_state
  hostPacing,
  domainRegistration,
  listingCheck,
  ownerPassword,
  session,
  restockCoverage,
  rdapRequestStart,
  // 0007_tranco_list
  trancoList,
  trancoRank,
  // 0009_gone_listings
  watchBlockedUrl,
  // 0010_phase2_state
  searchEvent,
  searchQueryCache,
  searchEngineBucket,
  // 0015_chat
  chatConversation,
  chatMessage,
  chatProposal,
  // 0016_read_stated
  listingTitle,
] as const;
