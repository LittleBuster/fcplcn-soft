'use strict';

const { stripVTControlCharacters } = require('node:util');

const PHASE_LABELS = {
  prepare: 'Подготовка ESP-IDF',
  configure: 'Настройка сборки',
  compile: 'Сборка прошивки',
  package: 'Упаковка прошивки',
};

const MAX_ERRORS = 100;
const MAX_MESSAGE = 4000;
const MAX_PARTIAL = 256 * 1024;
const LINKER_ISSUE =
  /undefined reference to\b|multiple definition of\b|relocation truncated to fit\b|will not fit in region\b|region .+ overflowed by\b|cannot find\b|unrecognized relocation\b|file format not recognized\b|dangerous relocation\b/i;
const LINKER_PREFIX = /^.*?(?:^|[\/\s-])ld(?:\.exe)?:\s*/i;

class BuildLogParser {
  constructor(onProgress = () => {}) {
    this.onProgress = onProgress;
    this.buffers = new Map();
    this.pendingCmake = new Map();
    this.phase = null;
    this.mainCount = null;
    this.bootloader = null;
    this.errors = [];
    this.errorKeys = new Set();
    this.tail = [];
    this.jobs = null;
    this.retrying = false;
    this.firstAttemptErrors = [];
    this.firstAttemptTail = [];
  }

  start() {
    this.progress('prepare');
  }

  progress(phase, detail, count) {
    if (this.phase === phase && !count && !detail) return;
    this.phase = phase;
    this.onProgress({
      phase,
      label: PHASE_LABELS[phase],
      ...(this.jobs === null ? {} : { jobs: this.jobs }),
      ...(this.retrying ? { retry: true } : {}),
      ...(count || {}),
      ...(detail ? { detail } : {}),
    });
  }

  accept(text, stream = 'stdout') {
    // Both streams are asynchronous. Keep their incomplete lines separate so
    // one diagnostic cannot be spliced into another stream's progress output.
    const lines = ((this.buffers.get(stream) || '') + text).split(/\r\n|\r|\n/);
    this.buffers.set(stream, lines.pop().slice(-MAX_PARTIAL));
    for (const line of lines) this.line(line, stream);
  }

  finish() {
    for (const [stream, line] of this.buffers) if (line) this.line(line, stream);
    this.buffers.clear();
    for (const stream of this.pendingCmake.keys()) this.finishCmake(stream);
  }

  line(raw, stream) {
    const plain = stripVTControlCharacters(raw);
    const line = plain.trim();
    if (this.readProgress(line)) return;

    const pending = this.pendingCmake.get(stream);
    if (pending) {
      // CMake puts the actual cause on the indented lines following its
      // header. A stack trace can follow, but the header location is primary.
      if (!line || /^\s{2,}\S/.test(plain)) {
        if (line && pending.message.join('\n').length < MAX_MESSAGE) pending.message.push(line);
        return;
      }
      this.finishCmake(stream);
    }

    if (!line) return;
    if (!/^\[\d+\/\d+\]/.test(line) && !/^\[[>+!]\]\s+\[/.test(line)) {
      this.tail.push(line.slice(0, 1000));
      if (this.tail.length > 12) this.tail.shift();
    }

    const cmake = line.match(/^CMake Error(?: at (.+?):(\d+)(?: \([^)]+\))?| in (.+?))?:\s*(.*)$/i);
    if (cmake) {
      this.pendingCmake.set(stream, {
        ...(cmake[1] ? { file: cmake[1], line: Number(cmake[2]) } : {}),
        ...(cmake[3] ? { file: cmake[3] } : {}),
        message: cmake[4] ? [cmake[4]] : [],
      });
      return;
    }

    const compiler = line.match(/^(.+?):(\d+):(?:(\d+):)?\s*(?:fatal error|error):\s*(.+)$/i);
    if (compiler) {
      this.addError({
        file: compiler[1],
        line: Number(compiler[2]),
        ...(compiler[3] ? { column: Number(compiler[3]) } : {}),
        message: compiler[4],
      });
      return;
    }

    // Linker diagnostics often include a section name before the message and
    // may prefix the source location with the absolute path to the linker.
    const linkerText = line.replace(LINKER_PREFIX, '');
    const issue = linkerText.match(LINKER_ISSUE);
    if (issue && (linkerText !== line || issue.index > 0)) {
      const before = linkerText.slice(0, issue.index).trim();
      const location = before.match(/^(.+?):(\d+):(?:(\d+):)?/);
      const object = before.match(/^([^:]+):\s*(?:\([^)]*\):)?$/);
      if (location || linkerText !== line) {
        this.addError({
          ...(location
            ? {
                file: location[1],
                line: Number(location[2]),
                ...(location[3] ? { column: Number(location[3]) } : {}),
              }
            : object
              ? { file: object[1] }
              : {}),
          message: linkerText.slice(issue.index),
        });
        return;
      }
    }

    const general = line.match(/^(?:(?:[^:]+):\s*)?(?:fatal error|error):\s*(.+)$/i);
    if (general && !/^ld returned \d+ exit status$/i.test(general[1])) {
      this.addError({ message: line });
    } else if (/^\w+(?:Error|Exception):\s+\S/.test(line)) {
      this.addError({ message: line });
    }
  }

  restartSequential() {
    // The helper emits the retry marker after the first child has exited, in the
    // same merged stream as its diagnostics. Finish any open CMake diagnostic
    // before retaining it as a fallback, and leave the next attempt's buffered
    // partial stdout line intact.
    for (const stream of this.pendingCmake.keys()) this.finishCmake(stream);
    this.firstAttemptErrors = this.errors;
    this.firstAttemptTail = this.tail;
    this.errors = [];
    this.errorKeys = new Set();
    this.tail = [];
    this.phase = null;
    this.mainCount = null;
    this.bootloader = null;
    this.jobs = 1;
    this.retrying = true;
    this.progress('prepare');
  }

  readProgress(line) {
    const jobsMarker = line.match(/^FCPLCn build jobs: ([1-9]\d*)$/);
    if (jobsMarker) {
      const jobs = Number(jobsMarker[1]);
      if (Number.isSafeInteger(jobs) && !this.retrying) {
        this.jobs = jobs;
        this.phase = null;
        this.progress('prepare');
      }
      return true;
    }
    if (line === 'FCPLCn build retry: 1') {
      if (!this.retrying) this.restartSequential();
      return true;
    }
    if (
      /^Project build complete\b/i.test(line) ||
      /^Executing action: merge-bin\b/i.test(line) ||
      /^Merged binary .+ will be created/i.test(line)
    ) {
      this.progress('package');
      return;
    }
    if (/^FCPLCn firmware bundle\b|^Wrote .+FCPLCn-full\.bin/i.test(line)) {
      this.progress('package', line);
      return;
    }
    if (this.phase === 'package') return;

    if (
      this.phase !== 'compile' &&
      (/^Running cmake in directory\b/i.test(line) ||
        /^Executing "cmake\b/i.test(line) ||
        /^-- (?:Configuring|Detecting C compiler ABI)/.test(line))
    ) {
      this.progress('configure');
    }
    if (/^ninja: no work to do\.?$/i.test(line)) {
      this.progress(
        'compile',
        this.bootloader ? 'Загрузчик уже собран' : 'Объекты уже собраны',
        this.mainCount,
      );
      return;
    }
    const ninja = line.match(/^\[(\d+)\/(\d+)\]\s*(.*)$/);
    if (!ninja) return;
    const completed = Number(ninja[1]);
    const total = Number(ninja[2]);
    if (
      !Number.isSafeInteger(completed) ||
      !Number.isSafeInteger(total) ||
      total < 1 ||
      completed > total
    )
      return;
    const detail = ninja[3];

    // ExternalProject builds the bootloader as a child Ninja invocation while
    // the outer build is paused at its "Performing build step" task.
    if (this.bootloader && this.mainCount) {
      const previous = this.bootloader.count;
      const nestedUnfinished = previous && previous.completed < previous.total;
      if (
        nestedUnfinished ||
        total !== this.mainCount.total ||
        completed <= this.mainCount.completed
      ) {
        this.bootloader.count = { completed, total };
        this.progress('compile', `Загрузчик ${completed}/${total} · ${detail}`, this.mainCount);
        return;
      }
    }
    this.bootloader = /^Performing build step for ['"]bootloader['"]/.test(detail)
      ? { count: null }
      : null;
    this.mainCount = { completed, total };
    this.progress('compile', detail, this.mainCount);
  }

  finishCmake(stream) {
    const pending = this.pendingCmake.get(stream);
    if (!pending) return;
    this.pendingCmake.delete(stream);
    this.addError({
      ...(pending.file ? { file: pending.file } : {}),
      ...(pending.line ? { line: pending.line } : {}),
      message: pending.message.join('\n') || 'Ошибка конфигурации CMake.',
    });
  }

  addError(diagnostic) {
    const trimmed = { ...diagnostic, message: diagnostic.message.slice(0, MAX_MESSAGE) };
    const key = JSON.stringify(trimmed);
    if (this.errors.length >= MAX_ERRORS || this.errorKeys.has(key)) return;
    this.errorKeys.add(key);
    this.errors.push(trimmed);
  }

  diagnostics(fallback) {
    this.finish();
    if (this.errors.length) return [...this.errors];
    if (this.firstAttemptErrors.length) return [...this.firstAttemptErrors];
    const context = (this.tail.length ? this.tail : this.firstAttemptTail).slice(-5).join('\n');
    return [{ message: [fallback, context].filter(Boolean).join('\n').slice(0, MAX_MESSAGE) }];
  }
}

class ToolsLogParser extends BuildLogParser {
  constructor(onProgress) {
    super(onProgress);
    this.stage = null;
    this.failedStage = null;
  }

  start() {
    this.onProgress({ phase: 'tools', label: 'Подготовка ESP-IDF' });
  }

  readProgress(line) {
    const marker = line.match(/^\[([>+!])\]\s+\[[.=]+\]\s+(\d+)\/(\d+)\s+(.+)$/);
    if (marker) {
      const completed = Number(marker[2]);
      const total = Number(marker[3]);
      if (
        !Number.isSafeInteger(completed) ||
        !Number.isSafeInteger(total) ||
        total < 1 ||
        completed > total
      )
        return;
      const failed = marker[1] === '!';
      // The failing marker is written to stderr. Earlier stdout messages can
      // reach the reader afterward, so preserve the confirmed failure stage.
      if (this.failedStage || (!failed && this.stage && completed < this.stage.completed)) return;
      if (failed) this.failedStage = marker[4];
      this.stage = {
        phase: 'tools',
        label: failed ? marker[4].match(/^Сбой на этапе «(.+)»\.$/)?.[1] || marker[4] : marker[4],
        completed,
        total,
      };
      this.onProgress({
        ...this.stage,
        ...(failed ? { detail: marker[4] } : marker[1] === '+' ? { detail: 'Этап завершён' } : {}),
      });
      return;
    }

    const note = line.match(/^·\s+(.+)$/);
    if (note && this.stage && !this.failedStage)
      this.onProgress({ ...this.stage, detail: note[1] });
    if (/^(?:FCPLCn|sudo|fatal|E):\s*\S/.test(line)) this.addError({ message: line });
  }

  diagnostics(fallback) {
    const errors = super.diagnostics(fallback);
    const stage =
      this.failedStage ||
      (this.stage &&
        `Последний этап «${this.stage.label}», завершено ${this.stage.completed}/${this.stage.total}.`);
    return [
      ...(stage ? [{ message: stage }] : []),
      ...errors,
      ...(fallback && this.errors.length ? [{ message: fallback }] : []),
    ];
  }
}

module.exports = { BuildLogParser, ToolsLogParser };
