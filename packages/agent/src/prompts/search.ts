// The fast search's prompts (S§5.6, S§5.7 "Prompts"), one per task type, handed out by task type.
// Code chooses the task; nothing a model says selects a prompt.
import { PromptRegistry } from './prompt.ts';
import { SEARCH_INTERPRET_PROMPT } from './search-interpret.ts';
import { SEARCH_JUDGE_PROMPT } from './search-judge.ts';
import { SEARCH_SUMMARY_PROMPT } from './search-summary.ts';

export { SEARCH_INTERPRET_PROMPT, SEARCH_JUDGE_PROMPT, SEARCH_SUMMARY_PROMPT };

export type SearchPromptTask = 'search_interpret' | 'search_judge' | 'search_summary';

export const SEARCH_PROMPTS = new PromptRegistry<SearchPromptTask>([
  SEARCH_INTERPRET_PROMPT,
  SEARCH_JUDGE_PROMPT,
  SEARCH_SUMMARY_PROMPT,
]);
