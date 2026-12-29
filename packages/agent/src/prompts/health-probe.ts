// The health job's probe (S§5.7 "Reliability"): the smallest question that shows an endpoint serves
// model calls. Fixed text with no slot. Only that a reply came counts; what it says is not read.
import { definePrompt } from './prompt.ts';

export const HEALTH_PROBE_PROMPT = definePrompt({
  task: 'health_probe',
  version: 'health-probe-1',
  system: 'You are a terse assistant used to test an API client. Follow instructions exactly.',
  user: 'Reply with the single word: ready.',
});
