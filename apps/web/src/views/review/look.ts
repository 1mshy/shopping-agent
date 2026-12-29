// Where the window is when another question is up. On a phone the product fills it, so that a focus on
// the question's heading alone would leave the answers below the edge at every question.

/** What the window is moved to: nothing when the whole question is in sight. */
export function toShow(
  card: { readonly top: number; readonly bottom: number },
  windowHeight: number,
  otherProduct: boolean,
): 'product' | 'question' | null {
  if (card.top >= 0 && card.bottom <= windowHeight) return null;
  return otherProduct ? 'product' : 'question';
}

/** Puts the focus in the note, behind what is written there. */
export function writeOn(field: HTMLTextAreaElement): void {
  field.focus();
  field.setSelectionRange(field.value.length, field.value.length);
}

/** Puts the focus on the question's heading, and what is to be read first at the top of the window. */
export function showQuestion(heading: HTMLElement | null, otherProduct: boolean): void {
  if (heading === null) return;
  heading.focus({ preventScroll: true });
  const card = heading.closest('.review-card') ?? heading;
  const to = toShow(card.getBoundingClientRect(), window.innerHeight, otherProduct);
  if (to === null) return;
  const product = to === 'product' ? document.querySelector('.review-desk') : null;
  (product ?? heading).scrollIntoView({ block: 'start' });
}
