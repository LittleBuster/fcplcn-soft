/**
 * @file cameras.tsx
 * @brief Camera configuration and monitor entry points.
 */
import { styleValidation } from './confirmation';
import { render } from 'preact';
import { useState } from 'preact/hooks';
import './cameras.css';
import { CamerasPage } from '../../hub/web/src/features/cameras/page';
import { CameraDiscovery } from '../../hub/web/src/features/cameras/discovery';
import {
  CameraSettingsForm,
  type CameraSettingsFormProps,
} from '../../hub/web/src/features/cameras/settings';
import { Icon } from '../../hub/web/src/icons';
import { Collection, Sheet } from './collection';
import { SecurityDetails, type SecuritySnapshot } from './security';
import { download, openMonitor, viewer } from './camera-bridge';
import { DetachedMonitor } from './cameras-monitor';

/** @brief Edit a camera and its recording preferences. */
function CameraEditor(props: CameraSettingsFormProps) {
  const { camera, onCancel, onSaved } = props;
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const close = () => {
    setEditing(false);
    onCancel?.();
  };
  return (
    <>
      {camera && (
        <button
          type="button"
          class="button secondary small"
          aria-label={`Настройки камеры ${camera.name}`}
          title="Настройки камеры"
          aria-haspopup="dialog"
          onClick={() => setEditing(true)}
          data-camera-settings
        >
          <Icon name="settings" />
        </button>
      )}
      {(!camera || editing) && (
        <Sheet
          className={camera ? 'home-camera-editor' : 'home-camera-editor camera-add-card'}
          title={camera ? 'Настройки камеры' : 'Новая камера'}
          subtitle={camera?.name}
          icon="camera"
          busy={saving}
          onClose={close}
        >
          <CameraSettingsForm
            {...props}
            onSaving={setSaving}
            onCancel={close}
            onSaved={(result) => {
              setEditing(false);
              onSaved(result);
              viewer.notify(camera ? 'Настройки камеры сохранены' : 'Камера добавлена');
            }}
          />
        </Sheet>
      )}
    </>
  );
}

const cameraLayout: NonNullable<Parameters<typeof CamerasPage>[0]['layout']> = {
  Grid: ({ class: className, children }) => (
    <Collection label="Камеры" className={className}>
      {children}
    </Collection>
  ),
  Discovery: ({ onClose, choose }) => (
    <Sheet className="home-camera-search" title="Поиск камер ONVIF" icon="search" onClose={onClose}>
      <CameraDiscovery choose={choose} />
    </Sheet>
  ),
  Settings: CameraEditor,
};

/** Isolate hub styles from Home while keeping native dialogs and fullscreen in this window. */
export function mount(container: HTMLElement) {
  const shadow = container.attachShadow({ mode: 'open' });
  styleValidation(shadow);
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
  const { security } = viewer;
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
        layout={cameraLayout}
        homePicker={
          <>
            <slot />
            <button
              type="button"
              class="button secondary"
              onClick={openMonitor}
              data-monitor-window
              aria-label="Монитор в отдельном окне"
              title="Монитор нескольких домов и синхронный архив"
            >
              <Icon name="window" />
              <span>В отдельном окне</span>
            </button>
          </>
        }
      />
    ),
    panel,
  );
  return unmount;
}
