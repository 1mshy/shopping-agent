// The barcode guard of `search_products` (S§5.7 "Chat tools"): a barcode confirms identity by itself
// (S§5.4), so a model may search for one only when the person wrote it. No amount of a model's is
// compared with the person's words any more: the person types a target price on the card.
import { asciiDigits } from '../search/model/steps.ts';

/** Whether the person wrote this barcode: the same digits, spaces and dashes aside. */
export function barcodeStated(barcode: string, messages: readonly string[]): boolean {
  const wanted = barcode.replace(/[ -]/g, '');
  return messages.some((message) =>
    (asciiDigits(message).match(/[0-9]+(?:[ -][0-9]+)*/g) ?? []).some(
      (run) => run.replace(/[ -]/g, '') === wanted,
    ),
  );
}
