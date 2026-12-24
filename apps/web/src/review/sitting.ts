// One sitting at a file of the review queue (S§5.16): which question is up, what the person answers and
// what became of it. The server keeps every answer; what is held here is the sheet as it was last read,
// and that is what the person sees, so it is also what a save says it replaces (`was`).
//
// - The next question comes once the server has the answer, and by the same road whether the listing
//   has a price question or none.
// - After a save that may or may not be stored, the question stays closed until the sheet was read.
// - An answer another tab gave meanwhile is shown beside the person's own. Nothing replaces it but a
//   press.
// - An answer that has opened something is changed only after a warning, and undone only so.
// - While a note has the focus, no reply puts another question up: what is typed would go on into the
//   note of another listing, or be answers. It is so alike whether a price follows or none.
// - A price left blank needs a note. The note is saved first: a failure between the two leaves a note
//   that harms nothing, and never a blank without a reason. Each price has a line of its own in it.
import type { ReviewSaved, ReviewSheet, SaveReviewAnswer } from '@agentic-dasher/shared';
import { fateOf, Held, refusedWith } from '../chat/deps.ts';
import { ApiFailure, describeFailure } from '../http.ts';
import { isHttpUrl } from '../ui.tsx';
import type { ReviewDeps } from './deps.ts';
import { canBeLeft, type Leaving, lineOf, whyIn } from './left.ts';
import {
  answerIn,
  asksVerdict,
  contradicts,
  isFinished,
  isSettled,
  nextLeft,
  nextOpen,
  type OfferDraft,
  type OfferProblem,
  offerProblem,
  pairOf,
  placeIn,
  type Question,
  type Step,
  sameAnswer,
  sameStep,
  stepsOf,
  type Value,
  valueAt,
} from './steps.ts';
import { w } from './words.ts';

export interface Said {
  readonly kind: 'ok' | 'warn' | 'error';
  readonly text: string;
}
type Kind = 'answer' | 'undo' | 'note';
/** A save on its way, or one that is in question. */
interface Sent {
  readonly kind: Kind;
  readonly step: Step;
  readonly question: Question;
  readonly id: string;
  /** What the person gave. */
  readonly mine: Value;
  readonly was: Value;
  /** A note with which its question is left blank next: what that replaces, as the person saw it. */
  readonly leaves?: { readonly was: Value };
  /** A note had the focus when something else took the place of the question. */
  readonly wasWriting?: boolean;
}
/** An answer of this sitting, and the one it replaced. */
interface Given {
  readonly step: Step;
  readonly from: Value;
  readonly to: Value;
}
export interface SittingState {
  readonly sheet: ReviewSheet | null;
  readonly loading: boolean;
  readonly loadError: string | null;
  /** The question that is up; null at the end of them. */
  readonly at: Step | null;
  readonly saving: boolean;
  /** Saved or not: not known until the sheet was read. `failed` says why it could not be. */
  readonly doubt: (Sent & { readonly looking: boolean; readonly failed: string | null }) | null;
  readonly conflict: Sent | null;
  /** The person has asked to change the answer that is up, and was warned. */
  readonly unlocked: boolean;
  /** They came to it by an undo, which one more press carries out. */
  readonly undoing: boolean;
  readonly said: Said | null;
  /** What is typed and not saved, by the id of the listing or the pair. */
  readonly notes: Readonly<Record<string, string>>;
  /** Whether the person opened or closed the note beside the question; null when they did neither. */
  readonly noteOpen: boolean | null;
  /** The person leaves the question that is up blank, and the note that needs is being written. */
  readonly leaving: Leaving | null;
  /** The focus belongs in the note, not on the question. */
  readonly toNote: boolean;
  readonly offers: Readonly<Record<string, OfferDraft>>;
  readonly offerProblem: OfferProblem | null;
  readonly keys: boolean;
  /** The file is on its way. */
  readonly taking: boolean;
  /** It came, in this sitting. */
  readonly taken: boolean;
  /** It was asked for with a question open: the person is warned first. */
  readonly askUnfinished: boolean;
  readonly fileSaid: Said | null;
}

const INITIAL: SittingState = {
  sheet: null,
  loading: false,
  loadError: null,
  at: null,
  saving: false,
  doubt: null,
  conflict: null,
  unlocked: false,
  undoing: false,
  said: null,
  notes: {},
  noteOpen: null,
  leaving: null,
  toNote: false,
  offers: {},
  offerProblem: null,
  keys: true,
  taking: false,
  taken: false,
  askUnfinished: false,
  fileSaid: null,
};

/** So long a new question takes no answer: a second press was meant for the one before it. */
const FIRST_MOMENT_MS = 300;

const isSheet = (x: unknown): x is ReviewSheet => Array.isArray((x as ReviewSheet | null)?.pairs);
const isSaved = (x: unknown): x is ReviewSaved =>
  Array.isArray((x as ReviewSaved | null)?.pair?.listings);

const without = <T>(all: Readonly<Record<string, T>>, id: string): Record<string, T> => {
  const { [id]: _, ...rest } = all;
  return rest;
};
/** As the server takes a note: one of nothing but blanks is none. */
const noteValue = (text: string): string | null => (text.trim() === '' ? null : text);

/** Whether an answer can be given or the person can move: nothing is on its way or in question. */
export const isFree = ({ sheet, saving, doubt, conflict }: SittingState): boolean =>
  sheet !== null && !saving && doubt === null && conflict === null;

/**
 * Whether the person may hold a copy of the file by now. The server keeps the first one taken early
 * and none taken later, so a file with every question answered may have been taken as well.
 */
export const mayBeTaken = ({ sheet, taken }: SittingState): boolean =>
  taken || (sheet !== null && (sheet.unfinishedExportAt !== null || isFinished(sheet.progress)));

/** Whether this question's answer is changed only on purpose: it opened something, or a copy has it. */
const isGuarded = (state: SittingState, step: Step): boolean =>
  state.sheet !== null &&
  (isSettled(state.sheet, step) ||
    (mayBeTaken(state) && (valueAt(state.sheet, step) ?? null) !== null));

/** Whether the question that is up takes no answer until the person asks to change it. */
export const isLocked = (state: SittingState): boolean =>
  state.at !== null && !state.unlocked && isGuarded(state, state.at);

/**
 * Whether the note beside the question is open: as the person left it, else when it holds something.
 * It never closes under their typing: the focus would go to the page, where a letter is an answer.
 */
export const isNoteOpen = (
  { noteOpen, notes }: SittingState,
  id: string,
  saved: string | null,
): boolean => noteOpen ?? (notes[id] !== undefined || saved !== null);

/** What a note beside this question is on: the listing, or the pair. */
const noted = (at: Step | null): string | null => at && (at.listingId ?? at.pairId);

/** The best offer of a pair as it stands in the form: as typed, else as saved. */
export function offerIn({ sheet, offers }: SittingState, pairId: string): OfferDraft {
  const saved = sheet === null ? null : pairOf(sheet, pairId)?.bestOffer;
  return (
    offers[pairId] ??
    (saved?.found ? { url: saved.url, amount: saved.decimal } : { url: '', amount: '' })
  );
}

const isMissing = (err: unknown): boolean => err instanceof ApiFailure && err.status === 404;
/** What went wrong. A file that is not found is not said to be gone: the server can be wrong there. */
const errorText = (err: unknown): string => {
  if (!(err instanceof ApiFailure)) return w.unread;
  return isMissing(err) ? w.notFound : describeFailure(err);
};

export class SittingController {
  readonly id: string;
  readonly #deps: ReviewDeps;
  readonly #held = new Held<SittingState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;
  /** The answers of this sitting, the last one last: what an undo steps back through. */
  readonly #given: Given[] = [];
  #shownAt = Number.NEGATIVE_INFINITY;
  /** Counts what makes a sheet still on its way an old one: a later read, and a save. */
  #turn = 0;

  constructor(id: string, deps: ReviewDeps) {
    this.id = id;
    this.#deps = deps;
  }

  /** Reads the sheet when it was never read. */
  open(): void {
    const { sheet, loading } = this.state();
    if (sheet === null && !loading) void this.load();
  }

  async #read(): Promise<ReviewSheet> {
    const sheet = await this.#deps.request<unknown>('GET', `/review/files/${this.id}`);
    if (!isSheet(sheet)) throw new TypeError('no sheet in it');
    return sheet;
  }

  async load(): Promise<void> {
    this.#turn += 1;
    const turn = this.#turn;
    this.#held.set({ loading: true, loadError: null });
    try {
      const sheet = await this.#read();
      if (turn !== this.#turn) return;
      const first = this.state().sheet === null;
      this.#held.set({ sheet, loading: false });
      this.#show(first ? nextOpen(sheet, null) : placeIn(sheet, this.state().at));
    } catch (err) {
      if (turn !== this.#turn) return;
      this.#held.set({ loading: false, loadError: errorText(err) });
    }
  }

  /** Puts a question up, closed to a change again. */
  #show(at: Step | null, more: Partial<SittingState> = {}): void {
    const { at: before, noteOpen } = this.state();
    if (!sameStep(at, before)) this.#shownAt = this.#deps.now();
    this.#held.set({
      at,
      unlocked: false,
      undoing: false,
      offerProblem: null,
      noteOpen: noted(at) === noted(before) ? noteOpen : null,
      ...this.#notLeaving(),
      ...more,
    });
  }
  /** Without the note to leave the question blank with; what the person wrote in it stays. */
  #notLeaving(): Pick<SittingState, 'leaving' | 'toNote' | 'notes'> {
    const { at, notes, leaving } = this.state();
    const id = noted(at);
    const none = { leaving: null, toNote: false } as const;
    if (id === null || leaving === null || notes[id] !== leaving.draft) return { ...none, notes };
    const { before } = leaving;
    return {
      ...none,
      notes: { ...without(notes, id), ...(before !== undefined && { [id]: before }) },
    };
  }
  /** Whether what is up came only now: a press was meant for what was there before it. */
  #isFirstMoment(): boolean {
    return Math.abs(this.#deps.now() - this.#shownAt) < FIRST_MOMENT_MS;
  }

  // Moving

  /** To the question before (-1) or after (1) this one; the end is after the last. */
  #move(by: -1 | 1): void {
    const { sheet, at } = this.state();
    if (sheet === null || !isFree(this.state())) return;
    const steps = stepsOf(sheet);
    const now = at === null ? steps.length : steps.findIndex((s) => sameStep(s, at));
    const to = Math.min(Math.max(now + by, 0), steps.length);
    this.#show(steps[to] ?? null, { said: null });
  }
  back(): void {
    this.#move(-1);
  }
  on(): void {
    this.#move(1);
  }
  toOpen(): void {
    const { sheet, at } = this.state();
    if (sheet !== null && isFree(this.state())) this.#show(nextOpen(sheet, at), { said: null });
  }
  /** To the next question that was left blank on purpose. */
  toLeft(): void {
    const { sheet, at } = this.state();
    if (sheet !== null && isFree(this.state())) this.#show(nextLeft(sheet, at), { said: null });
  }
  /** To a question of this pair's, from the list of what cannot both be so. */
  toBest(pairId: string): void {
    const { sheet } = this.state();
    const step = sheet && stepsOf(sheet).find((s) => s.question === 'best' && s.id === pairId);
    if (step && isFree(this.state())) this.#show(step, { said: null });
  }

  /** The address of what is asked about; null when there is no page to open. */
  page(): string | null {
    const { sheet, at } = this.state();
    const pair = sheet && at && pairOf(sheet, at.pairId);
    if (!pair) return null;
    const url =
      at.question === 'headline'
        ? pair.headline.state === 'shown' && pair.headline.url
        : pair.listings.find((l) => l.id === at.listingId)?.url;
    return url && isHttpUrl(url) ? url : null;
  }
  openPage(): void {
    // A letter meant for a note that is not there just now opens nothing.
    const { doubt, conflict } = this.state();
    if (doubt !== null || conflict !== null) return;
    const url = this.page();
    if (url !== null) this.#deps.openPage(url);
  }

  /** The time of day, for how old a price is. */
  now(): number {
    return this.#deps.now();
  }

  setKeys(keys: boolean): void {
    this.#held.set({ keys });
  }

  // Answering

  /** Asks to change an answer that has opened something. */
  change(): void {
    if (isFree(this.state()) && isLocked(this.state())) {
      this.#held.set({ unlocked: true, toNote: false, said: null });
    }
  }
  /** Leaves such an answer as it is. */
  leave(): void {
    const { sheet, at } = this.state();
    if (sheet !== null && isFree(this.state())) this.#show(nextOpen(sheet, at), { said: null });
  }

  async answer(mine: Value): Promise<void> {
    const state = this.state();
    const { sheet, at } = state;
    if (sheet === null || at === null || !isFree(state)) return;
    if (this.#isFirstMoment()) return;
    if (isLocked(state)) {
      this.#held.set({ said: { kind: 'warn', text: w.pressChange } });
      return;
    }
    const was = valueAt(sheet, at) ?? null;
    if (sameAnswer(was, mine)) {
      this.#show(nextOpen(sheet, at), { said: null });
      return;
    }
    await this.#save({ kind: 'answer', step: at, question: at.question, id: at.id, mine, was });
  }

  /**
   * Leaves the price or the first offer blank, as the rule asks for in some cases. It wants a note
   * that says why. Where the saved one does not say it of this price, the note is opened with a line
   * for it below what is there, and `saveAndLeave` does the rest.
   */
  async leaveBlank(): Promise<void> {
    const state = this.state();
    const { sheet, at, notes, leaving } = state;
    const id = noted(at);
    if (sheet === null || at === null || id === null || leaving !== null) return;
    if (!isFree(state) || !canBeLeft(sheet, at) || this.#isFirstMoment()) return;
    const pair = pairOf(sheet, at.pairId);
    const line = pair === undefined ? null : lineOf(pair, at);
    if (line === null) return;
    const { opening, why } = line;
    const before = notes[id];
    const text = before ?? this.#noteOf(id) ?? '';
    const said = whyIn(text, opening);
    if ((before === undefined && said) || isLocked(state) || valueAt(sheet, at) === 'left') {
      await this.answer('left');
      return;
    }
    const above = noteValue(text) === null ? '' : text.replace(/\n?$/, '\n');
    const draft = said === null ? `${above}${opening} ${why}` : null;
    this.#held.set({
      noteOpen: true,
      toNote: true,
      said: null,
      leaving: { opening, draft, before },
      ...(draft !== null && { notes: { ...notes, [id]: draft } }),
    });
  }
  /** Saves the note, and then the question as left blank. */
  async saveAndLeave(): Promise<void> {
    const state = this.state();
    const { sheet, at, notes, leaving } = state;
    const id = noted(at);
    if (sheet === null || at === null || id === null || leaving === null || !isFree(state)) return;
    const was = this.#noteOf(id) ?? null;
    const typed = notes[id];
    const mine = typed === undefined ? was : noteValue(typed);
    if (mine === null || whyIn(mine, leaving.opening) === '') {
      this.#held.set({ said: { kind: 'warn', text: w.sayWhy } });
      return;
    }
    if (mine === was) {
      await this.answer('left');
      return;
    }
    const question = at.listingId === null ? 'pair_note' : 'listing_note';
    const leaves = { was: valueAt(sheet, at) ?? null };
    await this.#save({ kind: 'note', step: at, question, id, mine, was, leaves });
  }

  /**
   * Takes the answer about a price or a first offer back, so that the question is open again. One that
   * a copy of the file may hold gets the warning first, and the next press takes it back.
   */
  async takeBack(): Promise<void> {
    const state = this.state();
    const { sheet, at } = state;
    if (sheet === null || at === null || !isFree(state) || !asksVerdict(at)) return;
    const was = valueAt(sheet, at) ?? null;
    if (was === null || this.#isFirstMoment()) return;
    if (isLocked(state)) {
      this.change();
      this.#shownAt = this.#deps.now();
      return;
    }
    await this.#save({
      kind: 'answer',
      step: at,
      question: at.question,
      id: at.id,
      mine: null,
      was,
    });
  }

  typeOffer(change: Partial<OfferDraft>): void {
    const { at, offers } = this.state();
    if (at === null) return;
    const typed = { ...offerIn(this.state(), at.pairId), ...change };
    this.#held.set({ offers: { ...offers, [at.pairId]: typed }, offerProblem: null });
  }

  async saveOffer(): Promise<void> {
    const { sheet, at } = this.state();
    const pair = sheet && at?.question === 'best' && pairOf(sheet, at.pairId);
    if (!pair) return;
    const { currency } = pair.market;
    const typed = offerIn(this.state(), pair.id);
    const problem = offerProblem(typed, currency);
    if (problem !== null) {
      this.#held.set({ offerProblem: problem, said: null });
      return;
    }
    const [url, decimal] = [typed.url.trim(), typed.amount.trim()];
    await this.answer({ found: true, url, decimal, currency });
  }

  /** The person opens or closes the note beside the question. */
  showNote(noteOpen: boolean): void {
    this.#held.set({ noteOpen, ...(!noteOpen && this.#notLeaving()) });
  }
  typeNote(id: string, text: string): void {
    const { notes } = this.state();
    const same = noteValue(text) === (this.#noteOf(id) ?? null);
    const typed = same ? without(notes, id) : { ...notes, [id]: text };
    this.#held.set({ notes: typed, noteOpen: true });
  }
  #noteOf(id: string): string | null | undefined {
    const units = this.state().sheet?.pairs.flatMap((p) => [p, ...p.listings]);
    return units?.find((u) => u.id === id)?.note;
  }
  async saveNote(question: 'listing_note' | 'pair_note', id: string): Promise<void> {
    const { at, notes } = this.state();
    const text = notes[id];
    if (at === null || text === undefined || !isFree(this.state())) return;
    const was = this.#noteOf(id) ?? null;
    await this.#save({ kind: 'note', step: at, question, id, mine: noteValue(text), was });
  }

  /**
   * Puts back the answer before the last one of this sitting. One that has opened something is put up
   * with the warning first, and the next undo carries it out, but not one pressed in the first moment
   * of the warning.
   */
  async undo(): Promise<void> {
    const { sheet, at, undoing } = this.state();
    if (sheet === null || !isFree(this.state())) return;
    // An answer that is no longer the one given here is not this sitting's to take back.
    const isOld = (g: Given) => !sameAnswer(valueAt(sheet, g.step), g.to);
    let last = this.#given.at(-1);
    while (last !== undefined && isOld(last)) {
      this.#given.pop();
      last = this.#given.at(-1);
    }
    if (last === undefined) {
      this.#held.set({ said: { kind: 'warn', text: w.nothingToUndo } });
      return;
    }
    const { step, from, to } = last;
    if (isGuarded(this.state(), step)) {
      if (!undoing || !sameStep(at, step)) {
        this.#show(step, { unlocked: true, undoing: true, said: null });
        // The warning is new also where its question was up already.
        this.#shownAt = this.#deps.now();
        return;
      }
      if (this.#isFirstMoment()) return;
    }
    await this.#save({
      kind: 'undo',
      step,
      question: step.question,
      id: step.id,
      mine: from,
      was: to,
    });
  }
  /** What an undo would put back at the question that is up. */
  before(): Value {
    return this.#given.at(-1)?.from ?? null;
  }

  async #save(sent: Sent): Promise<void> {
    this.#turn += 1;
    this.#held.set({ saving: true, conflict: null, said: null, loading: false });
    const { question, id, mine: value, was } = sent;
    try {
      const saved = await this.#deps.request<unknown>('PUT', `/review/files/${this.id}/labels`, {
        question,
        id,
        value,
        was,
      } as SaveReviewAnswer);
      if (!isSaved(saved)) throw new TypeError('no pair in it');
      this.#take(saved);
      await this.#stored(sent, sent.kind === 'note' ? w.noteSaved : w.saved);
    } catch (err) {
      const stored =
        err instanceof ApiFailure && err.status === 409
          ? (err.body as { saved?: unknown } | null)?.saved
          : undefined;
      if (isSaved(stored)) {
        this.#take(stored);
        await this.#meet(sent, answerIn(stored.pair, question, id));
      } else if (fateOf(err) !== 'refused' || isMissing(err)) {
        // Whatever a failure says of itself, the answer may be stored. Not found: an answer before
        // this question was blanked elsewhere, or the file is gone or could not be looked up.
        await this.#lookUp(sent);
      } else {
        const said = { kind: 'error', text: w.refused(errorText(err)) } as const;
        // It would be refused again at every press, and no answer before it could be undone.
        if (sent.kind === 'undo' && refusedWith(err, 'invalid')) this.#given.pop();
        if (value === 'left') await this.#unleft(said);
        else this.#held.set({ saving: false, said });
      }
    }
  }

  /**
   * A blank was refused. Its note may have been emptied in another tab, so what is stored is read: else
   * the page would go on showing the very note that the refusal asks for.
   */
  async #unleft(said: Said): Promise<void> {
    const read = await this.#read().catch(() => null);
    if (read !== null) this.#held.set({ sheet: read });
    const { sheet, at } = this.state();
    if (sheet !== null) this.#show(placeIn(sheet, at), { saving: false, said });
  }

  /** The pair as the server says it now is. */
  #take({ pair, progress, reviewedAt }: ReviewSaved): void {
    const { sheet } = this.state();
    if (sheet === null) return;
    const pairs = sheet.pairs.map((p) => (p.id === pair.id ? pair : p));
    this.#held.set({ sheet: { ...sheet, pairs, progress, reviewedAt } });
  }

  /** Whether a note is being written, or was when its field was taken away. */
  #isWriting({ wasWriting }: Sent): boolean {
    return wasWriting === true || this.#deps.isWriting();
  }

  /** The save is stored, and the sheet shows it. */
  async #stored(sent: Sent, text: string): Promise<void> {
    const { kind, step, id, mine, was, leaves } = sent;
    const { sheet, at, notes, offers } = this.state();
    if (sheet === null) return;
    const toNote = this.#isWriting(sent);
    const done = { saving: false, doubt: null, conflict: null } as const;
    if (kind === 'note') {
      const kept = noteValue(notes[id] ?? '') === mine ? without(notes, id) : notes;
      if (leaves === undefined) {
        this.#held.set({ ...done, notes: kept, toNote, said: { kind: 'ok', text } });
        return;
      }
      this.#held.set({ notes: kept, leaving: null, toNote, doubt: null, conflict: null });
      const { question } = step;
      await this.#save({ kind: 'answer', step, question, id: step.id, mine: 'left', ...leaves });
      return;
    }
    if (kind === 'undo') {
      this.#given.pop();
      const stays = toNote && !sameStep(at, step);
      const said = { kind: 'ok', text: stays ? w.undoneElsewhere : w.undone } as const;
      this.#show(stays ? at : step, { ...done, toNote, said });
      return;
    }
    this.#given.push({ step, from: was, to: valueAt(sheet, step) ?? null });
    const best = step.question === 'best' && { offers: without(offers, id) };
    const more = { ...done, toNote, ...best };
    const pair = pairOf(sheet, step.pairId);
    if (pair !== undefined && contradicts(pair)) {
      this.#show(step, { ...more, said: { kind: 'warn', text: w.contradiction } });
    } else if (mine === null) {
      this.#show(step, { ...more, said: { kind: 'ok', text: w.takenBack } });
    } else if (toNote) {
      this.#show(step, { ...more, said: { kind: 'ok', text: `${text} ${w.goOnAfterNote}` } });
    } else this.#show(nextOpen(sheet, step), { ...more, said: { kind: 'ok', text } });
  }

  /** Another answer than `was` is stored. */
  async #meet(sent: Sent, stored: Value | undefined): Promise<void> {
    if (sameAnswer(stored, sent.mine)) await this.#stored(sent, w.saved);
    else {
      const conflict = { ...sent, was: stored ?? null, wasWriting: this.#isWriting(sent) };
      this.#held.set({ saving: false, doubt: null, conflict });
    }
  }

  /** Reads what became of a save, with its question closed meanwhile. */
  async #lookUp(asked: Sent): Promise<void> {
    // The field of the note goes with the question, and is to have the focus again after it.
    const toNote = this.#isWriting(asked);
    const sent = { ...asked, wasWriting: toNote };
    this.#turn += 1;
    this.#held.set({ saving: false, doubt: { ...sent, looking: true, failed: null } });
    let sheet: ReviewSheet;
    try {
      sheet = await this.#read();
    } catch (err) {
      this.#held.set({ doubt: { ...sent, looking: false, failed: errorText(err) } });
      return;
    }
    this.#held.set({ sheet, loadError: null });
    const pair = pairOf(sheet, sent.step.pairId);
    const stored = pair && answerIn(pair, sent.question, sent.id);
    if (stored === undefined) {
      const said = { kind: 'warn', text: w.heldBackNow } as const;
      this.#show(placeIn(sheet, sent.step), { doubt: null, toNote, said });
    } else if (sameAnswer(stored, sent.mine)) await this.#stored(sent, w.savedAfterAll);
    else if (sameAnswer(stored, sent.was)) {
      this.#held.set({ doubt: null, toNote, said: { kind: 'error', text: w.notSaved } });
    } else await this.#meet(sent, stored);
  }
  async lookAgain(): Promise<void> {
    const { doubt } = this.state();
    if (doubt === null || doubt.looking) return;
    await this.#lookUp(doubt);
  }

  /** The person keeps the answer that was given elsewhere. */
  keepStored(): void {
    const { sheet, conflict, notes, at, offers } = this.state();
    if (sheet === null || conflict === null) return;
    const { kind, id } = conflict;
    const toNote = conflict.wasWriting === true;
    if (kind === 'note') {
      const kept = { notes: without(notes, id), leaving: null, toNote };
      this.#held.set({ conflict: null, ...kept });
    } else {
      const stays = kind === 'undo' || toNote || (at !== null && valueAt(sheet, at) === null);
      const more = { conflict: null, toNote, offers: without(offers, id) };
      this.#show(stays ? at : nextOpen(sheet, at), more);
    }
  }
  /** The person replaces it by their own, having seen it. */
  async saveMine(): Promise<void> {
    const { conflict, saving } = this.state();
    if (conflict !== null && !saving) await this.#save(conflict);
  }

  // The file. It says what the engine decided, so it is fetched on a press alone.

  notNow(): void {
    this.#held.set({ askUnfinished: false });
  }

  async download(unfinished = false): Promise<void> {
    const { sheet, taking } = this.state();
    if (sheet === null || taking) return;
    if (!unfinished && !isFinished(sheet.progress)) {
      this.#held.set({ askUnfinished: true, fileSaid: null });
      return;
    }
    this.#held.set({ taking: true, askUnfinished: false, fileSaid: null });
    try {
      const file = await this.#deps.request<unknown>(
        'GET',
        `/review/files/${this.id}/export${unfinished ? '?unfinished=true' : ''}`,
      );
      if (typeof file !== 'object' || file === null) throw new TypeError('no file in it');
      // As the server writes it: JSON read and written again in the same way is the same text.
      this.#deps.saveFile('review.json', `${JSON.stringify(file, null, 2)}\n`);
      const fileSaid = { kind: 'ok', text: w.downloaded } as const;
      this.#held.set({ taking: false, taken: true, fileSaid });
    } catch (err) {
      if (refusedWith(err, 'unfinished')) this.#held.set({ taking: false, askUnfinished: true });
      else this.#held.set({ taking: false, fileSaid: { kind: 'error', text: errorText(err) } });
    }
    // Also when it did not come: the server writes down that it was asked for before it gives it.
    if (unfinished) await this.#noteEarly();
  }

  /** When the file was first taken early, as the server keeps it. Nothing else of this read is used. */
  async #noteEarly(): Promise<void> {
    const read = await this.#read().catch(() => null);
    const { sheet } = this.state();
    if (read === null || sheet === null) return;
    this.#held.set({ sheet: { ...sheet, unfinishedExportAt: read.unfinishedExportAt } });
  }
}
