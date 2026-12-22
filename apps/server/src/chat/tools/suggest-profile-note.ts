// `suggest_profile_note`: a structured refusal until the profile exists (Phase 4). It stores nothing.
import { z } from 'zod';
import { chatTool, type ToolDeps, ToolRefused } from './common.ts';

const schema = z.strictObject({
  note: z.string().min(1).max(300).describe('One short fact the person stated about themselves.'),
});

export function suggestProfileNote(deps: ToolDeps) {
  return chatTool(deps, {
    name: 'suggest_profile_note',
    description:
      'Suggests one fact for the person’s profile, for them to confirm. Not available in this version: it answers a refusal, and nothing is remembered.',
    schema,
    execute() {
      throw new ToolRefused(
        'not_available',
        'a profile note, which this version cannot keep; nothing was stored',
        'Say that preferences are not remembered yet, and go on with what the person asked.',
      );
    },
  });
}
