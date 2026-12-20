// Источники используют UTC. Складываем только подтверждённые отрезки внутри окна.
export function spans(input, from, to) {
  const ranges = [];
  for (const entry of input) {
    const start = Math.max(from, Date.parse(entry.from)),
      end = Math.min(to, Date.parse(entry.to));
    if (start < end && typeof entry.value === 'boolean')
      ranges.push({ start, end, value: entry.value });
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const row of ranges) {
    const last = merged.at(-1);
    if (last && last.end >= row.start && last.value === row.value) {
      last.end = Math.max(last.end, row.end);
      continue;
    }
    if (last) row.start = Math.max(last.end, row.start);
    if (row.end > row.start) merged.push(row);
  }
  return merged;
}
export function line(label, points, field, gap) {
  return {
    label,
    gap,
    points: points
      .map((p) => [Date.parse(p.at || p.hour), typeof field === 'function' ? field(p) : p[field]])
      .filter(([t]) => Number.isFinite(t))
      .sort((a, b) => a[0] - b[0]),
  };
}
function lane(label, history, values, kind) {
  const from = Date.parse(history.from),
    to = Date.parse(history.to);
  const parts = spans(values, from, to);
  const active = parts.filter((p) => p.value);
  const duration = (rows) => rows.reduce((sum, p) => sum + p.end - p.start, 0);
  return {
    label,
    kind,
    from,
    to,
    parts,
    active: duration(active),
    count: active.length,
    observed: duration(parts),
  };
}
export function report(data, device) {
  const { controller: kind, name } = device;
  const label = device.room && device.room !== name ? device.room + ' · ' + name : name;
  const series = [],
    lanes = [],
    totals = [];
  const samples = data.points ?? [];
  const state = (title, key) =>
    lanes.push(
      lane(
        title,
        data,
        data.intervals.map((i) => ({ ...i, value: i[key] })),
        'on',
      ),
    );
  if (kind === 'runtime') {
    const from = Date.parse(data.from),
      to = Date.parse(data.to);
    if (!(from < to)) throw Error('Неверные границы периода');
    const names = { lights: 'Свет', sockets: 'Розетка', irrigation: 'Полив', tanks: 'Насос бака' };
    for (const {
      kind,
      id,
      name,
      onMs: active,
      observedMs: observed,
      starts: count,
    } of data.outputs) {
      if (
        !Object.hasOwn(names, kind) ||
        ![active, observed, count].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        active > observed ||
        observed > to - from
      )
        throw Error('Неверные данные наработки');
      totals.push({
        label: [device.deviceName, names[kind], name || id].join(' · '),
        active,
        observed,
        count,
        from,
        to,
      });
    }
  } else if (kind === 'power') {
    const count = Math.max(
      device.phasePresent.length,
      ...data.intervals.map((row) => row.phases.length),
    );
    for (let i = 0; i < count; ++i) {
      lanes.push(
        lane(
          label + ' · L' + (i + 1),
          data,
          data.intervals.map((p) => ({
            ...p,
            value: typeof p.phases[i] === 'boolean' ? !p.phases[i] : null,
          })),
          'cut',
        ),
      );
    }
  } else if (kind === 'connection') {
    for (const plc of data.devices) {
      const events = data.outages.filter((o) => o.deviceId === plc.id);
      lanes.push(
        lane(
          plc.name,
          data,
          events.map((o) => ({ from: o.offlineAt, to: o.onlineAt ?? data.to, value: true })),
          'offline',
        ),
      );
    }
  } else if (kind === 'heating') {
    for (const [key, title] of [
      ['boilerSupplyC', 'Подача котла'],
      ['boilerReturnC', 'Обратка котла'],
      ['pumpSupplyC', 'Подача насоса'],
      ['pumpReturnC', 'Обратка насоса'],
    ])
      series.push(line(device.deviceName + ' · ' + title, samples, key, data.sampleIntervalMs * 2));
    for (const circuit of data.circuits)
      series.push(
        line(
          device.deviceName + ' · ' + circuit.name,
          samples,
          (p) => p.floor?.find((c) => c.id === circuit.id)?.temperatureC,
          data.sampleIntervalMs * 2,
        ),
      );
    state(device.deviceName + ' · Котёл', 'boilerOn');
    state(device.deviceName + ' · Насос', 'pumpOn');
  } else {
    series.push(line(label, samples, 'temperatureC', kind === 'meteo' ? 5400000 : 7200000));
    if (kind === 'thermostats') state(label, 'relayOn');
  }
  return {
    series: series.filter((s) => s.points.some((p) => Number.isFinite(p[1]))),
    lanes,
    totals,
    truncated: data.truncated,
  };
}
export function duration(ms) {
  const min = Math.floor(ms / 60000);
  if (min < 1) return Math.round(ms / 1000) + ' с';
  return min >= 60 ? Math.floor(min / 60) + ' ч ' + (min % 60) + ' мин' : min + ' мин';
}
export const meanings = {
  on: ['Выключено', 'Включено'],
  cut: ['Есть питание', 'Нет питания'],
  offline: ['', 'Нет связи'],
};
export function records({ series, lanes, totals = [] }) {
  const rows = [];
  const at = (t) => new Date(t).toISOString();
  for (const data of series)
    for (const [t, value] of data.points)
      rows.push([data.label, at(t), '', 'Температура, °C', Number.isFinite(value) ? value : '']);
  for (const data of lanes) {
    if (data.kind === 'offline')
      rows.push([data.label, at(data.from), at(data.to), 'Потеря связи, с', data.active / 1000]);
    for (const part of data.parts)
      rows.push([
        data.label,
        at(part.start),
        at(part.end),
        'Состояние',
        meanings[data.kind][Number(part.value)],
      ]);
  }
  for (const d of totals) {
    const scope = [d.label, at(d.from), at(d.to)];
    rows.push(
      [...scope, 'В работе, с', d.observed ? d.active / 1000 : ''],
      [...scope, 'Данные за, с', d.observed / 1000],
      [...scope, 'Включений', d.observed ? d.count : ''],
    );
  }
  return rows;
}
