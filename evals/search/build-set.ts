// Writes evals/gold/sets/search-v1/queries.json from matcher-v1's products and split (lib/set.ts).
// Contacts nothing. A test fails when the file and the derivation differ.
// Usage: node evals/search/build-set.ts && pnpm exec biome format --write evals/gold/sets/search-v1
import { writeFileSync } from 'node:fs';
import { derivedSearchSet, SEARCH_SET_FILE } from './lib/set.ts';

const set = derivedSearchSet();
writeFileSync(SEARCH_SET_FILE, `${JSON.stringify(set, null, 2)}\n`);
console.info(`${set.queries.length} queries written to ${SEARCH_SET_FILE}`);
