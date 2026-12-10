/** @file Сборка локальной панели хаба и того же интерфейса в облачном портале. */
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
import { HouseSecurityStatus } from '../house-security';
import { ActivityPage } from '../pages/activity';
import { StartupPage } from '../pages/startup';
import { Login } from '../auth/login';
import { HubLayout } from './layout';
import { PageHeading } from './page-heading';
import { ActionNotice, ConnectionNotice } from './notices';
import { Icon } from '../icons';
import { canConfigure, canControl, portal } from '../portal';

/** Запоминает предложение для этого хаба в текущем браузере. */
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

/** Соединяет страницы и хуки; автоматизация и MQTT выполняются независимо от браузера. */
export function App() {
  usePortalHeight();
  const [passwordOffer, setPasswordOffer] = useState(false);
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
  const data = useHubSnapshot(auth, () => {
    navigation.setConfiguringId(null);
    commands.setSceneStarting(false);
    commands.setPending(new Set());
  });
  const notices = useHubNotices(data.snapshot?.scenes.runs[0]?.id);
  const commands = useHubCommands(auth, data, notices);
  const scenes = useHubScenes(data, auth, (starting) => {
    commands.setSceneStarting(starting);
    if (starting) notices.setNotice(null);
  });

  const { session, initialError, loadSession, loginUsername, logout } = auth;
  const { snapshot, loadError, refreshing, refresh } = data;
  const { view, selectedId, configuringId, navigate } = navigation;
  const devices = snapshot?.devices || [];
  const selected = devices.find((device) => device.id === selectedId);
  const brokerConnected = Boolean(snapshot?.broker.connected && !loadError && data.connectionFresh);
  const clearNotice = () => notices.setNotice(null);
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
          setPasswordOffer(!portal && value.authenticated && emptyPassword && offerPasswordOnce());
        }}
      />
    );
  if (passwordOffer)
    return (
      <main class="account-first-login" data-password-setup>
        <AccountPanel onChanged={accountChanged} onLater={() => setPasswordOffer(false)} />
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
      <PageHeading
        snapshot={snapshot}
        selected={selected}
        navigation={navigation}
        refreshing={refreshing}
        refresh={refresh}
      />
      <ConnectionNotice snapshot={snapshot} loadError={loadError} />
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
      {view === 'telegram' ? (
        <div class="notice" data-telegram-moved>
          <Icon name="cloud" />
          <span>
            Бот Telegram работает в облачной панели FCPLCn. Откройте нужный дом в облаке и выберите
            вкладку «Telegram».
            <br />
            <button class="text-button" type="button" onClick={() => navigate('cloud')}>
              <Icon name="cloud" />
              Подключение к облаку
            </button>
          </span>
        </div>
      ) : view === 'cloud' ? (
        <CloudPanel />
      ) : view === 'new-devices' && !portal ? (
        <NewDevicesPage
          devices={devices}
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
          hubAvailable={data.connectionFresh && !loadError && snapshot.cloud?.online !== false}
          sceneGroup={navigation.pultSceneGroup}
          onSelectSceneGroup={navigation.selectPultSceneGroup}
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
        <DevicesPage snapshot={snapshot} navigation={navigation} />
      )}
    </HubLayout>
  );
}
