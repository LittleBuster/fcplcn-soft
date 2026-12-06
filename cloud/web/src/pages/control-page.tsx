/** @file Общая панель хаба; стабильный iframe сохраняет собственную навигацию и черновики PLC. */
import type { RefObject } from 'preact';
import type { HomeView, HubView } from '../../../shared/api.js';
import { Icon } from '../icons';

interface ControlPageProps {
  home: HomeView;
  activeHub: HubView | undefined;
  frame: RefObject<HTMLIFrameElement | null>;
  height: number;
  openPult: boolean;
  onConnect?: () => void;
}

export function ControlPage({
  home,
  activeHub,
  frame,
  height,
  openPult,
  onConnect,
}: ControlPageProps) {
  return activeHub ? (
    <div class="portal-host">
      <iframe
        ref={frame}
        key={`${home.id}:${home.role}:${home.securityControl}:${home.canConfigure}:${openPult}`}
        title={'Управление домом ' + home.name}
        data-hub-portal
        src={'/portal/' + encodeURIComponent(home.id) + (openPult ? '#pult' : '')}
        style={{ height: height + 'px' }}
      />
    </div>
  ) : (
    <section class="panel empty-state compact">
      <Icon name="hub" />
      <h2>{onConnect ? 'Добавьте хаб вашего дома' : 'Хаб не подключён'}</h2>
      <p>После привязки хаба появятся устройства и сценарии этого дома.</p>
      {onConnect ? (
        <button class="button" onClick={onConnect}>
          Подключить хаб
          <Icon name="arrow" />
        </button>
      ) : null}
    </section>
  );
}
