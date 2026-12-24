// Where the review queue keeps what it was given and what a person answered (S§5.16):
//
//   DATA_DIR/review/<first 16 hex digits of the fingerprint>/
//     file.json      { reviewerId, importedAt, file }: the imported file, never changed
//     labels.jsonl   one line per answer, only ever added to: { seq, at, question, id, value }, and
//                    one at the first export of the unfinished file: { seq, at, event }
//
// The last line of a question is its answer, over the label the file came with; an undo is one more
// line. A line counts once its newline is there: a torn last one was never acknowledged, and is cut
// before the next is written. Everything is read from disk each time, so a restart changes nothing.
//
// One process writes, synchronously. The scheduled backup copies the database and not these files:
// the exported file is the copy to keep.
import {
  closeSync,
  existsSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  ReviewAnswer,
  type ReviewEntry,
  ReviewerId,
  ReviewFileId,
  type ReviewProgress,
  type ReviewSaved,
  type ReviewSheet,
  SaveReviewAnswer,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { ownerOnlyDir } from '../ops/files.ts';
import {
  type Answers,
  answerKey,
  answerProblem,
  headlineShown,
  leftProblem,
  pairView,
  progressOf,
  type ReviewFile,
  readReviewFile,
  ruleOf,
  shownQuestion,
  unblank,
  unlabelled,
  unruled,
  versionProblem,
  withAnswers,
  withoutLeft,
} from './file.ts';

/** Every file is read to list them. */
export const MAX_REVIEW_FILES = 20;
/** About 40,000 answers without a note. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

/**
 * `invalid`: the file or the answer cannot be taken. `not_found`: no such file, or no such question
 * now; one that is held back is not told from one that does not exist. `conflict`: what is stored is
 * not what the caller saw or brings. `full`: a limit of this store. `damaged`: what its files hold
 * is not what this store writes; they are left as they are. `unfinished`: an export before the last
 * answer. A file the disk does not give is none of these: its error is thrown.
 */
export type ReviewRefusalCode =
  | 'invalid'
  | 'not_found'
  | 'conflict'
  | 'full'
  | 'damaged'
  | 'unfinished';
export interface ReviewRefusal {
  readonly ok: false;
  readonly code: ReviewRefusalCode;
  readonly message: string;
  /** With the `conflict` of a save: what is stored. */
  readonly saved?: ReviewSaved;
}
export type ReviewResult<T> = { readonly ok: true; readonly value: T } | ReviewRefusal;

/** An import or a save failed after its write began, and what was written may have stayed. */
export class MaybeSavedError extends Error {
  constructor(...errors: readonly unknown[]) {
    super(errors.map((e) => (e instanceof Error ? e.message : String(e))).join('; then '));
  }
}

/** The stored files hold something this store does not write. */
class DamageError extends Error {}

const Envelope = z.strictObject({
  reviewerId: ReviewerId,
  importedAt: Timestamp,
  file: z.unknown(),
});
const Line = z.looseObject({ seq: z.int(), at: Timestamp });
const EVENT = 'unfinished_export';

interface Held {
  readonly file: ReviewFile;
  readonly reviewerId: string;
  readonly importedAt: string;
  readonly answers: Answers;
  readonly changed: { readonly relations: number; readonly bestOffers: number };
  readonly reviewedAt: string | null;
  readonly unfinishedExportAt: string | null;
  /** The lines of the log, and the bytes they take: a torn line is after those. */
  readonly lines: number;
  readonly bytes: number;
}

const NEWLINE = 0x0a;
const ok = <T>(value: T): ReviewResult<T> => ({ ok: true, value });
const refuse = (code: ReviewRefusalCode, message: string): ReviewRefusal => ({
  ok: false,
  code,
  message,
});
const MISSING = refuse('not_found', 'There is no such review file.');
const damaged = (id: string) =>
  refuse(
    'damaged',
    `The stored files of this review, in review/${id} of the data directory, cannot be read. They were left as they are.`,
  );

/** Writes all of `text` at `position` and waits until it is on the disk. */
function writeAll(fd: number, text: string, position: number): void {
  const data = Buffer.from(text, 'utf8');
  let done = 0;
  while (done < data.length) {
    done += writeSync(fd, data, done, data.length - done, position + done);
  }
  fsyncSync(fd);
}

function createFile(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try {
    writeAll(fd, text, 0);
  } finally {
    closeSync(fd);
  }
}

/** Makes a rename in `dir` last. Not every file system can. */
function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {}
}

export class ReviewStore {
  readonly #root: string;
  readonly #now: () => number;

  constructor(options: { readonly dataDir: string; readonly now?: () => number }) {
    this.#root = join(options.dataDir, 'review');
    this.#now = options.now ?? Date.now;
  }

  /**
   * The files, the last imported first, the ids of those whose stored files are damaged, and those
   * that could not be read, each with what was thrown.
   */
  list(): {
    readonly entries: readonly ReviewEntry[];
    readonly damaged: readonly string[];
    readonly unreadable: readonly { readonly id: string; readonly error: unknown }[];
  } {
    const entries: ReviewEntry[] = [];
    const damaged: string[] = [];
    const unreadable: { id: string; error: unknown }[] = [];
    for (const id of this.#ids()) {
      try {
        const held = this.#read(id);
        if (held.ok) entries.push(entryOf(held.value));
        else damaged.push(id);
      } catch (error) {
        unreadable.push({ id, error });
      }
    }
    entries.sort((a, b) =>
      a.importedAt === b.importedAt ? 0 : a.importedAt < b.importedAt ? 1 : -1,
    );
    return { entries, damaged, unreadable };
  }

  /**
   * Takes in the JSON of a review file, labelled or not. The same sample again opens what is here
   * (`created` false): with no label in it, or with the very labels stored. Nothing is overwritten.
   */
  import(
    reviewerId: string,
    raw: unknown,
  ): ReviewResult<{ readonly created: boolean; readonly entry: ReviewEntry }> {
    if (!ReviewerId.safeParse(reviewerId).success) {
      return refuse('invalid', 'The reviewer is a short handle such as l1, not a name.');
    }
    const read = readReviewFile(raw);
    if (!read.ok) return refuse('invalid', read.message);
    const { file } = read;
    const mixed = versionProblem(file);
    if (mixed !== null) return refuse('invalid', mixed);
    const before = file.shape.review.reviewerId;
    if (before !== null && before !== reviewerId) {
      return refuse('conflict', `This file was labelled by ${before}: a file has one reviewer.`);
    }
    if (existsSync(this.#dir(file.id))) return this.#again(reviewerId, file);
    if (this.#ids().length >= MAX_REVIEW_FILES) {
      return refuse('full', `There are ${MAX_REVIEW_FILES} review files here. Delete one first.`);
    }
    const importedAt = this.#time();
    ownerOnlyDir(this.#root);
    // Made under another name first: a file is there whole or not at all.
    const making = join(this.#root, `.importing-${file.id}`);
    rmSync(making, { recursive: true, force: true });
    mkdirSync(making, { mode: 0o700 });
    createFile(join(making, 'file.json'), JSON.stringify({ reviewerId, importedAt, file: raw }));
    createFile(join(making, 'labels.jsonl'), '');
    renameSync(making, this.#dir(file.id));
    syncDir(this.#root);
    const held = this.#readBack(file.id);
    return held.ok ? ok({ created: true, entry: entryOf(held.value) }) : held;
  }

  #again(
    reviewerId: string,
    file: ReviewFile,
  ): ReviewResult<{ readonly created: boolean; readonly entry: ReviewEntry }> {
    const held = this.#read(file.id);
    if (!held.ok) return held;
    const here = held.value;
    if (here.reviewerId !== reviewerId) {
      return refuse('conflict', `This file is here already, for the reviewer ${here.reviewerId}.`);
    }
    // The fingerprint is of the run and its samples, so in another version it is the same sample.
    const { formatVersion } = here.file.shape;
    if (formatVersion !== file.shape.formatVersion) {
      return refuse(
        'conflict',
        `This sample is here already, as a file of format version ${formatVersion}. That file and its answers were kept.`,
      );
    }
    if (!isDeepStrictEqual(unlabelled(file), unlabelled(here.file))) {
      if (isDeepStrictEqual(unruled(file), unruled(here.file))) {
        return refuse(
          'conflict',
          'This file is here already, with the same listings and prices but another text of its rule (review.rule). The one here was kept, and its answers. Export those; or, while it has none, delete it and import this one once the rule is final.',
        );
      }
      return refuse('conflict', 'This file is here already, with other listings or prices in it.');
    }
    if (file.labels.size > 0 && !isDeepStrictEqual(file.labels, withoutLeft(here.answers))) {
      return refuse('conflict', 'This file is here already, with other answers. They were kept.');
    }
    return ok({ created: false, entry: entryOf(here) });
  }

  sheet(id: string): ReviewResult<ReviewSheet> {
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers } = held.value;
    const pairs = file.shape.products.map((pair) => pairView(file, answers, pair));
    return ok({ ...entryOf(held.value), rule: ruleOf(file), pairs });
  }

  /**
   * Stores one answer, and returns once it is on the disk. The answer already stored is taken again
   * without a line, so a save whose reply was lost can be repeated. Throws when it cannot be written:
   * then it is not stored, unless a `MaybeSavedError` says that it may be.
   */
  save(id: string, body: SaveReviewAnswer): ReviewResult<ReviewSaved> {
    // Checked here too: a line that is no answer would make the whole file unreadable.
    const checked = SaveReviewAnswer.safeParse(body);
    if (!checked.success) return refuse('invalid', 'This is not an answer the queue can take.');
    const { question, id: unit } = checked.data;
    const [value, was] = [unblank(checked.data.value), unblank(checked.data.was)];
    const answer = { question, id: unit, value } as ReviewAnswer;
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers, lines, bytes } = held.value;
    const pair = shownQuestion(file, answers, answer);
    if (pair === null) return refuse('not_found', 'This question is not asked now.');
    const problem = answerProblem(pair, answer);
    if (problem !== null) return refuse('invalid', problem);
    const saved = (from: Held): ReviewSaved => ({
      pair: pairView(file, from.answers, pair),
      progress: progressOf(file, from.answers, from.changed),
      reviewedAt: from.reviewedAt,
    });
    const stored = answers.get(answerKey(question, unit)) ?? null;
    if (isDeepStrictEqual(stored, value)) return ok(saved(held.value));
    if (!isDeepStrictEqual(stored, was)) {
      const message = 'This was answered somewhere else since. Nothing was changed.';
      return { ...refuse('conflict', message), saved: saved(held.value) };
    }
    const bare = leftProblem(file, answers, answer);
    if (bare !== null) return refuse('invalid', bare);
    const line = { seq: lines + 1, at: this.#time(), question, id: unit, value };
    const text = `${JSON.stringify(line)}\n`;
    if (bytes + Buffer.byteLength(text) > MAX_LOG_BYTES) {
      return refuse('full', 'This review holds as many answers as it can.');
    }
    this.#append(id, text, bytes);
    const now = this.#readBack(id);
    return now.ok ? ok(saved(now.value)) : now;
  }

  /**
   * The imported file with its labels filled in, as the eval writes its own files. It holds what the
   * engine decided, so a file with an open question is given only as `unfinished`, and the first time
   * is put in the log before it is given.
   */
  export(
    id: string,
    { unfinished }: { readonly unfinished: boolean },
  ): ReviewResult<{ readonly runId: string; readonly json: string }> {
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers, changed, reviewerId, reviewedAt } = held.value;
    const finished = isFinished(progressOf(file, answers, changed));
    if (!finished && !unfinished) {
      return refuse('unfinished', 'Not every question is answered yet.');
    }
    const json = `${JSON.stringify(withAnswers(file, answers, { reviewerId, reviewedAt }), null, 2)}\n`;
    if (!finished && held.value.unfinishedExportAt === null) {
      const line = { seq: held.value.lines + 1, at: this.#time(), event: EVENT };
      // One line a file, so it may go over the limit: a full log can still be exported.
      this.#append(id, `${JSON.stringify(line)}\n`, held.value.bytes);
    }
    return ok({ runId: file.shape.id, json });
  }

  /**
   * Deletes a file that holds no answer. A damaged one may hold some: it is set aside whole, under a
   * name that is no file's, and `setAside` is that folder in the data directory.
   */
  remove(id: string): ReviewResult<{ readonly setAside: string | null }> {
    const held = this.#read(id);
    if (!held.ok && held.code === 'damaged') {
      const name = `.damaged-${id}-${this.#time().replaceAll(':', '-')}`;
      let aside = name;
      for (let n = 2; existsSync(join(this.#root, aside)); n++) aside = `${name}-${n}`;
      renameSync(this.#dir(id), join(this.#root, aside));
      syncDir(this.#root);
      return ok({ setAside: `review/${aside}` });
    }
    if (!held.ok) return held;
    if (held.value.answers.size > 0) {
      return refuse('conflict', 'This file holds answers, so it is not deleted.');
    }
    const removing = join(this.#root, `.removing-${id}`);
    rmSync(removing, { recursive: true, force: true });
    renameSync(this.#dir(id), removing);
    syncDir(this.#root);
    rmSync(removing, { recursive: true, force: true });
    return ok({ setAside: null });
  }

  #time(): string {
    return new Date(this.#now()).toISOString();
  }

  #dir(id: string): string {
    return join(this.#root, id);
  }

  #ids(): string[] {
    if (!existsSync(this.#root)) return [];
    return readdirSync(this.#root).filter((name) => ReviewFileId.safeParse(name).success);
  }

  /** Cuts what is after `bytes`, a torn line, and adds one line there. */
  #append(id: string, text: string, bytes: number): void {
    const fd = openSync(join(this.#dir(id), 'labels.jsonl'), 'r+');
    try {
      ftruncateSync(fd, bytes);
      try {
        writeAll(fd, text, bytes);
      } catch (error) {
        // The caller is told it was not stored, so no whole line may stay.
        try {
          ftruncateSync(fd, bytes);
        } catch (uncut) {
          throw new MaybeSavedError(error, uncut);
        }
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }

  /** Reads what was just written. */
  #readBack(id: string): ReviewResult<Held> {
    try {
      return this.#read(id);
    } catch (error) {
      throw new MaybeSavedError(error);
    }
  }

  /** Throws what the disk throws: a file that cannot be read now may be a good one. */
  #read(id: string): ReviewResult<Held> {
    if (!ReviewFileId.safeParse(id).success || !existsSync(this.#dir(id))) return MISSING;
    try {
      const file = this.#stored(id, 'file.json');
      return ok(heldOf(id, file.toString('utf8'), this.#stored(id, 'labels.jsonl')));
    } catch (error) {
      if (error instanceof DamageError || error instanceof z.ZodError) return damaged(id);
      throw error;
    }
  }

  #stored(id: string, name: 'file.json' | 'labels.jsonl'): Buffer {
    try {
      return readFileSync(join(this.#dir(id), name));
    } catch (error) {
      // Both are there before the folder has its name, so one that is not was taken away.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new DamageError(name);
      throw error;
    }
  }
}

/** What the two files of a review hold. Throws a `DamageError` or a `ZodError` when it is not that. */
function heldOf(id: string, text: string, log: Buffer): Held {
  const { reviewerId, importedAt, file: raw } = Envelope.parse(json(text));
  const read = readReviewFile(raw);
  if (!read.ok || read.file.id !== id) throw new DamageError('not the file of this folder');
  const { file } = read;
  const bytes = log.lastIndexOf(NEWLINE) + 1;
  const lines = bytes === 0 ? [] : log.toString('utf8', 0, bytes - 1).split('\n');
  const answers = new Map(file.labels);
  let { reviewedAt } = file.shape.review;
  let unfinishedExportAt: string | null = null;
  // The first relation of each listing, and the best offer each pair had when its headline was shown.
  const relations = new Map(file.labels);
  const bestOffers = new Map<string, unknown>();
  const changed = { relations: new Set<string>(), bestOffers: new Set<string>() };
  const seeHeadline = (pair: ReviewFile['shape']['products'][number]) => {
    const key = answerKey('best', pair.id);
    if (!bestOffers.has(key) && headlineShown(answers, pair)) bestOffers.set(key, answers.get(key));
  };
  file.shape.products.forEach(seeHeadline);
  lines.forEach((line, i) => {
    const { seq, at, ...rest } = Line.parse(json(line));
    if (seq !== i + 1) throw new DamageError('not the next line');
    if (rest.event === EVENT) {
      unfinishedExportAt ??= at;
      return;
    }
    const { question, id: unit, value: given } = ReviewAnswer.parse(rest);
    const value = unblank(given);
    const key = answerKey(question, unit);
    const pair = file.questions.get(key);
    if (pair === undefined) throw new DamageError('not a question of this file');
    reviewedAt = at;
    if (value === null) {
      answers.delete(key);
      return;
    }
    answers.set(key, value);
    if (question === 'relation') {
      if (!relations.has(key)) relations.set(key, value);
      else if (relations.get(key) !== value) changed.relations.add(key);
    } else if (question === 'best' && bestOffers.has(key)) {
      if (!isDeepStrictEqual(bestOffers.get(key), value)) changed.bestOffers.add(key);
    }
    if (question === 'relation' || question === 'best') seeHeadline(pair);
  });
  return {
    file,
    reviewerId,
    importedAt,
    answers,
    changed: { relations: changed.relations.size, bestOffers: changed.bestOffers.size },
    reviewedAt,
    unfinishedExportAt,
    lines: lines.length,
    bytes,
  };
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    // Not another error, such as of a process short of memory.
    if (error instanceof SyntaxError) throw new DamageError('not JSON');
    throw error;
  }
}

/** Nothing is held back once every relation and best offer is answered. */
const isFinished = ({ relations, bestOffers, prices, headlines }: ReviewProgress) =>
  relations.answered === relations.total &&
  bestOffers.answered === bestOffers.total &&
  prices.answered === prices.shown &&
  headlines.answered === headlines.shown;

function entryOf(held: Held): ReviewEntry {
  const { file, reviewerId, importedAt, reviewedAt, unfinishedExportAt, answers, changed } = held;
  const { id, run, formatVersion } = file.shape;
  const { split, startedAt, finishedAt } = run;
  return {
    id: file.id,
    formatVersion,
    run: { id, split, startedAt, finishedAt },
    reviewerId,
    importedAt,
    reviewedAt,
    unfinishedExportAt,
    progress: progressOf(file, answers, changed),
  };
}
