// Hosts a web search finds that never sell the product (S§5.3 "deny list"; ported from the
// predecessor's web_discovery.DENY_HOSTS and _DENY_SUBDOMAINS, corpus area `candidate-filter`).
//
// What belongs here: a site that talks about products, links to them or quotes their prices but has
// no buy box of its own (social and video sites, Q&A and forums, wikis and manuals, review and tech
// news sites, spec databases, price trackers, price comparisons and deal forums, maker
// communities, search engines, affiliate "best of" lists, a business-to-business distributor that
// prices on account, a front for other stores). What does not: a store that is merely untrustworthy
// or hard to read. That is store trust's (S§5.5) or the fetch playbook's business, and a store
// denied here is never read, so it is never even found to be a store. Each entry names a
// registrable domain and matches its sub-domains too (m.youtube.com, old.reddit.com).
import { normaliseHost } from '../currency/host.ts';

export const DENY_HOSTS: readonly string[] = [
  // Social, video and chat.
  'reddit.com',
  'youtube.com',
  'youtu.be',
  'facebook.com',
  'instagram.com',
  'tiktok.com',
  'twitter.com',
  'x.com',
  'pinterest.com',
  'pinterest.ca',
  'linkedin.com',
  'medium.com',
  'threads.net',
  'discord.com',
  // Questions and answers, code.
  'quora.com',
  'stackexchange.com',
  'stackoverflow.com',
  'github.com',
  // Wikis, manuals and spec databases.
  'wikipedia.org',
  'wikidata.org',
  'fandom.com',
  'manualslib.com',
  'manua.ls',
  'ifixit.com',
  'lectura-specs.com',
  'techpowerup.com',
  'filamentdb.app',
  'print3dindex.com',
  // Reviews and tech news.
  'techreviewer.com',
  'rtings.com',
  'tomshardware.com',
  'tomsguide.com',
  'tomsguide.fr',
  'pcmag.com',
  'cnet.com',
  'theverge.com',
  'techradar.com',
  'engadget.com',
  'wired.com',
  'zdnet.com',
  'digitaltrends.com',
  'gsmarena.com',
  'notebookcheck.net',
  'techspot.com',
  'pcworld.com',
  'macrumors.com',
  '9to5mac.com',
  'androidauthority.com',
  'howtogeek.com',
  'consumerreports.org',
  'nytimes.com',
  'businessinsider.com',
  'forbes.com',
  'reviewed.com',
  'trustedreviews.com',
  'whathifi.com',
  'soundguys.com',
  'goodhousekeeping.com',
  'bobvila.com',
  'protoolreviews.com',
  'toolguyd.com',
  'all3dp.com',
  '3dprintingindustry.com',
  'verdict-reviews.com',
  'chip.de',
  // Affiliate "best of" lists.
  '3dpros.com',
  'bestproductscanada.com',
  'toproductscanada.com',
  // Price trackers, price comparisons and deal forums: they quote other stores' prices.
  'camelcamelcamel.com',
  'keepa.com',
  'pricespy.co.uk',
  'pricehistory.app',
  'redflagdeals.com',
  'slickdeals.net',
  'pricecanada.com',
  'shopbot.ca',
  'idealo.de',
  'geizhals.de',
  // Known and not measured, so not listed: idealo.at, geizhals.at, billiger.de.
  // Search engines.
  'google.com',
  'bing.com',
  'duckduckgo.com',
  // Not yahoo.com: its shops in Taiwan (tw.buy.yahoo.com) sell.
  'search.yahoo.com',
  'shopping.yahoo.com',
  // Maker communities and model-sharing sites.
  'thingiverse.com',
  'printables.com',
  'makerworld.com',
  'cults3d.com',
  'myminifactory.com',
  'thangs.com',
  'crealitycloud.com',
  // Business-to-business distributors: prices on account, not a shopper's store.
  'grainger.ca',
  'grainger.com',
  // A front for other stores (Shopify's Shop app).
  'shop.app',
];

/**
 * First labels that put a vendor's documentation, community or corporate side on a sub-domain of
 * its own (wiki.bambulab.com, support.logi.com, forum.prusa3d.com), or a same-day delivery front
 * that wants an address before it shows anything (sameday.costco.ca). The shop lives elsewhere.
 * Only on a host of three labels or more: blog.example is the site itself.
 */
export const DENY_SUBDOMAINS: readonly string[] = [
  'wiki',
  'support',
  'help',
  'docs',
  'doc',
  'forum',
  'forums',
  'community',
  'blog',
  'blogs',
  'manual',
  'manuals',
  'developer',
  'developers',
  'news',
  'investors',
  'careers',
  'kb',
  'knowledge',
  'faq',
  'status',
  'sameday',
];

const HOSTS: ReadonlySet<string> = new Set(DENY_HOSTS);
const SUBDOMAINS: ReadonlySet<string> = new Set(DENY_SUBDOMAINS);

/** True for a host that never sells the product (any case, with or without "www." or a port). */
export function deniedHost(host: string): boolean {
  const name = normaliseHost(host);
  if (name === null) return false;
  const labels = name.split('.');
  if (labels.length > 2 && SUBDOMAINS.has(labels[0] ?? '')) return true;
  // The host itself or any parent domain of it is on the list.
  for (let i = 0; i < labels.length - 1; i++) {
    if (HOSTS.has(labels.slice(i).join('.'))) return true;
  }
  return false;
}
