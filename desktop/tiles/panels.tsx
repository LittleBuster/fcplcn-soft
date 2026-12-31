/**
 * @file panels.tsx
 * @brief Home administration and hub maintenance panels.
 */
/** Reuse the hub's live panels and the cloud's history and firmware jobs within Home. */
import { styleValidation } from './confirmation';
import './panels.css';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CloudUser, HomeView } from '../../cloud/shared/api';
import product from '../../config/product.json';
import type { SceneDefinition, SessionView } from '../../hub/shared/types';
import type { HubSession } from '../../hub/web/src/hooks/use-hub-session';
import { useHubSnapshot } from '../../hub/web/src/hooks/use-hub-snapshot';
import { useHubCommands } from '../../hub/web/src/hooks/use-hub-commands';
import { useHubNotices } from '../../hub/web/src/hooks/use-hub-notices';
import { useHubNavigation } from '../../hub/web/src/hooks/use-hub-navigation';
import { useHubScenes } from '../../hub/web/src/hooks/use-hub-scenes';
import { ActionNotice, ConnectionNotice } from '../../hub/web/src/app/notices';
import { Icon } from '../../hub/web/src/icons';
import { ScenesPanel } from '../../hub/web/src/scenes';
import { DevicesPage } from '../../hub/web/src/pages/devices';
import { DeviceCard } from '../../hub/web/src/components/device-card';
import { deviceName } from '../../hub/web/src/model';
import { ActivityPage } from '../../hub/web/src/pages/activity';
import { CloudFirmwarePanel } from '../../cloud/web/src/firmware';
import { HistoryPage } from '../../cloud/web/src/pages/history-page';
import { useCloudHistory } from '../../cloud/web/src/hooks/use-cloud-history';
import { download } from './panel-bridge';
import { Collection, Sheet } from './collection';
import { ControllerSheet } from './controller-sheet';
import { TemperaturePanel, type TemperatureSession } from './temperature';

type Upload = NonNullable<Parameters<typeof CloudFirmwarePanel>[0]['upload']>;
export interface PanelSession {
  tab: 'scenes' | 'controllers' | 'events';
  home: HomeView;
  user: CloudUser;
  deviceId?: string;
  api: {
    portal(
      id: string,
      home: string,
      scope: 'cloud',
      path: string,
      method: 'POST',
      data: ArrayBuffer,
    ): ReturnType<Upload>;
    savePlcBackup(homeId: string, deviceId: string): Promise<string>;
    cancelPortal(id: string): Promise<void>;
    onUploadProgress(handler: (data: { id: string; percent: number }) => void): () => void;
  };
  expired(): void;
  notify(message: string, failed?: boolean): void;
  signal: AbortSignal;
}

/** @brief Create a scoped upload handler with progress reporting. */
function uploadFor(session: PanelSession): Upload {
  return async (file, progress, signal) => {
    const id = crypto.randomUUID();
    const home = session.home.id;
    const lifetime = AbortSignal.any([signal, session.signal]);
    const cancel = () => void session.api.cancelPortal(id).catch(() => {});
    const unsubscribe = session.api.onUploadProgress((event) => {
      if (event.id === id && !lifetime.aborted) progress(event.percent);
    });
    try {
      const bytes = await file.arrayBuffer();
      lifetime.throwIfAborted();
      lifetime.addEventListener('abort', cancel, { once: true });
      const result = await session.api.portal(
        id,
        home,
        'cloud',
        '/homes/' + home + '/firmware',
        'POST',
        bytes,
      );
      lifetime.throwIfAborted();
      return result;
    } catch (reason) {
      if (lifetime.aborted) throw new Error('Загрузка файла отменена.');
      const error = reason as { code?: string; message?: string };
      if (error.code === 'SESSION_EXPIRED') session.expired();
      throw new Error(error.message || 'Не удалось загрузить файл в облако.');
    } finally {
      unsubscribe();
      lifetime.removeEventListener('abort', cancel);
    }
  };
}

/** @brief Toggle the selected automation schedule. */
function ScheduleSwitch({
  scene,
  disabled,
  save,
  session,
}: {
  scene: SceneDefinition;
  disabled: boolean;
  save: ReturnType<typeof useHubScenes>['setScheduleEnabled'];
  session: PanelSession;
}) {
  const [busy, setBusy] = useState(false);
  const enabled = !scene.schedule?.paused;
  return (
    <button
      type="button"
      class="schedule-switch"
      aria-label={'Расписание ' + scene.name}
      role="switch"
      aria-checked={enabled}
      disabled={disabled || busy}
      onClick={async () => {
        setBusy(true);
        try {
          await save(scene, !enabled);
        } catch (error) {
          if (!session.signal.aborted)
            session.notify(
              error instanceof Error ? error.message : 'Не удалось изменить расписание.',
              true,
            );
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

/** Home owns login, expiry and account changes. Only the polling and command hooks run here. */
export function usePanelData(session: PanelSession, paused: boolean) {
  const [active, setSession] = useState<SessionView | null>({
    authenticated: true,
    requiresLogin: false,
    mode: 'mqtt',
    product,
  });
  const sessionVersion = useRef(0);
  const sessionRef = useRef(active);
  sessionRef.current = active;
  useEffect(
    () => () => {
      sessionVersion.current++;
    },
    [],
  );
  const auth: HubSession = { session: active, sessionVersion, sessionRef, setSession };
  const data = useHubSnapshot(auth, session.expired, paused);
  const notices = useHubNotices(data.snapshot?.scenes.runs[0]?.id);
  const commands = useHubCommands(auth, data, notices);
  const scenes = useHubScenes(data, auth, commands.setSceneStarting);
  return { data, notices, commands, scenes };
}

/** @brief Render the cloud history view. */
function CloudHistory({ session }: { session: PanelSession }) {
  const events = useCloudHistory('history', session.home.id, (notice) => {
    if (!session.signal.aborted) session.notify(notice.text, true);
  });
  return <HistoryPage history={events} />;
}

const titles = { scenes: 'Сценарии', controllers: 'Контроллеры', events: 'События' };

/** @brief Select the corresponding administration panel. */
function Panels({ session }: { session: PanelSession }) {
  const { tab } = session;
  const [remote, setRemote] = useState(false);
  const { data, notices, commands, scenes } = usePanelData(session, remote);
  const { snapshot, loadError, connectionFresh } = data;
  const navigation = useHubNavigation(() => notices.setNotice(null));
  const { setSelectedId, selectedId, setConfiguringId } = navigation;
  const [firmware, setFirmware] = useState(false);
  useEffect(() => {
    if (session.deviceId && tab === 'controllers') setSelectedId(session.deviceId);
  }, []);
  const connected = Boolean(
    connectionFresh && !loadError && snapshot?.broker.connected && snapshot.cloud?.online !== false,
  );
  const device = snapshot?.devices.find((entry) => entry.id === selectedId);
  const closeDevice = () => {
    setConfiguringId(null);
    setSelectedId(null);
    notices.setNotice(null);
  };
  return (
    <>
      <header class="home-panel-heading">
        <h1>{titles[tab]}</h1>
        {tab === 'events' && (
          <nav class="activity-sections" aria-label="Источник данных">
            <button type="button" aria-pressed={!remote} onClick={() => setRemote(false)}>
              <Icon name="plc" />
              Хаб
            </button>
            <button type="button" aria-pressed={remote} onClick={() => setRemote(true)}>
              <Icon name="cloud" />
              Облачные действия
            </button>
          </nav>
        )}
        {tab === 'controllers' && (
          <button
            type="button"
            class="button secondary small"
            aria-haspopup="dialog"
            onClick={() => setFirmware(true)}
            data-controller-firmware
          >
            <Icon name="restore" />
            Прошивка PLC
          </button>
        )}
        <slot />
      </header>
      {remote ? (
        <CloudHistory session={session} />
      ) : (
        <>
          <ConnectionNotice snapshot={snapshot} loadError={loadError} />
          {!(tab === 'controllers' && device) && (
            <ActionNotice notice={notices.notice} onDismiss={() => notices.setNotice(null)} />
          )}
          {!snapshot ? (
            <div class="panel empty-state panel-connecting" role="status">
              {loadError ? (
                <button class="button secondary" onClick={() => void data.refresh()}>
                  <Icon name="refresh" />
                  Повторить подключение
                </button>
              ) : (
                'Загружаем данные хаба…'
              )}
            </div>
          ) : tab === 'scenes' ? (
            <ScenesPanel
              expanded
              showQuick={false}
              snapshot={snapshot.scenes}
              devices={snapshot.devices}
              unavailable={!connected}
              manualBusy={commands.sceneStarting || commands.pending.size > 0}
              onRun={scenes.runScene}
              onSaved={scenes.acceptSceneDefinition}
              onDeleted={scenes.deleteSceneDefinition}
              scheduleControl={(scene, disabled) => (
                <ScheduleSwitch
                  scene={scene}
                  disabled={disabled}
                  save={scenes.setScheduleEnabled}
                  session={session}
                />
              )}
            />
          ) : tab === 'events' ? (
            <ActivityPage snapshot={snapshot} />
          ) : (
            <>
              <DevicesPage
                snapshot={snapshot}
                homeName={session.home.name}
                refreshOverview={data.refresh}
                navigation={{ ...navigation, view: 'devices' }}
                renderGrid={(devices) => (
                  <Collection
                    label="Контроллеры"
                    className="controller-cards"
                    resetKey={JSON.stringify([navigation.query, navigation.room])}
                  >
                    {devices.map((plc) => (
                      <div class="controller-tile" key={plc.id}>
                        <DeviceCard device={plc} onOpen={() => navigation.openDevice(plc.id)} />
                        <button
                          type="button"
                          class="button secondary small controller-settings"
                          data-controller-settings={plc.id}
                          aria-haspopup="dialog"
                          aria-label={'Настройки ПЛК ' + deviceName(plc)}
                          title="Настройки и диагностика"
                          onClick={() => {
                            navigation.openDevice(plc.id);
                            setConfiguringId(plc.id);
                          }}
                        >
                          <Icon name="settings" />
                        </button>
                      </div>
                    ))}
                  </Collection>
                )}
              />
              {device && (
                <ControllerSheet
                  key={device.id}
                  session={session}
                  snapshot={snapshot}
                  device={device}
                  navigation={navigation}
                  commands={commands}
                  connected={connected}
                  notices={notices}
                  onUnlinked={data.acceptUnlinkedDevice}
                  onClose={closeDevice}
                  onRefresh={data.refresh}
                  onFirmware={() => setFirmware(true)}
                  onBackup={() => session.api.savePlcBackup(session.home.id, device.id)}
                />
              )}
            </>
          )}
        </>
      )}
      {firmware && (
        <Sheet
          className="firmware-sheet"
          icon="restore"
          title="Прошивка PLC"
          subtitle="Файл загружается в облако, хаб проверяет и передаёт его контроллеру."
          onClose={() => setFirmware(false)}
        >
          <CloudFirmwarePanel
            homeId={session.home.id}
            csrfToken={null}
            initialDeviceId={device?.id}
            upload={uploadFor(session)}
          />
        </Sheet>
      )}
    </>
  );
}

/** @brief Attach the requested view to its host and return a cleanup function. */
export function mount(container: HTMLElement, session: PanelSession | TemperatureSession) {
  const shadow = container.attachShadow({ mode: 'open' });
  styleValidation(shadow);
  const styles = document.createElement('link');
  styles.rel = 'stylesheet';
  styles.href = 'generated/panels.css';
  const panel = document.createElement('div');
  shadow.append(styles, panel);
  shadow.addEventListener('click', download);
  if (!session.home) panel.textContent = 'Сначала выберите дом.';
  else if ('settings' in session) render(<TemperaturePanel session={session} />, panel);
  else if (session.tab === 'controllers' && !(session.user.isAdmin && session.home.canConfigure))
    panel.textContent = 'Настройки контроллеров доступны администратору дома.';
  else render(<Panels session={session} />, panel);
  return () => {
    shadow.removeEventListener('click', download);
    render(null, panel);
  };
}
