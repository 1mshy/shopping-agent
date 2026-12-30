// The minimal Phase 1 UI (S§5.12): the gate (setup or sign-in), the locale and AI model steps,
// then the app: search and a search's results board, the chat, watches, a watch's detail with history,
// alerts, settings and diagnostics, and the review queue behind diagnostics. No router library: the view lives in `location.hash` so back and forward work.
import type { AuthStatusResponse, SetupStatusResponse } from '@agentic-dasher/shared';
import { lazy, type ReactNode, Suspense, useCallback, useEffect, useState } from 'react';
import { checkBuild } from './build.ts';
import { describeFailure, request, setSessionEndedHandler } from './http.ts';
import { stepFor } from './llm/endpoints.ts';
import { t } from './strings.ts';
import { Message } from './ui.tsx';
import { AlertsView } from './views/Alerts.tsx';
import { Login, Setup } from './views/Gate.tsx';
import { LocaleStep } from './views/Locale.tsx';
import { LlmStep } from './views/llm/LlmStep.tsx';
import { PageReplaced } from './views/PageReplaced.tsx';
import { DiagnosticsView, SettingsView } from './views/Settings.tsx';
import { RunView } from './views/search/RunView.tsx';
import { SearchView } from './views/search/SearchView.tsx';
import { WatchDetailView } from './views/WatchDetail.tsx';
import { WatchesView } from './views/Watches.tsx';

/** The code of the chat and of the review queue, each fetched when its route is first opened. */
const ChatView = lazy(() =>
  import('./views/chat/ChatView.tsx').catch(() => ({
    default: () => <NotLoaded text={t.chat.loadFailed} />,
  })),
);
const ReviewView = lazy(() =>
  import('./views/review/ReviewView.tsx').catch(() => ({
    default: () => <NotLoaded text={t.reviewLoadFailed} />,
  })),
);

/** The route's code did not arrive: an update may have replaced it, which only a reload mends. */
function NotLoaded({ text }: { text: string }) {
  useEffect(() => {
    void checkBuild();
  }, []);
  return (
    <>
      <Message kind="error" text={text} />
      <button type="button" onClick={() => window.location.reload()}>
        {t.chat.reload}
      </button>
    </>
  );
}

type Phase =
  | { kind: 'loading' }
  | { kind: 'unreachable'; message: string }
  | { kind: 'setup' }
  | { kind: 'login'; notice: string | null }
  | { kind: 'locale' }
  | { kind: 'llm' }
  | { kind: 'app' };

export type View =
  | { name: 'chat'; id: number | null }
  | { name: 'review'; id: string | null }
  | { name: 'watches' }
  | { name: 'search' }
  | { name: 'search_run'; id: number }
  | { name: 'watch'; id: number }
  | { name: 'alerts' }
  | { name: 'settings' }
  | { name: 'diagnostics' }
  | { name: 'market' };

export function viewFromHash(hash: string): View {
  const parts = hash.replace(/^#\/?/, '').split('/');
  switch (parts[0]) {
    case 'watch': {
      const id = Number(parts[1]);
      return Number.isSafeInteger(id) && id > 0 ? { name: 'watch', id } : { name: 'watches' };
    }
    case 'search': {
      const id = Number(parts[1]);
      return parts[1] !== undefined && Number.isSafeInteger(id) && id > 0
        ? { name: 'search_run', id }
        : { name: 'search' };
    }
    case 'chat': {
      const id = Number(parts[1]);
      return { name: 'chat', id: Number.isSafeInteger(id) && id > 0 ? id : null };
    }
    case 'review': {
      const id = parts[1] ?? '';
      return { name: 'review', id: /^[0-9a-f]{16}$/.test(id) ? id : null };
    }
    case 'alerts':
    case 'settings':
    case 'diagnostics':
    case 'market':
      return { name: parts[0] };
    default:
      return { name: 'watches' };
  }
}

export function hashOf(view: View): string {
  if (view.name === 'watch') return `#/watch/${view.id}`;
  if (view.name === 'search_run') return `#/search/${view.id}`;
  if ((view.name === 'chat' || view.name === 'review') && view.id !== null) {
    return `#/${view.name}/${view.id}`;
  }
  return `#/${view.name}`;
}

export function App() {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [view, setView] = useState<View>(() => viewFromHash(window.location.hash));

  const go = useCallback((next: View) => {
    window.location.hash = hashOf(next);
  }, []);

  useEffect(() => {
    const onHash = () => setView(viewFromHash(window.location.hash));
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const check = useCallback(async () => {
    try {
      const status = await request<AuthStatusResponse>('GET', '/auth/status');
      if (!status.passwordSet) return setPhase({ kind: 'setup' });
      if (!status.signedIn) return setPhase({ kind: 'login', notice: null });
      const setup = await request<SetupStatusResponse>('GET', '/setup');
      setPhase({ kind: stepFor(setup) });
    } catch (err) {
      setPhase((p) =>
        p.kind === 'login' ? p : { kind: 'unreachable', message: describeFailure(err) },
      );
    }
  }, []);

  useEffect(() => {
    setSessionEndedHandler(() => setPhase({ kind: 'login', notice: t.sessionEnded }));
    void check();
  }, [check]);

  async function logout() {
    try {
      await request('POST', '/auth/logout', {});
    } catch {
      // A failed logout still leaves the gate: the status call below says where we stand.
    }
    await check();
  }

  let body: ReactNode;
  switch (phase.kind) {
    case 'loading':
      body = <p className="muted">{t.loading}</p>;
      break;
    case 'unreachable':
      body = (
        <>
          <Message kind="error" text={`${t.serverUnreachable} ${phase.message}`} />
          <button type="button" onClick={() => check()}>
            {t.retry}
          </button>
        </>
      );
      break;
    case 'setup':
      body = <Setup onDone={check} />;
      break;
    case 'login':
      body = <Login onDone={check} notice={phase.notice} />;
      break;
    case 'locale':
      body = <LocaleStep onDone={check} />;
      break;
    case 'llm':
      body = <LlmStep onDone={check} />;
      break;
    case 'app':
      body = renderView();
      break;
  }

  function renderView() {
    switch (view.name) {
      case 'watch':
        return (
          <WatchDetailView key={view.id} id={view.id} onBack={() => go({ name: 'watches' })} />
        );
      case 'search':
        return (
          <SearchView
            onOpen={(id) => go({ name: 'search_run', id })}
            onMarketNotSet={() => go({ name: 'market' })}
          />
        );
      case 'search_run':
        return (
          <RunView
            key={view.id}
            id={view.id}
            onOpen={(id) => go({ name: 'search_run', id })}
            onBack={() => go({ name: 'search' })}
            onMarketNotSet={() => go({ name: 'market' })}
          />
        );
      case 'chat':
        return (
          <Suspense fallback={<p className="muted">{t.loading}</p>}>
            <ChatView
              key={view.id}
              id={view.id}
              onOpen={(id) => go({ name: 'chat', id })}
              onBack={() => go({ name: 'chat', id: null })}
            />
          </Suspense>
        );
      case 'review':
        return (
          <Suspense fallback={<p className="muted">{t.loading}</p>}>
            <ReviewView
              key={view.id}
              id={view.id}
              onOpen={(id) => go({ name: 'review', id })}
              onBack={() => go({ name: 'review', id: null })}
              onLeave={() => go({ name: 'diagnostics' })}
            />
          </Suspense>
        );
      case 'alerts':
        return <AlertsView />;
      case 'settings':
        return <SettingsView onChangeMarket={() => go({ name: 'market' })} />;
      case 'diagnostics':
        return <DiagnosticsView />;
      case 'market':
        return <LocaleStep onDone={() => go({ name: 'watches' })} />;
      default:
        return (
          <WatchesView
            onOpen={(id) => go({ name: 'watch', id })}
            onMarketNotSet={() => go({ name: 'market' })}
          />
        );
    }
  }

  const signedIn = phase.kind === 'app' || phase.kind === 'locale' || phase.kind === 'llm';
  const tabs: { view: View; label: string }[] = [
    { view: { name: 'search' }, label: t.navSearch },
    { view: { name: 'chat', id: null }, label: t.navChat },
    { view: { name: 'watches' }, label: t.navWatches },
    { view: { name: 'alerts' }, label: t.navAlerts },
    { view: { name: 'settings' }, label: t.navSettings },
    { view: { name: 'diagnostics' }, label: t.navDiagnostics },
  ];
  const tabOf: Partial<Record<View['name'], View['name']>> = {
    watch: 'watches',
    search_run: 'search',
    review: 'diagnostics',
  };
  const current = tabOf[view.name] ?? view.name;

  return (
    <main>
      <header className="bar">
        <strong>{t.appName}</strong>
        {signedIn && (
          <button type="button" onClick={logout}>
            {t.logout}
          </button>
        )}
        {phase.kind === 'app' && (
          <nav>
            {tabs.map((tab) => (
              <button
                key={tab.view.name}
                type="button"
                aria-current={current === tab.view.name ? 'page' : undefined}
                onClick={() => go(tab.view)}
              >
                {tab.label}
              </button>
            ))}
          </nav>
        )}
      </header>
      {body}
      <PageReplaced />
    </main>
  );
}
