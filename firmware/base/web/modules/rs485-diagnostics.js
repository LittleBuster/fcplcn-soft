/** @file Present live RS-485 status and run a read-only register probe through the active PLC. */

const diagnosticPath = '/network/rs485/diagnostics';
const probePath = '/network/rs485/probe';
const word = (value) => `0x${value.toString(16).toUpperCase().padStart(4, '0')}`;

export function createRs485DiagnosticsUI({ api, post, state, byId, currentSession }) {
  const field = (name) => byId(`rs485-${name}`);
  const panel = field('diagnostics');
  let supported = false;
  let timer;
  let generation = 0;
  let reading = false;
  let sending = false;
  let probeId = null;
  let mode;
  let ready = false;
  let busy = false;

  const visible = () =>
    supported &&
    panel.open &&
    state.authenticated &&
    state.activeTab === 'network' &&
    state.networkView === 'rs485';

  function schedule(delay) {
    window.clearTimeout(timer);
    if (visible()) timer = window.setTimeout(refresh, delay);
  }

  function renderButton() {
    field('probe-submit').disabled =
      !ready || mode !== 'client' || busy || sending || probeId !== null;
  }

  function showMessage(element, message, kind = '') {
    if (element.textContent !== message) element.textContent = message;
    element.className = `notice ${kind}`.trim();
    element.hidden = !message;
  }

  function renderRows(table, rows, cells) {
    const body = table.tBodies[0];
    body.replaceChildren(
      ...rows.map((entry) => {
        const row = document.createElement('tr');
        cells(entry).forEach((value, index) => {
          const cell = document.createElement(index ? 'td' : 'th');
          if (!index) cell.scope = 'row';
          cell.textContent = value;
          row.append(cell);
        });
        return row;
      }),
    );
    table.parentElement.hidden = rows.length === 0;
  }

  function accept(snapshot, observedProbeId) {
    if (
      snapshot.supported !== true ||
      !['client', 'server'].includes(snapshot.mode) ||
      !Array.isArray(snapshot.addresses) ||
      !Array.isArray(snapshot.channels)
    )
      throw new Error('ПЛК не предоставил данные диагностики RS-485.');

    mode = snapshot.mode;
    ready = true;
    busy = snapshot.probe?.pending === true;
    field('probe-form').hidden = mode !== 'client';
    field('diagnostics-mode').textContent =
      mode === 'client' ? 'Активный режим CLIENT' : 'Активный режим SERVER';
    showMessage(field('diagnostics-error'), snapshot.error || '', 'error');
    renderRows(
      field('diagnostics-addresses'),
      mode === 'client' ? snapshot.addresses : [],
      (row) => [
        row.address,
        row.lastReplyAgeMs == null ? '—' : `${Math.floor(row.lastReplyAgeMs / 1000)} с назад`,
        row.replies,
        row.timeouts,
        row.crcErrors,
        row.exceptions,
        row.otherErrors,
      ],
    );
    renderRows(field('diagnostics-channels'), mode === 'server' ? snapshot.channels : [], (row) => [
      row.channel,
      row.channel - 1,
      row.value == null ? 'Нет данных (0x8000)' : `${row.value} · ${word(row.value)}`,
    ]);
    field('diagnostics-empty').textContent =
      mode === 'client' ? 'Пока нет обмена по шине.' : 'Каналы SERVER ещё не назначены.';
    field('diagnostics-empty').hidden =
      Boolean(snapshot.error) ||
      (mode === 'client' ? snapshot.addresses.length > 0 : snapshot.channels.length > 0);

    if (
      probeId !== null &&
      probeId === observedProbeId &&
      (!busy || snapshot.probe.id !== probeId)
    ) {
      const result = snapshot.probe?.id === probeId ? snapshot.probe : null;
      const error =
        result?.error ||
        (!Number.isInteger(result?.value) && 'Результат проверочного чтения недоступен.');
      showMessage(
        field('probe-result'),
        error ||
          `Адрес ${result.address}, регистр ${result.register}: ${result.value} · ${word(result.value)}`,
        error ? 'error' : 'success',
      );
      probeId = null;
    }
    renderButton();
  }

  async function refresh() {
    if (!visible() || reading) return;
    const request = generation;
    const session = state.sessionVersion;
    const observedProbeId = probeId;
    reading = true;
    try {
      const snapshot = await api(diagnosticPath);
      if (request === generation && currentSession(session)) accept(snapshot, observedProbeId);
    } catch (error) {
      if (request !== generation || !currentSession(session)) return;
      ready = false;
      field('diagnostics-empty').hidden = true;
      field('diagnostics-addresses').parentElement.hidden = true;
      field('diagnostics-channels').parentElement.hidden = true;
      showMessage(field('diagnostics-error'), error.message, 'error');
      renderButton();
    } finally {
      if (request === generation) {
        reading = false;
        schedule(probeId === null ? 3000 : 650);
      }
    }
  }

  async function runProbe(event) {
    event.preventDefault();
    if (!visible() || field('probe-submit').disabled) return;
    const request = generation;
    const session = state.sessionVersion;
    sending = true;
    renderButton();
    showMessage(field('probe-result'), 'Выполняется чтение…');
    try {
      const accepted = await post(probePath, {
        address: Number(field('probe-address').value),
        function: Number(field('probe-function').value),
        register: Number(field('probe-register').value),
      });
      if (request !== generation || !currentSession(session)) return;
      if (!Number.isInteger(accepted.id)) throw new Error('ПЛК не подтвердил запуск чтения.');
      probeId = accepted.id;
    } catch (error) {
      if (request === generation && currentSession(session))
        showMessage(field('probe-result'), error.message, 'error');
    } finally {
      if (request === generation) {
        sending = false;
        renderButton();
        schedule(0);
      }
    }
  }

  function reset() {
    window.clearTimeout(timer);
    ++generation;
    supported = ready = reading = sending = busy = false;
    probeId = null;
    mode = undefined;
    panel.hidden = true;
    field('probe-form').hidden = true;
    field('diagnostics-empty').hidden = true;
    field('diagnostics-mode').textContent = '';
    field('diagnostics-addresses').parentElement.hidden = true;
    field('diagnostics-channels').parentElement.hidden = true;
    showMessage(field('diagnostics-error'), '');
    showMessage(field('probe-result'), '');
    field('probe-form').reset();
    renderButton();
  }

  function sync(enabled) {
    supported = enabled;
    panel.hidden = !supported;
    schedule(0);
  }

  function bind() {
    panel.addEventListener('toggle', () => schedule(0));
    field('probe-form').addEventListener('submit', runProbe);
  }

  return { bind, reset, sync };
}
