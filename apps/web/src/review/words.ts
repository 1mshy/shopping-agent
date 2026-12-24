// Every word of the review queue (S§5.16), loaded with its route and not with the app. What an answer
// means is the rule of the file itself (evals/search/lib/review.ts `REVIEW_RULE`), in words for the
// screen; words.test.ts holds the two together. The rule for a price is another one in each format of
// a file: only that of the file at hand is shown, and the file's own text for a rule not known here.
//
// Nothing here may say what is still to come: which listing has no price question tells which one the
// engine called exact.
import type {
  MatchRelation,
  ReviewExcerptKind,
  ReviewFormat,
  ReviewPriceFrom,
  ReviewVerdict,
} from '@agentic-dasher/shared';
import type { OfferProblem } from './steps.ts';

/** Of a price and of a first offer alike, in format 6. */
const byTheAnswer = [
  '“No” when that answer shows that the figure is something else: another version, a struck-out price, a price per unit or a month.',
  'Where the answer was not kept or does not settle it, judge by the page as it is now: “Unclear” when the page has changed, is gone or cannot be read.',
] as const;
/** What the rule of format 6 leaves for the owner of the project to say. */
const notRuled =
  'Two cases are not ruled yet: the shop’s product data states this price and its visible page asked another one at that time; or nothing but product data was read. Then use “Leave it blank”, which asks for a note that says why. The file can only be downloaded as unfinished after that. Leave nothing else blank: one blank can keep the eval from giving any figure for how many prices are right, or for how many best offers were found.';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const andLeft = (left: number) => (left === 0 ? '' : `, ${left} left blank`);

export const w = {
  title: 'Label an eval run',
  back: '← Files to label',
  backToDiagnostics: '← Diagnostics',
  loading: 'Loading…',

  // The list and the import
  intro:
    'A person judges what an eval run found, without seeing what the app decided, and takes the same file back with the answers in it.',
  keepCopy:
    'The app’s scheduled backup does not hold these files. The downloaded file is the copy to keep: download it after every sitting.',
  importTitle: 'Bring a file in',
  importFile: 'The run’s review.json',
  importFileHint:
    'From evals/out/search/<run>/. Bring in a run only once it has finished: the eval refuses answers to an earlier state of a run.',
  reviewer: 'Your handle',
  reviewerHint:
    'A made-up short name such as l1, in small letters and digits. It goes into the file: never your name or email address.',
  reviewerForm:
    'A handle is small letters, digits, “-” and “_”, at most 32, and starts with a letter or digit.',
  importGo: 'Bring it in',
  importing: 'Bringing it in…',
  chooseFile: 'Choose a file first.',
  notJson: 'This file is not JSON. Choose the review.json of a run.',
  fileUnread: 'The browser could not read this file. Choose it again.',
  importUnsure:
    'It is not known whether the file came in. The list was asked for again: look for it there, or bring it in again, which does no harm.',
  listTitle: 'Files',
  noFiles: 'No file here yet.',
  split: { dev: 'dev products', held_out: 'held-out products' } as const,
  openFile: 'Go on',
  openFileLabel: (run: string) => `Go on with ${run}`,
  by: (handle: string, when: string) => `Labelled by ${handle}, brought in ${when}`,
  lastAnswer: (when: string) => `Last answer ${when}`,
  noAnswerYet: 'No answer yet',
  remove: 'Delete',
  removeLabel: (run: string) => `Delete ${run}`,
  confirmRemove: (run: string) =>
    `Delete ${run} from this app? It holds no answer. The file it came from is not touched.`,
  removed: 'The file is deleted from this app.',
  removeUnsure: 'It is not known whether it was deleted. The list was asked for again.',
  damagedTitle: 'Damaged',
  damaged: (id: string) =>
    `The stored files of ${id} do not hold what the app wrote. Answers may be in them.`,
  setAside: 'Move it out of the list',
  setAsideLabel: (id: string) => `Move ${id} out of the list`,
  confirmSetAside: (id: string) =>
    `Move ${id} out of the list? Answers may be in it, so it is not deleted: it goes to a folder of its own in the app’s data folder, whose name is shown next. The same run can be brought in again then.`,
  wasSetAside: (folder: string) =>
    `It was moved to ${folder} in the app’s data folder. Answers may be in there: look before you delete it.`,
  readAgain: 'Read it again',
  readListAgain: 'Read the list again',

  // Where the person is
  pairAt: (n: number, of: number) => `Product ${n} of ${of}`,
  listingAt: (n: number, of: number) => `Listing ${n} of ${of}`,
  answered: (n: number, of: number) => `${n} of ${of} answered`,
  progress: {
    relations: (n: number, of: number) => `Listings: ${n} of ${of}`,
    bestOffers: (n: number, of: number) => `Best offers: ${n} of ${of}`,
    prices: (n: number, of: number, left = 0) =>
      of === 0
        ? 'Prices: none shown so far'
        : `Prices: ${n} of the ${of} shown so far${andLeft(left)}`,
    headlines: (n: number, of: number, left = 0) =>
      of === 0
        ? 'First offers: none shown so far'
        : `First offers: ${n} of the ${of} shown so far${andLeft(left)}`,
  },
  progressLabel: 'How far this is',

  // What is asked about
  asked: 'The product asked for',
  query: 'Searched for',
  brand: 'Brand',
  model: 'Model',
  mpn: 'Maker’s number',
  gtin: 'GTIN',
  condition: 'Condition',
  pack: 'In the pack',
  market: 'Market',
  anyValue: 'any value is fine',
  listing: 'The listing',
  untitled: 'no title was read',
  store: 'Shop',
  openPage: 'Open the page',
  noPage: 'No page to open:',
  readAt: (when: string, ago: string) => `Read ${when}, ${ago}`,
  readUnknown: 'When it was read is not recorded',
  ago: (minutes: number) => {
    if (minutes < 60) return 'less than an hour ago';
    const hours = Math.floor(minutes / 60);
    if (hours < 48) return `${count(hours, 'hour', 'hours')} ago`;
    return `${Math.floor(hours / 24)} days ago`;
  },

  // The questions
  relationAsk: 'Is this the product?',
  relationHint:
    'Open the page and judge it against the product asked for. Condition does not matter here.',
  relation: {
    exact: {
      name: 'Yes, this product',
      hint: 'every detail agrees, but for those marked “any value is fine”',
    },
    variant: {
      name: 'A variant of it',
      hint: 'another size, edition, combination or colour that matters',
    },
    bundle: { name: 'A bundle', hint: 'the product with other things' },
    accessory_or_part: { name: 'An accessory or a part', hint: 'for the product, not the product' },
    other_model: { name: 'Another model', hint: 'of the same brand and line' },
    other_line: { name: 'Another line or brand', hint: 'or another thing altogether' },
    unknown: { name: 'Cannot tell', hint: 'counts as not the product' },
  } as const satisfies Record<MatchRelation, { name: string; hint: string }>,
  relationLoose:
    'Between “another model” and “another line” the border is loose, and no gate turns on it.',
  priceAsk: 'Was this the item price on the page?',
  /** What an answer about a price means, by the format of the file. */
  priceRule: {
    5: [
      '“Yes” when it is the item price for the version shown, in the currency the shop bills in, by the page as it is now.',
      '“Unclear” when the page has changed since, is gone or cannot be read.',
    ],
    6: [
      '“Yes” when it is the item price for the version shown, in the currency the shop bills in, as the shop stated it when the price was read. Judge that by what the shop answered then, which stands above, also when its page says another price today.',
      ...byTheAnswer,
      notRuled,
    ],
  } as const satisfies Record<ReviewFormat, readonly string[]>,
  bestAsk: 'What is the best offer you can find?',
  bestHint: (currency: string) =>
    `The lowest item price of the product, new and in stock, in ${currency}, found by any means, the listings here included.`,
  offerUrl: 'Address of its page',
  offerAmount: (currency: string) => `Item price in ${currency}`,
  offerForm: (example: string) =>
    `Type it as ${example}: a point before the decimals, no comma, no sign between thousands.`,
  offerProblem: (problem: OfferProblem, example: string): string => {
    if (problem.field === 'url') {
      return problem.why === 'long'
        ? 'This address is longer than 2,000 characters.'
        : 'Give the whole address of the page, from https:// on.';
    }
    if (problem.why === 'zero') return 'The price of an offer is more than zero.';
    return problem.why === 'decimals'
      ? `This currency has fewer decimals. Type the price as ${example}.`
      : `This is not read as an amount, and not guessed at. Type it as ${example}.`;
  },
  offerSave: 'Save this offer',
  offerNone: 'Nobody sells it there',
  headlineAsk: 'Is this first offer right?',
  headlineRule: {
    5: [
      'The run put this offer first. “Yes” when it is the product asked for, judged as at a listing, at the item price on its page as it is now. “Unclear” counts as not found.',
    ],
    6: [
      'The run put this offer first. “Yes” when it is the product asked for, judged as at a listing, at its item price as the shop stated it when the price was read. Judge that by what the shop answered then, which stands above, also when its page says another price today. “Unclear” counts as not found.',
      ...byTheAnswer,
      notRuled,
    ],
  } as const satisfies Record<ReviewFormat, readonly string[]>,
  ruleWhole: 'The rule of this file, whole',
  /** Before the answers, where the rule itself is below them. */
  ruleOtherBelow:
    'What an answer means here is said by a rule of this file’s own, which stands below the answers. Read it first.',
  ruleOther:
    'This file has a rule of its own that this page has no words for. Judge by the rule itself, also where a word beside an answer says something else:',
  /** Of a file that was brought in before the rule was looked at. */
  ruleNone:
    'This file does not say what an answer means, and the eval would refuse its labels. What is answered here can still be downloaded.',
  /** What a price was `read` from, as evals/search/README.md says what each field means. */
  readFrom: {
    title: 'What the shop answered when this price was read',
    notKept: 'The shop’s answer was not kept.',
    why: 'Why, as the run says:',
    judgeNow:
      'Judge by the page as it is now: “Unclear” when it has changed, is gone or cannot be read.',
    unreadable:
      'What the shop answered cannot be shown here: the file says it in a way that this app does not know.',
    leaveUnreadable: 'Use “Leave it blank” here.',
    variant: 'Version priced, as the shop names it:',
    noVariant: 'The shop names no version.',
    priceFrom: {
      shown: 'The price was read at the place that the first piece shows.',
      cut: 'The first piece shows the place of the price, but not whose price it is: the shop’s number of what it prices stands too far from it.',
      likely:
        'No single place could be shown to be the one this price was read from: the pieces are the best found.',
      not_found:
        'This price was found nowhere in what was kept of the answers, or only in hundredths and not named as a price.',
    } as const satisfies Record<ReviewPriceFrom, string>,
    notReproduced:
      'Read once more, these answers did not give this price again. They are what the shop had answered by then: the price may be from any of them, or from one that only the kept file holds.',
    visible: {
      yes: 'The visible text of the page held this price.',
      no: 'The visible text of the page did not hold this price.',
      none: 'No visible text was read: only the shop’s product data, or a page too large to read whole.',
    },
    leaveData:
      'Until the owner of the project has ruled on it, the rule leaves such a price blank, with a note: use “Leave it blank”.',
    noPieces: 'There is no piece of an answer to show.',
    status: (code: number) => `answered with the code ${code}, not 200`,
    cart: 'the shop’s cart was in',
    hundredths:
      'At an address that ends in “.js” prices are in hundredths, whatever the currency: 15999 is 159.99, and 2288000 is ¥22,880.',
    hidden:
      '“[hidden]” is not the shop’s: the run left something out there for privacy, at times a part of a product’s own text. Read the whole answer before you judge a price beside it.',
    pieces: (n: number) =>
      `${count(n, 'piece', 'pieces')} of it, in a box that scrolls. A sign that cannot be seen is shown by its code, as [U+202E], but for one that joins or varies the sign beside it.`,
    box: 'Pieces of what the shop answered',
    kind: {
      source: 'Around the price, as the shop sent it',
      currency: 'Where the shop states its currency',
      visible: 'What a buyer saw around the price',
      visible_other: 'Other prices that a buyer saw',
    } as const satisfies Record<ReviewExcerptKind, string>,
    ofAnswer: (n: number) => `answer ${n}`,
    where: 'Where the whole answer is kept',
    whereHow:
      'In the folder of the run, on the machine that ran it. “Output” in evals/search/README.md says how to read it.',
  },
  verdict: { yes: 'Yes', no: 'No', unclear: 'Unclear' } as const satisfies Record<
    ReviewVerdict,
    string
  >,
  unclearHint: 'counts as not correct',
  yourAnswer: 'your answer',
  blank: 'no answer',

  // Leaving a price or a first offer blank, and taking an answer about one back
  leaveBlank: { name: 'Leave it blank', hint: 'where the rule says so; it asks for a note' },
  leftBlank: 'left blank by the rule',
  leftOpening: (amount: string) => `${amount} left blank:`,
  /** Each holds for all that the file's words can mean (evals/search/lib/excerpt.ts, pages.ts). */
  leftWhy: {
    noText: 'no visible text of a page was read.',
    notInText: 'the visible text that was read did not hold this price.',
    unreadable: 'what the shop answered cannot be shown.',
  },
  leaveSave: 'Save the note and leave it blank',
  sayWhy: 'Say in the note why this is left blank.',
  nextLeft: 'Go to the next one left blank',
  takeBack: 'Take this answer back',
  takenBack: 'The answer is taken back, and the question is open again.',

  // Notes
  noteTitle: 'Note',
  noteOfListing: 'Note on this listing',
  noteOfPair: 'Note on this product',
  noteFree: '(not needed)',
  noteForBlank: '(needed only where it is left blank)',
  noteSave: 'Save the note',
  noteUnsaved: 'This note is not saved yet.',
  noteSaved: 'The note is saved.',
  notesUnsaved: (n: number) =>
    `${count(n, 'note is', 'notes are')} written but not saved. Leaving this page loses ${n === 1 ? 'it' : 'them'}.`,

  // Changing an answer
  settled: 'You have answered this.',
  settledLeft: 'You have left this blank.',
  change: 'Change this answer',
  changeWarn:
    'More was shown because of this answer, and it may tell what the app decided. Change the answer only to put a mistake right. How many were changed is counted, and shown beside the download.',
  changeTaken:
    'If you have downloaded the file already, that copy no longer matches after a change: download it again then.',
  leave: 'Leave it as it is',
  pressChange: 'This is answered already. Use “Change this answer” first.',
  /** Before the answer itself. */
  putBack: 'Put back the answer before:',
  undo: 'Undo',
  nothingToUndo: 'Nothing left to undo in this sitting.',
  undone: 'The answer before is back.',
  undoneElsewhere:
    'The answer before is back. That was at another question: this one stays while you write the note.',
  contradiction:
    'You said that nobody sells this product there, and that the first offer is right. Both cannot be so: change one of them.',

  // Saving
  saving: 'Saving…',
  saved: 'Saved.',
  /** After that a save is stored, while a note is being written. */
  goOnAfterNote: 'Go on with “On” when the note is written.',
  lookingUp: 'It is not known whether your answer was saved. Looking at what is stored…',
  stillUnknown:
    'It is not known whether your answer was saved, and what is stored could not be read. The question stays closed until it has been read.',
  lookAgain: 'Look at what is stored',
  savedAfterAll: 'Your answer was saved.',
  notSaved: 'Your answer was not saved. Give it again.',
  refused: (message: string) => `This was not saved. ${message}`,
  heldBackNow: 'This question is not shown any more: an answer before it was changed elsewhere.',
  conflict:
    'Another answer to this question was saved meanwhile, in another tab or on another device.',
  conflictStored: 'Saved now:',
  conflictMine: 'Yours:',
  keepStored: 'Keep what is saved',
  saveMine: 'Save mine instead',

  // Moving
  prev: 'Back',
  next: 'On',
  nextOpen: 'Go to the next open question',
  moveLabel: 'Move between questions',

  // Keys
  keysTitle: 'Keys',
  keysOn: 'Use the keys',
  keys: [
    ['1 to 7', 'say what a listing is'],
    ['Y, N, U', 'yes, no, unclear'],
    ['O', 'open the page'],
    ['Z', 'undo'],
    ['C', 'change an answer given'],
    ['← →', 'move between questions'],
  ] as const,
  /** In a file of format 6 alone. */
  keyBlank: ['B', 'leave a price blank, with a note'] as const,

  // The end, and the file
  allDone: 'Every question is answered',
  allDoneNext: 'Download the file, then grade the run with it.',
  allGiven: (left: number) => `Every question is answered or left blank: ${left} left blank`,
  allGivenNext:
    'The file can be downloaded now, as unfinished. What is left blank can still be answered here.',
  toLeft: 'Go through those left blank',
  someOpen: 'This is the end of the questions, and some are open',
  contradictionsTitle: 'Two answers that cannot both be so',
  fileTitle: 'The file with your answers',
  fileHow:
    'To grade: save it as the run’s review.json and run “node evals/search/report.ts <run>”, or give its path with --labels.',
  download: 'Download the file',
  downloading: 'Asking for the file…',
  downloaded: 'The file was handed to the browser as review.json.',
  unfinishedWarn:
    'Questions are still open. The file says what the app decided about every listing, so do not look into it before you have answered them. That it was taken early is recorded, and shown here.',
  /** When nothing is open but what was left blank on purpose. */
  unfinishedLeft:
    'What is left blank keeps the file unfinished. The file says what the app decided about every listing: if you mean to answer those left blank later, do not look into it before. That it was taken early is recorded, and shown here.',
  downloadUnfinished: 'Download it unfinished',
  notNow: 'Not now',
  takenEarly: (when: string) => `First downloaded with questions open: ${when}`,
  changed: (relations: number, bestOffers: number) =>
    `Answers changed after more was shown: ${count(relations, 'listing', 'listings')}, ${count(bestOffers, 'best offer', 'best offers')}`,

  // Failures
  unread: 'The answer that came was not one this app reads.',
  notFound:
    'This file was not found just now. That does not prove that it is gone: read it again before you do anything else about it.',
} as const;
