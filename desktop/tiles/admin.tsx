/**
 * @file admin.tsx
 * @brief Administrative, account and notification panels.
 */
/** Cloud account and administration pages mounted locally inside FCPLCn Home. */
import { styleValidation } from './confirmation';
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { name as product } from '../../config/product.json';
import type { CloudUser, HomeDetail, HomeView } from '../../cloud/shared/api';
import { api } from '../../cloud/web/src/api';
import { useCloudActions } from '../../cloud/web/src/hooks/use-cloud-actions';
import { useCloudNotifications } from '../../cloud/web/src/hooks/use-cloud-notifications';
import { useAccessDraft, useConnectionDraft } from '../../cloud/web/src/hooks/use-home-drafts';
import { CreateHomeForm } from '../../cloud/web/src/components/create-home-form';
import { ConnectionPage } from '../../cloud/web/src/pages/connection-page';
import { AccessPage } from '../../cloud/web/src/pages/access-page';
import { AccountPage } from '../../cloud/web/src/pages/account-page';
import { AdminUsersPage } from '../../cloud/web/src/pages/admin-users-page';
import { NotificationsPage } from '../../cloud/web/src/pages/notifications-page';
import { TelegramPanel } from '../../cloud/web/src/features/telegram/telegram-panel';
import { Icon } from '../../cloud/web/src/icons';
import { copy, failure } from '../../cloud/web/src/lib/presentation';
import { SystemUpdates, type UpdateApi } from '../../hub/web/src/features/web-update';
import { SystemLogs } from '../../hub/web/src/features/system-logs';
import { SystemMonitor } from '../../hub/web/src/features/system-monitor';
import type { SystemMetricsView } from '../../hub/shared/system-metrics';
import { request } from './cloud-bridge';
import './admin.css';

const sections = [
  ['users', 'users', 'Пользователи'],
  ['homes', 'objects', 'Дома и хабы'],
  ['access', 'key', 'Доступ к дому'],
  ['telegram', 'telegram', 'Telegram'],
  ['monitoring', 'activity', 'Мониторинг'],
  ['logs', 'events', 'Журналы'],
  ['updates', 'refresh', 'Обновления'],
] as const;
type Section = (typeof sections)[number][0];

interface Session {
  tab: 'admin' | 'profile' | 'notifications';
  adminSection?: Section;
  home?: HomeView;
  homes: HomeView[];
  user: CloudUser;
  origin: string;
  onSection: (section: Section) => void;
  notify: (message: string, failed?: boolean) => void;
  refresh: (homeId?: string) => void;
  account: () => Promise<CloudUser>;
  unread: (count: number) => void;
  back: () => void;
}

/** @brief Display the account notification history. */
function Inbox({ session }: { session: Session }) {
  const inbox = useCloudNotifications(session.user.id);
  useEffect(() => {
    window.addEventListener('home-notifications', inbox.refresh);
    return () => window.removeEventListener('home-notifications', inbox.refresh);
  }, [inbox.refresh]);
  useEffect(() => {
    if (inbox.notifications) session.unread(inbox.unread);
  }, [inbox.notifications, inbox.unread]);
  return <NotificationsPage inbox={inbox} onBack={session.back} />;
}

/** @brief Display profile settings and avatar controls. */
function Profile({ session }: { session: Session }) {
  // Updating the desktop header must preserve the one-time TOTP secret and recovery codes.
  const [user, setUser] = useState(session.user);
  return (
    <>
      <header class="section-heading">
        <h1>Профиль и безопасность</h1>
        <button class="button secondary" onClick={session.back}>
          <Icon name="back" />К дому
        </button>
      </header>
      <AccountPage
        session={{ user }}
        passwordPrompt={false}
        onPasswordChanged={() => session.notify('Сохранённые данные для входа удалены')}
        refresh={async () => setUser(await session.account())}
      />
    </>
  );
}

const updateApi: UpdateApi = (path, body, signal) => api(path, body, undefined, signal);

/** @brief Request recent resource usage for the selected server. */
function getMetrics(path: string, signal: AbortSignal) {
  // The monitoring selector can target a different home from the dashboard.
  const homeId = path.startsWith('/homes/') ? path.split('/')[2] : undefined;
  return request<SystemMetricsView>('cloud', path, 'GET', undefined, signal, homeId);
}

/** @brief Display the selected service log. */
function Logs({ session }: { session: Session }) {
  return (
    <SystemLogs
      service="cloud"
      initiallyOpen
      transport={{
        get: (path, signal) => api(path, undefined, 'GET', signal),
        download: async (path) => {
          try {
            const { filename } = await api<{ filename: string }>(path);
            session.notify('Журнал сохранён в загрузках · ' + filename);
          } catch (error) {
            session.notify(failure(error), true);
          }
        },
      }}
    />
  );
}

/** Only request a home's private details when a page actually needs them. */
function HomeSettings({
  session,
  section,
  go,
}: {
  session: Session;
  section: 'homes' | 'access' | 'telegram';
  go: (section: Section) => void;
}) {
  const home = session.home;
  const [detail, setDetail] = useState<HomeDetail | null>(null);
  const [error, setError] = useState('');
  const [creating, setCreating] = useState(!home);
  const [newHome, setNewHome] = useState('');
  const mounted = useRef(true);
  const generation = useRef(0);
  const active = useRef<AbortController | undefined>(undefined);
  const connection = useConnectionDraft(home?.id ?? '', detail);
  const access = useAccessDraft(home?.id ?? '');

  async function refresh() {
    if (!home?.canConfigure || !mounted.current) return;
    active.current?.abort();
    const request = new AbortController();
    active.current = request;
    try {
      const current = await api<HomeDetail>(
        '/homes/' + encodeURIComponent(home.id),
        undefined,
        'GET',
        request.signal,
      );
      if (request.signal.aborted) return;
      if (current.home.id !== home.id || !current.home.canConfigure) {
        setDetail(null);
        session.refresh();
        return;
      }
      setError('');
      setDetail(current);
      if (current.home.name !== home.name) session.refresh(home.id);
    } catch (cause) {
      if (!request.signal.aborted) {
        setError(failure(cause));
        if (
          cause instanceof Error &&
          'status' in cause &&
          (cause.status === 403 || cause.status === 404)
        )
          setDetail(null);
      }
    } finally {
      if (active.current === request) active.current = undefined;
    }
  }

  const { busy, act } = useCloudActions({ mounted, generation }, refresh, (notice) => {
    if (notice) session.notify(notice.text, notice.kind === 'error');
  });
  useEffect(() => {
    mounted.current = true;
    void refresh();
    // Refresh hub pairing and presence without remounting forms.
    const timer = window.setInterval(() => {
      if (!document.hidden && !active.current) void refresh();
    }, 5000);
    return () => {
      mounted.current = false;
      active.current?.abort();
      window.clearInterval(timer);
    };
  }, []);

  const hub = detail?.hubs.find((entry) => !entry.revoked);
  return (
    <>
      {section === 'homes' &&
        (creating ? (
          <CreateHomeForm
            newHome={newHome}
            setNewHome={setNewHome}
            setCreating={setCreating}
            busy={busy}
            act={act}
            onCreated={(id) => {
              go('homes');
              session.refresh(id);
            }}
          />
        ) : (
          <header class="section-heading">
            <h2>{home?.name || 'Создайте первый дом'}</h2>
            <button type="button" class="button" onClick={() => setCreating(true)}>
              <Icon name="plus" />
              Добавить дом
            </button>
          </header>
        ))}
      {error && (
        <div class="notice error" role="alert">
          {error}
          <button class="text-button" onClick={() => void refresh()}>
            Повторить
          </button>
        </div>
      )}
      {home && !home.canConfigure && <p>Настройки этого дома недоступны.</p>}
      {home?.canConfigure && !error && !detail && <p role="status">Загружаем настройки…</p>}
      {detail && section === 'homes' && (
        <ConnectionPage
          home={detail.home}
          detail={detail}
          owner
          activeHub={hub}
          busy={busy}
          act={act}
          draft={connection}
          origin={session.origin}
        />
      )}
      {detail && section === 'access' && (
        <AccessPage
          home={detail.home}
          detail={detail}
          owner
          busy={busy}
          act={act}
          draft={access}
          refresh={refresh}
          onManageUsers={() => go('users')}
        />
      )}
      {detail && section === 'telegram' && (
        <TelegramPanel homeId={detail.home.id} paired={Boolean(hub)} />
      )}
    </>
  );
}

/** @brief Select an administration page for the current role. */
function Administration({ session }: { session: Session }) {
  const requested = session.adminSection;
  const [section, setSection] = useState<Section>(
    !session.home?.canConfigure && (requested === 'access' || requested === 'telegram')
      ? 'homes'
      : (requested ?? (session.home ? 'users' : 'homes')),
  );
  function go(next: Section) {
    session.onSection(next);
    setSection(next);
  }
  return (
    <>
      <header class="section-heading">
        <h1>Администрирование</h1>
        {section !== 'monitoring' && <slot />}
      </header>
      <nav class="home-tabs" aria-label="Администрирование">
        {sections.map(([key, icon, title]) => (
          <button
            key={key}
            type="button"
            data-admin-section={key}
            class={section === key ? 'active' : ''}
            aria-current={section === key ? 'page' : undefined}
            disabled={!session.home?.canConfigure && (key === 'access' || key === 'telegram')}
            onClick={() => go(key)}
          >
            <Icon name={icon} />
            {title}
          </button>
        ))}
      </nav>
      {section === 'users' && (
        <AdminUsersPage
          currentUser={session.user}
          onPasswordChanged={() => session.notify('Сохранённые данные для входа удалены')}
          onBack={session.back}
          onUserSaved={(id) => {
            if (id === session.user.id) session.refresh();
          }}
        />
      )}
      {(section === 'homes' || section === 'access' || section === 'telegram') && (
        <HomeSettings session={session} section={section} go={go} />
      )}
      {section === 'monitoring' && (
        <SystemMonitor
          service="cloud"
          get={getMetrics}
          homes={session.homes.filter((home) => home.canConfigure)}
        />
      )}
      {section === 'logs' && <Logs session={session} />}
      {section === 'updates' && (
        <SystemUpdates
          api={updateApi}
          service="cloud"
          icon={<Icon name="refresh" />}
          name={product}
          totp={session.user.totpEnabled}
          system
          canOffer={false}
          showSource={false}
          onUpdated={session.refresh}
        />
      )}
    </>
  );
}

/** @brief Attach the requested view to its host and return a cleanup function. */
export function mount(container: HTMLElement, session: Session) {
  const shadow = container.attachShadow({ mode: 'open' });
  styleValidation(shadow);
  const styles = document.createElement('link');
  styles.rel = 'stylesheet';
  styles.href = 'generated/admin.css';
  const panel = document.createElement('div');
  panel.className = 'account-workspace';
  // Home blocks new windows. Make the two Telegram links useful without opening a browser.
  panel.addEventListener('click', async (event) => {
    const anchor = event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a');
    if (!anchor || !anchor.href.startsWith('https://t.me/')) return;
    event.preventDefault();
    if (await copy(anchor.href)) session.notify('Ссылка Telegram скопирована');
  });
  shadow.append(styles, panel);
  if (session.tab === 'profile') render(<Profile session={session} />, panel);
  else if (session.tab === 'notifications' && session.user.notificationsEnabled === true)
    render(<Inbox session={session} />, panel);
  else if (session.tab === 'admin' && session.user.isAdmin === true)
    render(<Administration session={session} />, panel);
  else render(<p role="alert">Раздел недоступен.</p>, panel);
  return () => {
    render(null, panel);
    shadow.replaceChildren();
  };
}
