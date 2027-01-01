/**
 * @file hub-links.ts
 * @brief Alarm timing uses accepted MQTT frames, independently of the shorter command deadline.
 */
export const HUB_LOSS_MS = 45_000;
const HUB_RECOVERY_MS = 10_000;

export interface HubLinkTiming {
  /** Monotonic time of the last accepted frame, retained even on disconnect. */
  at: number;
  /** First frame of this uninterrupted session. Null invalidates it for commands immediately. */
  onlineSince: number | null;
}

export interface HubLinkEvidence {
  recent: string[];
  stable: string[];
}

/** @brief Distinguish recent MQTT sightings from confirmed recovery across multiple frames. */
export function hubLinkEvidence(
  observations: ReadonlyMap<string, HubLinkTiming>,
  now: number,
  isLive: (id: string) => boolean,
): HubLinkEvidence {
  const recent: string[] = [];
  const stable: string[] = [];
  for (const [id, { at, onlineSince }] of observations) {
    if (now - at >= HUB_LOSS_MS) continue;
    recent.push(id);
    // Polling a single frame repeatedly must never confirm recovery.
    if (onlineSince !== null && at - onlineSince >= HUB_RECOVERY_MS && isLive(id)) stable.push(id);
  }
  return { recent, stable };
}
