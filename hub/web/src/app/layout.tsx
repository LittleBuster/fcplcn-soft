/**
 * @file layout.tsx
 * @brief Постоянная оболочка панели: меню, верхняя строка и подпись состояния.
 */
import type { ComponentChildren } from 'preact';
import type { SessionView, HubSnapshot, DeviceView } from '../../../shared/types.js';
import { isSystemPage, type View } from './types';
import { Icon } from '../icons';
import { time } from '../model';
import { portal } from '../portal';
import './pult-layout.css';

interface HubLayoutProps {
  session: SessionView;
  snapshot: HubSnapshot | null;
  view: View;
  selected?: DeviceView;
  brokerConnected: boolean;
  navigate: (view: View) => void;
  logout: () => Promise<void>;
  children: ComponentChildren;
}

/** @brief Не пересоздаёт рабочее пространство и вложенный редактор при опросе состояний. */
export function HubLayout({
  session,
  snapshot,
  view,
  selected,
  brokerConnected,
  navigate,
  logout,
  children,
}: HubLayoutProps) {
  const devices = snapshot?.devices || [];
  const system = !portal && isSystemPage(view);
  return (
    <div
      class={`app-shell${portal ? ' cloud-portal-shell' : ''}${view === 'pult' ? ' pult-shell' : ''}`}
    >
      <aside class="sidebar">
        <a
          class="brand"
          href="#"
          onClick={(event) => {
            event.preventDefault();
            navigate('overview');
          }}
        >
          <span class="brand-symbol">
            <Icon name="home" />
          </span>
          <span>
            <strong>{session.product.name}</strong>
            <small>Хаб умного дома</small>
          </span>
        </a>
        <div class="sidebar-divider" />
        <p class="nav-label">Управление домом</p>
        <nav aria-label="Главное меню">
          <button
            class={view === 'pult' ? 'nav-item active' : 'nav-item'}
            onClick={() => navigate('pult')}
            data-nav="pult"
          >
            <Icon name="dashboard" />
            Пульт
          </button>
          <button
            class={view === 'overview' ? 'nav-item active' : 'nav-item'}
            onClick={() => navigate('overview')}
            data-nav="overview"
          >
            <Icon name="home" />
            Обзор
          </button>
          <button
            class={view === 'devices' ? 'nav-item active' : 'nav-item'}
            onClick={() => navigate('devices')}
            data-nav="devices"
          >
            <Icon name="plc" />
            Контроллеры<span>{devices.length}</span>
          </button>
          {!portal && (
            <button
              class={view === 'new-devices' ? 'nav-item active' : 'nav-item'}
              onClick={() => navigate('new-devices')}
              data-nav="new-devices"
            >
              <Icon name="search" />
              Новые устройства
            </button>
          )}
          <button
            class={view === 'scenes' ? 'nav-item active' : 'nav-item'}
            onClick={() => navigate('scenes')}
            data-nav="scenes"
          >
            <Icon name="scenes" />
            Сценарии
          </button>
          {!portal && (
            <button
              class={view === 'cameras' ? 'nav-item active' : 'nav-item'}
              onClick={() => navigate('cameras')}
              data-nav="cameras"
            >
              <Icon name="camera" />
              Камеры
            </button>
          )}
          <button
            class={view === 'activity' ? 'nav-item active' : 'nav-item'}
            onClick={() => navigate('activity')}
            data-nav="activity"
          >
            <Icon name="events" />
            Журнал событий
          </button>
          {!portal ? (
            <>
              <button
                class={view === 'cloud' ? 'nav-item active' : 'nav-item'}
                onClick={() => navigate('cloud')}
                data-nav="cloud"
              >
                <Icon name="cloud" />
                Облако
              </button>
              <button
                class={system ? 'nav-item active' : 'nav-item'}
                onClick={() => navigate('backup')}
                data-nav="system"
              >
                <Icon name="settings" />
                Система
              </button>
              <button
                class={view === 'account' ? 'nav-item active' : 'nav-item'}
                onClick={() => navigate('account')}
                data-nav="account"
              >
                <Icon name="person" />
                Учётная запись
              </button>
            </>
          ) : null}
        </nav>
        <div class="sidebar-bottom">
          <span class="status-dot" />
          Локальная сеть
        </div>
        <div class="sidebar-product">{session.product.fullName}</div>
      </aside>
      <div class="workspace">
        <header class="topbar">
          <div class="breadcrumb">
            <Icon name="home" />
            <span>Хаб</span>
            <span class="breadcrumb-slash">/</span>
            <strong>
              {view === 'pult'
                ? 'Пульт'
                : selected
                  ? 'Контроллер'
                  : view === 'activity'
                    ? 'Журнал'
                    : view === 'devices'
                      ? 'Контроллеры'
                      : view === 'new-devices'
                        ? 'Новые устройства'
                        : view === 'scenes'
                          ? 'Сценарии'
                          : view === 'cameras'
                            ? 'Камеры'
                            : view === 'cloud'
                              ? 'Облако'
                              : system
                                ? 'Система'
                                : view === 'account'
                                  ? 'Учётная запись'
                                  : 'Обзор'}
            </strong>
          </div>
          <div class="topbar-right">
            <span class={`broker-indicator ${brokerConnected ? 'connected' : 'disconnected'}`}>
              <span class="status-dot" />
              {session.mode === 'demo'
                ? 'Демо-сеть'
                : brokerConnected
                  ? 'MQTT подключён'
                  : 'MQTT недоступен'}
            </span>
            {session.requiresLogin && !portal ? (
              <button
                class="icon-button"
                aria-label="Выйти"
                title="Выйти"
                onClick={() => void logout()}
              >
                <Icon name="logout" />
              </button>
            ) : (
              <span class="local-avatar" title="Локальный доступ">
                <Icon name="shield" />
              </span>
            )}
          </div>
        </header>
        <main class="main-content">
          {session.mode === 'demo' ? (
            <div class="demo-banner">
              <span class="demo-label">ДЕМО</span>
              {view === 'pult' ? (
                <p>Виртуальный дом</p>
              ) : (
                <p>
                  Виртуальный дом — можно переключать устройства. Реальное оборудование не
                  затрагивается.
                </p>
              )}
              <Icon name="plc" />
            </div>
          ) : null}
          {system && (
            <nav class="module-tabs system-tabs" aria-label="Система">
              <button
                type="button"
                class={view !== 'monitoring' ? 'active' : ''}
                aria-current={view !== 'monitoring' ? 'page' : undefined}
                onClick={() => navigate('backup')}
              >
                <Icon name="settings" />
                Обслуживание
              </button>
              <button
                type="button"
                class={view === 'monitoring' ? 'active' : ''}
                aria-current={view === 'monitoring' ? 'page' : undefined}
                data-nav="monitoring"
                onClick={() => navigate('monitoring')}
              >
                <Icon name="activity" />
                Мониторинг
              </button>
            </nav>
          )}
          {children}
          <footer class="page-footer">
            <span>{session.product.name} · Локальный хаб</span>
            <span>
              <span class="status-dot" />
              {snapshot ? `Обновлено в ${time(snapshot.now)}` : 'Подключение…'}
            </span>
          </footer>
        </main>
      </div>
    </div>
  );
}
