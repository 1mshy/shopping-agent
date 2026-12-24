// What the review queue's controllers are given, so that a test can stand in for the server, the
// clock and the browser.
import { request } from '../http.ts';

/** The id of the field that the note beside a question is written in. */
export const NOTE_FIELD = 'review-note';

export interface ReviewDeps {
  readonly request: typeof request;
  /** The time of day, ms. */
  readonly now: () => number;
  /** Asks the person a yes or no question. */
  readonly ask: (question: string) => boolean;
  /** Gives the browser a file to keep. */
  readonly saveFile: (name: string, text: string) => void;
  /** Opens a shop's page in a tab of its own, which learns nothing of this one. */
  readonly openPage: (url: string) => void;
  /**
   * Whether the focus is in the note beside the question. Asked when a reply comes, and of the page
   * itself: it stays there also while the person looks at a shop's page in another window.
   */
  readonly isWriting: () => boolean;
}

function saveFile(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  // The browser reads it after the click is over.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export const BROWSER_DEPS: ReviewDeps = {
  request,
  now: () => Date.now(),
  ask: (question) => window.confirm(question),
  saveFile,
  openPage: (url) => window.open(url, '_blank', 'noopener,noreferrer'),
  isWriting: () => document.activeElement?.id === NOTE_FIELD,
};
