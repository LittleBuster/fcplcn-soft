/**
 * @file service-action.ts
 * @brief Bound one scenario service command to the observed PLC connection and confirmation.
 */
import type { DeviceView, SceneActionResult } from '../../shared/types.js';
import type { EngineSnapshot, HubEngine } from '../../src/engine-types.js';
import { SceneError, object, readable } from './validation.js';

export interface PlannedTarget {
  result: SceneActionResult;
  bootId: string | null;
  connectionGeneration?: number;
  revision?: unknown;
  valve?: { wasOpen: boolean; closeSequence: unknown };
}

export type TargetBlock = { status: 'rejected' | 'unavailable' | 'skipped'; error: string };

/** @brief Check whether the target still belongs to the expected PLC session. */
export function sameConnection(
  snapshot: EngineSnapshot,
  device: DeviceView | undefined,
  target: PlannedTarget,
) {
  return (
    snapshot.broker.connected &&
    device?.online === true &&
    target.bootId !== null &&
    device.bootId === target.bootId &&
    device.connectionGeneration === target.connectionGeneration
  );
}

/** @brief Execute a service action against the confirmed current target. */
export async function performServiceAction(
  engine: HubEngine,
  target: PlannedTarget,
  live: () => boolean,
  path: string,
  body: Record<string, unknown>,
  block: (snapshot: EngineSnapshot, device: DeviceView | undefined) => TargetBlock | undefined,
  confirms: (data: Record<string, unknown>) => boolean,
  unconfirmed: string,
) {
  const { result } = target;
  let denied: TargetBlock | undefined;
  const admit = (snapshot: EngineSnapshot) => {
    if (!live()) throw new SceneError('Сценарий прерван до отправки действия', 503);
    const device = snapshot.devices.find(({ id }) => id === result.deviceId);
    denied = block(snapshot, device);
    if (denied) throw new SceneError(denied.error);
  };

  try {
    admit(engine.snapshot());
    if (!engine.service) throw new SceneError('Хаб не поддерживает это действие', 503);
    const reply = await engine.service(
      result.deviceId,
      'POST',
      path,
      body,
      undefined,
      undefined,
      admit,
    );
    if (!live()) return;
    const data = object(reply.data) ? reply.data : undefined;
    if (reply.status !== 200) {
      result.status = reply.status >= 500 ? 'unknown' : 'rejected';
      result.error = readable(
        data?.error,
        reply.status >= 500 ? unconfirmed : 'ПЛК отклонил действие',
      );
      return;
    }
    const confirmed = data?.ok === true && confirms(data);
    result.status = confirmed ? 'applied' : 'unknown';
    result.error = confirmed ? null : unconfirmed;
  } catch (error) {
    if (!live()) return;
    const failure = error as { unknown?: boolean; message?: string };
    result.status = denied?.status ?? (failure.unknown ? 'unknown' : 'unavailable');
    result.error = readable(failure.message, unconfirmed);
  }
}
