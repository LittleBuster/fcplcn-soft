/**
 * @file app.tsx
 * @brief Сборка локальной панели хаба и того же интерфейса в облачном портале.
 */
import { useState } from 'preact/hooks';
import { useHubSession } from '../hooks/use-hub-session';
import { useHubSnapshot } from '../hooks/use-hub-snapshot';
import { useHubNotices } from '../hooks/use-hub-notices';
import { useHubNavigation } from '../hooks/use-hub-navigation';
import { useHubCommands } from '../hooks/use-hub-commands';
import { useHubScenes } from '../hooks/use-hub-scenes';
import { usePortalHeight } from '../hooks/use-portal-height';
import { DevicesPage } from '../pages/devices';
import { NewDevicesPage } from '../pages/new-devices';
import { PultPage } from '../pages/pult';
import { ScenesPanel } from '../scenes';
import { DevicePage } from '../pages/device';
import { CloudPanel } from '../cloud';
import { AccountPanel } from '../account';
import { BackupPanel } from '../features/backup/panel';
import { SystemLogs } from '../features/system-logs';
import { SystemMonitor } from '../features/system-monitor';
import type { SystemMetricsView } from '../../../shared/system-metrics.js';
import { SystemUpdates, type UpdateApi } from '../features/web-update';
import { api, jsonBody } from '../api';
import { HouseSecurityStatus } from '../house-security';
import { CamerasPage } from '../features/cameras/page';
import { ActivityPage } from '../pages/activity';
import { StartupPage } from '../pages/startup';
import { Login } from '../auth/login';
import { HubLayout } from './layout';
import { isSystemPage } from './types';
import { PageHeading } from './page-heading';
import { ActionNotice, ConnectionNotice } from './notices';
import { Icon } from '../icons';
import { canConfigure, canControl, portal } from '../portal';

/** @brief Запрашивает свежие показатели хаба с возможностью отмены. */
const getMetrics = (path: string, signal: AbortSignal) =>
  api<SystemMetricsView>(path, { signal, cache: 'no-store' });

/** @brief Передаёт запрос обновления системы через API текущей панели. */
const updateApi: UpdateApi = (path, body, signal) =>
  api(path, {
    signal,
    cache: 'no-store',
    ...(body !== undefined && { method: 'POST', ...jsonBody(body) }),
  });

/** @brief Запоминает предложение для этого хаба в текущем браузере. */
function offerPasswordOnce() {
  const key = 'fcplcn-hub-password-offered';
  try {
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, 'true');
  } catch {
    // Предложение доступно и в браузере с отключённым локальным хранилищем.
  }
  return true;
}

/** @brief Соединяет страницы и хуки; автоматизация и MQTT выполняются независимо от браузера. */
export function App() {
  usePortalHeight();
  const [passwordOffer, setPasswordOffer] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const navigation = useHubNavigation(() => notices.setNotice(null));

  // Сброс интерфейса идёт до ожидания ответа logout, чтобы старые данные сразу закрылись.
  const auth = useHubSession(() => {
    setPasswordOffer(false);
    notices.setNotice(null);
    commands.setPending(new Set());
    commands.setSceneStarting(false);
    data.setSnapshot(null);
    navigation.setSelectedId(null);
    navigation.setConfiguringId(null);
  });
  const data = useHubSnapshot(
    auth,
    () => {
      navigation.setConfiguringId(null);
      commands.setSceneStarting(false);
      commands.setPending(new Set());
    },
    backupBusy || updateBusy,
  );
  const notices = useHubNotices(data.snapshot?.scenes.runs[0]?.id);
  const commands = useHubCommands(auth, data, notices);
  const scenes = useHubScenes(data, auth, (starting) => {
    commands.setSceneStarting(starting);
    if (starting) notices.setNotice(null);
  });

  const { session, initialError, loadSession, loginUsername, logout } = auth;
  const { snapshot, loadError, refreshing, refresh } = data;
  const { view, selectedId, configuringId, navigate } = navigation;
  const system = !portal && isSystemPage(view);
  const devices = snapshot?.devices || [];
  const selected = devices.find((device) => device.id === selectedId);
  const brokerConnected = Boolean(snapshot?.broker.connected && !loadError && data.connectionFresh);
  /** @brief Скрывает активное уведомление панели. */
  const clearNotice = () => notices.setNotice(null);
  /** @brief Завершает старый сеанс и подставляет обновлённый логин. */
  function accountChanged(username: string) {
    auth.setLoginUsername(username);
    void logout(false);
  }

  if (!session) return <StartupPage initialError={initialError} loadSession={loadSession} />;
  if (!session.authenticated)
    return (
      <Login
        session={session}
        initialUsername={loginUsername}
        onLogin={(value, emptyPassword) => {
          auth.acceptLogin(value);
          clearNotice();
          setPasswordOffer(
            !portal &&
              !system &&
              !value.maintenance &&
              value.authenticated &&
              emptyPassword &&
              offerPasswordOnce(),
          );
        }}
      />
    );
  if (!portal && session.maintenance)
    return (
      <main class="backup-maintenance">
        <header>
          <strong>{session.product.name} · Обслуживание хаба</strong>
          {session.requiresLogin && (
            <button class="button secondary" onClick={() => void logout()}>
              <Icon name="logout" /> Выйти
            </button>
          )}
        </header>
        <BackupPanel maintenance onBusy={setBackupBusy} />
      </main>
    );
  if (passwordOffer)
    return (
      <main class="account-first-login" data-password-setup>
        <AccountPanel
          onChanged={accountChanged}
          onLater={() => setPasswordOffer(false)}
          onRestore={() => {
            setPasswordOffer(false);
            navigate('restore');
          }}
        />
      </main>
    );
  if (portal && view === 'cameras')
    return (
      <main class="main-content">
        <CamerasPage />
      </main>
    );

  return (
    <HubLayout
      session={session}
      snapshot={snapshot}
      view={view}
      selected={selected}
      brokerConnected={brokerConnected}
      navigate={navigate}
      logout={logout}
    >
      {!portal && !backupBusy && (view !== 'pult' || updateBusy) && (
        <SystemUpdates
          service="hub"
          api={updateApi}
          icon={<Icon name="refresh" />}
          name={session.product.name}
          system={view === 'backup'}
          canOffer={view !== 'restore' && !configuringId && !commands.sceneStarting}
          onBusy={setUpdateBusy}
        />
      )}
      {system && view === 'backup' && <SystemLogs service="hub" />}
      {view !== 'cameras' && !system && (
        <>
          <PageHeading
            snapshot={snapshot}
            selected={selected}
            navigation={navigation}
            refreshing={refreshing}
            refresh={refresh}
          />
          <ConnectionNotice snapshot={snapshot} loadError={loadError} />
        </>
      )}
      <ActionNotice notice={notices.notice} onDismiss={clearNotice} />
      {snapshot &&
      !configuringId &&
      ((view === 'overview' && !selected) || Boolean(selected?.controllers.security)) ? (
        <HouseSecurityStatus view={snapshot.houseSecurity} unavailable={!brokerConnected} />
      ) : null}
      {snapshot && ((view === 'overview' && !selected && !configuringId) || view === 'scenes') ? (
        <ScenesPanel
          snapshot={snapshot.scenes}
          devices={devices}
          unavailable={Boolean(loadError)}
          manualBusy={commands.sceneStarting || commands.pending.size > 0}
          onRun={scenes.runScene}
          onSaved={scenes.acceptSceneDefinition}
          onDeleted={scenes.deleteSceneDefinition}
          clearNoticeToken={notices.clearSceneNoticeToken}
          expanded={view === 'scenes'}
          showQuick={view === 'overview' && !selected && !configuringId}
        />
      ) : null}
      {system && view === 'monitoring' ? (
        <SystemMonitor service="hub" get={getMetrics} />
      ) : system ? (
        <BackupPanel
          key={view}
          restore={view === 'restore'}
          onSelect={navigate}
          onBusy={setBackupBusy}
          onMaintenance={() =>
            auth.setSession((current) => current && { ...current, maintenance: true })
          }
          snapshot={data.connectionFresh && !loadError ? snapshot : null}
        />
      ) : view === 'cameras' ? (
        <CamerasPage />
      ) : view === 'cloud' ? (
        <CloudPanel />
      ) : view === 'new-devices' && !portal ? (
        <NewDevicesPage
          devices={devices}
          scanOnOpen={navigation.scanOnOpen}
          refreshOverview={refresh}
          onConnected={() => {
            navigation.setQuery('');
            navigation.setRoom('all');
            navigate('devices');
          }}
        />
      ) : view === 'account' && !portal ? (
        <AccountPanel onChanged={accountChanged} />
      ) : !snapshot ? (
        <div class="loading-panel panel">
          <Icon name="refresh" />
          <p>Ожидаем данные хаба…</p>
        </div>
      ) : view === 'pult' ? (
        <PultPage
          snapshot={snapshot}
          pending={commands.pending}
          connected={brokerConnected}
          controlsBlocked={
            !canControl || commands.sceneStarting || Boolean(snapshot.scenes.activeRun)
          }
          onCommand={commands.command}
          openDevice={navigation.openDevice}
          configureIrrigation={canConfigure ? navigation.configureIrrigation : undefined}
          onPultSettingsSaved={data.acceptPultSettings}
          onNotice={notices.setNotice}
          hubAvailable={data.connectionFresh && !loadError && snapshot.cloud?.online !== false}
          sceneGroup={navigation.pultSceneGroup}
          onSelectSceneGroup={navigation.selectPultSection}
          camerasOpen={navigation.pultCameras}
          onSelectCameras={() => navigation.selectPultSection('cameras')}
          onRun={scenes.runScene}
          onSchedule={scenes.setScheduleEnabled}
          onSaved={scenes.acceptSceneDefinition}
          onDeleted={scenes.deleteSceneDefinition}
        />
      ) : configuringId || selected ? (
        <DevicePage
          snapshot={snapshot}
          selected={selected}
          navigation={navigation}
          commands={commands}
          brokerConnected={brokerConnected}
          clearNotice={clearNotice}
          onNotice={notices.setNotice}
          onUnlinked={(deviceId, cleanupPending) => {
            data.acceptUnlinkedDevice(deviceId);
            navigate('new-devices');
            notices.setNotice(
              cleanupPending
                ? {
                    tone: 'warning',
                    text: 'Контроллер удалён из хаба. Хаб завершит очистку перед следующим добавлением.',
                  }
                : { tone: 'success', text: 'Контроллер удалён из хаба.' },
            );
          }}
        />
      ) : view === 'activity' ? (
        <ActivityPage snapshot={snapshot} />
      ) : view === 'scenes' ? null : (
        <DevicesPage snapshot={snapshot} navigation={navigation} refreshOverview={refresh} />
      )}
    </HubLayout>
  );
}
