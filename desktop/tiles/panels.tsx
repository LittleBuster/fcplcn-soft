/** Reuse the hub's live panels and the cloud's history and firmware jobs within Home. */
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
import { DevicesPage, PlcDiscoveryButton } from '../../hub/web/src/pages/devices';
import { DevicePage } from '../../hub/web/src/pages/device';
import { ActivityPage } from '../../hub/web/src/pages/activity';
import { CloudFirmwarePanel } from '../../cloud/web/src/firmware';
import { HistoryPage } from '../../cloud/web/src/pages/history-page';
import { useCloudHistory } from '../../cloud/web/src/hooks/use-cloud-history';
import { download } from './panel-bridge';
import { PLCEditor } from './panels-editor';
import { TemperaturePanel, type TemperatureSession } from './temperature';

type Upload = NonNullable<Parameters<typeof CloudFirmwarePanel>[0]['upload']>;
export interface PanelSession {
  tab: 'scenes' | 'controllers' | 'events';
  home: HomeView;
  user: CloudUser;
  deviceId?: string;
  discoverPlc(): void;
  api: {
    portal(
      id: string,
      home: string,
      scope: 'cloud',
      path: string,
      method: 'POST',
      data: ArrayBuffer,
    ): ReturnType<Upload>;
    cancelPortal(id: string): Promise<void>;
    onUploadProgress(handler: (data: { id: string; percent: number }) => void): () => void;
  };
  expired(): void;
  notify(message: string, failed?: boolean): void;
  signal: AbortSignal;
}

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
function usePanelData(session: PanelSession, paused: boolean) {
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

function CloudHistory({ session }: { session: PanelSession }) {
  const events = useCloudHistory('history', session.home.id, (notice) => {
    if (!session.signal.aborted) session.notify(notice.text, true);
  });
  return <HistoryPage history={events} />;
}

const titles = { scenes: 'Сценарии', controllers: 'Контроллеры', events: 'События' };

function Panels({ session }: { session: PanelSession }) {
  const { tab } = session;
  const [remote, setRemote] = useState(false);
  const { data, notices, commands, scenes } = usePanelData(session, remote);
  const { snapshot, loadError, connectionFresh } = data;
  const navigation = useHubNavigation(() => notices.setNotice(null));
  const { setSelectedId, selectedId, configuringId, setConfiguringId } = navigation;
  const [irrigationRule, setIrrigationRule] = useState<string>();
  useEffect(() => {
    if (session.deviceId && tab === 'controllers') setSelectedId(session.deviceId);
  }, []);
  const connected = Boolean(
    connectionFresh && !loadError && snapshot?.broker.connected && snapshot.cloud?.online !== false,
  );
  const device = snapshot?.devices.find((entry) => entry.id === selectedId);
  const configuring = configuringId && tab === 'controllers' && !remote;
  const back = () => {
    setIrrigationRule(undefined);
    if (configuring) setConfiguringId(null);
    else setSelectedId(null);
    notices.setNotice(null);
  };
  return (
    <>
      <header class="home-panel-heading">
        <h1>{titles[tab]}</h1>
        {tab !== 'scenes' && !configuring && (
          <nav class="activity-sections" aria-label="Источник данных">
            <button type="button" aria-pressed={!remote} onClick={() => setRemote(false)}>
              <Icon name="plc" />
              {tab === 'events' ? 'Хаб' : 'Устройства'}
            </button>
            <button type="button" aria-pressed={remote} onClick={() => setRemote(true)}>
              <Icon name={tab === 'events' ? 'cloud' : 'restore'} />
              {tab === 'events' ? 'Облачные действия' : 'Прошивка PLC'}
            </button>
          </nav>
        )}
        <slot />
      </header>
      {remote ? (
        tab === 'events' ? (
          <CloudHistory session={session} />
        ) : (
          <CloudFirmwarePanel
            homeId={session.home.id}
            csrfToken={null}
            initialDeviceId={device?.id}
            upload={uploadFor(session)}
          />
        )
      ) : (
        <>
          <ConnectionNotice snapshot={snapshot} loadError={loadError} />
          <ActionNotice notice={notices.notice} onDismiss={() => notices.setNotice(null)} />
          {!snapshot ? (
            <div class="panel empty-state panel-connecting" role="status">
              {tab === 'controllers' && <PlcDiscoveryButton onDiscover={session.discoverPlc} />}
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
          ) : selectedId ? (
            <>
              <div class="panel-back">
                <button class="button secondary small" onClick={back}>
                  <Icon name="back" />
                  {configuring ? 'К управлению' : 'Все контроллеры'}
                </button>
                {configuring && (
                  <strong>{device?.name || selectedId} · Настройки и диагностика</strong>
                )}
              </div>
              {configuring ? (
                <PLCEditor
                  key={configuringId}
                  deviceId={configuringId}
                  supported={device?.management?.supported === true}
                  session={session}
                  irrigationRule={irrigationRule}
                />
              ) : device ? (
                <DevicePage
                  snapshot={snapshot}
                  selected={device}
                  navigation={{
                    ...navigation,
                    configureIrrigation(id, rule = '') {
                      if (id !== selectedId) return;
                      setIrrigationRule(rule);
                      setConfiguringId(id);
                    },
                  }}
                  commands={commands}
                  brokerConnected={connected}
                  clearNotice={() => notices.setNotice(null)}
                  onNotice={notices.setNotice}
                  onUnlinked={data.acceptUnlinkedDevice}
                />
              ) : (
                <p role="status">Контроллер недоступен.</p>
              )}
            </>
          ) : (
            <DevicesPage
              snapshot={snapshot}
              onDiscover={session.discoverPlc}
              navigation={{
                ...navigation,
                view: 'devices',
                openDevice: (id) => {
                  navigation.setFilter('all');
                  setSelectedId(id);
                },
              }}
            />
          )}
        </>
      )}
    </>
  );
}

export function mount(container: HTMLElement, session: PanelSession | TemperatureSession) {
  const shadow = container.attachShadow({ mode: 'open' });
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
