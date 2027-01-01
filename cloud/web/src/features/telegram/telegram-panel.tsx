/**
 * @file telegram-panel.tsx
 * @brief Страница Telegram: подключение, доступ, состояние и пример меню.
 */
import { useEffect, useState } from 'preact/hooks';
import type { HubSnapshot } from '../../../../../hub/shared/types.js';
import { Icon } from '../../../../../hub/web/src/icons';
import { api } from '../../api';
import { useTelegramSettings } from './use-telegram-settings';
import { MenuPreview } from './menu-preview';
import { ConnectionCard } from './connection-card';
import { LastContactCard } from './last-contact-card';
import { AccessCard } from './access-card';
import '../../telegram.css';

/** Соединяет формы и живые статусы; состояние черновика принадлежит общему хуку страницы. */
export function TelegramPanel({ homeId, paired }: { homeId: string; paired: boolean }) {
  const settings = useTelegramSettings(homeId);
  const [snapshot, setSnapshot] = useState<HubSnapshot | null>(null);

  useEffect(() => {
    if (!paired) {
      setSnapshot(null);
      return;
    }
    const request = new AbortController();
    let loading = false;
    async function refresh() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const next = await api<HubSnapshot>(
          `/homes/${encodeURIComponent(homeId)}/hub/overview`,
          undefined,
          'GET',
          request.signal,
        );
        if (!request.signal.aborted) setSnapshot(next);
      } catch {
        if (!request.signal.aborted) setSnapshot(null);
      } finally {
        loading = false;
      }
    }
    void refresh();
    const timer = window.setInterval(refresh, 5000);
    return () => {
      request.abort();
      window.clearInterval(timer);
    };
  }, [homeId, paired]);
  const { view, revision, loadError, notice, setNotice, dirty, busy, initialLoading, load, save } =
    settings;
  const state = view?.status.state || 'disabled';
  const stateText = {
    disabled: 'Бот выключен',
    connecting: 'Подключается',
    running: 'На связи',
    error: 'Нет связи',
  }[state];
  const knownRevisionChanged = dirty && Boolean(view && view.config.revision !== revision);

  return (
    <section class="telegram-page" data-telegram-settings>
      <div class="telegram-intro panel">
        <div class="telegram-orbit">
          <Icon name="telegram" />
          <span>
            <Icon name="home" />
          </span>
        </div>
        <div>
          <h2>Управление через Telegram</h2>
          <p>
            Настройте бота для выбранного дома и задайте, кто сможет управлять устройствами и
            получать уведомления.
          </p>
        </div>
        <span class={`telegram-state state-${state}`}>
          <span class="status-dot" />
          {stateText}
        </span>
      </div>
      {loadError ? (
        <div class="notice error" role="alert">
          <Icon name="link" />
          <span>{loadError}</span>
        </div>
      ) : null}
      {notice ? (
        <div class={`notice ${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          <Icon name={notice.kind === 'error' ? 'alarm' : 'check'} />
          <span>{notice.text}</span>
          <button
            class="icon-button"
            type="button"
            aria-label="Закрыть уведомление Telegram"
            onClick={() => setNotice(null)}
          >
            ×
          </button>
        </div>
      ) : null}
      {knownRevisionChanged ? (
        <div class="notice warning" role="status">
          <Icon name="refresh" />
          <span>
            Настройки изменились в другом окне. Загрузите сохранённую версию перед новой правкой.
          </span>
          <button
            class="button secondary"
            type="button"
            disabled={busy}
            onClick={() => void load(true)}
          >
            Загрузить настройки
          </button>
        </div>
      ) : null}
      <div class="telegram-layout">
        <div class="telegram-forms">
          <ConnectionCard settings={settings} />
          {view && !view.config.tokenConfigured && (
            <p class="telegram-hint">
              Если бот уже настроен на хабе, его настройки появятся здесь после обновления и
              подключения хаба к облаку.
            </p>
          )}
          <LastContactCard settings={settings} />
          <AccessCard settings={settings} />
          <div class="telegram-save-bar">
            <span>{dirty ? 'Есть несохранённые изменения' : 'Настройки хранятся в облаке'}</span>
            <button
              class="button secondary"
              type="button"
              disabled={busy || initialLoading}
              onClick={() => void load(true)}
            >
              <Icon name="refresh" />
              Загрузить настройки
            </button>
            <button
              class="button"
              type="button"
              disabled={!view || busy || !dirty || knownRevisionChanged}
              onClick={() => void save()}
            >
              <Icon name="check" />
              {busy ? 'Сохраняем…' : 'Сохранить Telegram'}
            </button>
          </div>
        </div>
        <MenuPreview snapshot={snapshot} />
      </div>
    </section>
  );
}
