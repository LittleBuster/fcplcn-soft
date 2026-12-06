/** @file Shared route adapter for the LAN API and the correlated cloud protocol. */
import { cloudPermitted, type CloudMethod } from '../shared/cloud.js';
import type { SwitchCommandTarget, WritableControllerKind } from '../shared/types.js';
import { isRecord } from '../shared/controller-items.js';
import { isDeviceIllustrationId } from '../shared/device-art.js';
import { HISTORY_PERIOD_ERROR, historyRoute, isHistoryPeriod } from '../shared/history-routes.js';
import { projectPublicScenes } from '../shared/public-snapshot.js';
import { type DispatchOptions, type DispatchResult, type HubControl, fail } from './control.js';
import { validLabel } from './storage.js';

const only = (body: Record<string, unknown>, keys: string[]) =>
  Object.keys(body).every((key) => keys.includes(key));

export async function dispatchHubRoute(
  control: HubControl,
  method: CloudMethod,
  path: string,
  body: Record<string, unknown> = {},
  options: DispatchOptions = {},
): Promise<DispatchResult> {
  if (options.actor && !cloudPermitted(options.actor, method, path, body))
    throw fail('Нет разрешения на эту операцию', 403);
  if (options.signal?.aborted || (options.remainingMs !== undefined && options.remainingMs < 250))
    throw fail('Срок запроса истёк до отправки', 408);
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
  if (method === 'GET' && path === '/telegram')
    return { status: 200, data: control.telegramSettings() };
  if (method === 'POST' && path === '/telegram')
    return { status: 200, data: await control.updateTelegram(body) };
  if (method === 'POST' && path === '/telegram/test') {
    if (Object.keys(body).length) throw fail('Проверка использует сохранённый токен бота', 400);
    return { status: 200, data: await control.testTelegram() };
  }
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
      !only(body, ['name', 'description', 'actions', 'schedule']) ||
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
    if (Object.keys(body).length)
      throw fail('Запуск сценария не принимает дополнительные параметры', 400);
    return { status: 202, data: await control.startScene(scene[1], options.actor, options.signal) };
  }
  if (scene && method === 'PUT' && !scene[2]) {
    if (!only(body, ['baseRevision', 'actions', 'name', 'description', 'schedule']))
      throw fail('Неизвестное поле сценария', 400);
    return {
      status: 200,
      data: control.updateScene(scene[1], body.baseRevision as number, body.actions, {
        ...('name' in body ? { name: body.name } : {}),
        ...('description' in body ? { description: body.description } : {}),
        ...('schedule' in body ? { schedule: body.schedule } : {}),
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
      ((body.controller !== 'sockets' && body.controller !== 'lights') ||
        !isRecord(target) ||
        !only(target, ['bootId', 'baseRevision']) ||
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
      ),
    };
  }
  throw fail('Метод API не найден', 404);
}
