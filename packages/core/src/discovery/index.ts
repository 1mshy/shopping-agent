// Web discovery, S§5.3: which search hits to read, and when two are one listing. Pure: no fetch.
export {
  CANDIDATE_DROP_REASONS,
  CANDIDATE_HOSTS,
  CANDIDATE_LINKS_PER_HOST,
  type Candidate,
  type CandidateDrop,
  type CandidateDropReason,
  type CandidateInput,
  type CandidatePick,
  type CandidateStore,
  type KnownStore,
  pickCandidates,
  type SearchHit,
} from './candidates.ts';
export { DENY_HOSTS, DENY_SUBDOMAINS, deniedHost } from './deny.ts';
export { type ListingKeyInput, listingKey } from './listing-key.ts';
export { type ProductSignal, productSignal } from './signal.ts';
