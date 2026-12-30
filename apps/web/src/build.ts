// Whether the server serves another build of this page than the one that is open (S§5.12, P2-W4): a tab
// left open over an update runs the old code against the new server. The server names its build in a
// header of every answer, so most of the time nothing is asked for it; `checkBuild` asks where no answer
// is on its way.
//
// - The newest answer counts. No answer, or one without a name (a server that is starting, one from
//   before this, a proxy's own page), says nothing.
// - Any other name counts, also an older build's: what matters is that a reload brings another page.
// - Nothing here reloads the page: a person may be typing.
import { WEB_BUILD, WEB_BUILD_HEADER, WEB_BUILD_META } from '@agentic-dasher/shared';

let served: string | null = null;
let asking: Promise<void> | null = null;
const listeners = new Set<() => void>();

/** The build this page is of; null in development, where Vite serves it. */
function ownBuild(): string | null {
  const meta = document.querySelector<HTMLMetaElement>(`meta[name="${WEB_BUILD_META}"]`);
  return meta !== null && WEB_BUILD.test(meta.content) ? meta.content : null;
}

/** Whether the server was last heard to serve another build than this page's. */
export function pageReplaced(): boolean {
  const own = ownBuild();
  return own !== null && served !== null && served !== own;
}

export function onBuildHeard(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Takes the build's name from an answer of the server's, whatever else it says. */
export function hearBuild(answer: Response): void {
  const name = answer.headers.get(WEB_BUILD_HEADER);
  if (name === null || !WEB_BUILD.test(name) || name === served) return;
  served = name;
  for (const listener of [...listeners]) listener();
}

/** Asks the server for the name of its build, once at a time; a server that is not there says nothing. */
export function checkBuild(): Promise<void> {
  asking ??= fetch('/api/health', { method: 'HEAD', credentials: 'same-origin' })
    .then(hearBuild, () => {})
    .finally(() => {
      asking = null;
    });
  return asking;
}

/** Asks again whenever the tab is looked at again. */
export function checkWhenSeen(): () => void {
  const onSeen = () => {
    if (document.visibilityState === 'visible') void checkBuild();
  };
  document.addEventListener('visibilitychange', onSeen);
  return () => document.removeEventListener('visibilitychange', onSeen);
}
