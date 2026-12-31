/** @file Simulate the RS-485 status and explicit register probe used by the service panel. */
'use strict';
import type { SimRecord } from './model.ts';

const { readModbusRegister } = require('./meteo_mock.cts');

/** @brief Serve isolated serial diagnostics without opening a physical RS-485 port. */
function createRs485DiagnosticsMock(controllers: SimRecord, uptimeMs: () => number) {
  const counters = new Map();
  let probe: { response: SimRecord; revision: number; startedAt: number } | undefined;
  let nextId = 0;
  let line: string | undefined;
  const integer = (value: number, min: number, max: number) =>
    Number.isInteger(value) && value >= min && value <= max;
  const failed = (status: number, error: string) => ({ status, data: { error } });

  /** @brief Dispatch a simulated service request and return its HTTP status and payload. */
  function route(method: string, path: string, body: SimRecord) {
    const snapshot = controllers.modules.meteo.snapshot();
    const supported = snapshot.ports.rs485 === true;
    const server = snapshot.rs485Server;
    const mode = server?.enabled ? 'server' : 'client';
    const now = uptimeMs();
    const activeLine = JSON.stringify([supported, mode, snapshot.rs485]);
    if (line !== activeLine || (probe && now < probe.startedAt)) {
      line = activeLine;
      counters.clear();
      probe = undefined;
    }

    if (probe?.response.pending) {
      if (probe.revision !== snapshot.revision) {
        Object.assign(probe.response, { pending: false, error: 'Настройки RS-485 изменились' });
      } else if (now - probe.startedAt >= 100) {
        const { address, register } = probe.response;
        const value = readModbusRegister(address, register);
        const row = counters.get(address) || {
          address,
          replies: 0,
          timeouts: 0,
          crcErrors: 0,
          exceptions: 0,
          otherErrors: 0,
          lastReplyAt: null,
        };
        if (value === null) row.timeouts++;
        else {
          row.replies++;
          row.lastReplyAt = now;
        }
        counters.set(address, row);
        Object.assign(probe.response, {
          pending: false,
          value,
          error: value === null ? 'Устройство Modbus не ответило' : '',
        });
      }
    }

    if (method === 'POST' && path === '/probe') {
      const { address, function: fn, register } = body || {};
      if (
        Object.keys(body || {})
          .sort()
          .join(',') !== 'address,function,register' ||
        !integer(address, 1, 247) ||
        ![3, 4].includes(fn) ||
        !integer(register, 0, 65535)
      )
        return failed(400, 'Укажите адрес 1–247, функцию 03 или 04 и регистр 0–65535');
      if (!supported || mode !== 'client')
        return failed(409, 'Проверочное чтение доступно на работающей шине в режиме CLIENT');
      if (probe?.response.pending)
        return failed(409, 'Дождитесь завершения текущего чтения RS-485');
      const response = {
        id: ++nextId,
        address,
        function: fn,
        register,
        pending: true,
        value: null,
        error: '',
      };
      probe = { response, revision: snapshot.revision, startedAt: now };
      return { status: 200, data: response };
    }
    if (method !== 'GET' || path !== '/diagnostics') return failed(404, 'Неизвестный путь RS-485');

    const words =
      mode === 'server' &&
      controllers.modbusServerRegisters({ address: server.address, register: 0, count: 32 });
    const channels = words
      ? server.channels.map(({ channel }: SimRecord) => ({
          channel,
          value: words[channel - 1] === 0x8000 ? null : words[channel - 1],
        }))
      : [];
    const addresses = [...counters.values()]
      .sort((a, b) => a.address - b.address)
      .map(({ lastReplyAt, ...row }) => ({
        ...row,
        lastReplyAgeMs: lastReplyAt === null ? null : Math.max(0, now - lastReplyAt),
      }));
    return {
      status: 200,
      data: {
        supported,
        mode,
        error: '',
        addresses,
        channels,
        ...(probe && { probe: probe.response }),
      },
    };
  }
  return { route };
}

module.exports = { createRs485DiagnosticsMock };
