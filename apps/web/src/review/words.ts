// Every word of the review queue (S§5.16), loaded with its route and not with the app. What an answer
// means is the rule of the file itself (evals/search/lib/review.ts `REVIEW_RULE`), in words for the
// screen; words.test.ts holds the two together. The sheet does not say which format a file is of, and
// the rule for a price is another one in each, so the page says both.
//
// Nothing here may say what is still to come: which listing has no price question tells which one the
// engine called exact.
import type { MatchRelation, ReviewVerdict } from '@agentic-dasher/shared';
import type { OfferProblem } from './steps.ts';

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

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
    prices: (n: number, of: number) =>
      of === 0 ? 'Prices: none shown so far' : `Prices: ${n} of the ${of} shown so far`,
    headlines: (n: number, of: number) =>
      of === 0 ? 'First offers: none shown so far' : `First offers: ${n} of the ${of} shown so far`,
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
  priceHint:
    'For the version shown, in the currency the shop bills in. What the price is judged by depends on the format of the file:',
  /** What a price, and that of a first offer, is judged by. */
  judgedBy: {
    six: 'Format 6, which the eval writes now: by what the shop answered when the price was read, also when its page shows another price today. This page does not show that answer yet, nor whether it was kept. So leave this question open and go on with “On”.',
    fivePrice:
      'Format 5, from before: by the page as it is now. “Unclear” when the page has changed since, is gone or cannot be read.',
    fiveHeadline: 'Format 5, from before: by its page as it is now.',
    unsure: 'If you do not know the format, leave the question open too.',
  },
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
  headlineHint:
    'The run put this offer first. “Yes” when it is the product asked for, at the item price on its page; “Unclear” counts as not found. What the price is judged by depends on the format of the file:',
  verdict: { yes: 'Yes', no: 'No', unclear: 'Unclear' } as const satisfies Record<
    ReviewVerdict,
    string
  >,
  unclearHint: 'counts as not correct',
  yourAnswer: 'your answer',
  blank: 'no answer',

  // Notes
  noteTitle: 'Note',
  noteOfListing: 'Note on this listing (not needed)',
  noteOfPair: 'Note on this product (not needed)',
  noteSave: 'Save the note',
  noteUnsaved: 'This note is not saved yet.',
  noteSaved: 'The note is saved.',
  notesUnsaved: (n: number) =>
    `${count(n, 'note is', 'notes are')} written but not saved. Leaving this page loses ${n === 1 ? 'it' : 'them'}.`,

  // Changing an answer
  settled: 'You have answered this.',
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
  contradiction:
    'You said that nobody sells this product there, and that the first offer is right. Both cannot be so: change one of them.',

  // Saving
  saving: 'Saving…',
  saved: 'Saved.',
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

  // The end, and the file
  allDone: 'Every question is answered',
  allDoneNext: 'Download the file, then grade the run with it.',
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
