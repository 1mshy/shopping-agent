// The web build's `index.html` as it is served now, and the name of that build (P2-W4). It is read again
// when the file has changed: a build made under a running server is served at once, and must not be
// called another than itself.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { WEB_BUILD_META } from '@agentic-dasher/shared';

const META = new RegExp(`<meta name="${WEB_BUILD_META}" content="([0-9a-f]{16})"`);

export interface WebPage {
  /** The page as last read. */
  html(): string;
  /** The build it is of; null for a page that does not say, and while the file is not there. */
  build(): string | null;
}

/** The page of a web build; null where none is built (in development Vite serves it). */
export function findWebPage(webRoot: string): WebPage | null {
  const file = join(webRoot, 'index.html');
  return existsSync(file) ? openWebPage(file) : null;
}

/** Throws when there is no such file. */
export function openWebPage(file: string): WebPage {
  const stampOf = () => {
    const { mtimeMs, size } = statSync(file);
    return `${mtimeMs} ${size}`;
  };
  let stamp = stampOf();
  let html = readFileSync(file, 'utf8');
  /** Whether the file is there. */
  const look = (): boolean => {
    try {
      const now = stampOf();
      if (now !== stamp) {
        html = readFileSync(file, 'utf8');
        stamp = now;
      }
      return true;
    } catch {
      return false;
    }
  };
  return {
    html: () => {
      look();
      return html;
    },
    build: () => (look() ? (META.exec(html)?.[1] ?? null) : null),
  };
}
