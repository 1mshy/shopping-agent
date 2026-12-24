// What a shop answered when a price was read: `read` of a review file of format version 6 (evals'
// `PriceRead`), as the sheet gives it. Only the fields named here go out. When they do is
// file.ts's to say: with the price itself, and not before.
import { ReviewExcerptKind, ReviewPriceFrom, type ReviewRead } from '@agentic-dasher/shared';
import { z } from 'zod';

/** Far more than the 6,000 characters of excerpts, or the requests of a search, can come to. */
const MAX_ITEMS = 10_000;
const Place = z.int().nonnegative();

const FileRead = z.discriminatedUnion('kept', [
  z
    .object({
      kept: z.literal(true),
      file: z.string().min(1),
      reproduced: z.boolean(),
      variant: z.string().nullable(),
      priceFrom: ReviewPriceFrom,
      answers: z
        .array(
          z.object({
            place: Place,
            url: z.string(),
            status: z.int(),
            cartCurrency: z.string().nullable(),
          }),
        )
        .max(MAX_ITEMS),
      excerpts: z
        .array(z.object({ answer: Place, kind: ReviewExcerptKind, text: z.string() }))
        .max(MAX_ITEMS),
      inVisibleText: z.boolean().nullable(),
    })
    .refine((r) => r.excerpts.every((e) => e.answer < r.answers.length), 'a piece of no answer'),
  z.object({ kept: z.literal(false), why: z.string().min(1) }),
]);

export const canShow = (read: unknown): boolean => FileRead.safeParse(read).success;

/** A file stored before this was read may hold one of another shape: it stays whole and open. */
export function readView(read: unknown): ReviewRead {
  const { data } = FileRead.safeParse(read);
  if (data === undefined) return { state: 'unreadable' };
  if (!data.kept) return { state: 'not_kept', why: data.why };
  const { kept: _, ...rest } = data;
  return { state: 'kept', ...rest };
}
