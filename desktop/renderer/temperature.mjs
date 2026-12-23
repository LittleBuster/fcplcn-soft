// A configured source is identified by both IDs. A different PLC may reuse the sensor ID.
export function homeTemperature(data, overview = false) {
  const readings = data?.online ? data.devices : [];
  const measured = (sensor) => sensor?.online && Number.isFinite(sensor.temperatureC);
  const outdoor = (sensor) =>
    /улиц|двор|балкон|участок|outdoor/i.test(sensor.room + ' ' + sensor.name);
  const sensors = readings.filter((d) => d.controller === 'meteo');
  if (data?.pult) {
    function reading(source) {
      const selected =
        source && sensors.find((d) => d.deviceId === source.deviceId && d.itemId === source.itemId);
      return {
        source,
        sensor: measured(selected) ? selected : undefined,
        name: selected?.name || source?.itemName,
        deviceName: selected?.deviceName || source?.deviceName,
      };
    }
    const primary = reading(data.pult.temperatureSource);
    const secondary = reading(data.pult.secondaryTemperatureSource);
    if (
      primary.name &&
      primary.name === secondary.name &&
      primary.deviceName !== secondary.deviceName
    ) {
      primary.label = primary.deviceName;
      secondary.label = secondary.deviceName;
    }
    return { primary, secondary, inside: primary.sensor, name: primary.name };
  }
  // Keep the original display on older hubs and in the local demo only.
  const outdoors = sensors.find((d) => outdoor(d) && measured(d));
  if (overview) sensors.push(...readings.filter((d) => d.controller === 'thermostats'));
  const inside =
    sensors.find((d) => !outdoor(d) && measured(d)) || (overview ? outdoors : undefined);
  return { inside, outdoors, name: inside?.room || inside?.name };
}

let active;

export function closeTemperature() {
  const panel = active;
  if (!panel) return;
  active = undefined;
  panel.controller.abort();
  panel.unmount?.();
  panel.host.remove();
}

// Keep the dialog outside the dashboard so a new snapshot cannot discard a pending choice.
export async function openTemperature(s, { action, slot }, { refresh, handleFailure, notify }) {
  const { home, user, data } = s;
  const chart = action === 'temperature-chart';
  if (s.demo || !home || !data?.pult || s.tab !== 'dashboard') return;
  const secondary = slot === 'secondary';
  const source = secondary ? data.pult.secondaryTemperatureSource : data.pult.temperatureSource;
  if (chart ? !source : !user.isAdmin || !home.canConfigure || !data.online) return;
  closeTemperature();
  const host = document.createElement('div');
  host.dataset.temperaturePanel = '';
  document.body.append(host);
  const panel = (active = { host, controller: new AbortController() });
  const close = () => {
    if (active !== panel) return;
    closeTemperature();
    document
      .querySelector(
        `[data-action="${action}"][data-slot="${secondary ? 'secondary' : 'primary'}"]`,
      )
      ?.focus({ preventScroll: true });
  };
  try {
    const { mount } = await import('./generated/panels.js');
    if (active !== panel) return;
    panel.unmount = mount(host, {
      tab: action,
      home,
      user,
      api: s.api,
      signal: panel.controller.signal,
      entries: data.devices.filter((d) => d.controller === 'meteo').map((d) => d.tile),
      settings: data.pult,
      secondary,
      expired() {
        if (active === panel) handleFailure({ code: 'SESSION_EXPIRED' });
      },
      onSaved() {
        if (active !== panel) return;
        notify('Настройки температуры сохранены');
        void refresh(true);
      },
      onClose: close,
    });
  } catch {
    if (active !== panel) return;
    close();
    notify('Не удалось открыть данные метеодатчика.', true);
  }
}
