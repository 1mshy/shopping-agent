// Where the review queue keeps what it was given and what a person answered (S§5.16):
//
//   DATA_DIR/review/<first 16 hex digits of the fingerprint>/
//     file.json      { reviewerId, importedAt, file }: the imported file, never changed
//     labels.jsonl   one line per answer, only ever added to: { seq, at, question, id, value }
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
  type ReviewSaved,
  type ReviewSheet,
  type SaveReviewAnswer,
  Timestamp,
} from '@agentic-dasher/shared';
import { z } from 'zod';
import { ownerOnlyDir } from '../ops/files.ts';
import {
  type Answers,
  answerKey,
  answerProblem,
  pairView,
  progressOf,
  type ReviewFile,
  readReviewFile,
  shownQuestion,
  unlabelled,
  withAnswers,
} from './file.ts';

/** Every file is read to list them. */
export const MAX_REVIEW_FILES = 20;
/** About 40,000 answers without a note. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

/**
 * `invalid`: the file or the answer cannot be taken. `not_found`: no such file, or no such question
 * now; one that is held back is not told from one that does not exist. `conflict`: what is stored is
 * not what the caller saw or brings. `full`: a limit of this store. `damaged`: its files cannot be
 * read, and are left as they are.
 */
export type ReviewRefusalCode = 'invalid' | 'not_found' | 'conflict' | 'full' | 'damaged';
export interface ReviewRefusal {
  readonly ok: false;
  readonly code: ReviewRefusalCode;
  readonly message: string;
  /** With the `conflict` of a save: what is stored. */
  readonly saved?: ReviewSaved;
}
export type ReviewResult<T> = { readonly ok: true; readonly value: T } | ReviewRefusal;

const Envelope = z.strictObject({
  reviewerId: ReviewerId,
  importedAt: Timestamp,
  file: z.unknown(),
});

interface Held {
  readonly file: ReviewFile;
  readonly reviewerId: string;
  readonly importedAt: string;
  readonly answers: Answers;
  readonly reviewedAt: string | null;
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
const DAMAGED = refuse(
  'damaged',
  'The stored files of this review cannot be read. They were left as they are.',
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

  /** The files, the last imported first, and the ids of those whose stored files are damaged. */
  list(): { readonly entries: readonly ReviewEntry[]; readonly damaged: readonly string[] } {
    const entries: ReviewEntry[] = [];
    const damaged: string[] = [];
    for (const id of this.#ids()) {
      const held = this.#read(id);
      if (held.ok) entries.push(entryOf(held.value));
      else damaged.push(id);
    }
    entries.sort((a, b) =>
      a.importedAt === b.importedAt ? 0 : a.importedAt < b.importedAt ? 1 : -1,
    );
    return { entries, damaged };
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
    const held = this.#read(file.id);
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
      return refuse('conflict', 'This file is here already, with other listings or prices in it.');
    }
    if (file.labels.size > 0 && !isDeepStrictEqual(file.labels, here.answers)) {
      return refuse('conflict', 'This file is here already, with other answers. They were kept.');
    }
    return ok({ created: false, entry: entryOf(here) });
  }

  sheet(id: string): ReviewResult<ReviewSheet> {
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers } = held.value;
    const pairs = file.shape.products.map((pair) => pairView(file, answers, pair));
    return ok({ ...entryOf(held.value), pairs });
  }

  /**
   * Stores one answer, and returns once it is on the disk. The answer already stored is taken again
   * without a line, so a save whose reply was lost can be repeated. Throws when it cannot be written:
   * then it is not stored.
   */
  save(id: string, { was, ...body }: SaveReviewAnswer): ReviewResult<ReviewSaved> {
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers, lines, bytes } = held.value;
    const answer: ReviewAnswer = body;
    const pair = shownQuestion(file, answers, answer);
    if (pair === null) return refuse('not_found', 'This question is not asked now.');
    const problem = answerProblem(pair, answer);
    if (problem !== null) return refuse('invalid', problem);
    const saved = (from: Held): ReviewSaved => ({
      pair: pairView(file, from.answers, pair),
      progress: progressOf(file, from.answers),
      reviewedAt: from.reviewedAt,
    });
    const stored = answers.get(answerKey(answer.question, answer.id)) ?? null;
    if (isDeepStrictEqual(stored, answer.value)) return ok(saved(held.value));
    if (!isDeepStrictEqual(stored, was)) {
      const message = 'This was answered somewhere else since. Nothing was changed.';
      return { ...refuse('conflict', message), saved: saved(held.value) };
    }
    const { question, id: unit, value } = answer;
    const line = { seq: lines + 1, at: this.#time(), question, id: unit, value };
    const text = `${JSON.stringify(line)}\n`;
    if (bytes + Buffer.byteLength(text) > MAX_LOG_BYTES) {
      return refuse('full', 'This review holds as many answers as it can.');
    }
    this.#append(id, text, bytes);
    const now = this.#read(id);
    return now.ok ? ok(saved(now.value)) : now;
  }

  /** The imported file with its labels filled in, as the eval writes its own files. */
  export(id: string): ReviewResult<{ readonly runId: string; readonly json: string }> {
    const held = this.#read(id);
    if (!held.ok) return held;
    const { file, answers, reviewerId, reviewedAt } = held.value;
    const json = `${JSON.stringify(withAnswers(file, answers, { reviewerId, reviewedAt }), null, 2)}\n`;
    return ok({ runId: file.shape.id, json });
  }

  /** Deletes a file that holds no answer. */
  remove(id: string): ReviewResult<null> {
    const held = this.#read(id);
    if (!held.ok) return held;
    if (held.value.answers.size > 0) {
      return refuse('conflict', 'This file holds answers, so it is not deleted.');
    }
    const removing = join(this.#root, `.removing-${id}`);
    rmSync(removing, { recursive: true, force: true });
    renameSync(this.#dir(id), removing);
    syncDir(this.#root);
    rmSync(removing, { recursive: true, force: true });
    return ok(null);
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
        ftruncateSync(fd, bytes);
        throw error;
      }
    } finally {
      closeSync(fd);
    }
  }

  #read(id: string): ReviewResult<Held> {
    if (!ReviewFileId.safeParse(id).success || !existsSync(this.#dir(id))) return MISSING;
    try {
      const envelope = Envelope.parse(json(readFileSync(join(this.#dir(id), 'file.json'), 'utf8')));
      const read = readReviewFile(envelope.file);
      if (!read.ok || read.file.id !== id) return DAMAGED;
      const { file } = read;
      const log = readFileSync(join(this.#dir(id), 'labels.jsonl'));
      const bytes = log.lastIndexOf(NEWLINE) + 1;
      const text = log.toString('utf8', 0, bytes);
      const lines = text === '' ? [] : text.slice(0, -1).split('\n');
      const answers = new Map(file.labels);
      let { reviewedAt } = file.shape.review;
      lines.forEach((line, i) => {
        const { seq, at, ...rest } = json(line) as Record<string, unknown>;
        const answer = ReviewAnswer.parse(rest);
        const key = answerKey(answer.question, answer.id);
        if (seq !== i + 1 || !file.questions.has(key)) throw new Error('not a line of this log');
        reviewedAt = Timestamp.parse(at);
        if (answer.value === null) answers.delete(key);
        else answers.set(key, answer.value);
      });
      const { reviewerId, importedAt } = envelope;
      return ok({ file, reviewerId, importedAt, answers, reviewedAt, lines: lines.length, bytes });
    } catch {
      return DAMAGED;
    }
  }
}

const json = (text: string): unknown => JSON.parse(text);

function entryOf({ file, reviewerId, importedAt, reviewedAt, answers }: Held): ReviewEntry {
  const { id, run } = file.shape;
  const { split, startedAt, finishedAt } = run;
  return {
    id: file.id,
    run: { id, split, startedAt, finishedAt },
    reviewerId,
    importedAt,
    reviewedAt,
    progress: progressOf(file, answers),
  };
}
