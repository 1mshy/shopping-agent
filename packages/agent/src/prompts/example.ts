// The example prompt file: the shape every prompt file of a later unit follows (prompt.ts). Used by
// tests only; the fast-search prompts (planner, judge, summary) belong to the search units.
import { DATA_NOTICE, definePrompt } from './prompt.ts';

export const EXAMPLE_PROMPT = definePrompt({
  task: 'example_title_check',
  version: 'example-title-check-1',
  system: `You check whether a shop listing's title names the product a person asked for.
${DATA_NOTICE}
Answer with one word: "yes" when the title names that product, "no" when it names another product or another model, and "unsure" when the title does not say enough to tell.
Never state a price, a date or any other figure.`,
  user: `The person asked for:
{{request}}

The listing's title:
{{title}}`,
});
