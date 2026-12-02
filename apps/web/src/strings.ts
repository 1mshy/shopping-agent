// Every user-facing string of the minimal UI, in English, in one plain object so the i18n work of
// Phase 3 can lift it into locale files. Functions take the values they interpolate.
export const t = {
  appName: 'Agentic Dasher',
  loading: 'Loading…',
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
    'Watching by name needs the store directory, which is not built yet. Paste a product link instead.',
  counts: (tracked: number, candidate: number, excluded: number) =>
    `${tracked} followed · ${candidate} suggested · ${excluded} no longer followed`,
  statusUnknown: 'state not known',
  reference: 'Reference price',
  referenceNone: 'none yet',
  referenceKind: {
    median_verified: 'the middle price of the verified stores',
    user_confirmed: 'set by you',
  } as Record<string, string>,
  referenceKindUnknown: 'how it was set is not known',
  lastDropAlert: 'Last price-drop alert',
  lastRestockAlert: 'Last restock alert',
  delivery: {
    accepted: 'delivered',
    awaiting_delivery: 'awaiting delivery',
    undelivered: 'not delivered',
  } as Record<string, string>,
  open: 'Open',

  // Watch detail
  checkNow: 'Check now',
  checking: 'Checking…',
  checkQueued: 'Check started; the page refreshes in a moment.',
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
  targetMismatch:
    'The target is in a different currency from the prices read; it is never compared.',
  restockLabel: 'Alert when back in stock',
  rulesSaved: 'Rules saved.',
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
    used_like_new: 'Used, like new',
    used_good: 'Used, good',
    used_fair: 'Used, fair',
    for_parts: 'For parts or repair',
    unknown: 'Not stated by the store',
  } as Record<string, string>,
  conditionUnknownCode: 'Not known',
  conditionUnknownFlag: 'condition not stated: left out of the reference price',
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
    refused_by_policy: 'this app does not read that address (one of its safety rules).',
    no_price: 'the page was read but showed no price for this product.',
    multiple_prices: 'the page showed several prices for this product, so none was taken.',
    fetch_failed: 'the page could not be fetched.',
  } as Record<string, string>,
  readFailureUnknown: 'of a problem this screen cannot name.',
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
    `Gone since ${when}: ${reason ?? 'the product page is gone'}. It is checked once a week and comes back on its own if the page answers again; meanwhile the watch looks for the product again, on this store first.`,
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
  lowestRecorded: 'Lowest recorded',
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
  loadMore: 'Load more',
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
  keepChannelSecret: 'Leave blank to keep the stored credential.',
  enableChannel: 'Enable',
  disableChannel: 'Disable',
  removeChannel: 'Remove',
  confirmChannelRemoval: (name: string) => `Remove “${name}”?`,
  cancelChannel: 'Cancel',
  test: 'Test',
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
