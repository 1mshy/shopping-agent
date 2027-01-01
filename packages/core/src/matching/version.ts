import { MATCHER_VERSION as RULES_VERSION } from './match.ts';

/**
 * The matcher's version as every cache key and stored verdict has it: the rules' own, then the
 * chosen-option check's (`option.ts`). Bump the last part when that check changes, the constant in
 * `match.ts` when anything else does. Two parts, so that a change of each can merge in any order and
 * no two matchers share a version.
 */
export const MATCHER_VERSION = `${RULES_VERSION}.o2`;
