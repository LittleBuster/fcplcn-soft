'use strict';

const { stripVTControlCharacters } = require('node:util');

// Keep in sync with deploy/python/lib/firmware_operations.py.
const FLASH_RETRY_MESSAGE = 'FCPLCn: Запись на 460800 бод не удалась. Повторяю на 115200 бод.';

const labels = {
  '0x0': 'Запись загрузчика',
  '0x8000': 'Запись таблицы разделов',
  '0xf000': 'Запись данных OTA',
  '0x20000': 'Запись приложения',
};

class FlashLogParser {
  constructor(segments, { baud, retry }, onProgress) {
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

  start() {
    this.progress(this.retry ? 'Повтор на 115200 бод' : 'Подключение к ПЛК');
  }

  progress(label, completed = this.completed) {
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

  accept(text, stream = 'stdout') {
    const lines = ((this.buffers.get(stream) || '') + text).split(/\r\n|\r|\n/);
    this.buffers.set(stream, lines.pop().slice(-4096));
    for (const line of lines) this.line(line);
  }

  finish() {
    for (const line of this.buffers.values()) if (line) this.line(line);
    this.buffers.clear();
  }

  line(raw) {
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
    if (erase || wrote) {
      const address = Number((erase || wrote)[1]);
      const segment = this.segments.find(({ start }) => address === start);
      if (segment) this.progress(segment.label, segment.before + (wrote ? segment.size : 0));
    } else if (line.startsWith('Verifying written data') && this.completed > 0) {
      this.progress('Проверка записи');
    } else if (line.startsWith('Hard resetting') && this.completed === this.total) {
      this.progress('Перезагрузка ПЛК');
    }
  }
}

module.exports = { FlashLogParser, FLASH_RETRY_MESSAGE };
