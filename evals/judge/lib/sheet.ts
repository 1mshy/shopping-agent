// The blind labelling sheets: product facts and one listing an item, in a seeded order of its own for
// each labeller. Nothing here says how a row was made, what is proposed for it, or what the matcher
// or the judge made of it. An item's id is its seeded place among all candidates.
import { seededRandom, shuffled } from '../../gold/lib/seeded.ts';
import type { Candidates, Row } from './rows.ts';

/**
 * The gold set's label rules, word for word (`SYSTEM` of evals/gold/agent-label.ts, which runs when it
 * is imported). A test compares the two texts.
 */
export const LABEL_RULES = `Relations:
- exact: the listing sells the target product itself: the same brand, model and generation, and every must-have attribute (capacity, size, colour, material, configuration such as printer alone vs Combo, pack quantity) agrees. The test is "the two would share a barcode". An exact label needs positive evidence: a matching GTIN, a matching MPN or model number, or a title that names the model and every must-have attribute without contradiction. A must-have attribute the listing does not state is not a conflict when the rest is positive evidence. A different GTIN or MPN than the target's is strong evidence against exact unless it is a known regional or packaging code of the same item.
- variant: the same model but a different variant: colour, capacity, size, configuration (for example the printer alone when the target is the Combo, or the Combo when the target is the printer alone), pack count (a 2-pack of the target), or a listing that offers several variants and selects one that is not the target.
- bundle: the target product sold together with other, different items (a kit with extra filament, a case, a starter pack) where the bundle is the unit sold.
- accessory_or_part: an accessory, spare or replacement part, consumable or add-on for the target or its family (case, ear pads, nozzle, build plate, brush heads, cable, battery for the tool), not the product itself.
- other_model: the same brand and product family, but another model or generation (for example XM4 or XM6 when the target is XM5; 990 EVO when the target is 990 PRO).
- other_line: a different product line, a different brand, or an unrelated item.
- unknown: the fields do not let you decide.

Fixed rulings from the owner:
- A name suffix that changes the line (Instant Pot Duo vs Duo Plus, Duo Crisp) or the material (PLA+ vs Silk PLA+, PLA vs PLA+) is never exact: label it other_model, or variant when it is the same model in another material or finish.
- "Combo" and "with AMS" mean the same bundle; Combo versus not-Combo is a variant difference, both ways.
- Condition (new, open box, refurbished, used) is NOT part of the relation: it is recorded separately in the listing's condition field. A refurbished or open-box unit of the target model in the target variant is exact.
- Seller kind (marketplace seller or the store itself) is not part of the relation either.
- Price is not evidence of identity.`;

const HEAD = (labeller: string, n: number) => `# Labelling sheet ${labeller}: ${n} items

Each item is one target product and one store listing. Decide how the listing relates to the target.
Work from this sheet alone: open no other file of the repository, search nothing, and do not discuss
items with another labeller. Judge every item on its own; the order means nothing. A null field is one
the page does not state. You may use what you know of the products and of how makers number them.

${LABEL_RULES}

For every item give also **decidable**: "yes" when the listing's own fields settle whether it is the
target product, for a careful reader who knows only the target's name, brand, model and must-have
attributes; "no" when that takes knowledge from elsewhere (what a part number stands for, what the
description above the listing says, what a barcode belongs to).

Answer with one JSON file, every item exactly once:

\`\`\`json
{ "labellerId": "${labeller}", "model": "<the model you run on>", "labels": [
  { "sheetId": "p000", "relation": "exact", "decidable": "yes", "note": "a few words of evidence" }
] }
\`\`\`

## Items
`;

/** What a labeller sees of a row, and no more. */
export const itemOf = (row: Row) => ({
  sheetId: row.sheetId,
  target: row.facts,
  listing: row.listing,
});

export function sheet(candidates: Candidates, labeller: string): string {
  const byId = [...candidates.rows].sort((a, b) => (a.sheetId < b.sheetId ? -1 : 1));
  const order = shuffled(byId, seededRandom(`${candidates.seed}/sheet/${labeller}`));
  const items = order.map((r) => `\`\`\`json\n${JSON.stringify(itemOf(r), null, 1)}\n\`\`\`\n`);
  return `${HEAD(labeller, order.length)}\n${items.join('\n')}`;
}
