/**
 * @file public-snapshot.ts
 * @brief Public overview and versioned cloud snapshot transport.
 */
import type { ActivityActor } from './activity.js';
import type { CloudState } from './cloud.js';
import { isRecord } from './controller-items.js';
import { projectPublicDevice } from './public-device.js';
import { publicFields, publicRows, publicValues } from './public-fields.js';
import { projectSceneAppearance } from './scene-appearance.js';
import type { HouseSecurityView, HubSnapshot, ScenesSnapshot } from './types.js';

const cloudActorNames = {
  web: 'Локальная учётная запись',
  telegram: 'Пользователь Telegram',
  key: 'Ключ PLC',
} as const;

/** @brief Limit actor information in shared activity. */
function projectActor(actor: ActivityActor, cloud: boolean): ActivityActor {
  if (cloud && Object.hasOwn(cloudActorNames, actor.source))
    return {
      source: actor.source,
      name: cloudActorNames[actor.source as keyof typeof cloudActorNames],
    };
  return publicFields(actor, ['source', 'name', 'id']);
}

/** @brief Project scene definitions and recent outcomes for remote clients. */
export function projectPublicScenes(scenes: ScenesSnapshot, cloud = false): ScenesSnapshot {
  const projectRun = (run: ScenesSnapshot['runs'][number]) => ({
    ...publicFields(run, [
      'id',
      'sceneId',
      'name',
      'status',
      'startedAt',
      'completedAt',
      'error',
      'trigger',
    ]),
    ...(isRecord(run.actor) && { actor: projectActor(run.actor, cloud) }),
    results: publicRows(run.results, (result) =>
      publicFields(result, [
        'id',
        'deviceId',
        'deviceName',
        'controller',
        'itemId',
        'itemName',
        'value',
        'source',
        'status',
        'error',
        'commandId',
      ]),
    ),
  });
  return {
    ...publicFields(scenes, ['storageError']),
    ...(scenes.runRevisionVersion === 1 && { runRevisionVersion: 1 }),
    definitions: publicRows(scenes.definitions, (definition) => {
      const appearance = projectSceneAppearance(definition.appearance);
      return {
        ...publicFields(definition, ['id', 'name', 'description', 'revision', 'builtin']),
        actions: publicRows(definition.actions, (action) =>
          publicFields(action, ['id', 'deviceId', 'controller', 'itemId', 'value']),
        ),
        ...(definition.schedule === null && { schedule: null }),
        ...(isRecord(definition.schedule) && {
          schedule: {
            ...publicFields(definition.schedule, ['enabled', 'paused', 'time', 'timeZone']),
            days: publicValues(definition.schedule.days),
          },
        }),
        ...(appearance && { appearance }),
      };
    }),
    activeRun: isRecord(scenes.activeRun) ? projectRun(scenes.activeRun) : null,
    runs: publicRows(scenes.runs, projectRun),
    ...(isRecord(scenes.scheduler) && {
      scheduler: {
        ...publicFields(scenes.scheduler, ['running', 'error']),
        events: publicRows(scenes.scheduler.events, (event) =>
          publicFields(event, ['sceneId', 'name', 'dueAt', 'status', 'reason']),
        ),
      },
    }),
  };
}

/** @brief Prepare public house security state and PLC confirmations. */
export function projectSecurity(security: HouseSecurityView): HouseSecurityView {
  return {
    ...publicFields(security, ['desiredArmed', 'revision', 'busy', 'error']),
    devices: publicRows(security.devices, (device) =>
      publicFields(device, [
        'deviceId',
        'name',
        'online',
        'configured',
        'enabled',
        'actualArmed',
        'phase',
        'remainingSeconds',
        'status',
        'error',
      ]),
    ),
    lastEvent: isRecord(security.lastEvent)
      ? publicFields(security.lastEvent, ['eventId', 'deviceId', 'keyName', 'at', 'value'])
      : null,
  };
}

const temperatureFields = ['deviceId', 'itemId', 'deviceName', 'itemName'] as const;

/** @brief Produce the hub snapshot visible to an external consumer. */
export function projectPublicSnapshot(snapshot: HubSnapshot, cloud = false): HubSnapshot {
  return {
    ...publicFields(snapshot, ['mode', 'now', 'cloudTruncated']),
    product: publicFields(snapshot.product, ['name', 'fullName', 'id']),
    broker: publicFields(snapshot.broker, ['connected', 'error']),
    devices: publicRows(snapshot.devices, projectPublicDevice),
    commands: publicRows(snapshot.commands, (command) => ({
      ...publicFields(command, [
        'id',
        'deviceId',
        'deviceName',
        'sceneRunId',
        'controller',
        'itemId',
        'value',
        'sequence',
        'status',
        'createdAt',
        'completedAt',
        'error',
      ]),
      ...(isRecord(command.actor) && { actor: projectActor(command.actor, cloud) }),
    })),
    ...(Array.isArray(snapshot.outages) && {
      outages: publicRows(snapshot.outages, (outage) =>
        publicFields(outage, ['id', 'deviceId', 'deviceName', 'offlineAt', 'onlineAt', 'reason']),
      ),
    }),
    scenes: projectPublicScenes(snapshot.scenes, cloud),
    ...(isRecord(snapshot.houseSecurity) && {
      houseSecurity: projectSecurity(snapshot.houseSecurity),
    }),
    ...(isRecord(snapshot.pult) && {
      pult: {
        ...publicFields(snapshot.pult, ['revision']),
        temperatureSource: isRecord(snapshot.pult.temperatureSource)
          ? publicFields(snapshot.pult.temperatureSource, temperatureFields)
          : null,
        ...(isRecord(snapshot.pult.secondaryTemperatureSource) && {
          secondaryTemperatureSource: publicFields(
            snapshot.pult.secondaryTemperatureSource,
            temperatureFields,
          ),
        }),
      },
    }),
    ...(isRecord(snapshot.cloud) && {
      cloud: publicFields(snapshot.cloud, ['online', 'lastSeenAt']),
    }),
  };
}

/** Project an untyped snapshot from MQTT or from a saved cloud observation. */
export function parsePublicSnapshot(snapshot: unknown, cloud = false): HubSnapshot | null {
  if (
    !isRecord(snapshot) ||
    !isRecord(snapshot.product) ||
    typeof snapshot.product.name !== 'string' ||
    !isRecord(snapshot.broker) ||
    !isRecord(snapshot.scenes) ||
    !Array.isArray(snapshot.devices) ||
    !Array.isArray(snapshot.commands)
  )
    return null;
  return projectPublicSnapshot(snapshot as unknown as HubSnapshot, cloud);
}

/** Accept only public state fields on both sides of the MQTT link. */
export function projectCloudState(state: CloudState): CloudState | null {
  const snapshot = parsePublicSnapshot(state.snapshot, true);
  if (!snapshot) return null;
  return {
    ...publicFields(state, [
      'version',
      'hubId',
      'sessionId',
      'sequence',
      'uptimeMs',
      'requestSequence',
    ]),
    snapshot,
  };
}
