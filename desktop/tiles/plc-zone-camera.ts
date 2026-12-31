/**
 * @file plc-zone-camera.ts
 * @brief Camera assignment for a security zone.
 */
import type { CameraSecurityBindingPatch, CameraSecurityBindings } from '../../hub/shared/cameras';

export type ZoneCameraApi = (
  change?: CameraSecurityBindingPatch,
) => Promise<CameraSecurityBindings>;

/** This draft belongs to the hub and lives only as long as the sensor dialog. */
export function zoneCameraField(fields: HTMLElement, zoneId: string, update: () => void) {
  const cameras = window.panelZoneCameras;
  if (!cameras || !zoneId) return;
  const field = document.createElement('div');
  field.className = 'module-field';
  const label = document.createElement('label');
  label.textContent = 'Фото при тревоге';
  const select = document.createElement('select');
  select.dataset.securityCamera = zoneId;
  select.id = label.htmlFor = 'security-camera-' + zoneId;
  select.disabled = true;
  select.add(new Option('Загрузка камер…', ''));
  field.append(label, select);
  fields.querySelector('.checkbox-field')!.before(field);

  let original: string | undefined;
  let error = '';
  select.onchange = () => {
    error = '';
    update();
  };
  void cameras().then(
    ({ cameras, bindings }) => {
      if (!field.isConnected) return;
      original = bindings[zoneId] || '';
      select.replaceChildren(
        new Option(cameras.length || original ? 'Без камеры' : 'Камер пока нет', ''),
      );
      for (const camera of cameras) select.add(new Option(camera.name, camera.id));
      if (original && !cameras.some((camera) => camera.id === original))
        select.add(new Option('Камера недоступна', original));
      select.value = original;
      update();
    },
    () => {
      if (field.isConnected) select.replaceChildren(new Option('Не удалось загрузить камеры', ''));
    },
  );
  return {
    get changed() {
      return original !== undefined && select.value !== original;
    },
    get error() {
      return error;
    },
    refresh(busy: boolean) {
      // The embedded PLC renderer also updates every select on each poll.
      select.disabled = busy || original === undefined || select.options.length === 1;
    },
    async save(plcSaved: boolean) {
      error = '';
      try {
        await cameras({ zoneId, cameraId: select.value || null });
        return true;
      } catch (reason) {
        const detail =
          reason && typeof reason === 'object' && 'message' in reason ? String(reason.message) : '';
        error = (plcSaved ? 'Датчик сохранён. ' : '') + 'Не удалось сохранить камеру. ' + detail;
        return false;
      }
    },
    close: () => field.remove(),
  };
}
