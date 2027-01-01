/**
 * @file app.tsx
 * @brief Композиция облачной панели FCPLCn.
 * Формы, страницы и фоновые процессы разделены; черновики остаются смонтированными при навигации.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CloudSession } from '../../../shared/api.js';
import { SystemLogs } from '../../../../hub/web/src/features/system-logs';
import { SystemMonitor } from '../../../../hub/web/src/features/system-monitor';
import type { SystemMetricsView } from '../../../../hub/shared/system-metrics.js';
import { SystemUpdates, type UpdateApi } from '../../../../hub/web/src/features/web-update';
import { api } from '../api';
import { cloudViews, type CloudView } from './types';
import { useCloudSession } from '../hooks/use-cloud-session';
import { useHomeData } from '../hooks/use-home-data';
import { useCloudActions } from '../hooks/use-cloud-actions';
import { useNotice } from '../hooks/use-notice';
import { useConnectionDraft, useAccessDraft } from '../hooks/use-home-drafts';
import { useCloudHistory } from '../hooks/use-cloud-history';
import { useCloudNotifications } from '../hooks/use-cloud-notifications';
import { useHubPortal } from '../hooks/use-hub-portal';
import { invitationToken, useJoinInvitation } from '../hooks/use-join-invitation';
import { CloudTopbar } from '../components/cloud-topbar';
import { CreateHomeForm } from '../components/create-home-form';
import { JoinInvitation } from '../components/join-invitation';
import { NoticeBanner } from '../components/notice-banner';
import { LoadingPage } from '../pages/loading-page';
import { AuthPage } from '../pages/auth-page';
import { AccountPage } from '../pages/account-page';
import { AdminUsersPage } from '../pages/admin-users-page';
import { NotificationsPage } from '../pages/notifications-page';
import { EmptyHomePage } from '../pages/empty-home-page';
import { HomeWorkspace } from './home-workspace';
import { Icon } from '../icons';
import { failure } from '../lib/presentation';

/** @brief Connect the shared update dialog to cloud HTTP endpoints. */
const updateApi: UpdateApi = (path, body, signal) => api(path, body, undefined, signal);
/** @brief Fetch system metrics for the selected graph period. */
const getMetrics = (path: string, signal: AbortSignal) =>
  api<SystemMetricsView>(path, undefined, 'GET', signal);

const administrativeViews = new Set<CloudView>([
  'users',
  'monitoring',
  'connection',
  'access',
  'firmware',
  'telegram',
]);

/** @brief Resolve the initial panel from the browser location. */
function locationView(): CloudView {
  const hash = window.location.hash.slice(1);
  return cloudViews.find((view) => view === hash) ?? 'control';
}

/** @brief Coordinate authentication, home selection and cloud navigation. */
export function App() {
  const [error, setError] = useState('');
  const [requestedView, setRequestedView] = useState(locationView);
  const [newHome, setNewHome] = useState('');
  const [creating, setCreating] = useState(false);
  const [passwordPromptUser, setPasswordPromptUser] = useState('');
  const shownPasswordPrompts = useRef(new Set<string>());
  const mounted = useRef(true);
  const generation = useRef(0);
  const lifetime = { mounted, generation };

  const auth = useCloudSession({
    lifetime,
    onClear: (resetSelection) => {
      data.clear(resetSelection);
      setCreating(false);
      setView('control');
    },
    onError: setError,
  });
  const isAdmin = auth.session?.user?.isAdmin === true;
  const inboxUser =
    auth.session?.authenticated && auth.session.user?.notificationsEnabled !== false
      ? (auth.session.user?.id ?? '')
      : '';
  const inbox = useCloudNotifications(inboxUser);

  function canVisit(target: CloudView) {
    if (target === 'notifications') return Boolean(inboxUser);
    if (target === 'monitoring' && auth.session?.setupRequired) return false;
    return isAdmin || !administrativeViews.has(target);
  }

  const view = canVisit(requestedView) ? requestedView : 'control';

  function setView(next: CloudView) {
    const target = canVisit(next) ? next : 'control';
    if (target !== 'account') setPasswordPromptUser('');
    const path = window.location.pathname + window.location.search;
    window.history.replaceState(null, '', target === 'control' ? path : `${path}#${target}`);
    setRequestedView(target);
  }

  function acceptLogin(value: CloudSession, usedEmptyPassword: boolean) {
    auth.acceptSession(value);
    const userId = value.authenticated ? value.user?.id : undefined;
    if (!usedEmptyPassword || !userId || shownPasswordPrompts.current.has(userId)) return;
    shownPasswordPrompts.current.add(userId);
    const key = `fcplcn-cloud:password-prompted:${userId}`;
    try {
      if (window.localStorage.getItem(key)) return;
      window.localStorage.setItem(key, '1');
    } catch {
      // The in-memory marker still applies when browser storage is unavailable.
    }
    setPasswordPromptUser(userId);
    setView('account');
  }

  useEffect(() => {
    const onHashChange = () => {
      const target = locationView();
      if (target !== 'account') setPasswordPromptUser('');
      setRequestedView(target);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  useEffect(() => {
    if (auth.session?.authenticated && requestedView !== view) setView(view);
  }, [auth.session?.authenticated, requestedView, view]);

  const data = useHomeData({
    authenticated: Boolean(auth.session?.authenticated),
    lifetime,
    onError: setError,
  });
  const { notice, setNotice } = useNotice(data.selected);
  const { busy, act } = useCloudActions(lifetime, data.refresh, setNotice);
  const draftScope = `${auth.session?.user?.id ?? ''}/${data.selected}`;
  const connection = useConnectionDraft(draftScope, data.detail);
  const access = useAccessDraft(draftScope);
  const history = useCloudHistory(view, data.selected, setNotice);
  const portal = useHubPortal(data.selected, data.selectedRef);
  const invite = invitationToken();
  const { joinInfo, setJoinInfo } = useJoinInvitation(
    Boolean(auth.session?.authenticated),
    invite,
    setNotice,
  );

  const session = auth.session;
  if (!session) {
    return (
      <LoadingPage
        error={error}
        onRetry={() => void auth.refreshSession().catch((error) => setError(failure(error)))}
      />
    );
  }
  if (!session.authenticated) {
    return <AuthPage session={session} invite={invite} onSession={acceptLogin} />;
  }

  const home = data.detail?.home || data.homes.find((entry) => entry.id === data.selected);
  const passwordPrompt = session.user?.id === passwordPromptUser;
  const canManageServer = isAdmin && !session.setupRequired && !passwordPrompt;

  return (
    <div class="cloud-app">
      <CloudTopbar
        session={session}
        isAdmin={isAdmin}
        notificationCount={inboxUser ? inbox.unread : undefined}
        homes={data.homes}
        selected={data.selected}
        view={view}
        setView={setView}
        onSelectHome={(id) => {
          data.selectHome(id);
          setView('control');
        }}
        onCreateHome={() => setCreating(true)}
        onLogout={auth.logout}
      />
      <main class="cloud-main">
        {canManageServer && (
          <SystemUpdates
            key={session.user?.id}
            service="cloud"
            api={updateApi}
            icon={<Icon name="refresh" />}
            name={session.product.name}
            totp={session.user?.totpEnabled}
            system={view === 'account'}
            canOffer={
              !busy &&
              !creating &&
              !joinInfo &&
              view !== 'cameras' &&
              !portal.frame.current?.contentDocument?.querySelector('.pult-shell, dialog[open]')
            }
          />
        )}
        {canManageServer && view === 'account' && (
          <SystemLogs key={'logs-' + session.user?.id} service="cloud" />
        )}
        {creating && isAdmin ? (
          <CreateHomeForm
            newHome={newHome}
            setNewHome={setNewHome}
            setCreating={setCreating}
            busy={busy}
            act={act}
            onCreated={(id) => {
              data.selectHome(id);
              setView('connection');
            }}
          />
        ) : null}
        {joinInfo ? (
          <JoinInvitation
            joinInfo={joinInfo}
            invite={invite}
            busy={busy}
            act={act}
            onAccepted={() => setJoinInfo(null)}
          />
        ) : null}
        {notice ? <NoticeBanner notice={notice} onDismiss={() => setNotice(null)} /> : null}
        {view === 'account' ? (
          <>
            <section class="section-heading">
              <div>
                <span class="eyebrow">Личная учётная запись</span>
                <h1>{passwordPrompt ? 'Задайте пароль' : 'Профиль и безопасность'}</h1>
              </div>
              <button class="button secondary" onClick={() => setView('control')}>
                <Icon name="back" />
                {passwordPrompt ? 'Позже' : 'К дому'}
              </button>
            </section>
            {passwordPrompt ? (
              <p class="notice warning" role="status">
                Вы вошли с пустым паролем. Задайте пароль для облачной панели.
              </p>
            ) : null}
            <AccountPage
              session={session}
              refresh={auth.refreshSession}
              passwordPrompt={passwordPrompt}
              onPasswordChanged={() => setPasswordPromptUser('')}
            />
          </>
        ) : view === 'monitoring' && canManageServer ? (
          <SystemMonitor
            key={'monitoring-' + session.user?.id}
            service="cloud"
            get={getMetrics}
            homes={data.homes.filter((entry) => entry.canConfigure)}
          />
        ) : view === 'users' && isAdmin ? (
          <AdminUsersPage
            currentUser={session.user}
            onPasswordChanged={() => {
              setPasswordPromptUser('');
              void auth.refreshSession().catch((cause) => setError(failure(cause)));
            }}
            onBack={() => setView('control')}
            onUserSaved={(userId) => {
              if (userId === session.user?.id)
                void auth.refreshSession().catch((cause) => setError(failure(cause)));
            }}
          />
        ) : view === 'notifications' ? (
          <NotificationsPage inbox={inbox} onBack={() => setView('control')} />
        ) : !home ? (
          <EmptyHomePage onCreateHome={isAdmin ? () => setCreating(true) : undefined} />
        ) : (
          <HomeWorkspace
            home={home}
            session={session}
            isAdmin={isAdmin}
            data={data}
            view={view}
            setView={setView}
            error={error}
            busy={busy}
            act={act}
            connection={connection}
            access={access}
            portal={portal}
            history={history}
          />
        )}
        <footer class="cloud-footer">
          <span>{session.product.fullName}</span>
          <span>
            <Icon name="shield" />
            Автоматика остаётся дома
          </span>
        </footer>
      </main>
    </div>
  );
}
