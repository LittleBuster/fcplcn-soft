import { render } from 'preact';
import './cameras.css';
import { CamerasPage } from '../../hub/web/src/features/cameras/page';
import { Icon } from '../../hub/web/src/icons';
import { SecurityDetails, type SecuritySnapshot } from './security';
import { download, security, openMonitor, viewer } from './camera-bridge';
import { DetachedMonitor } from './cameras-monitor';

/** Isolate hub styles from Home while keeping native dialogs and fullscreen in this window. */
export function mount(container: HTMLElement) {
  const shadow = container.attachShadow({ mode: 'open' });
  const styles = document.createElement('link');
  styles.rel = 'stylesheet';
  styles.href = 'generated/cameras.css';
  const panel = document.createElement('div');
  const releases = new Map<string, { current: Promise<void> }>();
  shadow.append(styles, panel);
  shadow.addEventListener('click', download);
  const unmount = () => {
    shadow.removeEventListener('click', download);
    render(null, panel);
    if (viewer.monitor)
      return Promise.allSettled([...releases.values()].map(({ current }) => current));
  };
  if (security) {
    return {
      unmount,
      update(data: SecuritySnapshot) {
        render(<SecurityDetails {...security} {...data} />, panel);
      },
    };
  }
  render(
    viewer.monitor ? (
      <DetachedMonitor initial={viewer.monitor} releases={releases} />
    ) : (
      <CamerasPage
        homePicker={
          <>
            <slot />
            <button
              type="button"
              class="button secondary"
              onClick={openMonitor}
              data-monitor-window
              title="Монитор нескольких домов и синхронный архив"
            >
              <Icon name="window" />В отдельном окне
            </button>
          </>
        }
      />
    ),
    panel,
  );
  return unmount;
}
