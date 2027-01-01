// What a reader that stops on a page is told as (src/structured/guard.ts, P2-W3b).
import type { PageResponse } from '@agentic-dasher/fetch';
import { expect, it } from 'vitest';
import { guarded } from '../../src/structured/guard.ts';
import { PageRefusal } from '../../src/structured/work.ts';

const reasonOf = (error: Error) =>
  guarded('json_ld', {} as PageResponse, () => {
    throw error;
  }).outcome;

it('a page refused for its work is too much work; an error of the reader is not', () => {
  expect(reasonOf(new PageRefusal('the page was not read: too long'))).toMatchObject({
    reason: 'too_much_work',
  });
  expect(reasonOf(new TypeError('a fault of ours'))).toMatchObject({ reason: 'no_price' });
});
