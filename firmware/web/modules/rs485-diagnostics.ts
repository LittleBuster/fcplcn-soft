/**
 * @file rs485-diagnostics.ts
 * @brief Present live RS-485 status and run a read-only register probe through the active PLC.
 */
import type * as T from './types.ts';
import { serviceError } from './errors.ts';
const diagnosticPath = '/network/rs485/diagnostics';
const probePath = '/network/rs485/probe';
const word = (value: number) => `0x${value.toString(16).toUpperCase().padStart(4, '0')}`;

/** @brief Manage live bus diagnostics and a read-only register probe. */
export function createRs485DiagnosticsUI({ api, post, state, byId, currentSession }: T.UI) {
  const field = <E extends HTMLElement = HTMLElement>(name: string) => byId<E>(`rs485-${name}`);
  const panel = field<HTMLDetailsElement>('diagnostics');
  let supported = false;
  let timer: number | undefined;
  let generation = 0;
  let reading = false;
  let sending = false;
  let probeId: number | null = null;
  let mode: string | undefined;
  let ready = false;
  let busy = false;

  const visible = () =>
    supported &&
    panel.open &&
    state.authenticated &&
    state.activeTab === 'network' &&
    state.networkView === 'rs485';

  /** @brief Schedule another diagnostics read for the active session. */
  function schedule(delay: number) {
    window.clearTimeout(timer);
    if (visible()) timer = window.setTimeout(refresh, delay);
  }

  /** @brief Enable the probe only when the client bus is ready. */
  function renderButton() {
    field<HTMLButtonElement>('probe-submit').disabled =
      !ready || mode !== 'client' || busy || sending || probeId !== null;
  }

  /** @brief Display a result or failure in the diagnostics panel. */
  function showMessage(element: HTMLElement, message: string, kind = '') {
    if (element.textContent !== message) element.textContent = message;
    element.className = `notice ${kind}`.trim();
    element.hidden = !message;
  }

  /** @brief Populate a diagnostics table from its accepted readings. */
  function renderRows<Row>(
    table: HTMLTableElement,
    rows: Row[],
    cells: (row: Row) => (string | number)[],
  ) {
    const body = table.tBodies[0];
    body.replaceChildren(
      ...rows.map((entry) => {
        const row = document.createElement('tr');
        cells(entry).forEach((value, index) => {
          const cell = document.createElement(index ? 'td' : 'th');
          if (!index) cell.scope = 'row';
          cell.textContent = String(value);
          row.append(cell);
        });
        return row;
      }),
    );
    table.parentElement!.hidden = rows.length === 0;
  }

  /** @brief Apply a diagnostics snapshot and correlate the outstanding probe. */
  function accept(snapshot: T.Diagnostic, observedProbeId: number | null) {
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
    field<HTMLFormElement>('probe-form').hidden = mode !== 'client';
    field('diagnostics-mode').textContent =
      mode === 'client' ? 'Активный режим CLIENT' : 'Активный режим SERVER';
    showMessage(field('diagnostics-error'), snapshot.error || '', 'error');
    renderRows(
      field<HTMLTableElement>('diagnostics-addresses'),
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
    renderRows(
      field<HTMLTableElement>('diagnostics-channels'),
      mode === 'server' ? snapshot.channels : [],
      (row) => [
        row.channel,
        row.channel - 1,
        row.value == null ? 'Нет данных (0x8000)' : `${row.value} · ${word(row.value)}`,
      ],
    );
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
          (result
            ? `Адрес ${result.address}, регистр ${result.register}: ${result.value} · ${word(result.value)}`
            : ''),
        error ? 'error' : 'success',
      );
      probeId = null;
    }
    renderButton();
  }

  /** @brief Read bus counters and discard replies from an obsolete diagnostics view. */
  async function refresh() {
    if (!visible() || reading) return;
    const request = generation;
    const session = state.sessionVersion;
    const observedProbeId = probeId;
    reading = true;
    try {
      const snapshot = await api(diagnosticPath);
      if (request === generation && currentSession(session)) accept(snapshot, observedProbeId);
    } catch (cause) {
      const error = serviceError(cause);
      if (request !== generation || !currentSession(session)) return;
      ready = false;
      field('diagnostics-empty').hidden = true;
      field<HTMLTableElement>('diagnostics-addresses').parentElement!.hidden = true;
      field<HTMLTableElement>('diagnostics-channels').parentElement!.hidden = true;
      showMessage(field('diagnostics-error'), error.message, 'error');
      renderButton();
    } finally {
      if (request === generation) {
        reading = false;
        schedule(probeId === null ? 3000 : 650);
      }
    }
  }

  /** @brief Submit a one-off register read using the selected address. */
  async function runProbe(event: Event) {
    event.preventDefault();
    if (!visible() || field<HTMLButtonElement>('probe-submit').disabled) return;
    const request = generation;
    const session = state.sessionVersion;
    sending = true;
    renderButton();
    showMessage(field('probe-result'), 'Выполняется чтение…');
    try {
      const accepted = await post(probePath, {
        address: Number(field<HTMLInputElement>('probe-address').value),
        function: Number(field<HTMLSelectElement>('probe-function').value),
        register: Number(field<HTMLInputElement>('probe-register').value),
      });
      if (request !== generation || !currentSession(session)) return;
      if (!Number.isInteger(accepted.id)) throw new Error('ПЛК не подтвердил запуск чтения.');
      probeId = accepted.id;
    } catch (cause) {
      const error = serviceError(cause);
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

  /** @brief Clear polling state and observations from the previous diagnostics session. */
  function reset() {
    window.clearTimeout(timer);
    ++generation;
    supported = ready = reading = sending = busy = false;
    probeId = null;
    mode = undefined;
    panel.hidden = true;
    field<HTMLFormElement>('probe-form').hidden = true;
    field('diagnostics-empty').hidden = true;
    field('diagnostics-mode').textContent = '';
    field<HTMLTableElement>('diagnostics-addresses').parentElement!.hidden = true;
    field<HTMLTableElement>('diagnostics-channels').parentElement!.hidden = true;
    showMessage(field('diagnostics-error'), '');
    showMessage(field('probe-result'), '');
    field<HTMLFormElement>('probe-form').reset();
    renderButton();
  }

  /** @brief Reconcile diagnostics polling with current feature support and visibility. */
  function sync(enabled: boolean) {
    supported = enabled;
    panel.hidden = !supported;
    schedule(0);
  }

  /** @brief Connect the probe form and diagnostics refresh actions. */
  function bind() {
    panel.addEventListener('toggle', () => schedule(0));
    field<HTMLFormElement>('probe-form').addEventListener('submit', runProbe);
  }

  return { bind, reset, sync };
}
