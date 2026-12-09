// The native Anthropic Messages adapter (S§5.7). Only transport.ts imports the SDK. Exported names
// say `Messages`, the wire's name, not the provider's: nothing in the main entry is named for a
// provider (test/seam.test.ts).
export {
  MessagesAdapter,
  type MessagesAdapterOptions,
  type MessagesCountTokensRequest,
  type MessagesProbeLimits,
  type MessagesProbeResult,
} from './adapter.ts';
export { type MessagesModelRecord, normaliseMessagesUsage } from './reply.ts';
export {
  assertRequestRules,
  buildMessagesBody,
  MESSAGES_EFFORT,
  type MessagesEffort,
  type MessagesRequestBody,
  messagesThinkingAndEffort,
  requestRuleViolations,
} from './request.ts';
export { MESSAGES_API_VERSION, type MessagesFetch, messagesSdkBaseUrl } from './transport.ts';
