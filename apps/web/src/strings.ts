// Every user-facing string of the minimal UI, in English, in one plain object so the i18n work of
// Phase 3 can lift it into locale files. Functions take the values they interpolate.

/** A sentence that names a search: what stands before the name, the name (a link), what follows. */
export type NamesSearch = readonly [before: string, name: string, after: string];

export const t = {
  appName: 'Agentic Dasher',
  loading: 'Loading…',
  pageReplaced: 'Agentic Dasher was updated. Reloading loses text not sent or saved.',
  pageReload: 'Reload',
  retry: 'Try again',
  serverUnreachable: 'The server cannot be reached.',
  sessionEnded: 'Your session ended. Sign in again.',
  unknown: 'unknown',
  notReadYet: 'not read yet',
  never: 'never',
  none: 'none',
  save: 'Save',
  saving: 'Saving…',
  back: '← Back',
  /** A button's accessible name where a page has it more than once: its visible words come first. */
  about: (words: string, what: string) => `${words}: ${what}`,

  // Gate
  setupTitle: 'Choose the owner password',
  setupIntro:
    'This instance has no password yet. Choose one now: it protects everything here. Use at least 15 characters; a phrase of four short words works.',
  passwordLabel: 'Password',
  passwordConfirmLabel: 'Repeat the password',
  passwordTooShort: (min: number) => `The password needs at least ${min} characters.`,
  passwordMismatch: 'The two passwords differ.',
  setupSubmit: 'Set the password',
  loginTitle: 'Sign in',
  loginSubmit: 'Sign in',
  loginFailed: 'The password was not accepted.',
  throttled: (seconds: number | null) =>
    seconds === null
      ? 'Too many attempts. Wait a while, then try again.'
      : `Too many attempts. Try again in ${seconds} second${seconds === 1 ? '' : 's'}.`,
  logout: 'Log out',

  // Navigation
  navSearch: 'Search',
  navChat: 'Chat',
  navWatches: 'Watches',
  navAlerts: 'Alerts',
  navSettings: 'Settings',
  navDiagnostics: 'Diagnostics',

  // Locale step
  localeTitle: 'Your market',
  localeIntro:
    'Prices are read and shown in the currency a store bills in, never converted. Say where you shop so the agent knows your market.',
  countryLabel: 'Country (ISO 3166-1 alpha-2, e.g. DE, CA, US)',
  currencyLabel: 'Currency (ISO 4217, e.g. EUR, CAD, USD)',
  currencyNoDefault: 'There is no default currency: pick one or type its code.',
  languageLabel: 'Language (BCP 47, e.g. en, fr-CA, de)',
  localeSubmit: 'Save market',
  localeRefused: (field: string, message: string) => `${field}: ${message}`,
  /** What was typed is no such code, in place of the server's one sentence for every setting. */
  localeInvalid: {
    country: (typed: string) =>
      `“${typed}” is not a country code. Type its two letters, such as US, CA or DE (the United Kingdom is GB).`,
    currency: (typed: string) =>
      `“${typed}” is not a currency code. Press one above, or type its three letters, such as USD, CAD or EUR.`,
    language: (typed: string) =>
      `“${typed}” is not a language code. Type one such as en, fr-CA or de.`,
  },
  localeChange: 'Change market',

  // Watches
  watchesTitle: 'Watches',
  pastePlaceholder: 'Paste a product link or type a name',
  pasteSubmit: 'Watch',
  watchCreated: 'Watch added.',
  watchExists: 'You already watch this.',
  marketNotSet: 'Set your market first.',
  noWatches: 'No watches yet. Paste a product link above.',
  showArchived: 'Show archived',
  status: { active: 'active', paused: 'paused', archived: 'archived' } as Record<string, string>,
  lookup: 'Lookup',
  lookupState: {
    queued: 'Looking for this product',
    done: 'Search done',
    failed: 'Search stopped',
  } as Record<string, string>,
  lookupStateUnknown: 'Search state not known',
  lookupError: 'Search',
  lookupErrorText: {
    no_discovery_source: 'No way to search stores by name is set up yet.',
    no_product_name:
      'The page that went away never showed a product name to search for. Paste a name or another link.',
    market_not_set: 'Your market is not set, so no store can be searched.',
    discovery_failed: 'The store search failed.',
    discovery_bad_answer: 'The store search gave an answer this app cannot use.',
    link_not_url: 'The saved link is not a web address.',
    archived: 'The watch was archived before its search ran.',
    lookup_failed: 'The search for this product failed.',
  } as Record<string, string>,
  lookupErrorUnknown: 'The search for this product failed.',
  lookupRetrying: 'It is tried again shortly.',
  lookupGaveUp: (attempts: number) =>
    `It stopped after ${attempts} attempt${attempts === 1 ? '' : 's'}.`,
  noDiscoverySource:
    'Stores could not be searched by name when this was last tried. You can paste a product link instead.',
  counts: (tracked: number, candidate: number, excluded: number) =>
    `${tracked} followed · ${candidate} suggested · ${excluded} no longer followed`,
  statusUnknown: 'state not known',
  reference: 'Reference price',
  referenceNone: 'none yet',
  referenceKind: {
    median_verified: 'worked out from one or more past reads of this product',
    user_confirmed: 'set by you',
  } as Record<string, string>,
  referenceKindUnknown: 'how it was set is not known',
  lastDropAlert: 'Last price alert',
  lastRestockAlert: 'Last restock alert',
  delivery: {
    accepted: 'delivered',
    awaiting_delivery: 'awaiting delivery',
    // MAX_UNANSWERED (packages/core): apps/server/test/notify/unanswered.test.ts holds the two together.
    unanswered: 'sent 12 times, but no answer came: it may have arrived',
    undelivered: 'not delivered',
  } as Record<string, string>,
  open: 'Open',

  // Watch detail
  checkNow: 'Check now',
  checking: 'Checking…',
  /** What "Check now" did, by the state the server answers (listing-view.ts `checkNowText`). */
  checkState: {
    due: 'This watch is due: it is read in the check that is running now, or in a later one. The page refreshes in a moment.',
    being_checked_or_soon:
      'This watch is being checked now, or its next check is due within two minutes. The page refreshes in a moment.',
    paused: 'This watch is paused: nothing is checked until you resume it.',
    market_not_set: 'Set your country in Settings first: nothing can be checked without it.',
    nothing_followed: 'This watch follows no listing, so there is nothing to check.',
  } as Record<string, string>,
  checkNotDue: (when: string | null) =>
    when === null ? 'Nothing is due yet.' : `Nothing is due yet: the next check is at ${when}.`,
  checkAsked: 'The check was asked for.',
  pause: 'Pause',
  resume: 'Resume',
  archive: 'Archive',
  archiveConfirm: 'Archive this watch? It stops being checked.',
  rulesTitle: 'Rules',
  dropLabel: 'Alert on a drop of at least (%)',
  dropInvalid: 'The drop is a percent above 0 and below 100, with at most two decimals.',
  targetLabel: (currency: string | null) =>
    currency === null ? 'Target price (set your market first)' : `Target price (${currency})`,
  targetInvalid: (currency: string, digits: number) =>
    digits === 0
      ? `The target is a whole amount of ${currency}, without decimals.`
      : `The target is an amount of ${currency} with at most ${digits} decimals, like 19.99.`,
  targetMismatch: (target: string, prices: string) =>
    `The saved target is in ${target}, but this watch compares only prices in ${prices}: it is never compared.`,
  targetTypedIn: (typed: string, prices: string) =>
    `This amount is in ${typed}, but this watch compares only prices in ${prices}. To set a target, empty the field, then type the amount in ${prices}.`,
  targetNotSaved: (typed: string, prices: string) =>
    `Nothing was saved: the target in the field is in ${typed}, and this watch compares only prices in ${prices}.`,
  /** Before the server's own sentence, which does not say what became of the Save. */
  nothingSaved: (why: string) => `Nothing was saved. ${why}`,
  targetIn: (currency: string) =>
    `This watch compares only prices in ${currency}, so a target typed here is in ${currency}.`,
  targetAlreadyMet: (host: string, price: string) =>
    `The last price read at ${host}, ${price}, is already at or under this target.`,
  restockLabel: 'Alert when back in stock',
  rulesSaved: 'Rules saved.',
  /** The drop was emptied with no other rule on, so the server stored its default. */
  rulesSavedWithDrop: (percent: string) =>
    `Rules saved, with a drop of at least ${percent}%: a watch always has a rule, and no other one is set here. To be rid of the drop, set a target price or tick “Alert when back in stock”, and empty the drop again. To get no alerts at all, pause the watch.`,
  listingsTitle: 'Listings',
  noListings: 'No listings yet.',
  price: 'Price',
  sticker: 'sticker',
  freshCurrent: (when: string) => `current, read ${when}`,
  freshStale: (when: string) => `last price read, on ${when}`,
  freshPast: (when: string) => `last price read, on ${when}`,
  freshNone: 'no price read yet',
  freshNoneIn: (currency: string) => `no ${currency} price read yet`,
  otherCurrencyRead: (currency: string, amount: string, when: string, own: string) =>
    `The newest read, on ${when}, gave this product in another currency, ${currency}: ${amount}. It is not compared with this listing's prices, which are in ${own}.`,
  otherCurrencyNoOwn: (own: string) => `No price in ${own} has been read yet.`,
  otherCurrencyOwnBelow: (own: string) => `The ${own} price shown is the last one read in ${own}.`,
  availability: 'Availability',
  availabilityKnownAt: (label: string, when: string) => `${label} (as last read, on ${when})`,
  availabilityLabel: {
    in: 'In stock',
    out: 'Out of stock',
    unknown: 'Not known',
  } as Record<string, string>,
  availabilityUnknownCode: 'Not known',
  condition: 'Condition',
  conditionLabel: {
    new: 'New',
    open_box: 'Open box',
    refurbished: 'Refurbished',
    used: 'Used',
    used_like_new: 'Used, like new',
    used_good: 'Used, good',
    used_fair: 'Used, fair',
    for_parts: 'For parts or repair',
    unknown: 'Not stated by the store',
  } as Record<string, string>,
  conditionUnknownCode: 'Not known',
  conditionUnknownFlag: 'condition not stated: left out of the reference price',
  notNewLabel: {
    open_box: 'open box',
    refurbished: 'refurbished',
    used: 'used',
    for_parts: 'for parts or repair',
  } as Record<string, string>,
  notNewUnknown: 'not new',
  conditionHeld: (what: string, byPage: boolean) =>
    `${byPage ? 'This listing' : 'Its title or version'} reads as ${what}, and this watch does not ask for that, so no alert comes from it.`,
  alertToo: 'Alert me for this one too',

  // When no alert can come, and why (views/watch-alerts.ts). A watch is spoken of as it was last
  // read, so each sentence says what it rests on, and never that no alert will ever come.
  noAlert: {
    marked_wrong:
      'No alert can come from this watch while what it follows is marked as another product. If it is the right one after all, press “Stop following” on it, then “Follow”.',
    unconfirmed:
      'No alert can come from this watch while nothing confirms that what it follows is this product. If it is, press “Stop following” on it, then “Follow”.',
    gone: 'No alert can come from this watch while the page of what it follows is gone. The listing below says how it is looked for again.',
    store_blocked:
      'No alert can come from this watch while the store of what it follows is blocked. To get alerts, watch this product at another store.',
    other_product:
      'As last read, no alert can come from this watch: for the link of what it follows, the store now answers with another product number than before, so no price is taken. If the product comes back there, it is read again by itself. The listing below says more, and what you can do.',
    restock_not_on:
      'No alert can come from this watch while its restock alert is ticked but was never switched on. Under Rules, untick “Alert when back in stock” and save, then tick it and save again.',
    out_of_reach:
      'No alert can come from this watch while no price could meet its rules. Under Rules, set a drop or a target price and save.',
    paused: 'This watch is paused: it checks nothing and sends no alert until you resume it.',
    archived: 'While this watch is archived, it checks nothing and sends no alert.',
    each_listing:
      'As last read, no alert can come from this watch: none of the listings it follows can give one. Each one below says why.',
  },
  noAlertCondition: (what: string) =>
    `No alert can come from this watch while what it follows reads as ${what}, which it does not ask for. If you want its alerts, press “Alert me for this one too” on the listing below.`,
  noAlertTargetCurrency: (target: string, own: string) =>
    `No alert can come from this watch while its only rule is a target in ${target}: it compares only prices in ${own}. Under Rules, empty the target, type it in ${own} and save, or set a drop.`,
  noAlertOtherCurrency: (read: string, own: string) =>
    `As last read, no alert can come from this watch: the newest price was read in ${read}, and it compares only prices in ${own}. It compares again by itself once a price in ${own} is read.`,
  noAlertNewWatch: (read: string) =>
    `If the shop stays with ${read}, you can archive this watch and add its link again: the new watch takes its currency from what is read then.`,
  noAlertNewWatchLater: (read: string, first: string) =>
    `If the shop stays with ${read}, you can archive this watch and add its link again more than 30 days after the last price in ${first}; sooner, the new watch could compare only ${first}.`,
  noAlertWait: (own: string) =>
    `Until then, an alert can come only from another listing followed here with prices in ${own}.`,
  noAlertNothingFollowed: (suggested: boolean) =>
    `No alert can come from this watch while it follows no listing. ${suggested ? 'Press “Follow” on a listing below if it is this product.' : 'Paste a link to the product on the Watches page to watch that page.'}`,
  alertsNotKnown:
    'It is not known yet whether an alert can come from this watch: that depends on the next price read.',
  /** At the top of a watch that can alert: a drop that its rule finds and does not tell. */
  dropNotTold: (host: string, price: string, from: string, what: string) =>
    `The newest price at ${host}, ${price}, is a drop from its usual recent price, ${from}, but no alert comes of it: the page last said ${what}, and no earlier price it is compared with was higher while the page said so.`,
  /** After one or more of those. */
  dropNotToldNext:
    'An alert can come if a price falls further. To be told at a price of your choice, set a target under Rules.',
  noAlertHereCurrency: (read: string, own: string) =>
    `The newest price here was read in ${read}, and this watch compares only prices in ${own}: no alert comes from this listing until a price in ${own} is read.`,
  noAlertHere: {
    marked_wrong:
      'No alert comes from this listing while it is marked as another product. If it is the right one after all, press “Stop following”, then “Follow”.',
    unconfirmed:
      'No alert comes from this listing while nothing confirms that it is this product. If it is, press “Stop following”, then “Follow”.',
  },
  /** On the list of watches. */
  noShopReadable: 'no shop can be read for a price at the moment',
  noAlertMark: {
    marked_wrong: 'no alert while what it follows is marked as another product',
    unconfirmed: 'no alert while what it follows is not confirmed as this product',
    gone: 'no alert while the page is gone',
    store_blocked: 'no alert while the store is blocked',
    other_product: 'no alert while the store answers with another product number',
    restock_not_on: 'no alert while restock is ticked but not switched on',
    out_of_reach: 'no alert while no price could meet its rules',
    nothing_followed: 'no alert while it follows no listing',
    each_listing: 'no alert as last read: open it to see why',
  },
  noAlertMarkCondition: (what: string) => `no alert while it reads as ${what}`,
  noAlertMarkTargetCurrency: (target: string, own: string) =>
    `no alert while its only rule is a target in ${target}: it compares only ${own}`,
  noAlertMarkOtherCurrency: (read: string, own: string) =>
    `no alert while prices are read in ${read}: it compares only ${own}`,

  lastRead: 'Last read',
  nextCheck: 'Next check',
  errors: 'Failed reads in a row',
  lastError: 'Last read failed because',
  readFailure: {
    not_found: 'the store says the page does not exist.',
    wall: 'the store showed a bot check instead of the page.',
    rate_limited: 'the store asked for fewer requests; it is read again later.',
    payment_required: 'the store asked for payment before showing the page.',
    login_required: 'the store asked to sign in before showing the page.',
    empty: 'the store answered with an empty page.',
    server_error: "the store's server had an error.",
    network_error: 'the store could not be reached.',
    refused_by_policy:
      'this app stopped it: by one of its safety rules, by the store’s robots.txt, or to hold back for a while after the store refused an earlier request.',
    no_price: 'the page was read but showed no price for this product.',
    too_much_work:
      'the page is too large or too complex for this app to read, so no price was taken.',
    // The version followed is gone, the page never had it, or none of several could be picked (S§5.2).
    variant_not_found:
      'this app found no version on the page that it can be sure is the one to follow, so no price was taken.',
    multiple_prices: 'the page showed several prices for this product, so none was taken.',
    // The three of a read that something else than this listing's product answered (S§5.8). A new
    // number can be the same product made again, so none of them says that it is another product.
    other_id_here:
      'the store’s own product number at this address is no longer the one this listing had, so no price was taken.',
    other_id_elsewhere:
      'the store answered for this link with a product at another address, under another product number, so no price was taken.',
    not_a_product_page:
      'the link led to what looks like the store’s home page or a list of products, so no price was taken.',
    fetch_failed: 'the page could not be fetched.',
  } as Record<string, string>,
  /** On the card of a followed listing, by the same causes (listing-view.ts `refusedText`). */
  refused: {
    other_id_here:
      'The store’s product data for this address now carries another product number than the one this listing had. Either the store put another product here, or it made this one again, or it answers with another version of it, such as a translation: this app cannot tell which. No alert comes from this listing while this lasts. Open the link to see which it is. If the product this listing had comes back to this address, it is read again by itself.',
    other_id_elsewhere:
      'The store answers for this link with a product at another address, under another product number than the one this listing had. Either it is another product, or the store made this one again: this app cannot tell which. No alert comes from this listing while this lasts. Open the link: if it takes you to your product at another address, press “Follow” on that address if it is suggested on this page, or paste it on the Watches page to watch it there.',
    not_a_product_page:
      'This link now leads to an address that looks like the store’s home page or a list of products (a collection, category or search), so no price is taken there. No alert comes from this listing while this lasts. Open the link: if the page it opens is your product after all, paste the address of that page on the Watches page to watch it there.',
  } as Record<string, string>,
  readFailureUnknown: 'of a problem this screen cannot name.',
  /**
   * What helps after `variant_not_found` (listing-view.ts `versionAdvice`). The page may have no versions
   * to choose, or none with an address of its own: nothing here says that it has, or that it will work.
   */
  versionAdvice: {
    choose:
      'The last read saw the variants offered here, but this app cannot tell which one to follow. Choose yours under “Track another variant instead” and press “Track this variant”.',
    open: 'Open the link. If you can choose your version there and the address changes when you do, paste the new address on the Watches page to watch it there. If not, this app may not be able to follow that version at this store.',
  },
  /**
   * A person's word that what the store has under another product number is still their product
   * (listing-view.ts `productOffer`, `takenText`). It is theirs: the app cannot tell.
   */
  product: {
    take: 'This is still my product: use its prices',
    offer: {
      other_id_here:
        'If it is your product, press the button below. The app then takes what the store has at this link as this product, with its prices and its alerts, for every watch that follows this listing. If that turns out wrong, you can take it back here.',
      other_id_elsewhere:
        'If it is your product and you would rather keep this listing with its price history, press the button below instead. The app then takes what the store has at this link as this product, with its prices and its alerts, for every watch that follows this listing. If that turns out wrong, you can take it back here.',
    } as Record<string, string>,
    taken: (when: string) =>
      `Since ${when} the app takes another product number at this link as this product, because you said that it is still your product. This holds for every watch that follows this listing.`,
    /** `when`: the read at which the word ended by itself (`endedText`). */
    ended: (when: string) =>
      `You said that what the store has here under another product number is still your product. On ${when} the store answered at this link with the product number this listing had before you said so, and that ended it: the app went back to that product, for every watch that follows this listing.`,
    sayAgain:
      'You can say it again. It ends in the same way once the app reads the product at this link with the number this listing has now.',
    versions:
      'The last read showed no price for the version followed here. If the store made the versions of your product again, such as its sizes, open the link, choose yours there, and paste the address of that page on the Watches page.',
    takeBack: 'This is not my product after all: stop using its prices',
    takeBackHint:
      'If it is not your product after all, press the button below. Prices read since then stay in the history, and an alert already sent cannot be called back.',
    took: 'The app now takes what the store has at this link as this product, for every watch that follows this listing. The link is read again shortly. Whether an alert comes depends on the prices read from then on.',
    tookBack:
      'Taken back, for every watch that follows this listing: the app again takes only the product this listing had before. Prices read in between stay in the history; alerts do not compare with them. A price alert already sent for one of them still counts for a while: for 12 hours as a rule only a lower price sends another, and that same price is not told twice.',
    unchanged:
      'Nothing was changed: the store’s answer or this listing is no longer as this page showed it. The page now shows it as it is.',
  },
  trustTier: {
    known: 'Known store',
    unverified: 'Store not verified',
    caution: 'Caution: check this store',
    blocked: 'Blocked store: never alerts',
  } as Record<string, string>,
  trustTierUnknown: 'Store trust not known',
  trustReassurances: 'In its favour',
  trustCautions: 'Points to check',
  trustReason: {
    resembles: (host: string) =>
      `Its address looks very like that of a known store (${host}): make sure this is the store you mean.`,
    registered: (age: string, date: string) => `Its domain was registered ${age} (${date}).`,
    registeredRecently: (age: string, date: string) =>
      `Its domain was registered only ${age} (${date}).`,
    noRegistrationDate: 'No registration date is published for its domain.',
    returnsPolicy: 'It links to a returns policy.',
    imprint: 'It links to an imprint or legal notice.',
    postalAddress: 'It shows a postal address.',
    prepaymentOnly:
      'It says it takes payment in advance only: buyer protection of a card or pay-later may not apply.',
    tranco: (rank: string, list: string, date: string) =>
      `Its website is among the top million (rank ${rank}, Tranco list ${list} of ${date}).`,
  },
  ago: {
    years: (n: number) => `${n} year${n === 1 ? '' : 's'} ago`,
    months: (n: number) => `${n} month${n === 1 ? '' : 's'} ago`,
    days: (n: number) => (n === 0 ? 'today' : `${n} day${n === 1 ? '' : 's'} ago`),
  },
  role: {
    tracked: 'Followed',
    candidate: 'Suggested: not followed yet',
    excluded: 'No longer followed',
  } as Record<string, string>,
  roleUnknown: 'Role not known',
  replacementOf: 'Found as a replacement',
  exclude: 'Stop following',
  track: 'Follow',
  wrongMatch: 'Wrong match',
  history: 'History',
  hideHistory: 'Hide history',
  trackingVariant: (label: string | null, chosenBy: 'default' | 'person' | 'link') => {
    const name = label ?? 'a variant not named yet';
    if (chosenBy === 'default') return `Tracking: ${name}, picked as the plain product`;
    if (chosenBy === 'person') return `Tracking: ${name}, chosen by you`;
    return `Tracking: ${name}`;
  },
  notFollowedVariant: (label: string | null) =>
    `Version ${label ?? 'not named'}: no longer followed by this watch. Its prices are kept in its history.`,
  versionLabel: (label: string) => `Version: ${label}`,
  defaultVariantHint:
    'Neither the link nor the store named a variant, so the cheapest one that was in stock (or due back) at the first read is tracked, and only that one.',
  otherVariant: 'Track another variant instead',
  chooseVariant: 'Choose a variant',
  trackVariant: 'Track this variant',
  goneFlag: 'page gone',
  goneReason: {
    not_found: 'the store says the page does not exist',
    redirected_home: "the link now opens the store's home page",
    redirected_listing: 'the link now opens a list of products (a collection, category or search)',
  } as Record<string, string>,
  goneLine: (reason: string | null, when: string) =>
    `Gone since ${when}: ${reason ?? 'the product page is gone'}. It is checked once a week and comes back on its own if the page shows this product again; meanwhile the watch looks for the product again, on this store first.`,
  goneRunLine: (reads: number, when: string, reason: string | null) =>
    `This page looked gone on ${reads} read${reads === 1 ? '' : 's'} since ${when}${reason === null ? '' : ` (${reason})`}. It is not treated as gone so far and is still read as usual.`,
  goneStoreWide:
    'Several pages of this store look gone at the same time, so the store itself may have changed.',
  blockedLine: 'While it is gone, this watch does not add this page back.',
  unblock: 'Read it again',
  unblockedNothing: 'This page was neither gone nor blocked, so nothing changed.',
  unblocked:
    'This page will be read again shortly, for every watch that follows it, and its failed reads start again from zero. If it is still gone after three reads over a day, it is marked gone again.',

  // History
  historyValues: 'Price observations',
  observedAt: 'Observed at',
  historyEmpty: 'No prices recorded yet.',
  historyOnePoint: 'One price recorded so far.',
  latestPrice: 'Latest price',
  verdict: 'Deal verdict',
  verdictLabel: {
    lowest_seen: 'lowest price seen',
    good_price: 'good price',
    typical: 'typical price',
    high: 'above usual',
    cheapest_of_n: 'cheapest of the stores compared',
  } as Record<string, string>,
  verdictNone: 'not judged yet',
  unjudgedUnknown: 'another reason',
  median90d: '90-day median',
  lowestInStock: 'Lowest price in stock',
  lowestNotOut: 'Lowest price, out-of-stock reads left out',
  daysOfHistory: (n: number) => `${n} day${n === 1 ? '' : 's'} of history`,
  unjudgedReason: {
    no_current_price: 'no current price',
    current_out_of_stock: 'out of stock now',
    current_stale: 'the current price is stale',
    history_under_14_days: 'under 14 days of history',
    history_under_35_days: 'under 35 days of history',
    fewer_than_3_price_levels: 'fewer than 3 price levels',
    no_priced_time_in_window: 'no priced time in the window',
    no_peers: 'no other stores to compare yet',
    not_cheapest: 'not the cheapest',
    outlier: 'the price looks like an outlier',
  } as Record<string, string>,
  verdictRefusal: {
    mixed_currency: 'Prices in different currencies are never compared, so there is no verdict.',
    unknown_currency: 'The currency of the price is not known, so there is no verdict.',
    unknown_condition:
      'The store does not state the condition of the item, so it is not judged against other prices.',
    mixed_condition: 'Prices of items in different conditions are never compared.',
    mixed_market: 'Prices from different markets are never compared.',
  } as Record<string, string>,
  verdictRefusalUnknown: 'No deal verdict could be made for this listing.',
  otherCurrencyPoints: (n: number, own: string) =>
    `${n} reading${n === 1 ? '' : 's'} in another currency than ${own} left out of the line.`,
  historyCurrency: (own: string) => `Prices in ${own}, this listing's currency.`,
  unknownCodeNote: (code: string) => `(code: ${code})`,

  // Alerts
  alertsTitle: 'Alerts',
  noAlerts: 'No alerts yet.',
  alertKind: {
    price_drop: 'price alert',
    restock: 'back in stock',
    new_listing: 'new listing',
    recommendation: 'suggestion',
    agent: 'message from your assistant',
    system: 'notice from this app',
  } as Record<string, string>,
  alertKindUnknown: 'another kind of notice',
  loadMore: 'Load more',
  /** In the place of "Load more" once the last page is there. */
  allLoaded: 'That is all of them.',
  inApp: {
    pending: 'pending',
    accepted: 'delivered',
    failed: 'failed',
  } as Record<string, string>,
  inAppNone: 'no in-app delivery',

  changePassword: 'Change password',
  currentPassword: 'Current password',
  newPassword: 'New password (at least 15 characters)',
  repeatNewPassword: 'Repeat new password',
  passwordChanged: 'Password changed. Other sessions have ended.',

  // Settings
  settingsTitle: 'Settings',
  robotsMode: 'robots.txt handling',
  settingSource: (value: string, source: string) => `Current setting: ${value} (${source}).`,
  market: 'Market',
  channelsTitle: 'Notification channels',
  noChannels: 'No channels.',
  addChannel: 'Add channel',
  editChannel: 'Edit channel',
  /** What the Save and the Cancel of "Add channel" act on. */
  newChannel: 'the new channel',
  channelType: 'Channel type',
  channelName: 'Channel name',
  webhookUrl: 'Webhook URL',
  secretHeader: 'Secret header name',
  ntfyServer: 'ntfy server URL',
  ntfyTopic: 'Topic',
  ntfyPriority: 'Priority (1–5, optional)',
  webhookSecret: 'Webhook secret',
  ntfyToken: 'Access token',
  clearChannelSecret: 'Remove stored credential',
  keepChannelSecret:
    'Leave blank to keep the stored credential. It is kept only while the address stays on the same server.',
  /** While the form is open; `from` is where the credential is sent today. */
  channelSecretOtherServer: (from: string) =>
    `The stored credential was given for ${from}. Saving this address removes it. If the new address needs a credential, type it here.`,
  /** After the Save, until the channel is changed again. */
  channelSecretCleared:
    'The stored credential was removed, because the new address is not on the server it was given for. If the new address needs a credential, give it under “Edit channel”.',
  /** `since`: when the first was recorded. When it was refused, and why, is not stored. */
  channelRefused: (messages: number, since: string) =>
    `${messages === 1 ? 'A message' : `${messages} messages`} to this channel failed for good: refused, or not possible to send. ${messages === 1 ? 'It was recorded' : 'The first was recorded'} on ${since}, and the channel has accepted none since. What failed is not sent again; the app keeps it under Alerts. Press “Test” to see what the channel answers now, then correct its address or its credential under “Edit channel”. This note goes away once the channel accepts a message; a test does not count.`,
  enableChannel: 'Enable',
  disableChannel: 'Disable',
  removeChannel: 'Remove',
  confirmChannelRemoval: (name: string) => `Remove “${name}”?`,
  channelRemoved: (name: string) => `“${name}” was removed.`,
  cancelChannel: 'Cancel',
  test: 'Test',
  testWaiting: 'Test sent. Waiting for the answer: this can take up to 30 seconds.',
  testUnanswered: 'Test: no answer came. The message may have arrived all the same.',
  testResult: (text: string) => `Test: ${text}`,
  enabled: 'on',
  disabled: 'off',

  // Diagnostics
  fetchDiagnostics: 'Store fetches',
  availableRungs: 'Available rungs',
  noFetches: 'No store requests recorded yet.',
  storeHost: 'Store host',
  pageKind: 'Page type',
  rung: 'Rung',
  attempts: 'Attempts',
  backoffUntil: 'Backoff until',
  diagnosticsTitle: 'Diagnostics',
  jobsTitle: 'Jobs',
  jobColumn: 'Job',
  lastRunColumn: 'Last run',
  nextRunColumn: 'Next run',
  outcomeColumn: 'Outcome',
  startedColumn: 'Started',
  runsTitle: 'Recent runs',
  noRuns: 'No runs yet.',
  // The review queue (S§5.16) has its other words in review/words.ts, which is not in the first load.
  reviewLink: 'Label an eval run by hand',
  reviewLoadFailed: 'This page could not be loaded. The app may have been updated meanwhile.',

  // Search (S§5.12 results board)
  search: {
    title: 'Search',
    inputLabel: 'Type a product name, paste a link or a barcode',
    submit: 'Search',
    starting: 'Starting…',
    recentTitle: 'Recent searches',
    noRecent: 'No searches yet.',
    backToRecent: '← Recent searches',
    cancel: 'Cancel search',
    cancelling: 'Cancelling…',
    watch: 'Watch this',
    watchAdded: 'Watch added.',
    watchExists: 'You already watch this.',
    digDeeper: 'Dig deeper',
    digDeeperLater: 'A deeper search arrives in a later version.',
    followAgain: 'Follow the search again',
    detailsMissing: 'Some details could not be loaded.',
    rereadRun: 'Read the search again',
    resultsTitle: 'Results',
    status: {
      queued: 'waiting to start',
      running: 'running',
      completed: 'finished',
      cancelled: 'cancelled',
      failed: 'stopped on an error',
    } as Record<string, string>,
    progressStarting: 'Starting the search…',
    progressQueued: 'Waiting: another search runs first.',
    progressRunning: (reading: number, done: number) =>
      `Searching: ${reading} page${reading === 1 ? '' : 's'} being read, ${done} done so far.`,
    progressUnfollowed: 'The search is running, but this page does not follow it live.',
    progressEnded: {
      completed: 'Search finished.',
      cancelled: 'Search cancelled: what it found before it stopped is below.',
      failed: 'The search stopped on an error.',
    } as Record<string, string>,
    queries: 'Searched for',
    readsTitle: (tried: number) => `Store pages tried (${tried})`,
    readState: {
      reading: 'reading…',
      priced: 'price read',
      no_price: 'no price on the page',
      walled: 'stopped by a bot check',
      cut: 'cut off by the time limit or a cancel',
      failed: 'the page could not be fetched',
    } as Record<string, string>,
    /** Of a read, and of a model step, that was cut, where the record of the search tells by what. */
    cutBy: {
      cancel: 'stopped by the cancel',
      deadline: 'cut off by the time limit',
    },
    /** Of a read that was going on when the page lost the live view. */
    readUnfollowed: 'not known: this page did not follow it to its end',
    /** Why a read failed, by its reason (packages/shared `STORE_READ_FAILURES`). */
    readFailed: {
      timed_out: 'failed: the store’s answer did not arrive in time',
      network_error:
        'failed: the store could not be reached, or the connection broke before its whole answer arrived',
      not_found: 'failed: the store says there is no such page',
      server_error: 'failed: the store answered with an error of its own',
      http_error: 'failed: the store answered, but not with the page',
      rate_limited: 'failed: the store said it was getting too many requests',
      login_required: 'failed: the store asks for a login first',
      payment_required: 'failed: the store asks for a payment first',
      empty: 'failed: there was nothing to read in the store’s answer',
      currency_not_given: 'failed: the store gave no price in the currency it was asked for',
      refused_by_policy:
        'failed: stopped by a safety rule or a request limit of this app, or by the store’s robots.txt',
      reader_error: 'failed: this app met an error of its own while reading',
      too_much_work: 'failed: the page is too large or too complex for this app to read',
    } as Record<string, string>,
    /** Why only a pasted link was looked at, by its reason (packages/shared `ONLY_PASTED_REASONS`). */
    onlyPasted: {
      page_title_not_plain:
        'No other store was asked, because the title of the page you pasted could not be used as a search.',
      page_has_no_title:
        'No other store was asked, because the page you pasted gave no title to search for.',
      page_gave_no_price:
        'This app found no price it could use for the page you pasted. No other store was asked.',
      page_not_read: 'The page you pasted could not be read. No other store was asked.',
    } as Record<string, string>,
    /** For a search from before the reason was kept. */
    onlyPastedUnknown: 'For the page you pasted, no other store was asked.',
    foundTitle: 'Found so far (not ranked yet)',
    groupTitle: {
      exact: 'Exact matches',
      substitute: 'Substitutes',
      used: 'Used and marketplace',
    } as Record<string, string>,
    apartTitle: 'Shown apart',
    headlineLead: (n: number) =>
      `Lowest verified price among the offers checked (${n} store${n === 1 ? '' : 's'} qualified)`,
    headlineAt: (host: string) => `at ${host}`,
    headlineConditionUnknown: 'condition not stated',
    headlineStockUnknown: 'stock not known',
    headlineDeliveredBasis: 'chosen by its delivered total',
    noHeadline: {
      no_listings: 'No offer was found to compare.',
      none_qualifies:
        'None of the offers found qualifies as the lowest verified price: that needs an exact match in a condition you asked for, with a verified price in your currency, not out of stock, at a store neither blocked nor marked caution, within your budget.',
    } as Record<string, string>,
    /** After it, where offers have all of that and are apart for their price alone. */
    noHeadlineOutliers: (n: number) =>
      n === 1
        ? 'One offer has all of that, but its price is far under what is asked elsewhere, so it is shown apart and not taken for the lowest.'
        : `${n} offers have all of that, but their prices are far under what is asked elsewhere, so they are shown apart and not taken for the lowest.`,
    noHeadlineUnknown: 'There is no lowest price to show.',
    relation: {
      exact: 'Exact match',
      variant: 'A variant of what you asked for',
      bundle: 'A bundle with more than the product',
      accessory_or_part: 'An accessory or a part, not the product',
      other_model: 'Another model',
      other_line: 'Another product line',
    } as Record<string, string>,
    relationUnknown: 'Match not known',
    decidedBy: {
      identifier: 'barcode or part number',
      rules: 'title rules',
      model: 'judged by the model',
      person: 'confirmed by you',
    } as Record<string, string>,
    unconfirmedYet: 'Not confirmed yet',
    unconfirmedRulesOnly:
      'Unconfirmed: the rules could not tell whether this is the product, and no model judged it',
    unconfirmedByModel:
      'Unconfirmed: a model was asked and could not tell whether this is the product',
    exactByRules: 'Exact match by title rules; no model confirmed it',
    headlineExactByRules: 'exact match by title rules; no model confirmed it',
    noPrice: 'no verified price',
    taxIncluded: 'tax included',
    taxBefore: 'before tax',
    taxUnknown: 'tax not stated',
    delivered: 'Delivered total',
    stock: 'Stock',
    match: 'Match',
    readFrom: 'Read from',
    sectionUnknown: 'In a part of the list this screen cannot name',
    section: { out_of_stock: 'Out of stock', unpriced: 'No verified price' } as Record<
      string,
      string
    >,
    apart: {
      invalid_listing: 'Shown apart: something this listing states is not valid.',
      blocked_store: 'Shown apart: the store is blocked.',
      not_the_product: 'Shown apart: an accessory or a part, not the product.',
      over_budget: 'Shown apart: over your budget.',
      condition_not_asked: 'Shown apart: a condition you did not ask for.',
      outlier:
        'Shown apart: the price is far under what is asked elsewhere; check it before you trust it.',
    } as Record<string, string>,
    apartOtherCurrency: (currency: string, own: string) =>
      `Shown apart: priced in ${currency}, which is never compared with prices in ${own}.`,
    apartUnknown: 'Shown apart from the results.',
    outlierNote: (percent: string, stores: number, median: string) =>
      stores === 1
        ? `Under ${percent}% of the price at 1 other store (${median}).`
        : `Under ${percent}% of the median of the prices at ${stores} other stores (median ${median}).`,
    /** After it, where offers it was compared with are ones a model could not tell about. */
    outlierDoubt: {
      one: 'A model was asked about that offer and could not tell whether it is the product.',
      some: 'A model was asked about some of those offers and could not tell whether they are the product.',
      all: 'A model was asked about those offers and could not tell whether they are the product.',
    },
    problem: (text: string) => `What is wrong: ${text}`,
    deal: {
      lowest_seen: 'Lowest price seen',
      good_price: 'Good price',
      typical: 'Typical price',
      high: 'Above the usual price',
    } as Record<string, string>,
    dealCheapest: (stores: number, percent: string) =>
      `Cheapest of ${stores} stores, ${percent}% under the median`,
    dealUnknown: 'Deal verdict not known',
    share90: (percent: string) => `${percent}% of the last 90 days were at or below this price`,
    freshNow: 'read just now',
    freshUnknown: 'read time not known',
    freshMinutes: (n: number) => `read ${n} minute${n === 1 ? '' : 's'} ago`,
    freshHours: (n: number) => `read ${n} hour${n === 1 ? '' : 's'} ago`,
    freshOn: (when: string) => `read on ${when}`,
    readPath: {
      platform_json: "the store's own product data",
      json_ld: "the page's structured data (JSON-LD)",
      microdata: "the page's microdata",
      opengraph: "the page's preview tags (Open Graph)",
      adapter: 'a marketplace adapter',
    } as Record<string, string>,
    readPathUnknown: 'a source this screen cannot name',
    coverageTitle: 'What was checked',
    coverageChecked: (attempted: number, enabled: number) =>
      `Stores checked: ${attempted} of ${enabled}`,
    /** Of a cancelled search: these are not among those checked. */
    coverageStopped: (n: number) => `Stores stopped by the cancel before they were done: ${n}`,
    coverageWalled: (n: number) => `Walled: ${n}`,
    coverageNoPrice: (n: number) => `No verified price: ${n} store${n === 1 ? '' : 's'}`,
    coverageUnverified: (n: number) => `Found without a verified price: ${n}`,
    coverageTimedOut: (n: number) => `Timed out: ${n}`,
    /** The coverage record's `sourcesLeftOut`. */
    coverageLeftOut: (n: number) =>
      `An error in this app left ${n} source${n === 1 ? '' : 's'} out of these counts, so they can be too low`,
    coverageEngineLate: (engine: string) => `Search engine "${engine}" did not answer in time`,
    coverageMarketplaceLate: (id: string) => `Marketplace "${id}" did not answer in time`,
    coverageCatalogLate: 'The Shopify catalog did not answer in time',
    coverageEngineStopped: (engine: string) =>
      `Search engine "${engine}" was stopped by the cancel`,
    coverageMarketplaceStopped: (id: string) => `Marketplace "${id}" was stopped by the cancel`,
    coverageCatalogStopped: 'The Shopify catalog was stopped by the cancel',
    /** A model step that was due and gave no answer (the coverage record's `modelSteps`). */
    modelStepLost: (step: string, ended: string) => `AI model, ${step}: ${ended}`,
    modelStep: {
      interpret: 'reading your request',
      judge: 'judging which offers match',
      summary: 'writing the summary',
    } as Record<string, string>,
    modelStepUnknown: 'a step this screen cannot name',
    modelStepEnded: {
      cut: 'cut off by the time limit or a cancel',
      failed: 'gave no usable answer',
    } as Record<string, string>,
    modelStepEndedUnknown: 'gave no answer',
    summaryTitle: 'Summary',
    chipQuestion: (attribute: string) => `Narrow it down by ${attribute}?`,
    chipSpread: (percent: string) => `Their medians differ by ${percent}%.`,
    chipOption: (offers: number, stores: number, median: string) =>
      `${offers} offer${offers === 1 ? '' : 's'} at ${stores} store${stores === 1 ? '' : 's'}, median ${median}`,
    chipDefault: 'Showing all, grouped (the default). Pick one to search again for it alone.',
    /** A message of the stream that this page cannot read: nothing was wrong with the search. */
    unreadable:
      'This page could not read all of this search’s live view, so some of what was streamed is missing here.',
    leftOut: (n: number) => `${n} listing${n === 1 ? '' : 's'} could not be placed in the result.`,
    notStarted: 'The search ended before it read anything.',
    failed: {
      crashed: 'The search stopped on an internal error.',
      interrupted: 'The server stopped before this search ended.',
    } as Record<string, string>,
    failedUnknown: 'The search stopped.',
    /** The heading of a search's own page; its text is null until it is read, or where none was kept. */
    runTitle: (id: number, input: string | null) =>
      input === null ? `Search #${id}` : `Search #${id}: ${input}`,
    refines: (id: number): NamesSearch => ['Narrowed from ', `search #${id}`, ''],
    recentHeadline: (price: string, host: string) => `${price} at ${host}`,
    error: {
      invalid: 'The request was not valid.',
      invalid_input: 'That cannot be searched: type a product name, paste a link or a barcode.',
      not_found: 'No such search.',
      not_offered: 'Pick one of the options this search offered.',
      market_not_set: 'Set your market first.',
      market_changed:
        'Your market changed since this search, so it cannot be narrowed: start a new search.',
      too_many_streams:
        'Too many searches are open (in other tabs or windows): close one, then follow this one again.',
      busy: 'Too many searches are waiting: try again when one has finished.',
      storage_failed: 'The search could not be saved: try again.',
      network: 'The server cannot be reached.',
    } as Record<string, string>,
    errorUnknown: 'The server refused the request.',
  },

  // Chat (S§5.7 "Chat run", "Chat tools")
  chat: {
    title: 'Chat',
    intro:
      'Ask about products, prices and your watches. The assistant’s own words can be wrong, and so can an amount written in them. A price in a box headed “From this app’s records” is one this app read, shown with what it is a price of.',
    loadFailed: 'The chat could not be loaded. The app may have been updated meanwhile.',
    reload: 'Reload the page',
    // The list
    start: 'Start a new conversation',
    starting: 'Starting…',
    listTitle: 'Conversations',
    noConversations: 'No conversations yet.',
    nothingSaid: 'Nothing said yet',
    nothingVisible: '(nothing in it can be seen)',
    remove: 'Delete',
    removeLabel: (what: string) => `Delete the conversation: ${what}`,
    confirmRemove:
      'Delete this conversation? Its messages and suggestions go with it, and an answer still being written is stopped. Its searches and your watches stay.',
    removed: 'The conversation is deleted.',
    back: '← Conversations',
    readAgain: 'Read it again',
    // Whose words
    by: {
      you: 'You',
      assistant: 'Assistant',
      app: 'This app',
      unknown: 'Answer (who wrote it was not recorded)',
    } as Record<string, string>,
    /** Before a sentence of the app's in a message under another's name. */
    appSays: 'This app:',
    messagesLabel: 'Messages',
    noMessages: 'Nothing said yet. Type a message below.',
    emptyReply: 'The assistant answered, but nothing in its answer can be seen.',
    emptyUnknown: 'Nothing in this answer can be seen.',
    notAnswered: 'This was not answered, and nothing is answering it now.',
    openSettings: 'Open Settings',
    searchesStarted: 'Searches made for this answer:',
    searchLink: (id: number) => `search #${id}`,
    /** Around what a search looked for, whose words can be the assistant's: never the app's own. */
    searchQuoted: ['“', '”'],
    /** Whose wording that is, where it is certain. Whose idea the product was is not known. */
    searchWording: {
      person: '(words you typed)',
      assistant: '(the assistant’s wording, not exactly yours)',
    } as Record<string, string>,
    searchFoundNone: 'found no offer',
    // Sending and stopping
    inputLabel: 'Your message',
    send: 'Send',
    sending: 'Sending…',
    stop: 'Stop this answer',
    stopping: 'Stopping…',
    progressWriting: 'An answer is being written…',
    progressAsking: 'Asking the AI model…',
    progressStopping: 'Stopping this answer…',
    progressEnded: 'The answer has ended; reading it…',
    progressUnread: 'The answer has ended, but it could not be read.',
    progressUnfollowed: 'An answer is being written, but this page does not follow it live.',
    answerHere: 'The answer has ended.',
    tool: {
      search_products: 'Searching stores…',
      get_listing: 'Reading a stored listing…',
      list_watches: 'Reading your watches…',
      create_watch: 'Preparing a suggestion for a new watch…',
      update_watch: 'Preparing a suggestion for a watch…',
      dig_deeper: 'Asking for a deeper search…',
      suggest_profile_note: 'Preparing a note…',
    } as Record<string, string>,
    toolUnknown: 'Working…',
    followAgain: 'Follow the answer again',
    gaveUp: 'The live view of this answer was lost.',
    openAnswering: 'Open that conversation',
    // Figures, filled by code
    figureLabel: 'From this app’s records',
    priceLead: 'A price that was read',
    noPriceLead: 'A listing this answer refers to',
    headlineLead: (search: number): NamesSearch => [
      'The offer that ',
      `search #${search}`,
      ' put first',
    ],
    notKept: 'price not kept with this answer',
    noPriceRead: 'no price read',
    titleUnknown: 'title unknown',
    storeTitle: 'The store’s title:',
    listingRef: 'listing',
    listingUntitled: 'a listing with no known title',
    atHost: 'at',
    readOn: (when: string) => `Read on ${when}`,
    olderRead: 'An older read: a newer one of the same listing is also in this answer.',
    conditionStated: (condition: string) => `Condition a read stated: ${condition}`,
    conditionNotStated: 'Condition: no read had stated one',
    conditionNotRecorded: 'Condition: not recorded',
    goneWithPrice: 'Its page is gone now: this price can no longer be had.',
    gone: 'Its page is gone now.',
    judged: (search: number, what: string): NamesSearch => [
      'In ',
      `search #${search}`,
      `: ${what}`,
    ],
    relation: {
      exact: 'taken for the product that search looked for',
      variant: 'a variant of what that search looked for',
      bundle: 'a bundle with more than the product that search looked for',
      accessory_or_part: 'an accessory or a part, not the product that search looked for',
      other_model: 'another model than that search looked for',
      other_line: 'another product line than that search looked for',
      unknown: 'whether it is the product that search looked for was not decided',
    } as Record<string, string>,
    relationUnknown: 'placed in a way this screen cannot name',
    otherRead: (search: number): NamesSearch => [
      '',
      `Search #${search}`,
      ' did not judge the read shown here.',
    ],
    titleClass: {
      for_parts: 'its title or an option says it is for parts or repair',
      used: 'its title or an option says it is used',
      refurbished: 'its title or an option says it is refurbished',
      open_box: 'its title or an option says it is open box',
    } as Record<string, string>,
    titleClassUnknown:
      'its title or an option says something about its condition that this screen cannot name',
    apart: {
      invalid_listing: 'shown apart, because something the listing states is not valid',
      blocked_store: 'shown apart, because the store is blocked',
      not_the_product: 'shown apart, because it is not the product',
      other_currency: 'shown apart, because it is priced in another currency',
      over_budget: 'shown apart, because it is over the budget',
      condition_not_asked: 'shown apart, because its condition was not asked for',
      outlier: 'shown apart, because its price is far under what other stores ask',
    } as Record<string, string>,
    apartUnknown: 'shown apart, for a reason this screen cannot name',
    noOffer: {
      no_listings: (search) => ['', `Search #${search}`, ' found no offer to compare.'],
      none_qualifies: (search) => [
        'No offer of ',
        `search #${search}`,
        ' qualified as the lowest verified price.',
      ],
      no_result: (search) => ['', `Search #${search}`, ' had stored no ranked result.'],
      not_kept: (search) => [
        'What ',
        `search #${search}`,
        ' put first was not kept with this answer.',
      ],
    } as Record<string, (search: number) => NamesSearch>,
    noOfferUnknown: (search: number): NamesSearch => [
      '',
      `Search #${search}`,
      ' has no offer to show here.',
    ],
    watchRef: 'your watch',
    watchFollowsNone: 'that follows no listing now',
    missing: {
      listing: 'a listing that cannot be shown here',
      store: 'a store that cannot be shown here',
      price: 'a price that cannot be shown here',
      headline: 'a search’s first offer that cannot be shown here',
      watch: 'a watch that cannot be shown here',
      proposal: 'a suggestion that cannot be shown here',
      asked: 'what a search looked for, which cannot be shown here',
      shops: 'a number of shops that cannot be shown here',
      qualified: 'a number of shops that qualified, which cannot be shown here',
      found: 'a number of listings that cannot be shown here',
    } as Record<string, string>,
    missingUnknown: 'something that cannot be shown here',
    /** Beside what a search looked for: the words may be the assistant's own. */
    asSearched: '(as searched)',
    /** A search's counts, each with its noun. */
    counted: {
      shops: (n: number) => (n === 1 ? '1 shop' : `${n} shops`),
      qualified: (n: number) => (n === 1 ? '1 shop' : `${n} shops`),
      found: (n: number) => (n === 1 ? '1 listing' : `${n} listings`),
    } as Record<string, (n: number) => string>,
    // The card of a suggestion
    looseProposals: 'Other suggestions made in this conversation',
    /** By its letter in the conversation: a letter cannot be read as an amount. */
    cardTitle: (letter: string | null) => (letter === null ? 'Suggestion' : `Suggestion ${letter}`),
    cardFrom: 'The assistant chose what to suggest here. The words on this card are this app’s.',
    // The target price a suggestion asks for: the person types it, and no amount is ever offered.
    targetAsk: 'Choose the target price before you confirm',
    targetAmount: 'Set a target price',
    targetNone: 'No target price',
    targetKeep: (price: string) => `Keep the present target price, ${price}`,
    targetKeepNone: 'Leave it with no target price',
    targetField: (currency: string) => `Target price (${currency})`,
    /** Amounts as they can be typed in a currency of so many decimals. */
    targetExample: (decimals: number) =>
      decimals === 0 ? '1250' : `1250 or 1249.${'9'.repeat(decimals)}`,
    targetForm: (decimals: number, example: string) =>
      decimals === 0
        ? `Digits only, with no separator and no decimals: ${example}.`
        : `Digits only, with no thousands separator; a point or a comma goes before the decimals, of which there can be ${decimals}: ${example}.`,
    targetUnread: (currency: string, example: string) =>
      `This cannot be read as an amount of ${currency} above zero. Type it like ${example}.`,
    targetNotChosen: 'not chosen yet',
    dependsOnTarget: 'depends on the target price',
    targetToType: 'an amount for you to type',
    targetNotAsked:
      'A target price was suggested too. The watch keeps its own settings, so none is asked for.',
    heldTarget: (price: string) => `Once this was done, the watch held a target price of ${price}.`,
    heldNoTarget: 'Once this was done, the watch held no target price.',
    cardKind: { create_watch: 'Add a watch', update_watch: 'Change a watch' } as Record<
      string,
      string
    >,
    cardLoading: 'Reading the suggestion…',
    cardGone: 'This suggestion can no longer be shown.',
    confirm: 'Confirm',
    confirmWith: (price: string) => `Confirm with ${price}`,
    confirmWithNone: 'Confirm with no target price',
    confirmKeeping: (price: string) => `Confirm, keeping ${price}`,
    dismiss: 'Dismiss',
    lookAgain: 'Look again',
    confirming: 'Confirming… This can take about two minutes; it is safe to wait.',
    dismissing: 'Dismissing…',
    expires: (when: string) => `It expires on ${when}.`,
    cannotConfirmHere: 'Nothing has changed yet, but this cannot be confirmed here.',
    openWatch: 'Open the watch',
    aboutWatch: 'Watch',
    versionIs: 'version:',
    pricedIn: (currency: string) => `priced in ${currency}`,
    currencyNotKnown: 'currency not known',
    pageGone: 'its page is gone',
    listingNotYours: 'The listing is no longer among your searches or watches.',
    noListings: 'It follows no listing now.',
    fact: {
      target: 'Target price',
      suggestedTarget: 'Suggested target price',
      suggestedChecked: 'Suggested: checked',
      drop: 'Alert on a drop',
      restock: 'Alert when back in stock',
      checked: 'Checked',
    },
    noTarget: 'none',
    noDrop: 'no',
    dropAt: (percent: string) => `of at least ${percent}%`,
    yes: 'yes',
    no: 'no',
    active: 'yes',
    paused: 'paused',
    change: (now: string, after: string) => `${now} now, ${after} once confirmed`,
    changeNotChosen: (now: string) => `${now} now, what follows is not chosen yet`,
    stays: (now: string) => `${now} (stays)`,
    changesNothing: 'You already watch this: confirming changes nothing.',
    alreadyFollowed: 'A watch of yours already follows this listing.',
    oneMoreWatch: 'Confirming makes one more watch.',
    nothingDone: 'The server was busy and nothing was done. You can press it again.',
    refusedNothingDone: 'The server refused the request and nothing was done.',
    answerLost: 'The server did not answer, so whether this was done is not known here.',
    answerFailed: 'The server answered with an error, so whether this was done is not known here.',
    answerUnread:
      'The server’s answer could not be read, so whether this was done is not known here.',
    readAfterLost:
      'It was not known whether that was done; this is the suggestion as it was read afterwards.',
    // Refusals
    error: {
      not_found: 'This conversation does not exist, or it was deleted.',
      applying: 'It was not deleted: a change suggested in it was being made. Try again shortly.',
      busy: 'The server was busy, so this could not be done. Try again.',
      too_many_streams:
        'This answer is not followed live: too many were being followed at once, in other tabs or windows. Close one, then follow it again.',
      network: 'The server did not answer.',
    } as Record<string, string>,
    errorUnknown: 'The server answered with an error.',
    errorUnread: 'The server’s answer could not be read.',
    // A message that was not taken, or may not have been. Each says what happened then.
    answeringHere:
      'Your message was not sent: an answer was still being written in this conversation. Send it again once that one has ended, or stop it first.',
    answeringEnded:
      'Your message was not sent: an answer was still being written then. It has ended since, so you can send your message again.',
    answeringElsewhere:
      'Your message was not sent: an answer was being written in another conversation. Send it again once that one has ended, or stop it there first.',
    answeringSomewhere:
      'Your message was not sent: another answer was being written. Send it again once that one has ended.',
    sendInvalid:
      'Your message was not sent: nothing in it can be seen, or it is longer than 8,000 characters.',
    sendBusy: 'Your message was not sent: the server was busy. Try again.',
    sendSignedOut: 'Your message was not sent: your session had ended. Sign in again.',
    sendRefused: 'Your message was not sent: the server refused it.',
    sendFailed:
      'The server answered with an error, so your message may have been saved. Look above before you send it again.',
    sendUnread:
      'The server’s answer could not be read, so your message may have been saved. Look above before you send it again.',
    sendLost:
      'The server did not answer, so your message may have been saved. Look above before you send it again.',
  },

  // LLM endpoints: the wizard's step 3 and Settings → AI models (S§5.12, S§5.7)
  llm: {
    stepTitle: 'AI model',
    stepIntro:
      'Searches can use an AI model to read what you ask for and to judge which listings match. Choose where it runs, or go on without one: searches then run on rules only and say so.',
    sectionTitle: 'AI models',
    noModel: 'No model configured: searches run on rules only.',
    chooseWire: 'Where the model runs',
    wire: {
      anthropic_messages: 'Anthropic (Claude)',
      chat_completions: 'OpenAI-compatible',
      responses: 'OpenAI Responses',
    } as Record<string, string>,
    wireUnknown: 'A connection type this screen cannot name',
    role: {
      planner: 'reading your searches',
      judge: 'judging matches',
      chat: 'chat',
      browse: 'browsing',
    } as Record<string, string>,
    roleUnknown: 'a use this screen cannot name',
    roleLabel: 'Used for',
    keyLabel: 'API key',
    keyOptionalLabel: 'API key (optional)',
    keyHelp:
      'Typed here, sent to this server once per save and stored encrypted; it is never shown again.',
    keyAgainHelp:
      'Leave it empty to keep the stored key. Type it again only if the key was wrong or the address changed.',
    baseUrlLabel: 'Base URL',
    baseUrlHelp: 'For example https://openrouter.ai/api/v1 or http://192.168.1.20:11434/v1',
    modelLabel: 'Model',
    modelIdLabel: 'Model id',
    listModels: 'List the models this key can use',
    listingModels: 'Asking Anthropic for the model list…',
    noModels: 'This key can use no model.',
    pickModel: 'Choose a model',
    save: 'Save and test',
    skip: 'No model yet',
    skipping: 'Saving…',
    continue: 'Continue',
    bothRoles:
      'The model is saved twice, once for reading searches and once for judging matches; each save tests it with about 9 short requests.',
    savingRole: (role: string, n: number, of: number) =>
      `Saving and testing the model for ${role} (${n} of ${of}, about 9 requests)…`,
    defaultName: (wire: string, role: string) => `${wire} for ${role}`,
    // Outcomes
    passed: (role: string) => `The model for ${role} passed its test and is switched on.`,
    savedOff: (role: string) => `The model for ${role} passed its test and was saved switched off.`,
    failed: (role: string, why: string) =>
      `The model for ${role} did not pass its test and was saved switched off: ${why} Fix it and try again, or remove it.`,
    refusedRole: (role: string, why: string) => `The model for ${role} was not saved: ${why}`,
    missingRoles: (roles: string) =>
      `No model is working for ${roles}: that part runs on rules only.`,
    notApplied: (why: string) => `Nothing was changed: ${why}`,
    updated: 'Saved.',
    updatedOn: 'Saved and switched on.',
    probeDiffers: (n: number) =>
      `The test passed, but its findings differ from the stored record in ${n} place${n === 1 ? '' : 's'}; the stored record was kept.`,
    probeFailedNow: (why: string) => `The test failed: ${why}`,
    probeFilled: 'The test passed and filled in the record.',
    probeKept: 'The test passed; the stored record already agrees.',
    pricesIncompleteNow:
      'Its prices are incomplete: the spend cap cannot be enforced for it until they are confirmed or edited.',
    retry: 'Try again',
    retrying: 'Trying again…',
    remove: 'Remove it',
    removed: 'Removed.',
    confirmRemove: (name: string) => `Remove "${name}"? Its stored key is deleted with it.`,
    // Probe failure reasons
    probeFailure: {
      unreachable: 'the address could not be reached.',
      unauthenticated: 'the key was refused.',
      refused: 'this connection type cannot be tested.',
      invalid_base_url: 'the base URL is not one this connection type takes.',
      not_found: 'the address or the model was not found there.',
      unavailable: 'the service was busy or did not answer in time: try again later.',
      aborted: 'the test was cancelled.',
    } as Record<string, string>,
    probeFailureUnknown: 'the test failed.',
    // Refusals
    refusal: {
      invalid: 'The server refused it.',
      invalid_credentials: 'The key was refused.',
      already_set:
        'Another model already serves that use, or it changed meanwhile: switch the other one off first, or reload.',
      not_found: 'That model entry no longer exists.',
      network: 'The server cannot be reached.',
    } as Record<string, string>,
    refusalUnknown: 'The server refused the request.',
    listUnavailable: 'The model list could not be read: try again.',
    field: {
      key: 'Check the key: 8 to 1,000 visible characters with no space, quote or backslash; a key goes over plain http only to a local address (use https otherwise).',
      baseUrl:
        'Check the base URL: an http(s) address with no user name, query or fragment; for Anthropic choose "Anthropic (Claude)" instead.',
      model: 'Check the model id.',
      name: 'Check the name.',
      role: 'Check what it is used for.',
      wire: 'Check the connection type.',
      enable: 'It cannot be switched on this way.',
      capabilities:
        'Check the capabilities: "Reasoning can be switched off" must agree with how it is switched off.',
      prices:
        'Check the prices: the currency must be one with minor units, and a second (long-prompt) card stands only beside a whole first card.',
      expectedUpdatedAt: 'It changed meanwhile: reload and edit again.',
    } as Record<string, string>,
    serverSays: (message: string) => `(The server says: ${message})`,
    // The list
    on: 'On',
    off: 'Off',
    keySet: 'Holds a key',
    keyNone: 'No key',
    keyUnreadable: 'Holds a key that cannot be read (the master key changed): enter it again.',
    breakerOpen: (failures: number, when: string) =>
      `Paused after ${failures} failed call${failures === 1 ? '' : 's'}; tried again after ${when}.`,
    pricesIncomplete:
      'Prices incomplete: the spend cap cannot be enforced for this model until its prices are confirmed or edited.',
    priceNote: (note: string) => `Note from the price list: ${note}`,
    pricesUnknown: 'Prices: not known.',
    prices: (currency: string, parts: string) =>
      `Prices per million tokens (${currency}): ${parts}`,
    priceParts: (input: string, output: string, read: string, write: string) =>
      `input ${input}, output ${output}, cache read ${read}, cache write ${write}`,
    longPrompt: (above: string, parts: string) => `above ${above} input tokens: ${parts}`,
    contextSize: (n: string) => `Context: ${n} tokens`,
    neverProbed: 'Not tested yet.',
    lastProbeOk: (when: string) => `Last test passed on ${when}.`,
    lastProbeFailed: (when: string, why: string) => `Last test failed on ${when}: ${why}`,
    switchOn: 'Switch on',
    switchOff: 'Switch off',
    probeAgain: 'Test again',
    probing: 'Testing (about 9 requests)…',
    add: 'Add a model',
    cancel: 'Cancel',
    // Editing the record by hand
    editRecord: 'Edit capabilities and prices',
    confirmPrices: 'Confirm these prices',
    pricesConfirmed: 'Prices confirmed: the spend cap now counts this model.',
    recordSaved: 'Saved by hand.',
    nothingChanged: 'Nothing was changed.',
    changedMeanwhile:
      'It changed meanwhile, so nothing was saved: the values shown are the current ones.',
    editDropped: 'The record changed, so what you typed was not kept.',
    keyReplaced: 'The key was replaced and the test passed.',
    keyReplacedStillOff:
      'The key was replaced and the test passed. The model is still switched off: use "Switch on" when you want it used.',
    rekey: 'Enter the key again',
    rekeySave: 'Save the key and test',
    rekeyEmpty: 'Type the key first.',
    pricesTitle: 'Prices per million tokens',
    pricesHelp:
      'As decimals in the currency billed, up to nine places. Leave a price blank if it is not known (blank is not free: 0 is). Leave every field blank to clear the prices.',
    currencyLabel: 'Currency (ISO code)',
    priceInput: 'Input',
    priceOutput: 'Output (reasoning included)',
    priceCacheRead: 'Cache read',
    priceCacheWrite: 'Cache write',
    priceBad: (field: string) => `"${field}" is not a price this record can hold.`,
    capabilitiesTitle: 'Capabilities',
    capabilitiesHelp:
      'What the test found. Change one only if you know better: "unknown" is never read as "no".',
    numberBad: (field: string) => `"${field}" must be a whole number above 0, or blank.`,
    flag: { yes: 'yes', no: 'no', unknown: 'unknown' } as Record<string, string>,
    capability: {
      contextLength: 'Context size (tokens)',
      maxOutputTokens: 'Output cap (tokens)',
      maxTokensField: 'Field that caps output',
      supportsDeveloperRole: 'Developer role',
      supportsUsageInStreaming: 'Usage in streamed replies',
      thinkingFormat: 'Where reasoning arrives',
      supportsTools: 'Tool calls',
      requiresToolResultName: 'Tool results need the tool name',
      supportsForcedToolChoice: 'Forced tool choice',
      supportsParallelToolCalls: 'Parallel tool calls',
      supportsToolChoiceNone: 'Tool choice "none"',
      supportsJsonSchema: 'JSON Schema output',
      supportsStrictMode: 'Strict mode',
      supportsJsonObject: 'JSON object output',
      supportsReasoningOff: 'Reasoning can be switched off',
      reasoningOffSwitch: 'How reasoning is switched off',
      cachedTokensSeen: 'Cached tokens reported',
    } as Record<string, string>,
    keptAsStored: 'The speed and the reasoning levels are kept as the test found them.',
  },
} as const;

/**
 * A code the server sends, in words: its entry in `words`, or, for a code this screen does not
 * know yet, the generic `fallback` with the code kept beside it (shown in small type) so it can
 * still be looked up. Codes are never shown on their own.
 */
export interface Worded {
  readonly text: string;
  /** The code, when `text` is the fallback; null when the code has words of its own. */
  readonly code: string | null;
}

export function worded(
  words: Readonly<Record<string, string>>,
  code: string,
  fallback: string,
): Worded {
  const text = Object.hasOwn(words, code) ? words[code] : undefined;
  return text === undefined ? { text: fallback, code } : { text, code: null };
}
