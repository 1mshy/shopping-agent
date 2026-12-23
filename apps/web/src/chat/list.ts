// The profile's conversations, newest first by pages, with a way to start one and to delete one.
import type {
  ConversationListItem,
  ConversationPage,
  CreateConversationResponse,
} from '@agentic-dasher/shared';
import { t, type Worded } from '../strings.ts';
import { type ChatDeps, chatError, Held, refusedWith } from './deps.ts';
import { showsSomething } from './visible.ts';

export interface ListState {
  readonly items: readonly ConversationListItem[] | null;
  readonly next: number | null;
  readonly loading: boolean;
  readonly starting: boolean;
  readonly removing: number | null;
  readonly error: Worded | null;
}

const INITIAL: ListState = {
  items: null,
  next: null,
  loading: false,
  starting: false,
  removing: null,
  error: null,
};

/** What a conversation is called in the list: the start of its first message, as text. */
export function previewText({ preview }: ConversationListItem): string {
  if (preview === null) return t.chat.nothingSaid;
  return showsSomething(preview) ? preview : t.chat.nothingVisible;
}

export class ListController {
  readonly #deps: ChatDeps;
  readonly #held = new Held<ListState>(INITIAL);
  readonly state = this.#held.get;
  readonly subscribe = this.#held.subscribe;

  constructor(deps: ChatDeps) {
    this.#deps = deps;
  }

  /** The first page, or the one after what is shown. */
  async load(more = false): Promise<void> {
    const { loading, next, items } = this.state();
    if (loading || (more && next === null)) return;
    this.#held.set({ loading: true, error: null });
    try {
      const page = await this.#deps.request<ConversationPage>(
        'GET',
        `/chat/conversations${more ? `?before=${next}` : ''}`,
      );
      const shown = more ? (items ?? []) : [];
      this.#held.set({ items: [...shown, ...page.items], next: page.next });
    } catch (err) {
      this.#held.set({ error: chatError(err) });
    } finally {
      this.#held.set({ loading: false });
    }
  }

  /** A new conversation's id; null when none was made, and `error` says why. */
  async create(): Promise<number | null> {
    if (this.state().starting) return null;
    this.#held.set({ starting: true, error: null });
    try {
      const made = await this.#deps.request<CreateConversationResponse>(
        'POST',
        '/chat/conversations',
        {},
      );
      return made.conversationId;
    } catch (err) {
      this.#held.set({ error: chatError(err) });
      return null;
    } finally {
      this.#held.set({ starting: false });
    }
  }

  async remove(id: number): Promise<void> {
    if (this.state().removing !== null) return;
    this.#held.set({ removing: id, error: null });
    try {
      await this.#deps.request('DELETE', `/chat/conversations/${id}`, {});
      this.#without(id);
    } catch (err) {
      // Gone already is what was asked for.
      if (refusedWith(err, 'not_found')) this.#without(id);
      else this.#held.set({ error: chatError(err) });
    } finally {
      this.#held.set({ removing: null });
    }
  }

  #without(id: number): void {
    this.#held.set({ items: this.state().items?.filter((item) => item.id !== id) ?? null });
  }
}
