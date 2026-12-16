// Runs the capability probe (S§5.7) against one live endpoint and prints, as JSON, the record, the
// prices and where each figure came from, every step's exchanges (what was asked, what was seen),
// the prefill's exchange, and the requests and tokens the probe spent. The key is read from the
// environment variable that PROBE_KEY_ENV names, is never printed, and the output is scrubbed of
// it once more before it is written. It sends live requests: run it by hand, never in CI.
//
//   PROBE_WIRE       anthropic_messages | chat_completions
//   PROBE_BASE_URL   the API base, e.g. https://api.anthropic.com/v1 or http://127.0.0.1:11434/v1
//   PROBE_MODEL      the model id
//   PROBE_KEY_ENV    the NAME of the variable that holds the key (leave unset for a keyless server)
//   PROBE_PREFILL    `off` to skip the prefill from public model lists (on by default)
//   PROBE_DEADLINE_MS, PROBE_STEP_MS   optional bounds (60000 and 20000 by default)
//
// Exit codes: 0 the probe ran (flags may still be unknown), 1 it failed as a whole, 2 bad arguments.
import { EndpointKey, PROBE_WORST_CASE, probeEndpoint } from '../packages/llm/src/index.ts';
import { EndpointBaseUrl, LlmWire } from '../packages/shared/src/index.ts';

function bad(message: string): never {
  process.stderr.write(`probe-live: ${message}\n`);
  process.exit(2);
}

const env = process.env;
const wire = LlmWire.safeParse(env.PROBE_WIRE);
if (!wire.success || wire.data === 'responses') {
  bad('PROBE_WIRE must be anthropic_messages or chat_completions');
}
const baseUrl = EndpointBaseUrl.safeParse(env.PROBE_BASE_URL);
if (!baseUrl.success)
  bad('PROBE_BASE_URL must be an http(s) URL with no user-info, query or fragment');
const model = env.PROBE_MODEL ?? '';
if (model === '' || model.length > 200)
  bad('PROBE_MODEL must name the model (1 to 200 characters)');
const keyName = env.PROBE_KEY_ENV ?? '';
if (keyName !== '' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) {
  bad('PROBE_KEY_ENV must be the name of an environment variable');
}
const keyText = keyName === '' ? '' : (env[keyName] ?? '');
if (keyName !== '' && keyText === '') bad(`the variable named by PROBE_KEY_ENV is empty or unset`);
const key = keyText === '' ? null : new EndpointKey(keyText);
const positiveMs = (name: string): number | undefined => {
  const text = env[name];
  if (text === undefined || text === '') return undefined;
  if (!/^[0-9]{1,7}$/.test(text) || Number(text) === 0)
    bad(`${name} must be a positive number of ms`);
  return Number(text);
};
const deadlineMs = positiveMs('PROBE_DEADLINE_MS');
const stepMs = positiveMs('PROBE_STEP_MS');

const startedAt = new Date().toISOString();
const result = await probeEndpoint({
  wire: wire.data,
  baseUrl: baseUrl.data,
  model,
  key,
  prefill: env.PROBE_PREFILL !== 'off',
  ...(deadlineMs === undefined ? {} : { deadlineMs }),
  ...(stepMs === undefined ? {} : { stepMs }),
});
const out = {
  wire: wire.data,
  baseUrl: baseUrl.data,
  model,
  startedAt,
  finishedAt: new Date().toISOString(),
  result,
  spent: { ...result.spend, worstCase: PROBE_WORST_CASE[wire.data] },
};
const text = JSON.stringify(out, null, 2);
process.stdout.write(`${key === null ? text : key.scrub(text)}\n`);
process.stderr.write(
  `probe-live: ${result.ok ? 'done' : `failed (${result.reason})`}; ${result.spend.requests} requests to the endpoint, ` +
    `${result.spend.prefillRequests} to public model lists; tokens: ` +
    `${result.spend.usage['gen_ai.usage.input_tokens']} input (cache read ${result.spend.usage['gen_ai.usage.cache_read.input_tokens']}, ` +
    `cache write ${result.spend.usage['gen_ai.usage.cache_write.input_tokens']}), ${result.spend.usage['gen_ai.usage.output_tokens']} output\n`,
);
process.exit(result.ok ? 0 : 1);
