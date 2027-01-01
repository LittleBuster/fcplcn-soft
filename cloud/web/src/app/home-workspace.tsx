/**
 * @file home-workspace.tsx
 * @brief Компоновка разделов выбранного дома; формы и фоновые процессы живут в своих модулях.
 */
import { lazy, Suspense } from 'preact/compat';
import type { HomeDataModel, CloudView, CloudAction } from './types';
import type { CloudSession, HomeView } from '../../../shared/api.js';
import type { useConnectionDraft, useAccessDraft } from '../hooks/use-home-drafts';
import type { useHubPortal } from '../hooks/use-hub-portal';
import type { useCloudHistory } from '../hooks/use-cloud-history';
import { HomeNavigation } from '../components/home-navigation';
import { AccessPage } from '../pages/access-page';
import { ConnectionPage } from '../pages/connection-page';
import { ControlPage } from '../pages/control-page';
import { HistoryPage } from '../pages/history-page';
import { CloudFirmwarePanel } from '../firmware';
import { Icon } from '../icons';

const TelegramPanel = lazy(() =>
  import('../features/telegram/telegram-panel').then(({ TelegramPanel }) => ({
    default: TelegramPanel,
  })),
);

interface HomeWorkspaceProps {
  home: HomeView;
  session: CloudSession;
  isAdmin: boolean;
  data: HomeDataModel;
  view: CloudView;
  setView: (view: CloudView) => void;
  error: string;
  busy: boolean;
  act: CloudAction;
  connection: ReturnType<typeof useConnectionDraft>;
  access: ReturnType<typeof useAccessDraft>;
  portal: ReturnType<typeof useHubPortal>;
  history: ReturnType<typeof useCloudHistory>;
}

/** @brief Render the selected home’s navigation and active workspace. */
export function HomeWorkspace({
  home,
  session,
  isAdmin,
  data,
  view,
  setView,
  error,
  busy,
  act,
  connection,
  access,
  portal,
  history,
}: HomeWorkspaceProps) {
  const canConfigure = isAdmin && home.canConfigure === true;
  const activeHub = data.detail?.hubs.find((entry) => !entry.revoked);

  return (
    <>
      <HomeNavigation
        home={home}
        activeHub={activeHub}
        isAdmin={isAdmin}
        canConfigure={canConfigure}
        online={activeHub?.online === true}
        view={view}
        setView={setView}
      />
      {error ? (
        <div class="notice warning" role="status">
          <Icon name="refresh" />
          {error}
          <button class="text-button" onClick={() => void data.refresh()}>
            Обновить
          </button>
        </div>
      ) : null}
      {view === 'control' || view === 'cameras' ? (
        <ControlPage
          home={home}
          activeHub={activeHub}
          frame={portal.frame}
          height={portal.height}
          startAt={view === 'cameras' ? 'cameras' : isAdmin ? 'overview' : 'pult'}
          onConnect={canConfigure ? () => setView('connection') : undefined}
        />
      ) : null}
      {view === 'connection' && canConfigure ? (
        <ConnectionPage
          home={home}
          detail={data.detail}
          owner={canConfigure}
          activeHub={activeHub}
          busy={busy}
          act={act}
          draft={connection}
        />
      ) : null}
      {view === 'access' && canConfigure ? (
        <AccessPage
          home={home}
          detail={data.detail}
          owner={canConfigure}
          busy={busy}
          act={act}
          refresh={data.refresh}
          draft={access}
          onManageUsers={() => setView('users')}
        />
      ) : null}
      {view === 'firmware' && canConfigure && data.selected ? (
        <CloudFirmwarePanel
          key={data.selected}
          homeId={data.selected}
          csrfToken={session.csrfToken}
        />
      ) : null}
      {view === 'telegram' && canConfigure ? (
        <Suspense fallback={<p role="status">Загружаем настройки Telegram…</p>}>
          <TelegramPanel key={home.id} homeId={home.id} paired={Boolean(activeHub)} />
        </Suspense>
      ) : null}
      {view === 'history' ? <HistoryPage history={history} /> : null}
    </>
  );
}
