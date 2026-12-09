// Compile-time checks (tsc only): a run cannot be started without all four budgets (S§2.6).
import type { RunBudget } from '@agentic-dasher/shared';
import { type AgentOptions, runAgent, startRun } from '../src/index.ts';

declare const options: AgentOptions<string>;
declare const full: RunBudget;

export function checks(): void {
  startRun({ type: 'chat', budget: full });
  // @ts-expect-error: no budget at all
  startRun({ type: 'chat' });
  // @ts-expect-error: maxSpend is required
  startRun({ type: 'chat', budget: { maxTurns: 1, deadlineMs: 1, maxInputTokens: 1 } });
  // @ts-expect-error: maxInputTokens is required
  startRun({ type: 'chat', budget: { maxTurns: 1, deadlineMs: 1, maxSpend: full.maxSpend } });
  // @ts-expect-error: the deadline is required
  startRun({ type: 'chat', budget: { maxTurns: 1, maxInputTokens: 1, maxSpend: full.maxSpend } });
  // @ts-expect-error: maxTurns is required
  startRun({ type: 'chat', budget: { deadlineMs: 1, maxInputTokens: 1, maxSpend: full.maxSpend } });
  const { budget: _, ...noBudget } = options;
  // @ts-expect-error: the loop needs a budget too
  void runAgent(noBudget);
  const { finisher: __, ...noFinisher } = options;
  // @ts-expect-error: and a deterministic finisher
  void runAgent(noFinisher);
}
