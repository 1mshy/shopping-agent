// What a client sees of a run while it goes on (S§5.7 "Chat run"), kept in memory and never stored:
// the truth about a run is the message it leaves. Each `block` is all there is to show, so only the
// newest is kept and a client that connects late or again misses nothing: this log is one snapshot
// of at most MAX_TOOL_CALLS tools (run.ts), then `end`. It holds no text and no argument the model
// wrote, only tool names and ids.
import type { AnswerEnd, AnswerProgress } from '@agentic-dasher/shared';
import type { EventRow, StreamSource } from '../search/stream/stream.ts';
import type { StreamSignal } from '../search/types.ts';

export type ToolProgress = AnswerProgress['tools'][number];

export class RunProgress implements StreamSource {
  readonly #answers: number;
  readonly #tools: ToolProgress[] = [];
  readonly #listeners = new Set<(signal: StreamSignal) => void>();
  #seq = 1;
  #end: AnswerEnd | null = null;

  constructor(answers: number) {
    this.#answers = answers;
  }

  /** Adds a tool, or tells how one goes on: `at` is what adding it answered. */
  tool(change: Partial<ToolProgress>, at = this.#tools.length): number {
    const was = this.#tools[at] ?? {
      name: '',
      state: 'running',
      searchRunId: null,
      proposalId: null,
    };
    this.#tools[at] = { ...was, ...change };
    this.#seq += 1;
    this.#tell('written');
    return at;
  }

  end(messageId: number | null): void {
    this.#end = { messageId };
    this.#tell('written');
  }

  /** The server is stopping and the run has not ended: its streams close. */
  stop(): void {
    this.#tell('stop');
  }

  #tell(signal: StreamSignal): void {
    for (const listener of [...this.#listeners]) listener(signal);
  }

  read(afterSeq: number): readonly EventRow[] {
    const snapshot: AnswerProgress = { answers: this.#answers, tools: [...this.#tools] };
    const rows: EventRow[] = [{ seq: this.#seq, event: 'block', payload: snapshot }];
    if (this.#end !== null)
      rows.push({ seq: this.#seq + 1, event: 'end', payload: { ...this.#end } });
    return rows.filter((r) => r.seq > afterSeq);
  }

  ended(): boolean {
    return this.#end !== null;
  }

  subscribe(listener: (signal: StreamSignal) => void) {
    this.#listeners.add(listener);
    return { live: () => true, unsubscribe: () => this.#listeners.delete(listener) };
  }
}
