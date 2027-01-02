/**
 * @file control-routes.ts
 * @brief Shared route adapter for the LAN API and the correlated cloud protocol.
 */
import {
  invalidSystemPeriod,
  isSystemPeriod,
  systemMetricsPath,
} from '../shared/system-metrics.js';
import { cloudPermitted, type CloudMethod } from '../shared/cloud.js';
import { plcDiscoveryRoute } from '../shared/plc-discovery.js';
import { PlcDiscoveryError } from './plc-discovery.js';
import { PlcMqttError } from './plc-mqtt.js';
import { cameraRoute, cameraSecurityRoute, cameraStreamRoute } from '../shared/cameras.js';
import type { SwitchCommandTarget, WritableControllerKind } from '../shared/types.js';
import { isRecord } from '../shared/controller-items.js';
import { isDeviceIllustrationId } from '../shared/device-art.js';
import { HISTORY_PERIOD_ERROR, historyRoute, isHistoryPeriod } from '../shared/history-routes.js';
import { projectPublicScenes } from '../shared/public-snapshot.js';
import { validSceneRunBody } from '../shared/scene-targets.js';
import { type DispatchOptions, type DispatchResult, type HubControl, fail } from './control.js';
import { validLabel } from './storage.js';
import { isUncertainReplacement } from './durable-replace.js';

/** @brief Reject unsupported fields before dispatching a controller operation. */
const only = (body: Record<string, unknown>, keys: string[]) =>
  Object.keys(body).every((key) => keys.includes(key));

/** @brief Resolve a hub API route and invoke the corresponding control service. */
export async function dispatchHubRoute(
  control: HubControl,
  method: CloudMethod,
  path: string,
  body: Record<string, unknown> = {},
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  try {
    return await dispatch(control, method, path, body, options);
  } catch (error) {
    // Both LAN and cloud must distinguish an indeterminate commit from a rejection.
    if (!isUncertainReplacement(error)) throw error;
    return { status: error.statusCode, data: { unknown: true, error: error.message } };
  }
}

/** @brief Check permissions and request freshness before invoking the requested operation. */
async function dispatch(
  control: HubControl,
  method: CloudMethod,
  path: string,
  body: Record<string, unknown>,
  options: DispatchOptions,
): Promise<DispatchResult> {
  if (options.actor && !cloudPermitted(options.actor, method, path, body))
    throw fail('Нет разрешения на эту операцию', 403);
  if (options.signal?.aborted || (options.remainingMs !== undefined && options.remainingMs < 250))
    throw fail('Срок запроса истёк до отправки', 408);
  const discovery = plcDiscoveryRoute(method, path);
  if (discovery) {
    const lan = await control.discovery.network();
    if (discovery === 'network') return { status: 200, data: lan };
    if (!lan.address)
      throw fail('Не удалось определить локальный адрес хаба. Проверьте сеть хаба.');
    if (options.signal?.aborted) throw fail('Срок запроса истёк до отправки', 408);
    try {
      if (discovery === 'scan')
        return { status: 200, data: await control.discovery.scan({}, lan.address) };
      return { status: 202, data: await control.discovery.add(body, lan.address, options.signal) };
    } catch (error) {
      // A rejected PLC login is distinct from losing access to the cloud home.
      if (discovery === 'add' && error instanceof PlcDiscoveryError && error.status === 403)
        throw fail(error.message, 422);
      if (error instanceof PlcDiscoveryError || error instanceof PlcMqttError)
        throw fail(error.message, error.status);
      throw error;
    }
  }
  if (method === 'GET' && path === systemMetricsPath) {
    if (!isRecord(body) || !only(body, ['period']) || !isSystemPeriod(body.period))
      throw fail(invalidSystemPeriod, 400);
    return { status: 200, data: await control.metrics.view(body.period) };
  }
  const camera = cameraRoute(method, path);
  if (camera) return control.cameras.dispatch(camera, body, options);
  const binding = cameraSecurityRoute(method, path);
  if (binding) {
    if (binding.kind === 'update')
      return { status: 200, data: control.cameras.updateSecurityBinding(binding.deviceId, body) };
    if (Object.keys(body).length) throw fail('Запрос камер охраны не принимает параметры', 400);
    if (binding.kind === 'list')
      return { status: 200, data: control.cameras.securityBindingsForDevices() };
    const includeCatalog = !options.actor || options.actor.role === 'owner';
    return {
      status: 200,
      data: control.cameras.securityBindings(binding.deviceId, includeCatalog),
    };
  }
  const stream = cameraStreamRoute(method, path);
  if (stream?.kind === 'status' || stream?.kind === 'stop') {
    if (Object.keys(body).length) throw fail('Запрос видеопотока не принимает параметры', 400);
    if (stream.kind === 'status')
      return { status: 200, data: control.cameras.streams.status(stream.id) };
    await control.cameras.streams.stop(stream.id, options);
    return { status: 200, data: { ok: true } };
  }
  const history = method === 'GET' ? historyRoute(path) : undefined;
  if (history) {
    if (
      !isRecord(body) ||
      Object.keys(body).length !== 1 ||
      !Object.hasOwn(body, 'period') ||
      !isHistoryPeriod(body.period)
    )
      throw fail(HISTORY_PERIOD_ERROR, 400);
    return control.readHistory(history, body.period);
  }
  if (method === 'GET' && path === '/overview')
    return { status: 200, data: control.overview(Boolean(options.actor)) };
  if (method === 'GET' && path === '/pult/settings')
    return { status: 200, data: control.pultSettings() };
  if (method === 'PUT' && path === '/pult/settings')
    return { status: 200, data: control.updatePultSettings(body) };
  if (method === 'GET' && path === '/scenes')
    return { status: 200, data: projectPublicScenes(control.scenes(), Boolean(options.actor)) };
  const key = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/security\/key$/.exec(path);
  if (key && method === 'POST') {
    if (
      !only(body, ['keyId']) ||
      (body.keyId !== undefined &&
        (typeof body.keyId !== 'string' || !/^[a-zA-Z0-9_-]{1,32}$/.test(body.keyId)))
    )
      throw fail('Укажите настроенный ключ iButton', 400);
    return control.touchDemoKey(key[1], body.keyId as string | undefined);
  }
  const installation = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/firmware\/install$/.exec(path);
  const job = /^\/firmware\/jobs\/([a-zA-Z0-9_-]{1,96})$/.exec(path);
  if (method === 'POST' && installation) return control.installFirmware(installation[1], body);
  if (method === 'GET' && job) return control.firmwareStatus(job[1]);
  if (path === '/telegram' || path === '/telegram/test')
    throw fail('Настройки Telegram доступны в разделе дома в облаке FCPLCn', 410);
  const service = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})\/service(\/.*)$/.exec(path);
  if (service && (method === 'GET' || method === 'POST'))
    return control.service(
      service[1],
      method,
      service[2],
      method === 'POST' ? body : undefined,
      options,
    );
  if (method === 'POST' && path === '/scenes') {
    if (
      !only(body, ['name', 'description', 'actions', 'schedule', 'appearance']) ||
      typeof body.name !== 'string' ||
      (body.description !== undefined && typeof body.description !== 'string')
    )
      throw fail('Укажите название, описание и действия сценария', 400);
    return {
      status: 201,
      data: control.createScene(
        body.name,
        (body.description as string) || '',
        body.actions,
        body.schedule,
        body.appearance,
      ),
    };
  }
  const scene = /^\/scenes\/([a-zA-Z0-9_-]{1,64})(\/run|\/schedule)?$/.exec(path);
  if (scene && method === 'PUT' && scene[2] === '/schedule') {
    if (!only(body, ['baseRevision', 'enabled']) || typeof body.enabled !== 'boolean')
      throw fail('Укажите версию сценария и состояние расписания', 400);
    return {
      status: 200,
      data: control.setSceneSchedule(scene[1], body.baseRevision as number, body.enabled),
    };
  }
  if (scene && method === 'POST' && scene[2] === '/run') {
    if (!validSceneRunBody(body)) throw fail('Укажите только корректную версию сценария', 400);
    return {
      status: 202,
      data: await control.startScene(
        scene[1],
        options.actor,
        options.signal,
        body.baseRevision,
        options.deadline,
      ),
    };
  }
  if (scene && method === 'PUT' && !scene[2]) {
    if (!only(body, ['baseRevision', 'actions', 'name', 'description', 'schedule', 'appearance']))
      throw fail('Неизвестное поле сценария', 400);
    return {
      status: 200,
      data: control.updateScene(scene[1], body.baseRevision as number, body.actions, {
        ...('name' in body ? { name: body.name } : {}),
        ...('description' in body ? { description: body.description } : {}),
        ...('schedule' in body ? { schedule: body.schedule } : {}),
        ...('appearance' in body ? { appearance: body.appearance } : {}),
      }),
    };
  }
  if (scene && method === 'DELETE' && !scene[2]) {
    if (!only(body, ['baseRevision'])) throw fail('Укажите только ревизию сценария', 400);
    control.deleteScene(scene[1], body.baseRevision as number);
    return { status: 200, data: { ok: true } };
  }
  const device = /^\/devices\/(fcplcn-[a-zA-Z0-9_-]{1,96})(\/commands)?$/.exec(path);
  if (device && method === 'PATCH' && !device[2]) {
    if (
      !only(body, ['name', 'room', 'illustrationId']) ||
      !validLabel(body.name) ||
      !body.name.trim() ||
      !validLabel(body.room)
    )
      throw fail('Укажите имя и помещение: до 96 байт каждое', 400);
    const illustrationId = isDeviceIllustrationId(body.illustrationId)
      ? body.illustrationId
      : undefined;
    if (Object.hasOwn(body, 'illustrationId') && illustrationId === undefined)
      throw fail('Выберите изображение устройства из каталога', 400);
    control.renameDevice(device[1], body.name.trim(), body.room.trim(), illustrationId);
    return { status: 200, data: { ok: true } };
  }
  if (device && method === 'POST' && device[2]) {
    if (
      !only(body, ['controller', 'itemId', 'value', 'target']) ||
      !['sockets', 'lights', 'thermostats', 'security', 'tanks', 'irrigation'].includes(
        String(body.controller),
      ) ||
      typeof body.itemId !== 'string' ||
      !/^[a-zA-Z0-9_-]{1,32}$/.test(body.itemId) ||
      typeof body.value !== 'boolean'
    )
      throw fail('Укажите контроллер, элемент и явное значение true/false', 400);
    const target = body.target;
    if (
      target !== undefined &&
      (!isRecord(target) ||
        !only(target, ['bootId', 'baseRevision', 'connectionGeneration']) ||
        (body.controller === 'security'
          ? !Number.isSafeInteger(target.connectionGeneration) ||
            (target.connectionGeneration as number) < 0
          : target.connectionGeneration !== undefined) ||
        typeof target.bootId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,96}$/.test(target.bootId) ||
        typeof target.baseRevision !== 'number' ||
        !Number.isInteger(target.baseRevision) ||
        target.baseRevision < 1 ||
        target.baseRevision > 0xffff_ffff)
    )
      throw fail('Укажите корректную ревизию канала', 400);
    return {
      status: 200,
      data: await control.command(
        device[1],
        body.controller as WritableControllerKind,
        body.itemId,
        body.value,
        options.remainingMs,
        target as SwitchCommandTarget | undefined,
        { deadline: options.deadline, signal: options.signal },
      ),
    };
  }
  throw fail('Метод API не найден', 404);
}
