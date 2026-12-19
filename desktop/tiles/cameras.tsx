import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import './cameras.css';
import { CamerasPage } from '../../hub/web/src/features/cameras/page';
import { PhotoDialog } from '../../hub/web/src/features/cameras/photo';
import { Icon } from '../../hub/web/src/icons';
import type {
  CameraSecurityDeviceBindings,
  CameraSecurityBindings,
} from '../../hub/shared/cameras';
import { api, download, security } from './camera-bridge';

function SensorCameras({ deviceId, zones }: NonNullable<typeof security>) {
  const [values, setValues] = useState<CameraSecurityBindings>();
  const [error, setError] = useState('');
  const [photo, setPhoto] = useState<{ id: string; name: string }>();
  useEffect(() => {
    const request = new AbortController();
    void api<CameraSecurityDeviceBindings>('/security/cameras', { signal: request.signal })
      .then(({ devices }) => setValues(devices[deviceId]))
      .catch((reason) => {
        if (!request.signal.aborted) setError(reason.message);
      });
    return () => request.abort();
  }, [deviceId]);
  return (
    <>
      {error && (
        <p role="alert" class="camera-error">
          {error}
        </p>
      )}
      {zones.map((zone) => {
        const camera = values?.cameras.find(({ id }) => id === values.bindings[zone.id]);
        const label = camera ? `Открыть снимок камеры ${camera.name}` : 'Камера не назначена';
        return (
          <div class="sensor-camera" key={zone.id}>
            <div>
              <span>{zone.name}</span>
              <small
                class={
                  zone.active || zone.latched || zone.error
                    ? 'alarm'
                    : zone.active === false
                      ? 'normal'
                      : ''
                }
              >
                {zone.input && zone.input + ' · '}
                {zone.error ||
                  (zone.active
                    ? 'Сработка'
                    : zone.latched
                      ? 'Сработал ранее'
                      : zone.active === false
                        ? 'Норма'
                        : 'Нет данных')}
              </small>
            </div>
            <button
              type="button"
              class="button secondary small"
              title={label}
              aria-label={label}
              aria-haspopup="dialog"
              data-security-camera-preview={zone.id}
              disabled={!camera}
              onClick={() => setPhoto(camera)}
            >
              <Icon name="camera" />
              {camera?.name}
            </button>
          </div>
        );
      })}
      {photo && <PhotoDialog {...photo} close={() => setPhoto(undefined)} />}
    </>
  );
}

/** Isolate hub styles from Home while keeping native dialogs and fullscreen in this window. */
export function mount(container: HTMLElement) {
  const shadow = container.attachShadow({ mode: 'open' });
  const styles = document.createElement('link');
  styles.rel = 'stylesheet';
  styles.href = 'generated/cameras.css';
  const panel = document.createElement('div');
  shadow.append(styles, panel);
  shadow.addEventListener('click', download);
  render(security ? <SensorCameras {...security} /> : <CamerasPage homePicker={<slot />} />, panel);
  return () => {
    shadow.removeEventListener('click', download);
    render(null, panel);
  };
}
