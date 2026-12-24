// The files of the review queue: what is here, bringing one in, and taking one out.
import type { ImportReviewResponse, ReviewFileList } from '@agentic-dasher/shared';
import { fateOf, Held } from '../chat/deps.ts';
import { ApiFailure, describeFailure } from '../http.ts';
import type { ReviewDeps } from './deps.ts';
import type { Said } from './sitting.ts';
import { w } from './words.ts';

export interface FilesState {
  readonly list: ReviewFileList | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly importing: boolean;
  readonly importSaid: Said | null;
  /** The file being taken out. */
  readonly removing: string | null;
  readonly said: Said | null;
}

const INITIAL: FilesState = {
  list: null,
  loading: false,
  error: null,
  importing: false,
  importSaid: null,
  removing: null,
  said: null,
};

/** As packages/shared `ReviewerId`, whose check would bring its library into the browser. */
const HANDLE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const errorText = (err: unknown): string =>
  err instanceof ApiFailure ? describeFailure(err) : w.unread;

export class FilesController {
  readonly #deps: ReviewDeps;
  readonly #onOpen: (id: string) => void;
  readonly #held = new Held<FilesState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;
  #turn = 0;

  /** `onOpen` hears of a file that came in. */
  constructor(deps: ReviewDeps, onOpen: (id: string) => void) {
    this.#deps = deps;
    this.#onOpen = onOpen;
  }

  /** Reads the list when it was never read. */
  open(): void {
    const { list, loading } = this.state();
    if (list === null && !loading) void this.load();
  }

  async load(): Promise<void> {
    this.#turn += 1;
    const turn = this.#turn;
    this.#held.set({ loading: true, error: null });
    try {
      const list = await this.#deps.request<ReviewFileList>('GET', '/review/files');
      if (turn !== this.#turn) return;
      if (!Array.isArray(list?.entries)) throw new TypeError('no list in it');
      this.#held.set({ list, loading: false });
    } catch (err) {
      if (turn === this.#turn) this.#held.set({ loading: false, error: errorText(err) });
    }
  }

  async bringIn(chosen: { text(): Promise<string> } | null, handle: string): Promise<void> {
    if (this.state().importing) return;
    const refuse = (text: string) =>
      this.#held.set({ importing: false, importSaid: { kind: 'error', text } });
    const reviewerId = handle.trim();
    if (chosen === null) return refuse(w.chooseFile);
    if (!HANDLE.test(reviewerId)) return refuse(w.reviewerForm);
    this.#held.set({ importing: true, importSaid: null });
    let text: string;
    try {
      text = await chosen.text();
    } catch {
      return refuse(w.fileUnread);
    }
    let file: unknown;
    try {
      file = JSON.parse(text);
    } catch {
      return refuse(w.notJson);
    }
    try {
      // Sent on one line, whatever the file's own spaces: the server takes 4 MiB.
      const came = await this.#deps.request<ImportReviewResponse>('POST', '/review/files', {
        reviewerId,
        file,
      });
      if (typeof came?.entry?.id !== 'string') throw new TypeError('no entry in it');
      this.#held.set({ importing: false });
      this.#onOpen(came.entry.id);
    } catch (err) {
      if (fateOf(err) === 'refused') return refuse(errorText(err));
      refuse(w.importUnsure);
      await this.load();
    }
  }

  /** Deletes a file that holds no answer. */
  async remove(id: string, run: string): Promise<void> {
    await this.#takeOut(id, w.confirmRemove(run));
  }
  /** Moves a damaged file out of the list: answers may be in it, so it is not deleted. */
  async setAside(id: string): Promise<void> {
    await this.#takeOut(id, w.confirmSetAside(id));
  }

  async #takeOut(id: string, question: string): Promise<void> {
    if (this.state().removing !== null || !this.#deps.ask(question)) return;
    this.#held.set({ removing: id, said: null });
    let said: Said;
    try {
      const gone = await this.#deps.request<{ setAside?: unknown } | null>(
        'DELETE',
        `/review/files/${id}`,
      );
      said =
        typeof gone?.setAside === 'string'
          ? { kind: 'warn', text: w.wasSetAside(gone.setAside) }
          : { kind: 'ok', text: w.removed };
    } catch (err) {
      const text = fateOf(err) === 'refused' ? errorText(err) : w.removeUnsure;
      said = { kind: 'error', text };
    }
    this.#held.set({ removing: null, said });
    await this.load();
  }
}
