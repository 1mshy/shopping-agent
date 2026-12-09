// The Chat Completions wire (S§5.7): the adapter, its bounds, and the base-URL check the settings
// form shares with it.
export {
  CHAT_COMPLETIONS_LIMITS,
  ChatCompletionsAdapter,
  type ChatCompletionsAdapterOptions,
  type ChatCompletionsFetch,
  type ChatCompletionsLimits,
} from './adapter.ts';
export { chatCompletionsBaseUrlProblem } from './request.ts';
