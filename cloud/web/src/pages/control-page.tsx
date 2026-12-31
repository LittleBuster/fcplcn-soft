/**
 * @file control-page.tsx
 * @brief Общая панель хаба; стабильный iframe сохраняет собственную навигацию и черновики PLC.
 */
import type { RefObject } from 'preact';
import type { HomeView, HubView } from '../../../shared/api.js';
import { Icon } from '../icons';

interface ControlPageProps {
  home: HomeView;
  activeHub: HubView | undefined;
  frame: RefObject<HTMLIFrameElement | null>;
  height: number;
  startAt: 'overview' | 'pult' | 'cameras';
  onConnect?: () => void;
}

/** @brief Embed the hub control portal for the selected home. */
export function ControlPage({
  home,
  activeHub,
  frame,
  height,
  startAt,
  onConnect,
}: ControlPageProps) {
  return activeHub ? (
    <div class="portal-host">
      <iframe
        ref={frame}
        class={startAt === 'cameras' ? 'camera-portal-frame' : undefined}
        key={`${home.id}:${home.role}:${home.securityControl}:${home.canConfigure}:${startAt}`}
        title={'Управление домом ' + home.name}
        allow="fullscreen 'self'"
        data-hub-portal
        src={
          '/portal/' + encodeURIComponent(home.id) + (startAt === 'overview' ? '' : '#' + startAt)
        }
        style={{ height: height + 'px' }}
      />
    </div>
  ) : (
    <section class="panel empty-state compact">
      <Icon name="hub" />
      <h2>{onConnect ? 'Добавьте хаб вашего дома' : 'Хаб не подключён'}</h2>
      <p>
        {startAt === 'cameras'
          ? 'Подключите хаб этого дома, чтобы получать снимки с его камер.'
          : 'После привязки хаба появятся устройства и сценарии этого дома.'}
      </p>
      {onConnect ? (
        <button class="button" onClick={onConnect}>
          Подключить хаб
          <Icon name="arrow" />
        </button>
      ) : null}
    </section>
  );
}
