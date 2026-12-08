import { defineArea } from '../../harness.ts';
import { pickCases } from './cases/pick.ts';
import { signalCases } from './cases/signal.ts';
import type { CandidateFilterCase } from './contract.ts';

const PREDECESSOR =
  'hermes-shopping at ~/Documents/GitHub/hermes-shopping, branch browser-agent, commit 51db12684598a1c662f6e4292ba273c2b528592a (51db126), working tree with uncommitted files as read on 2026-12-07; the owner confirmed it as the reference copy on 2026-11-23. "Running the function offline" means its own virtualenv, PYTHONDONTWRITEBYTECODE=1, no network, learned recipes stubbed to none (as its tests\' empty database has none)';

export const area = defineArea<CandidateFilterCase>({
  id: 'candidate-filter',
  status: 'implemented',
  sources: [
    PREDECESSOR,
    'pricewatch/src/pricewatch/web_discovery.py: DENY_HOSTS, _DENY_SUBDOMAINS, _PRODUCT_SEGMENTS, _EDITORIAL_WORDS, _DATED_PATH, _LISTING_SEGMENTS, _NOT_PAGES, _SKU_RUN (lines 84-171); clean_url, denied, product_signal, _names_something_else, store_country, _country_rank, pick_candidates (lines 189-463)',
    'pricewatch/tests/test_web_discovery.py: test_product_pages_are_kept_and_listing_pages_dropped, test_denylist_drops_hosts_that_do_not_sell, test_tracking_parameters_go_but_a_variant_stays, test_at_most_two_pages_per_store_and_the_users_country_first, test_a_dot_com_shop_is_read_before_another_countrys_storefront, test_an_amazon_com_link_is_read_on_amazon_ca',
    'pricewatch/tests/fixtures/searxng_p1s.json, searxng_p1s_canada.json',
    'docs/spec.md S§5.3 URL candidate filter, S§5.6 step 3, S§2 invariants 1, 3 and 8',
  ],
  cases: [...signalCases, ...pickCases],
});
