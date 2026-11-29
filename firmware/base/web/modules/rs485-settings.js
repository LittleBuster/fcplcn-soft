/** @file Bus-wide RS-485 settings, kept with the PLC's Meteo configuration. */
import { meteoSettings } from './meteo.js';

const defaults = { baudRate: 9600, parity: 'even', stopBits: 1 };
const parityNames = { even: 'чётная', odd: 'нечётная', none: 'без контроля' };
const valid = ({ baudRate, parity, stopBits }) =>
  Number.isInteger(baudRate) &&
  baudRate >= 1200 &&
  baudRate <= 115200 &&
  Object.hasOwn(parityNames, parity) &&
  [1, 2].includes(stopBits);

export function createRs485SettingsUI(context) {
  const { byId, state, controllers, api, post, currentSession } = context;
  const model = controllers.find((item) => item.isMeteo);
  const field = (id) => byId(`rs485-${id}`);
  let saved = null;
  let busy = '';

  function renderRs485Settings() {
    byId('network-open-rs485').hidden = !saved;
    field('fields').disabled = !saved || Boolean(busy);
    field('save').disabled = !saved || Boolean(busy) || !state.dirty.has('rs485');
    field('save').textContent = busy === 'save' ? 'Сохранение…' : 'Сохранить RS-485';
    field('save').setAttribute('aria-busy', String(busy === 'save'));
    if (saved) {
      byId('network-rs485-details').textContent =
        `${saved.baudRate} бод · ${parityNames[saved.parity]} · ${saved.stopBits} ${saved.stopBits === 1 ? 'стоп-бит' : 'стоп-бита'}`;
    }
  }

  function rs485Message(message, kind = '') {
    const notice = field('notice');
    notice.textContent = message;
    notice.className = `notice ${kind}`.trim();
    notice.hidden = !message;
  }

  function acceptSettings(snapshot, replaceDraft) {
    context.validateControllerSnapshot(snapshot, model);
    const bus = snapshot.ports.rs485 === true ? snapshot.rs485 || defaults : null;
    if (bus && !valid(bus)) throw new Error('Контроллер вернул неверные параметры RS-485.');
    saved = bus;
    if (saved && (replaceDraft || !state.dirty.has('rs485'))) {
      field('baud-rate').value = saved.baudRate;
      field('parity').value = saved.parity;
      field('stop-bits').value = saved.stopBits;
      context.dirty('rs485', false);
    }
  }

  function resetRs485Settings() {
    saved = null;
    busy = '';
    rs485Message('');
    renderRs485Settings();
  }

  async function loadRs485Settings(replaceDraft = false) {
    if (!state.authenticated || busy) return;
    const session = state.sessionVersion;
    busy = 'load';
    renderRs485Settings();
    try {
      const snapshot = await api('/controllers/meteo');
      if (!currentSession(session)) return;
      acceptSettings(snapshot, replaceDraft);
      if (replaceDraft) rs485Message('Сохранённые параметры RS-485 загружены.', 'success');
    } catch (error) {
      if (currentSession(session) && state.networkView === 'rs485')
        rs485Message(error.message, 'error');
    } finally {
      if (currentSession(session)) {
        busy = '';
        renderRs485Settings();
      }
    }
  }

  async function saveRs485Settings(event) {
    event.preventDefault();
    if (!state.authenticated || !saved || busy || !state.dirty.has('rs485')) return;
    const rs485 = {
      baudRate: Number(field('baud-rate').value),
      parity: field('parity').value,
      stopBits: Number(field('stop-bits').value),
    };
    if (!valid(rs485)) {
      rs485Message('Проверьте скорость, чётность и количество стоп-битов.', 'error');
      return;
    }
    const session = state.sessionVersion;
    busy = 'save';
    rs485Message('');
    renderRs485Settings();
    try {
      // The current saved channels and the bus share one optimistic revision.
      const snapshot = await api('/controllers/meteo');
      if (!currentSession(session)) return;
      context.validateControllerSnapshot(snapshot, model);
      if (snapshot.ports.rs485 !== true) throw new Error('RS-485 недоступен на этой плате.');
      const response = await post('/controllers/meteo', {
        baseRevision: snapshot.revision,
        enabled: snapshot.enabled,
        items: meteoSettings(snapshot.items),
        rs485,
      });
      if (!currentSession(session)) return;
      if (response.ok !== true || !response.rs485)
        throw new Error('Контроллер не подтвердил сохранение параметров RS-485.');
      acceptSettings(response, true);
      rs485Message('Параметры RS-485 сохранены.', 'success');
    } catch (error) {
      if (currentSession(session)) rs485Message(error.message, 'error');
    } finally {
      if (currentSession(session)) {
        busy = '';
        renderRs485Settings();
      }
    }
  }

  function bindRs485Settings() {
    const form = field('form');
    form.addEventListener('submit', saveRs485Settings);
    form.addEventListener('input', () => {
      context.dirty('rs485');
      rs485Message('');
      renderRs485Settings();
    });
  }

  return { resetRs485Settings, loadRs485Settings, bindRs485Settings };
}
