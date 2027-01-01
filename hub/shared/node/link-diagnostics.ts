/**
 * @file link-diagnostics.ts
 * @brief Rate-limited connection diagnostics for the existing technical journal.
 */
import { constants } from 'node:os';
import { log } from './service-log.js';

const transportErrors = new Set([
  // Node also reports resolver errors that aren't in the platform's errno table.
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_FAIL',
  'EAI_NONAME',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_TLS_HANDSHAKE_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_SSL_WRONG_VERSION_NUMBER',
  'ERR_SSL_TLSV1_ALERT_UNKNOWN_CA',
]);

/** Never forward a library error string, a URL or an arbitrary code to the journal. */
export function mqttErrorCode(error: unknown): string {
  if (!error || typeof error !== 'object') return 'UNKNOWN';
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255)
    return 'MQTT_' + code;
  if (
    typeof code === 'string' &&
    (Object.hasOwn(constants.errno, code) || transportErrors.has(code))
  )
    return code;
  if (error instanceof Error) {
    if (error.message === 'connack timeout') return 'CONNACK_TIMEOUT';
    if (error.message === 'Keepalive timeout') return 'KEEPALIVE_TIMEOUT';
    if (error.message === 'Connection closed') return 'CONNECTION_CLOSED';
  }
  return 'UNKNOWN';
}

type Source = 'CLOUD' | 'MQTT' | 'DATABASE' | 'HTTP';
const interval = 1000;
const cooldown = 30_000;

/** @brief Record link transitions with timing and rate-limited warnings. */
export class LinkDiagnostics {
  private readonly warnings = new Map<string, { at: number; skipped: number }>();
  private timer?: NodeJS.Timeout;
  private lastTick = performance.now();
  private usage = process.cpuUsage();
  private cpu?: number;
  private readonly delays: number[] = [];

  /** @brief Attribute connection events to the originating service in the journal. */
  constructor(private readonly source: Source) {}

  // One sampler per active MQTT client, with no writes during normal operation.
  /** @brief Start tracking connection timing. */
  start() {
    if (this.timer) return;
    this.lastTick = performance.now();
    this.usage = process.cpuUsage();
    this.timer = setInterval(() => {
      const now = performance.now();
      const elapsed = now - this.lastTick;
      const usage = process.cpuUsage();
      const micros = usage.user + usage.system - this.usage.user - this.usage.system;
      this.cpu = Math.round(micros / (10 * Math.max(1, elapsed)));
      this.lastTick = now;
      this.usage = usage;
      const delay = Math.round(elapsed - interval);
      this.delays.push(delay);
      if (this.delays.length > 30) this.delays.shift();
      if (delay >= 1000) this.warn('loop', 'Задержка цикла Node.js ' + delay + ' мс');
    }, interval).unref();
  }

  /** @brief Stop collecting link diagnostics. */
  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.cpu = undefined;
    this.delays.length = 0;
    this.warnings.clear();
  }

  /** @brief Build timing context for the current connection. */
  private context() {
    if (!this.timer) return '';
    const lag = Math.max(
      0,
      ...this.delays,
      Math.round(performance.now() - this.lastTick - interval),
    );
    const cpu = this.cpu === undefined ? '—' : this.cpu + '%';
    return ` · CPU процесса ${cpu} · RSS ${Math.round(process.memoryUsage.rss() / 1048576)} МиБ · макс. задержка цикла ${lag} мс`;
  }

  /** @brief Suppress repeated warnings for the same fault key. */
  warn(key: string, message: string, source = this.source) {
    const now = performance.now();
    const last = this.warnings.get(key);
    if (last && now - last.at < cooldown) {
      last.skipped++;
      return;
    }
    const repeats = last?.skipped ? ' · пропущено повторов ' + last.skipped : '';
    // A long-running cloud can see many different hub IDs.
    this.warnings.delete(key);
    if (this.warnings.size >= 256) this.warnings.delete(this.warnings.keys().next().value!);
    this.warnings.set(key, { at: now, skipped: 0 });
    log.warn(source, message + repeats + this.context());
  }

  /** @brief Record an informational link transition. */
  info(message: string) {
    log.info(this.source, message + this.context());
  }
}
