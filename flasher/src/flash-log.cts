/**
 * @file flash-log.cts
 * @brief Conversion of esptool output into byte-based firmware write progress.
 */
'use strict';

import { stripVTControlCharacters } from 'node:util';

// Keep in sync with deploy/python/lib/firmware_operations.py.
const FLASH_RETRY_MESSAGE = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';

import type { ProgressHandler } from './contracts.cjs';
export type Segment = { offset: string; size: number };
const labels: Record<string, string> = {
  '0x0': 'Запись загрузчика',
  '0x8000': 'Запись таблицы разделов',
  '0xf000': 'Запись данных OTA',
  '0x20000': 'Запись приложения',
};

/** @brief Track a sequence of writes including verification and board reset. */
class FlashLogParser {
  baud: number;
  retry: boolean;
  onProgress: ProgressHandler;
  buffers: Map<string, string>;
  completed: number;
  total: number;
  segments: Array<{ start: number; end: number; before: number; size: number; label: string }>;
  label?: string;

  /** @brief Associate segment offsets and sizes with their progress labels. */
  constructor(
    segments: Segment[],
    { baud, retry }: { baud: number; retry: boolean },
    onProgress: ProgressHandler,
  ) {
    this.baud = baud;
    this.retry = retry;
    this.onProgress = onProgress;
    this.buffers = new Map();
    this.completed = 0;
    this.total = 0;
    this.segments = segments.map(({ offset, size }) => {
      const start = Number(offset);
      const before = this.total;
      this.total += size;
      // esptool pads the last word. Count only the original bytes, never gaps
      // between the files or the extra padding.
      const end = start + Math.ceil(size / 4) * 4;
      return { start, end, before, size, label: labels[offset] };
    });
  }

  /** @brief Report the start of the serial connection phase. */
  start() {
    this.progress(this.retry ? 'Повтор на 115200 бод' : 'Подключение к ПЛК');
  }

  /** @brief Publish bounded write progress without claiming success before process exit. */
  progress(label: string, completed = this.completed) {
    // esptool may retransmit blocks after reconnecting. Only a new invocation
    // starts from zero. The renderer owns 100% after a successful process exit.
    if (completed < this.completed || (completed === this.completed && label === this.label))
      return;
    this.completed = completed;
    this.label = label;
    this.onProgress({
      action: 'flash',
      phase: 'flash',
      label,
      percent: Math.min(99, Math.floor((100 * completed) / this.total)),
      completed,
      total: this.total,
      baud: this.baud,
      retry: this.retry,
    });
  }

  /** @brief Handle partial lines and carriage-return redraws from esptool. */
  accept(text: string, stream = 'stdout') {
    const lines = ((this.buffers.get(stream) || '') + text).split(/\r\n|\r|\n/);
    this.buffers.set(stream, lines.pop()!.slice(-4096));
    for (const line of lines) this.line(line);
  }

  /** @brief Flush the last buffered progress line after the process stops. */
  finish() {
    for (const line of this.buffers.values()) if (line) this.line(line);
    this.buffers.clear();
  }

  /** @brief Resolve the current segment and update verified or written byte counts. */
  line(raw: string) {
    const line = stripVTControlCharacters(raw).trim();
    // The source-bundle CLI runs both esptool attempts in the same process.
    if (line === FLASH_RETRY_MESSAGE && this.baud === 460800) {
      this.baud = 115200;
      this.retry = true;
      this.completed = 0;
      if (this.label) this.start();
      return;
    }
    // In esptool 5.6 the percentage counts compressed bytes on the wire, but
    // "Writing at" gives the end address of the uncompressed block just sent.
    const write = /^Writing at (0x[\da-f]+)\b/i.exec(line);
    if (write) {
      const address = Number(write[1]);
      const segment = this.segments.find(({ start, end }) => address > start && address <= end);
      if (segment) {
        const bytes = Math.min(address - segment.start, segment.size);
        this.progress(segment.label, segment.before + bytes);
      }
      return;
    }

    const erase = /^Flash will be erased from (0x[\da-f]+)\b/i.exec(line);
    const wrote = /^Wrote \d+ bytes(?: \(\d+ compressed\))? at (0x[\da-f]+)\b/i.exec(line);
    const match = erase || wrote;
    if (match) {
      const address = Number(match[1]);
      const segment = this.segments.find(({ start }) => address === start);
      if (segment) this.progress(segment.label, segment.before + (wrote ? segment.size : 0));
    } else if (line.startsWith('Verifying written data') && this.completed > 0) {
      this.progress('Проверка записи');
    } else if (line.startsWith('Hard resetting') && this.completed === this.total) {
      this.progress('Перезагрузка ПЛК');
    }
  }
}

export { FlashLogParser, FLASH_RETRY_MESSAGE };
