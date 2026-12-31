/**
 * @file host-resources.ts
 * @brief Host snapshots from the installer, or the OS visible to a standalone Node process.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, statfs } from 'node:fs/promises';
import { cpus, freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { liveIntervalMs, type SystemSample } from '../system-metrics.js';

export const sampleInterval = 15_000;
type Counters = { diskReadBytes?: number; diskWrittenBytes?: number };
type Resources = Omit<SystemSample, 'memoryPercent' | 'diskPercent' | 'readBps' | 'writeBps'> &
  Counters;

/** @brief Check a nonnegative host resource counter. */
function validBytes(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Never silently replace a lost host feed with Docker Desktop VM statistics. */
export function hostSnapshot(raw: unknown, now: number): Resources | undefined {
  if (!raw || typeof raw !== 'object') return;
  const {
    at,
    system,
    cpuPercent,
    cores,
    memoryTotal,
    memoryAvailable,
    diskTotal,
    diskAvailable,
    diskReadBytes,
    diskWrittenBytes,
  } = raw as Record<string, unknown>;
  if (
    !validBytes(at) ||
    at > now + 3000 ||
    now - at > 3 * sampleInterval ||
    (system !== 'macos' && system !== 'linux') ||
    !validBytes(cores) ||
    !cores ||
    !validBytes(memoryTotal) ||
    !memoryTotal ||
    !validBytes(memoryAvailable) ||
    memoryAvailable > memoryTotal ||
    !validBytes(diskTotal) ||
    !diskTotal ||
    !validBytes(diskAvailable) ||
    diskAvailable > diskTotal
  )
    return;
  return {
    at,
    system,
    cores,
    memoryTotal,
    memoryAvailable,
    diskTotal,
    diskAvailable,
    cpuPercent:
      typeof cpuPercent === 'number' && cpuPercent >= 0 && cpuPercent <= 100 ? cpuPercent : null,
    diskReadBytes: validBytes(diskReadBytes) ? diskReadBytes : undefined,
    diskWrittenBytes: validBytes(diskWrittenBytes) ? diskWrittenBytes : undefined,
  };
}

/** @brief Read Linux storage activity counters. */
async function linuxIO(): Promise<Counters> {
  const disks = await readFile('/proc/diskstats', 'utf8');
  let diskReadBytes = 0,
    diskWrittenBytes = 0,
    count = 0;
  for (const line of disks.trim().split('\n')) {
    const fields = line.trim().split(/\s+/);
    // Whole devices only. Linux reports sectors in 512-byte units.
    if (!/^(?:[sv]d[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(fields[2])) continue;
    diskReadBytes += Number(fields[5]) * 512;
    diskWrittenBytes += Number(fields[9]) * 512;
    count++;
  }
  return count ? { diskReadBytes, diskWrittenBytes } : {};
}

/** @brief Collect cumulative CPU tick totals. */
function cpuTicks() {
  let total = 0,
    idle = 0;
  const processors = cpus();
  for (const { times } of processors) {
    total += times.user + times.nice + times.sys + times.idle + times.irq;
    idle += times.idle;
  }
  return { total, idle, cores: processors.length };
}

/** @brief Convert a resource ratio to a bounded percentage. */
const percent = (part: number, total: number) => Math.round((10000 * part) / total) / 100;

/** @brief Produce a timestamped host resource observation. */
export function systemSample(value: Resources, previous?: Resources): SystemSample {
  const { diskReadBytes, diskWrittenBytes, ...gauges } = value;
  const elapsed = previous ? value.at - previous.at : 0;
  const rate = (total?: number, before?: number) =>
    previous?.system === value.system &&
    elapsed > 0 &&
    elapsed <= 3 * sampleInterval &&
    validBytes(total) &&
    validBytes(before) &&
    total >= before
      ? Math.round(((total - before) * 1000) / elapsed)
      : null;
  return {
    ...gauges,
    memoryPercent: percent(value.memoryTotal - value.memoryAvailable, value.memoryTotal),
    diskPercent: percent(value.diskTotal - value.diskAvailable, value.diskTotal),
    readBps: rate(diskReadBytes, previous?.diskReadBytes),
    writeBps: rate(diskWrittenBytes, previous?.diskWrittenBytes),
  };
}

export interface ResourceConfig {
  dataDir: string;
  webUpdateDir?: string;
}

/** @brief Select installer-provided snapshots or native host measurements. */
export function resourceReader({ dataDir, webUpdateDir }: ResourceConfig, live = false) {
  let previous: Resources | undefined;
  let ticks: ReturnType<typeof cpuTicks> | undefined;
  const linux = process.platform === 'linux';
  const docker = linux && (existsSync('/.dockerenv') || existsSync('/run/.containerenv'));

  async function local(): Promise<Resources> {
    const [disk, memory, io] = await Promise.all([
      statfs(dataDir),
      linux ? readFile('/proc/meminfo', 'utf8').catch(() => '') : '',
      linux ? linuxIO().catch(() => ({})) : {},
    ]);
    const available = /^MemAvailable:\s+(\d+)/m.exec(memory);
    const current = cpuTicks();
    const total = current.total - (ticks?.total ?? 0);
    const idle = current.idle - (ticks?.idle ?? 0);
    const cpuPercent =
      ticks && current.cores === ticks.cores && total > 0 && idle >= 0 && idle <= total
        ? percent(total - idle, total)
        : null;
    ticks = current;
    return {
      at: Date.now(),
      system: docker
        ? 'docker'
        : linux
          ? 'linux'
          : process.platform === 'darwin'
            ? 'macos'
            : 'other',
      cores: current.cores,
      cpuPercent,
      memoryTotal: totalmem(),
      memoryAvailable: available ? Number(available[1]) * 1024 : freemem(),
      diskTotal: disk.bsize * disk.blocks,
      diskAvailable: disk.bsize * Math.max(0, disk.bavail),
      ...io,
    };
  }

  async function fromHost(directory: string) {
    if (live) {
      // Only a fixed empty directory. No payload, update nonce or host commands.
      try {
        await mkdir(join(directory, 'requests', 'metrics-live'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    const name = live ? 'host-metrics-live.json' : 'host-metrics.json';
    const data = await readFile(join(directory, 'status', name), 'utf8');
    return hostSnapshot(JSON.parse(data), Date.now());
  }

  return async () => {
    const value = webUpdateDir ? await fromHost(webUpdateDir) : await local();
    if (!value || (live && Date.now() - value.at > 3 * liveIntervalMs))
      throw new Error('Нет свежих показателей системы');
    if (previous?.at === value.at) return;
    const gap = live && previous && value.at - previous.at > 3 * liveIntervalMs;
    const sample = systemSample(value, gap ? undefined : previous);
    previous = value;
    return sample;
  };
}
