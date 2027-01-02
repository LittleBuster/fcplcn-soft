/** @file Serve the PLC web UI against an isolated simulated device. */
'use strict';
import type { SimRecord, SimulatorOptions } from './model.ts';

const http: typeof import('node:http') = require('node:http');
const fs: typeof import('node:fs') = require('node:fs');
const path: typeof import('node:path') = require('node:path');
const assert: typeof import('node:assert/strict') = require('node:assert/strict');
const crypto: typeof import('node:crypto') = require('node:crypto');
const { createHardwareMock } = require('./hardware_mock.cts');
const { fixedUtcOffsetMinutes } = require('./irrigation_mock.cts');
const { createControllersMock } = require('./controllers_mock.cts');
const { thermostatDurations } = require('./thermostat_policy.cts');
const { createStaticAssets } = require('./static_assets.cts');
const { createFirmwareMock } = require('./firmware_mock.cts');
const { createRs485DiagnosticsMock } = require('./rs485_diagnostics_mock.cts');
const {
  verifier,
  verifyPassword,
  validateBackup,
  backupVersion,
  backupControllers,
  mergeDisplaySettings,
  text: validText,
} = require('./backup_mock.cts');
const {
  canonicalBoardId,
  legacyBoardId,
  normalizeBoardId,
  framProfile,
  eepromBoardProfile,
  kinconyBoardProfile,
  kinconyB16BoardProfile,
  waveshareLcd4BoardProfile,
} = require('./board_profiles_mock.cts');

const { readAsset } = require('../web/build.mts') as typeof import('../web/build.mts');
const repository = path.resolve(__dirname, '../..');
const assets = path.join(repository, 'firmware/web');
const product = JSON.parse(fs.readFileSync(path.join(repository, 'config/product.json'), 'utf8'));
const defaultProfiles = [
  {
    boardId: canonicalBoardId,
    boardName: 'FCPLCN-161608-1v0',
    displayUi: 'none',
    legacyIds: [legacyBoardId],
    mcu: 'ESP32-S3-WROOM-1U N16R8',
    flashBytes: 16 * 1024 * 1024,
    psramBytes: 8 * 1024 * 1024,
    fram: { ...framProfile },
    stateMemory: { type: 'fram', ...framProfile, pageSizeBytes: 0, writeCycleTimeoutMs: 0 },
    capabilities: {
      ethernet: true,
      relays: 16,
      inputs: 16,
      i2cBuses: 2,
      sensorPorts: 8,
      analogInputs: 0,
      rs485: true,
      fram: true,
      stateMemory: true,
      eeprom: false,
    },
    driversImplemented: {
      ethernet: true,
      relays: true,
      inputs: true,
      leds: true,
      sensorPorts: true,
      rs485: true,
      fram: true,
      stateMemory: true,
      eeprom: false,
    },
  },
  eepromBoardProfile,
  kinconyBoardProfile,
  kinconyB16BoardProfile,
  waveshareLcd4BoardProfile,
];
/**
 * @brief Create one isolated simulated PLC and its HTTP server.
 * @note Interactive mode only adds desktop controls; all network and GPIO actions remain virtual.
 */
function createMock({
  interactive = false,
  profiles = defaultProfiles,
  boardId = canonicalBoardId,
  fixedBoardId,
  statePath,
  deviceId,
  mac = 'AA:BB:CC:11:22:33',
  managementToken,
  managementCurrent,
  initialBackup,
  initialFirmware,
  onReboot,
  onFactoryReset,
  sessionNow = Date.now,
  waterUptimeMs,
  exchangeRs485Coil,
}: SimulatorOptions = {}) {
  const registry = JSON.parse(JSON.stringify(profiles));
  const fixedBoard = normalizeBoardId(fixedBoardId, registry);
  if (fixedBoardId && !fixedBoard) throw new Error('Unknown fixed board profile');
  const account = verifier('admin', '');
  const identity = deviceId || (interactive ? 'fcplcn-simulator' : 'fcplcn-test');
  let session = '';
  // Only the desktop simulator needs concurrent browser sessions. Keep the ordinary
  // fixture's deterministic session unchanged; production auth remains C++-owned.
  const simulatorSessions = new Map();
  const sessionLifetimeMs = 8 * 60 * 60 * 1000;
  const requestToken = (request: import('node:http').IncomingMessage) =>
    String(request.headers.cookie || '')
      .split(';')
      .map((cookie) => cookie.trim())
      .find((cookie) => cookie.startsWith('session='))
      ?.slice('session='.length) || '';
  /** @brief Discard expired browser logins using the simulator's injected clock. */
  function expireSimulatorSessions() {
    const now = sessionNow();
    for (const [token, entry] of simulatorSessions)
      if (now >= entry.expiresAt) simulatorSessions.delete(token);
    return now;
  }
  /** @brief Invalidate every simulator session after a reboot or account reset. */
  function revokeSessions() {
    session = '';
    simulatorSessions.clear();
  }
  /** @brief Issue an independent session for the newly authenticated browser. */
  function createSimulatorSession(previous: string) {
    const now = expireSimulatorSessions();
    // A browser re-login rotates its own token, leaving other browsers signed in.
    simulatorSessions.delete(previous);
    if (simulatorSessions.size >= 4) {
      const oldest = [...simulatorSessions].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
      simulatorSessions.delete(oldest[0]);
    }
    const token = crypto.randomBytes(32).toString('hex');
    simulatorSessions.set(token, { expiresAt: now + sessionLifetimeMs, lastUsed: now });
    return token;
  }
  /** @brief Check the request against the current simulator session table. */
  function simulatorAuthenticated(token: string) {
    const now = expireSimulatorSessions();
    const entry = simulatorSessions.get(token);
    if (!entry) return false;
    entry.lastUsed = now;
    return true;
  }
  let rebootCount = 0;
  let rebootRequests = 0;
  let configRequests = 0;
  let rebootTimer: NodeJS.Timeout | undefined;
  let lastConfigPatch: SimRecord | undefined;
  let lastConfigResponse: SimRecord | undefined;
  let timeRequests = 0;
  let backupRequests = 0;
  let restoreRequests = 0;
  let restorePending = false;
  let factoryResetPending = false;
  let bootTime = Date.now();
  let bootId = crypto.randomBytes(8).toString('hex');
  let clockOffset = 0;
  let clockSource = 'ntp';
  // An injected register value must remain identical across separate status and UI polls.
  let chipTemperatureOverride: number | null | undefined;
  const readChipTemperature = () =>
    chipTemperatureOverride !== undefined
      ? chipTemperatureOverride
      : interactive
        ? Number((43.5 + Math.sin((Date.now() - bootTime) / 45000) * 1.2).toFixed(1))
        : 43.5;
  const firmware = createFirmwareMock({
    product: product.name,
    version: interactive ? '0.1.0-base-sim' : '0.1.0-base',
    initial: initialFirmware,
  });
  const faults = {
    sta: '',
    ethernet: '',
    linux: '',
    registry: '',
    config: '',
    reboot: '',
    restore: '',
  };
  const passwords: Record<string, string> = { 'wifi.ap': '', 'wifi.sta': '', linux: '' };
  const config: SimRecord = {
    revision: 1,
    device: { name: 'FCPLCn' },
    hardware: { boardId: fixedBoard || normalizeBoardId(boardId, registry) || boardId },
    wifi: {
      enabled: true,
      ap: {
        enabled: true,
        ssid: 'FCPLCn-A1B2C3',
        passwordSet: false,
        channel: 1,
        ip: '192.168.4.1',
        netmask: '255.255.255.0',
      },
      sta: { enabled: false, ssid: '', passwordSet: false },
    },
    ethernet: {
      enabled: true,
      dhcp: true,
      ip: '192.168.1.50',
      netmask: '255.255.255.0',
      gateway: '192.168.1.1',
      dns: '192.168.1.1',
    },
    linux: { host: '', port: 1883, username: '', passwordSet: false },
    time: { timezone: 'UTC-7', ntpEnabled: true, ntpServer: 'pool.ntp.org' },
    display: {},
    user: { username: account.username },
  };
  const defaultConfig = structuredClone(config);
  let activeBoardId = config.hardware.boardId;

  /** @brief Apply the submitted fields to the simulated configuration without discarding omitted values. */
  function merge(target: SimRecord, patch: SimRecord, secrets: SimRecord, prefix = '') {
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'baseRevision' && !prefix) continue;
      if (key === 'password' && Object.hasOwn(secrets, prefix) && typeof value === 'string') {
        target.passwordSet = value.length > 0;
        secrets[prefix] = value;
        continue;
      }
      if (
        !Object.hasOwn(target, key) ||
        key === 'passwordSet' ||
        typeof value !== typeof target[key] ||
        value === null ||
        Array.isArray(value)
      ) {
        throw Object.assign(new Error('Неизвестное поле или неверный тип настройки'), {
          status: 400,
        });
      }
      if (typeof value === 'object')
        merge(target[key], value, secrets, prefix ? `${prefix}.${key}` : key);
      else target[key] = value;
    }
  }

  const localOffsetMinutes = () => fixedUtcOffsetMinutes(config.time.timezone);
  /** @brief Format the simulated clock using the selected PLC time zone. */
  function localTime(unixTime: number) {
    const minutes = localOffsetMinutes() || 0;
    return (
      new Date(unixTime * 1000 + minutes * 60000).toISOString().slice(0, 19).replace('T', ' ') +
      (minutes ? ` UTC${minutes >= 0 ? '+' : '-'}${Math.abs(minutes) / 60}` : ' UTC')
    );
  }

  const unixTime = () => (interactive ? Math.floor((Date.now() + clockOffset) / 1000) : 1794480000);
  const activeProfile = () => registry.find((item: SimRecord) => item.boardId === activeBoardId);
  const hardware = createHardwareMock({
    interactive,
    unixTime,
    localTime,
    profile: activeProfile,
  });
  const controllers = createControllersMock({
    deviceId: identity,
    hardware,
    statePath,
    irrigationClock: () => (unixTime() + localOffsetMinutes() * 60) * 1000,
    boardId: activeBoardId,
    profile: activeProfile,
    hasRs485: () => activeProfile()?.driversImplemented?.rs485 === true,
    uptimeMs: () => Math.max(0, Date.now() - bootTime),
    waterUptimeMs,
    readChipTemperature,
    exchangeRs485Coil,
    normalizeId: (id: string) => normalizeBoardId(id, registry),
  });
  const { sockets, lights, meteo, thermostats, security } = controllers.modules;
  const rs485Diagnostics = createRs485DiagnosticsMock(controllers, () =>
    Math.max(0, Date.now() - bootTime),
  );
  const cardStartup = new Map();
  let startupGeneration = 0;
  let nvsStartup: SimRecord | undefined;
  let bootSource = 'nvs';
  let runningSource = 'nvs';
  let saveTarget = 'auto';

  /** @brief Report the boot source independently of the current save destination. */
  function configStorage() {
    const sdAvailable = hardware.snapshot().sdCard?.state === 'mounted';
    const effectiveTarget = saveTarget === 'auto' ? (sdAvailable ? 'sd' : 'nvs') : saveTarget;
    const { stateFileError } = controllers;
    return {
      target: saveTarget,
      effectiveTarget,
      source: bootSource,
      sdAvailable,
      ...(stateFileError && { stateFileError }),
    };
  }

  /** @brief Check explicit card saves before modifying any running configuration. */
  function configStorageError() {
    const { effectiveTarget, sdAvailable } = configStorage();
    return effectiveTarget === 'sd' && !sdAvailable ? 'Карта microSD недоступна.' : '';
  }

  /** @brief Prepare the configuration fields included in a portable backup. */
  function portableConfig(source: SimRecord, secrets: SimRecord) {
    const settings = structuredClone(source);
    delete settings.revision;
    delete settings.user;
    for (const [target, key] of [
      [settings.wifi.ap, 'wifi.ap'],
      [settings.wifi.sta, 'wifi.sta'],
      [settings.linux, 'linux'],
    ]) {
      delete target.passwordSet;
      target.password = secrets[key] ?? '';
    }
    return settings;
  }

  /** @brief Export saved settings and secrets; UI drafts never enter this document. */
  function backupDocument() {
    const settings = portableConfig(config, passwords);
    const savedControllers = controllers.exportSettings();
    const version = backupVersion(savedControllers);
    const thermostats = savedControllers.thermostats;
    if (version === 24)
      thermostats.items = thermostats.items.map((row: SimRecord) => ({
        ...row,
        ...thermostatDurations(row),
      }));
    return {
      format: 'fcplcn-config',
      version,
      product: product.name,
      boardId: config.hardware.boardId,
      sourceDeviceId: identity,
      config: settings,
      user: { ...account },
      controllers: savedControllers,
    };
  }

  /** @brief Save an independent startup snapshot on the chosen virtual storage medium. */
  function saveStartup(target = configStorage().effectiveTarget) {
    const document = backupDocument();
    const revisions = { config: config.revision, ...controllers.configurationRevisions() };
    const localState = controllers.bindStartup();
    const generation = String(++startupGeneration);
    if (target === 'sd') {
      // The hardware profile and web account belong to internal storage.
      const settings = document.config;
      const activeDisplay = settings.display?.[activeBoardId];
      delete settings.hardware;
      delete settings.display;
      if (activeDisplay) settings.display = activeDisplay;
      cardStartup.set(activeBoardId, {
        localState,
        portableVersion: document.version,
        file: {
          format: 'fcplcn-startup',
          version: 2,
          generation,
          revisions,
          config: settings,
          controllers: document.controllers,
        },
      });
    } else {
      nvsStartup = { document, revisions, localState };
    }
    runningSource = target;
  }

  /** @brief Read the card file using the hardware profile already selected for this boot. */
  function loadCardStartup() {
    const stored = cardStartup.get(activeBoardId);
    if (!configStorage().sdAvailable || !stored) return null;
    const { config: settings, controllers: modules, revisions } = structuredClone(stored.file);
    const { display, ...config } = settings;
    const displays = { ...nvsStartup?.document.config.display };
    delete displays[activeBoardId];
    if (display) displays[activeBoardId] = display;
    const document = {
      format: 'fcplcn-config',
      version: stored.portableVersion,
      product: product.name,
      boardId: activeBoardId,
      config: { ...config, display: displays, hardware: { boardId: activeBoardId } },
      user: { ...account },
      controllers: modules,
    };
    return validateBackup(document, activeBoardId, controllers, registry)
      ? null
      : { document, revisions, localState: stored.localState };
  }

  /** @brief Replace settings once a portable configuration has been validated and staged. */
  function applySettingsDocument(document: SimRecord, revision = config.revision + 1) {
    const restored = structuredClone(document.config);
    for (const [target, key] of [
      [restored.wifi.ap, 'wifi.ap'],
      [restored.wifi.sta, 'wifi.sta'],
      [restored.linux, 'linux'],
    ]) {
      passwords[key] = target.password;
      target.passwordSet = Boolean(target.password);
      delete target.password;
    }
    restored.revision = revision;
    restored.user = { username: document.user.username };
    restored.display = mergeDisplaySettings({}, restored.display ?? {}, registry, true);
    for (const key of Object.keys(config)) delete config[key];
    Object.assign(config, restored);
    Object.assign(account, document.user);
    controllers.applyRestore();
  }

  /** @brief Finish an already-staged restore and invalidate the simulated session on reboot. */
  function applyBackup(document: SimRecord) {
    applySettingsDocument(document);
    activeBoardId = config.hardware.boardId;
    bootTime = Date.now();
    bootId = crypto.randomBytes(8).toString('hex');
    hardware.reboot();
    controllers.reboot();
    revokeSessions();
    restorePending = false;
    rebootTimer = undefined;
  }

  /** @brief Select the profile and then load the boot snapshot, preferring a mounted card. */
  async function restartFromStartup(resetSessions = interactive) {
    const previousBoard = activeBoardId;
    // Drop old requests before a change of medium can wait on their mutation queue.
    controllers.cancelCommands();
    bootTime = Date.now();
    bootId = crypto.randomBytes(8).toString('hex');
    activeBoardId = config.hardware.boardId;
    firmware.reboot();
    hardware.reboot();
    // On a media change, never drive the previous source's outputs during boot.
    if (previousBoard !== activeBoardId) {
      controllers.selectBoard(activeBoardId);
      // The hardware selection was written while the old profile was still running.
      // Pair the new profile with its own local controller settings before loading SD.
      saveStartup('nvs');
    }
    if (resetSessions) revokeSessions();
    saveTarget = 'auto';
    try {
      const card = loadCardStartup();
      bootSource = runningSource;
      for (const [source, snapshot] of [
        ['sd', card],
        ['nvs', nvsStartup],
      ] as const) {
        if (!snapshot || snapshot.document.config.hardware.boardId !== activeBoardId) continue;
        const { document, revisions } = snapshot;
        if (source !== runningSource) {
          try {
            await controllers.stageStartup(snapshot.localState);
          } catch {
            continue;
          }
          applySettingsDocument({ ...document, user: { ...account } }, revisions.config);
        }
        bootSource = source;
        break;
      }
      // The selected virtual medium is authoritative. A failed disk copy must
      // never select another set of outputs. Retry even on a same-medium reboot.
      if (bootSource !== runningSource || controllers.stateFileError) controllers.syncStateFile();
      runningSource = bootSource;
      controllers.reboot(activeBoardId);
      onReboot?.();
    } finally {
      rebootTimer = undefined;
    }
  }

  /** @brief Reboot with the factory settings while keeping the active hardware model. */
  async function finishFactoryReset(document: SimRecord) {
    try {
      applySettingsDocument(document);
      cardStartup.clear();
      clockOffset = 0;
      clockSource = 'ntp';
      saveStartup('nvs');
      if (configStorage().sdAvailable) saveStartup('sd');
      await restartFromStartup(true);
      await onFactoryReset?.();
    } finally {
      factoryResetPending = false;
    }
  }

  // The LAN hub demo reuses this model with a private loopback transport. Ordinary browser
  // fixtures retain their normal login behavior and never enable this transport implicitly.
  if (initialBackup) {
    const issue = validateBackup(initialBackup, activeBoardId, controllers, registry);
    if (issue) {
      controllers.close();
      throw new Error(issue.error);
    }
    applyBackup(JSON.parse(JSON.stringify(initialBackup)));
  }
  saveStartup('nvs');

  const staticAssets = createStaticAssets({
    directory: assets,
    productPath: path.join(repository, 'config/product.json'),
    extras: interactive
      ? {
          'simulator-inputs.js': readAsset(__dirname, 'simulator-inputs.js').toString('utf8'),
        }
      : {},
    /** @brief Adapt a packaged web asset for the interactive simulator. */
    transform(file: string, source: string) {
      let data = source;
      if (interactive && file === 'index.html') {
        data = data
          .toString()
          .replace(
            '<div class="shell">',
            `<div class="shell"><aside class="notice warning simulator-banner" role="note"><strong>Симулятор FCPLCn на компьютере.</strong> GPIO, реле, входы, I²C, RTC, сети, MQTT и перезапуск имитируются. Найденные I²C-адреса — демонстрационные. ${statePath ? 'Настройки и состояния контроллеров сохраняются между запусками; остальные настройки — до остановки симулятора.' : 'Настройки сохраняются до остановки симулятора.'} Оборудование и настройки Mac не изменяются.</aside>`,
          );
        data = data.replace(
          '</body>',
          '<section class="shell notice" aria-label="Охрана симулятора"><strong>Охрана — только демонстрация</strong><p id="simulator-security-status">После входа здесь доступны контакты iButton и датчики.</p><div id="simulator-security-keys" class="button-row"></div><div id="simulator-security-zones" class="button-row"></div></section><section id="simulator-input-tools" class="shell notice simulator-buttons" aria-label="Кнопки симулятора"><strong>Кнопки симулятора — только демонстрация</strong><p id="simulator-input-status">После входа здесь появятся виртуальные кнопки для назначенных цифровых входов.</p><div id="simulator-input-buttons" class="button-row"></div></section><section class="shell notice" aria-label="Температуры симулятора"><strong>Температура — только демонстрация</strong><p id="simulator-temperature-status">Сохраните метеоточку, чтобы менять виртуальную температуру и наблюдать автономную работу термостата.</p><div id="simulator-temperatures"></div></section><section class="shell notice" aria-label="Вода в баках симулятора"><strong>Баки — только демонстрация</strong><p id="simulator-tanks-status">Сохраните бак и назначьте входы, чтобы менять виртуальные уровни воды.</p><div id="simulator-tanks"></div></section><section class="shell notice" aria-label="Протечки симулятора"><strong>Протечки · симулятор</strong><p id="simulator-leaks-status">После входа здесь доступны виртуальные датчики протечки.</p><div id="simulator-leaks"></div></section><script src="/simulator-inputs.js" defer></script></body>',
        );
      }
      if (interactive && file === 'style.css')
        data = data.toString() + '\n.simulator-banner { margin-top: 20px; }\n';
      return data;
    },
  });

  const server = http.createServer(
    async (
      request: import('node:http').IncomingMessage,
      response: import('node:http').ServerResponse,
    ) => {
      const json = (data: SimRecord, status = 200) => {
        response.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(JSON.stringify(data));
      };
      try {
        if (!request.url) return json({ error: 'Missing request URL' }, 400);
        const simulatorRequest = interactive && request.url.startsWith('/__simulator/');
        if (!request.url.startsWith('/api/v1/') && !simulatorRequest) {
          if (request.url === '/favicon.ico') {
            response.writeHead(204);
            response.end();
            return;
          }
          staticAssets.serve(request, response);
          return;
        }
        const chunks = [];
        let bodyBytes = 0;
        for await (const chunk of request) {
          bodyBytes += chunk.length;
          if (
            bodyBytes >
            (request.url === '/api/v1/config/restore'
              ? 32768
              : request.url === '/api/v1/firmware/chunk'
                ? 24 * 1024
                : request.url === '/api/v1/controllers/meteo'
                  ? 12 * 1024
                  : 8192)
          )
            return json({ error: 'Слишком большой запрос' }, 413);
          chunks.push(chunk);
        }
        let data;
        try {
          const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
          data = body ? JSON.parse(body) : {};
        } catch (_) {
          return json({ error: 'Некорректный JSON' }, 400);
        }
        if (request.url === '/api/v1/discovery' && request.method === 'GET') {
          const profile = registry.find(({ boardId }: SimRecord) => boardId === activeBoardId);
          return json({
            protocol: 1,
            product: product.name,
            deviceId: identity,
            name: config.device.name,
            boardId: activeBoardId,
            boardName: profile?.boardName,
            configured: Boolean(config.linux.host),
          });
        }
        if (request.url === '/api/v1/login' && request.method === 'POST') {
          if (data.username !== account.username || !verifyPassword(account, data.password)) {
            return json({ error: 'Неверный логин или пароль' }, 401);
          }
          const token = interactive
            ? createSimulatorSession(requestToken(request))
            : (session = 'fcplcn-ui-test-session');
          response.setHeader('Set-Cookie', `session=${token}; HttpOnly; SameSite=Strict; Path=/`);
          return json({ ok: true, username: account.username });
        }
        const trustedManagement =
          typeof managementToken === 'string' &&
          managementToken.length >= 32 &&
          request.headers['x-fcplcn-management-token'] === managementToken;
        if (
          !trustedManagement &&
          !(interactive
            ? simulatorAuthenticated(requestToken(request))
            : session &&
              String(request.headers.cookie || '')
                .split(';')
                .some((cookie) => cookie.trim() === `session=${session}`))
        ) {
          return json({ error: 'Требуется вход' }, 401);
        }
        // The loopback client may have timed out while this request waits behind
        // another mutation. Use the same PLC clock as its original envelope.
        const targetBoot = String(request.headers['x-fcplcn-demo-boot'] ?? '');
        const deadline = Number(request.headers['x-fcplcn-demo-deadline']);
        const check = () =>
          trustedManagement &&
          managementCurrent &&
          request.method === 'POST' &&
          !managementCurrent(targetBoot, deadline)
            ? 'Сервисная команда устарела'
            : '';
        const run = (dispatch: () => Promise<SimRecord>) =>
          controllers.withCommandGuard(check, dispatch);
        const stale = check();
        if (stale) return json({ error: stale }, 409);
        const observedBoot = request.headers['x-fcplcn-boot'];
        if (observedBoot !== undefined && observedBoot !== bootId)
          return json({ error: 'ПЛК перезапущен. Обновите страницу и проверьте настройки.' }, 409);
        if (restorePending && request.method === 'POST')
          return json({ error: 'Восстановление принято, ожидается перезагрузка' }, 503);
        if (factoryResetPending && request.method === 'POST')
          return json({ error: 'Заводской сброс принят, ожидается перезагрузка' }, 503);
        if (request.url === '/api/v1/firmware' || request.url.startsWith('/api/v1/firmware/')) {
          if (request.method === 'POST' && rebootTimer)
            return json({ error: 'Перезагрузка уже запланирована' }, 409);
          const result = firmware.route(request.method, request.url.slice('/api/v1'.length), data);
          if (result.status === 200 && request.url === '/api/v1/firmware/finish') {
            rebootCount++;
            rebootTimer = setTimeout(() => restartFromStartup(true), 1000).unref();
          }
          return json(result.data, result.status);
        }
        if (
          request.method === 'POST' &&
          ['receiving', 'ready'].includes(firmware.snapshot().state) &&
          request.url !== '/api/v1/logout'
        )
          return json({ error: 'Дождитесь завершения обновления прошивки' }, 409);
        if (simulatorRequest && request.url === '/__simulator/security' && request.method === 'GET')
          return json(controllers.securityDemo());
        if (
          simulatorRequest &&
          request.url === '/__simulator/ibutton' &&
          request.method === 'POST'
        ) {
          const result = await controllers.simulateIbutton(data);
          return json(result.data, result.status);
        }
        if (
          simulatorRequest &&
          request.url === '/__simulator/security-zone' &&
          request.method === 'POST'
        ) {
          const result = await controllers.simulateSecurityZone(data);
          return json(result.data, result.status);
        }
        if (simulatorRequest && request.url === '/__simulator/tanks' && request.method === 'GET')
          return json({ tanks: controllers.simulatedTanks() });
        if (simulatorRequest && request.url === '/__simulator/tank' && request.method === 'POST') {
          const result = controllers.simulateTankLevel(data);
          return json(result.data, result.status);
        }
        if (simulatorRequest && request.url === '/__simulator/leaks' && request.method === 'GET')
          return json({ leaks: controllers.simulatedLeaks() });
        if (simulatorRequest && request.url === '/__simulator/leak' && request.method === 'POST') {
          const result = controllers.simulateLeak(data);
          return json(result.data, result.status);
        }
        if (simulatorRequest && request.url === '/__simulator/inputs' && request.method === 'GET')
          return json({ inputs: controllers.simulatedInputs() });
        if (simulatorRequest && request.url === '/__simulator/input' && request.method === 'POST') {
          const result = controllers.simulateInput(data);
          return json(result.data, result.status);
        }
        if (
          simulatorRequest &&
          request.url === '/__simulator/temperatures' &&
          request.method === 'GET'
        )
          return json({ temperatures: controllers.simulatedTemperatures() });
        if (
          simulatorRequest &&
          request.url === '/__simulator/temperature' &&
          request.method === 'POST'
        ) {
          const result = controllers.simulateTemperature(data);
          return json(result.data, result.status);
        }
        if (request.url === '/api/v1/config' && request.method === 'GET') {
          response.setHeader('X-FCPLCn-Boot', bootId);
          return json(config);
        }
        if (request.url === '/api/v1/config-storage') {
          if (request.method === 'GET') return json(configStorage());
          if (request.method === 'POST') {
            if (
              !['auto', 'sd', 'nvs'].includes(data?.target) ||
              Object.keys(data).length !== (data.saveCurrent === true ? 2 : 1)
            )
              return json({ error: 'Укажите способ сохранения конфигурации.' }, 400);
            const { sdAvailable } = configStorage();
            if (data.target === 'sd' && !sdAvailable)
              return json({ error: 'Карта microSD недоступна.' }, 409);
            if (data.saveCurrent) {
              if (faults.config) return json({ error: faults.config }, 503);
              if (controllers.stateFileError && controllers.syncStateFile())
                return json({ error: controllers.stateFileError }, 503);
              saveStartup(data.target === 'auto' ? (sdAvailable ? 'sd' : 'nvs') : data.target);
            }
            saveTarget = data.target;
            return json(configStorage());
          }
        }
        if (request.url === '/api/v1/config/backup' && request.method === 'GET') {
          backupRequests++;
          return json(backupDocument());
        }
        if (request.url === '/api/v1/config/factory-reset' && request.method === 'POST') {
          if (!data || data.confirm !== true || Object.keys(data).length !== 1)
            return json({ error: 'Подтвердите сброс конфигурации' }, 400);
          if (rebootTimer) return json({ error: 'Перезагрузка уже запланирована' }, 409);
          if (config.hardware.boardId !== activeBoardId)
            return json(
              { error: 'Сначала перезагрузите PLC, чтобы применить выбранную модель платы' },
              409,
            );
          if (faults.config || faults.restore)
            return json({ error: faults.config || faults.restore }, 503);
          const settings = portableConfig(defaultConfig, {});
          settings.hardware.boardId = activeBoardId;
          const document = { config: settings, user: verifier('admin', '') };
          factoryResetPending = true;
          try {
            await run(() => controllers.stageFactoryReset());
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            factoryResetPending = false;
            return json({ error: error.message }, 503);
          }
          rebootCount++;
          rebootTimer = setTimeout(() => {
            void finishFactoryReset(document).catch(() => {
              console.error('Симулятор: завершение заводского сброса не подтверждено');
            });
          }, 1000).unref();
          return json({ ok: true, rebootRequired: true });
        }
        if (request.url === '/api/v1/config/restore' && request.method === 'POST') {
          restoreRequests++;
          if (data.baseRevision !== config.revision)
            return json({ error: 'Конфигурация изменена. Обновите настройки.' }, 409);
          const error = validateBackup(data.document, activeBoardId, controllers, registry);
          if (error) return json({ error: error.error }, error.status);
          if (faults.restore || rebootTimer)
            return json({ error: faults.restore || 'Перезагрузка уже запланирована' }, 503);
          const storageError = configStorageError();
          if (storageError) return json({ error: storageError }, 503);
          const destination = configStorage().effectiveTarget;
          const document = JSON.parse(JSON.stringify(data.document));
          const accountFromFile = destination === 'nvs';
          if (!accountFromFile) document.user = { ...account };
          document.boardId = activeBoardId;
          document.config.hardware.boardId = activeBoardId;
          restorePending = true;
          try {
            await run(() => controllers.stageRestore(backupControllers(document)));
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            restorePending = false;
            return json({ error: error.message }, 503);
          }
          rebootCount++;
          rebootTimer = setTimeout(() => {
            applySettingsDocument(document);
            restorePending = false;
            saveStartup(destination);
            void restartFromStartup(true);
          }, 1000).unref();
          return json({ ok: true, rebootRequired: true, accountFromFile });
        }
        if (request.url === '/api/v1/controllers' && request.method === 'GET') {
          const result = controllers.get();
          return json(result.data, result.status);
        }
        if (
          request.url === '/api/v1/network/rs485/diagnostics' ||
          request.url === '/api/v1/network/rs485/probe'
        ) {
          const result = rs485Diagnostics.route(
            request.method,
            request.url.slice('/api/v1/network/rs485'.length),
            data,
          );
          return json(result.data, result.status);
        }
        const controllerRoute =
          /^\/api\/v1\/controllers\/(sockets|lights|meteo|thermostats|security|tanks|irrigation|buttons|leaks|heating|power)(\/(?:state|scan|enabled|armed|valve))?$/.exec(
            request.url,
          );
        if (controllerRoute) {
          if (controllerRoute[2] === '/armed') {
            if (controllerRoute[1] !== 'security' || request.method !== 'POST')
              return json({ error: 'Not found' }, 404);
            const result = await run(() => security.armed(data));
            return json(result.data, result.status);
          }
          const module = controllers.modules[controllerRoute[1]];
          if (controllerRoute[2] === '/valve') {
            if (controllerRoute[1] !== 'leaks' || request.method !== 'POST')
              return json({ error: 'Not found' }, 404);
            const result = await run(() => module.valve(data, trustedManagement));
            return json(result.data, result.status);
          }
          if (controllerRoute[2] === '/enabled') {
            if (
              ![
                'thermostats',
                'tanks',
                'irrigation',
                ...(trustedManagement ? ['heating'] : []),
              ].includes(controllerRoute[1]) ||
              request.method !== 'POST'
            )
              return json({ error: 'Not found' }, 404);
            if (controllerRoute[1] !== 'heating' && data && Object.hasOwn(data, 'baseRevision')) {
              const { baseRevision, ...command } = data;
              if (!Number.isInteger(baseRevision) || baseRevision < 1 || baseRevision > 0xffffffff)
                return json({ error: 'Проверьте ревизию канала' }, 400);
              const result = await run(() => module.enabled(command, baseRevision));
              return json(result.data, result.status);
            }
            const result = await run(() => module.enabled(data));
            return json(result.data, result.status);
          }
          if (controllerRoute[2] === '/scan') {
            if (!['meteo', 'security'].includes(controllerRoute[1]) || request.method !== 'POST')
              return json({ error: 'Not found' }, 404);
            const result = await run(() => module.scan(data));
            return json(result.data, result.status);
          }
          if (
            [
              'meteo',
              'thermostats',
              'tanks',
              'irrigation',
              'buttons',
              'leaks',
              'heating',
              'power',
            ].includes(controllerRoute[1]) &&
            controllerRoute[2]
          )
            return json({ error: 'Not found' }, 404);
          const saving = !controllerRoute[2] && request.method === 'POST';
          const storageError = saving && configStorageError();
          if (storageError) return json({ error: storageError }, 503);
          const result =
            controllerRoute[2] && request.method === 'POST'
              ? await run(() => module.state(data))
              : request.method === 'POST'
                ? await run(() => module.save(data))
                : module.get();
          if (saving && result.status === 200) saveStartup();
          return json(result.data, result.status);
        }
        if (request.url === '/api/v1/hardware' && request.method === 'GET') {
          const result = await hardware.get();
          return json(result.data, result.status);
        }
        if (request.url === '/api/v1/hardware/relay' && request.method === 'POST') {
          const result = await run(() => controllers.relay(data));
          return json(result.data, result.status);
        }
        if (request.url === '/api/v1/hardware/scan' && request.method === 'POST')
          return json(hardware.scan());
        if (request.url === '/api/v1/board-profiles' && request.method === 'GET') {
          return faults.registry ? json({ error: faults.registry }, 503) : json(registry);
        }
        if (request.url === '/api/v1/status' && request.method === 'GET') {
          const unixTime = interactive ? Math.floor((Date.now() + clockOffset) / 1000) : 1794480000;
          const staConnected =
            interactive &&
            config.wifi.enabled &&
            config.wifi.sta.enabled &&
            Boolean(config.wifi.sta.ssid) &&
            !faults.sta;
          const profile = activeProfile();
          const ethernetAvailable = profile.capabilities.ethernet;
          const ethernetUp = ethernetAvailable && config.ethernet.enabled && !faults.ethernet;
          const rtc = hardware.snapshot().rtc;
          return json({
            product,
            firmwareVersion: firmware.snapshot().version,
            uptimeSec: interactive ? Math.floor((Date.now() - bootTime) / 1000) : 150,
            device: { name: config.device.name, id: identity, mac },
            hardware: {
              ...profile,
              boardId: activeBoardId,
              configuredBoardId: config.hardware.boardId,
              profileLocked: Boolean(fixedBoard),
              rebootRequired: config.hardware.boardId !== activeBoardId,
            },
            system: {
              chipTemperatureC: readChipTemperature(),
              memory: {
                internal: {
                  freeBytes: 120 * 1024,
                  minimumFreeBytes: 104 * 1024,
                  largestFreeBlockBytes: 64 * 1024,
                },
                psram: {
                  freeBytes: 6.5 * 1024 * 1024,
                  minimumFreeBytes: 6.25 * 1024 * 1024,
                  largestFreeBlockBytes: 6 * 1024 * 1024,
                },
              },
            },
            stateStorage: hardware.stateStorageSnapshot(),
            wifi: {
              enabled: config.wifi.enabled,
              ap: {
                enabled: config.wifi.enabled && config.wifi.ap.enabled,
                ssid: config.wifi.ap.ssid,
                ip: config.wifi.ap.ip,
                clients: 1,
              },
              sta: {
                enabled: config.wifi.enabled && config.wifi.sta.enabled,
                connected: staConnected,
                ssid: config.wifi.sta.ssid,
                ip: staConnected ? '192.168.1.51' : '',
                rssi: staConnected ? -48 : null,
                error: faults.sta,
              },
            },
            ethernet: {
              ...config.ethernet,
              enabled: ethernetAvailable && config.ethernet.enabled,
              linkUp: ethernetUp,
              mac: ethernetAvailable ? 'AA:BB:CC:11:22:34' : '',
              error: faults.ethernet,
            },
            time: {
              unixTime,
              localTime: interactive ? localTime(unixTime) : '12.11.2026 12:00:00',
              valid: true,
              source: interactive ? clockSource : 'manual',
              externalRtcPresent: rtc.present,
              externalRtcValid: rtc.valid,
              externalRtcModel: rtc.model,
            },
            linux: {
              ...config.linux,
              connected:
                interactive &&
                Boolean(config.linux.host) &&
                (ethernetUp || staConnected) &&
                !faults.linux,
              error: faults.linux,
            },
          });
        }
        if (request.url === '/api/v1/config' && request.method === 'POST') {
          configRequests++;
          if (
            !data ||
            typeof data !== 'object' ||
            Array.isArray(data) ||
            Object.keys(data).some(
              (key) =>
                ![
                  'baseRevision',
                  'device',
                  'hardware',
                  'wifi',
                  'ethernet',
                  'linux',
                  'time',
                  'display',
                ].includes(key),
            )
          ) {
            return json({ error: 'Неизвестное поле настройки' }, 400);
          }
          if (data.baseRevision !== config.revision)
            return json({ error: 'Конфигурация изменена. Обновите настройки.' }, 409);
          if (
            'hardware' in data &&
            (!data.hardware ||
              typeof data.hardware !== 'object' ||
              Array.isArray(data.hardware) ||
              ('boardId' in data.hardware && typeof data.hardware.boardId !== 'string'))
          ) {
            return json({ error: 'Некорректный аппаратный профиль.' }, 400);
          }
          if (
            'device' in data &&
            (!data.device ||
              Object.keys(data.device).some((key) => key !== 'name') ||
              !validText(data.device.name, 64, true))
          ) {
            return json({ error: 'Некорректное имя устройства' }, 400);
          }
          const proposed = JSON.parse(JSON.stringify(config));
          const nextPasswords = { ...passwords };
          const patch = JSON.parse(JSON.stringify(data));
          if (patch.hardware?.boardId)
            patch.hardware.boardId =
              normalizeBoardId(patch.hardware.boardId, registry) || patch.hardware.boardId;
          if (Object.hasOwn(patch, 'display')) {
            proposed.display = mergeDisplaySettings(config.display, patch.display, registry);
            if (!proposed.display)
              return json({ error: 'Некорректное назначение датчиков экрана.' }, 400);
            delete patch.display;
          }
          merge(proposed, patch, nextPasswords);
          const profile = registry.find(
            ({ boardId }: SimRecord) => boardId === proposed.hardware.boardId,
          );
          if (!profile) return json({ error: 'Неизвестный аппаратный профиль.' }, 400);
          if (fixedBoard && proposed.hardware.boardId !== fixedBoard)
            return json({ error: 'Модель платы задана при сборке прошивки.' }, 409);
          if (
            profile.capabilities.ethernet &&
            !proposed.ethernet.enabled &&
            !(proposed.wifi.enabled && (proposed.wifi.ap.enabled || proposed.wifi.sta.enabled))
          ) {
            return json({ error: 'Оставьте включённым хотя бы один сетевой интерфейс.' }, 400);
          }
          if (faults.config) return json({ error: faults.config }, 500);
          const changed =
            JSON.stringify(proposed) !== JSON.stringify(config) ||
            JSON.stringify(nextPasswords) !== JSON.stringify(passwords);
          const hardwareChanged = proposed.hardware.boardId !== config.hardware.boardId;
          const forceNvs = hardwareChanged || proposed.hardware.boardId !== activeBoardId;
          const storageError = changed && !forceNvs && configStorageError();
          if (storageError) return json({ error: storageError }, 503);
          lastConfigPatch = data;
          if (changed) {
            merge(config, patch, passwords);
            config.display = proposed.display;
            config.revision++;
            saveStartup(forceNvs ? 'nvs' : undefined);
          }
          lastConfigResponse = {
            ok: true,
            revision: config.revision,
            networkRestart:
              changed && !hardwareChanged && Boolean(data.wifi || data.ethernet || data.linux),
            rebootRequired: config.hardware.boardId !== activeBoardId,
          };
          return json(lastConfigResponse);
        }
        if (request.url === '/api/v1/user' && request.method === 'POST') {
          if (!verifyPassword(account, data.currentPassword))
            return json({ error: 'Неверный текущий пароль' }, 403);
          if (
            !validText(data.username, 64, true) ||
            ('newPassword' in data &&
              (typeof data.newPassword !== 'string' ||
                Buffer.byteLength(data.newPassword) > 128 ||
                data.newPassword.includes('\0') ||
                Buffer.from(data.newPassword).toString() !== data.newPassword))
          ) {
            return json({ error: 'Некорректный логин или пароль' }, 400);
          }
          account.username = data.username;
          config.user.username = data.username;
          if ('newPassword' in data)
            Object.assign(account, verifier(data.username, data.newPassword));
          revokeSessions();
          return json({ ok: true, reauthenticate: true });
        }
        if (request.url === '/api/v1/time' && request.method === 'POST') {
          if (interactive) {
            if (
              !Number.isInteger(data.unixTime) ||
              data.unixTime < 1704067200 ||
              data.unixTime > 4102444799
            )
              return json({ error: 'Некорректное время' }, 400);
            if (data.timezone !== config.time.timezone)
              return json({ error: 'Часовой пояс изменился. Обновите настройки.' }, 409);
            clockOffset = data.unixTime * 1000 - Date.now();
            clockSource = 'manual';
          }
          assert.equal(data.timezone, config.time.timezone);
          assert.equal(Number.isInteger(data.unixTime), true);
          timeRequests++;
          return json({ ok: true, revision: config.revision });
        }
        if (request.url === '/api/v1/reboot' && request.method === 'POST') {
          rebootRequests++;
          if (faults.reboot) return json({ error: faults.reboot }, 500);
          rebootCount++;
          if (!interactive) {
            await restartFromStartup();
          } else if (!rebootTimer) {
            rebootTimer = setTimeout(restartFromStartup, 1000).unref();
          }
          return json({ ok: true });
        }
        if (request.url === '/api/v1/logout' && request.method === 'POST') {
          if (interactive) {
            simulatorSessions.delete(requestToken(request));
            response.setHeader(
              'Set-Cookie',
              'session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
            );
          } else session = '';
          return json({ ok: true });
        }
        return json({ error: 'Not found' }, 404);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        json({ error: error.message }, (error as Error & { status?: number }).status || 500);
      }
    },
  );
  server.once('close', () => {
    if (rebootTimer) clearTimeout(rebootTimer);
    controllers.close();
  });
  return {
    server,
    config,
    firmware,
    /** @brief Override only the specified simulated failures, leaving other test conditions intact. */
    setFaults(value: SimRecord) {
      Object.assign(faults, value);
    },
    /** @brief Pin the test value, simulate a missing reading with null or resume normal sampling. */
    setChipTemperature(value?: number | null) {
      chipTemperatureOverride = value;
    },
    hardware,
    controllers,
    sockets,
    lights,
    meteo,
    thermostats,
    security,
    /** @brief Route hardware fault injection to this PLC's isolated virtual peripherals. */
    setHardwareFaults(value: SimRecord) {
      hardware.setFaults(value);
    },
    /** @brief Set the levels visible to this PLC's input drivers. */
    setHardwareInputs(value: boolean[]) {
      hardware.setInputs(value);
    },
    /** @brief Model card presence, capacity and mount state without accessing removable media. */
    setMicroSd(value: SimRecord) {
      hardware.setMicroSd(value);
    },
    /** @brief Inject socket controller failures for error and rollback scenarios. */
    setSocketsFaults(value: SimRecord) {
      sockets.setFaults(value);
    },
    /** @brief Inject light controller failures for error and rollback scenarios. */
    setLightsFaults(value: SimRecord) {
      lights.setFaults(value);
    },
    /** @brief Change the read error exposed for one meteo port. */
    setMeteoFault(portId: string, error: string) {
      controllers.setMeteoFault(portId, error);
    },
    /** @brief Inject a temperature sample with optional age for stale-reading scenarios. */
    setMeteoTemperature(id: string, temperatureC: number, options?: { ageMs?: number }) {
      controllers.setMeteoTemperature(id, temperatureC, options);
    },
    get activeBoardId() {
      return activeBoardId;
    },
    get startupConfig() {
      return structuredClone(cardStartup.get(activeBoardId)?.file);
    },
    get lastConfigPatch() {
      return lastConfigPatch;
    },
    get lastConfigResponse() {
      return lastConfigResponse;
    },
    get configRequests() {
      return configRequests;
    },
    get rebootRequests() {
      return rebootRequests;
    },
    get rebootCount() {
      return rebootCount;
    },
    get timeRequests() {
      return timeRequests;
    },
    get backupRequests() {
      return backupRequests;
    },
    get restoreRequests() {
      return restoreRequests;
    },
    get restorePending() {
      return restorePending;
    },
  };
}

/** Construct an isolated PLC fixture with optional board and transport overrides. */
export type CreateMock = typeof createMock;
module.exports = { createMock, defaultProfiles };
