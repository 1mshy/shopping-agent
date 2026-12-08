import { defineArea } from '../../harness.ts';
import { keyCases } from './cases/keys.ts';
import type { ListingKeyCase } from './contract.ts';

const PREDECESSOR =
  'hermes-shopping at ~/Documents/GitHub/hermes-shopping, branch browser-agent, commit 51db12684598a1c662f6e4292ba273c2b528592a (51db126), working tree with uncommitted files as read on 2026-12-07; the owner confirmed it as the reference copy on 2026-11-23. "Running the function offline" means its own virtualenv, PYTHONDONTWRITEBYTECODE=1, no network';

export const area = defineArea<ListingKeyCase>({
  id: 'listing-key',
  status: 'implemented',
  sources: [
    PREDECESSOR,
    'pricewatch/src/pricewatch/web_discovery.py: clean_url, listing_key, result_key (lines 189-216); stores/base.py host_of',
    'pricewatch/tests/test_web_discovery.py: test_a_listing_the_watch_has_under_another_url_is_not_added_twice, test_region_steers_the_query_and_order_never_the_currency, test_tracking_parameters_go_but_a_variant_stays',
    'docs/spec.md S§5.3 ("Web hits are deduplicated with a listing key (store + SKU, else clean URL)"), S§4.1 store and match_verdict',
  ],
  cases: keyCases,
});
