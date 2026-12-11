/** @file Ограничение запросов снимков от одного открытого раздела камер. */
import type { CameraPhoto } from './photo';

interface SnapshotJob {
  host: string;
  start: () => void;
}

export function createSnapshotQueue(limit: number) {
  const active = new Set<string>();
  const waiting: SnapshotJob[] = [];

  function runWaiting() {
    while (active.size < limit) {
      const index = waiting.findIndex(({ host }) => !active.has(host));
      if (index < 0) return;
      const [job] = waiting.splice(index, 1);
      job.start();
    }
  }

  return (
    host: string,
    signal: AbortSignal,
    capture: () => Promise<CameraPhoto>,
  ): Promise<CameraPhoto> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }

      function cancelWaiting() {
        const index = waiting.indexOf(job);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      }

      const job = {
        host,
        start() {
          signal.removeEventListener('abort', cancelWaiting);
          active.add(host);
          void capture()
            .then(resolve, reject)
            .finally(() => {
              active.delete(host);
              runWaiting();
            });
        },
      };
      signal.addEventListener('abort', cancelWaiting, { once: true });
      waiting.push(job);
      runWaiting();
    });
}
