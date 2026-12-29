// P2-H4: the health probe's prompt: fixed text, pinned to its version.
import { expect, it } from 'vitest';
import { HEALTH_PROBE_PROMPT, promptDigest, renderPrompt } from '../src/index.ts';

it('the health probe asks one fixed question, with no slot, pinned to its version', () => {
  expect(HEALTH_PROBE_PROMPT.slots).toEqual([]);
  expect([HEALTH_PROBE_PROMPT.version, promptDigest(HEALTH_PROBE_PROMPT)]).toEqual([
    'health-probe-1',
    '7190eef3b864d9c749ffaecbd609a023711463371cb19907b992837a273bc462',
  ]);
  expect(renderPrompt(HEALTH_PROBE_PROMPT).messages).toEqual([
    { role: 'user', content: [{ type: 'text', text: 'Reply with the single word: ready.' }] },
  ]);
});
