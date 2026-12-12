/** @file Observe virtual phase contacts without owning any relay outputs. */
'use strict';

const phaseAlarmDelayMs = 3000;
const remotePowerValidMs = 3000;
const remoteCatalogueMs = 15000;
const remoteCatalogueLimit = 96;
const localInputFreshMs = 300;
function remotePowerReference(id) {
  if (typeof id !== 'string') return null;
  const match = /^(fcplcn-[A-Za-z0-9_-]{1,97})\/([A-Za-z0-9_-]{1,32})$/.exec(id);
  return match?.[0] === id ? match : null;
}
const itemFields = ['id', 'name', 'phaseCount', 'inputIds', 'notify'];

function validatePower(module, inputs) {
  if (
    !module ||
    typeof module.enabled !== 'boolean' ||
    !Array.isArray(module.items) ||
    module.items.length > 16
  )
    return 'Некорректные настройки контроля питания';

  const ids = new Set();
  for (const item of module.items) {
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).length !== itemFields.length ||
      !itemFields.every((field) => Object.hasOwn(item, field)) ||
      typeof item.id !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,32}$/.test(item.id) ||
      ids.has(item.id) ||
      typeof item.name !== 'string' ||
      !item.name.trim() ||
      Buffer.byteLength(item.name) > 64 ||
      /[\x00-\x1f\x7f]/.test(item.name) ||
      typeof item.notify !== 'boolean'
    )
      return 'Некорректный объект контроля питания';
    ids.add(item.id);
    if (
      ![1, 3].includes(item.phaseCount) ||
      !Array.isArray(item.inputIds) ||
      item.inputIds.length !== item.phaseCount ||
      new Set(item.inputIds).size !== item.phaseCount ||
      item.inputIds.some((id) => !inputs.includes(id))
    )
      return 'Выберите отдельный цифровой вход для каждой фазы';
  }
  return '';
}

function createPowerMock({ deviceId, hardware, config, ports, now, remoteNow, available }) {
  const opened = new Map();
  let remote = new Map();
  let remoteRevision = 0;
  let items = [];
  let sampledAt;

  function step() {
    const module = config();
    const inputs =
      module.enabled && module.items.length && available()
        ? new Map(hardware.snapshot().inputs.map((input) => [input.id, input]))
        : null;
    const time = now();
    sampledAt = time;
    const active = new Set();
    items = module.items.map((item) => {
      const phasePresent = item.inputIds.map((id) => {
        const input = inputs?.get(id);
        return input?.valid && typeof input.active === 'boolean' ? input.active : null;
      });
      const phaseAlarms = phasePresent.map((present, phase) => {
        const key = `${item.id}/${phase}/${item.inputIds[phase]}`;
        if (present !== false) return present === true ? false : null;
        active.add(key);
        if (!opened.has(key)) opened.set(key, time);
        return time - opened.get(key) >= phaseAlarmDelayMs;
      });
      const status = !module.enabled
        ? 'disabled'
        : phasePresent.includes(false)
          ? 'outage'
          : phasePresent.includes(null)
            ? 'unknown'
            : 'online';
      return { ...item, phasePresent, phaseAlarms, status };
    });
    for (const key of opened.keys()) if (!active.has(key)) opened.delete(key);
  }

  function setRemote(rows, elapsedMs = 0) {
    const time = remoteNow();
    const elapsed = Number.isFinite(elapsedMs) && elapsedMs >= 0 ? elapsedMs : remoteCatalogueMs;
    const next = new Map();
    for (const row of rows) {
      if (next.size >= remoteCatalogueLimit || elapsed >= remoteCatalogueMs) break;
      const reference = remotePowerReference(row?.id);
      if (
        !reference ||
        reference[1] === deviceId ||
        next.has(row.id) ||
        typeof row.name !== 'string' ||
        typeof row.deviceName !== 'string' ||
        (row.power !== null && typeof row.power !== 'boolean') ||
        !Number.isInteger(row.validForMs) ||
        row.validForMs < 0 ||
        row.validForMs > remotePowerValidMs
      )
        continue;
      const previous = remote.get(row.id);
      const power = row.validForMs > elapsed ? row.power : null;
      const revision =
        typeof power === 'boolean' && previous?.power === power && previous.expiresAt > time
          ? previous.revision
          : ++remoteRevision;
      next.set(row.id, {
        ...row,
        power,
        revision,
        expiresAt: time + row.validForMs - elapsed,
        catalogueUntil: time + remoteCatalogueMs - elapsed,
      });
    }
    for (const [id, row] of remote) {
      if (next.size >= remoteCatalogueLimit) break;
      if (!next.has(id) && row.catalogueUntil > time) next.set(id, row);
    }
    remote = next;
  }

  function remoteLine(id) {
    const row = remote.get(id);
    return row && row.catalogueUntil > remoteNow() ? row : undefined;
  }

  return {
    step,
    setRemote,
    clearRemote() {
      remote.clear();
    },
    remoteSelectable: (id) => Boolean(remoteLine(id)),
    remotePowerLines() {
      const time = remoteNow();
      return [...remote.values()]
        .filter((row) => row.catalogueUntil > time)
        .map(({ id, name, deviceName }) => ({ id, name, deviceName }));
    },
    lineEvidence(id) {
      if (remotePowerReference(id)) {
        const row = remoteLine(id);
        const power = row && row.expiresAt > remoteNow() ? row.power : null;
        return {
          status: power === true ? 'online' : power === false ? 'outage' : undefined,
          revision: row?.revision,
        };
      }
      return { status: items.find((item) => item.id === id)?.status, revision: config().revision };
    },
    sourceRows() {
      const age = Math.max(0, now() - sampledAt);
      return items.map(({ id, name, status }) => {
        const power =
          age < localInputFreshMs
            ? status === 'online'
              ? true
              : status === 'outage'
                ? false
                : null
            : null;
        return {
          id,
          name,
          power,
          validForMs: power === null ? 0 : Math.floor(remotePowerValidMs - age),
        };
      });
    },
    reset() {
      opened.clear();
      items = [];
    },
    snapshot() {
      const inputs = ports();
      const { revision, enabled } = config();
      return { revision, enabled, supported: inputs.length > 0, items, ports: { inputs } };
    },
  };
}

module.exports = { createPowerMock, remotePowerReference, validatePower };
