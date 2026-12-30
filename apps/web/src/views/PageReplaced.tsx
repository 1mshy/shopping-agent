// The line that says that this page is older than its server, or newer (P2-W4; build.ts decides). It
// stands after everything else and sticks to the window's lower edge: put above, it would move what is
// under the person's finger. The page is never reloaded but by the button.
import { useEffect, useSyncExternalStore } from 'react';
import { checkWhenSeen, onBuildHeard, pageReplaced } from '../build.ts';
import { t } from '../strings.ts';

export function PageReplaced() {
  const replaced = useSyncExternalStore(onBuildHeard, pageReplaced);
  useEffect(checkWhenSeen, []);
  // The live region is there before its words are, so that they are announced; the button is outside it.
  return (
    <div className={replaced ? 'replaced' : undefined}>
      <div role="status" aria-live="polite">
        {replaced && <p>{t.pageReplaced}</p>}
      </div>
      {replaced && (
        <button type="button" onClick={() => window.location.reload()}>
          {t.pageReload}
        </button>
      )}
    </div>
  );
}
