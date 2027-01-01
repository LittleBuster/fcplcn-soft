/**
 * @file reports.cts
 * @brief Native export of dashboard reports.
 */
'use strict';
const { writeFile }: typeof import('node:fs/promises') = require('node:fs/promises');
const { join }: typeof import('node:path') = require('node:path');
const { randomUUID }: typeof import('node:crypto') = require('node:crypto');

/** @brief Quote a CSV cell for spreadsheet import. */
function cell(v: unknown) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v !== 'string' || v.length > 512) throw Error('Invalid cell');
  const text = v.replace(/[\x00-\x1f]/g, ' ');
  const safe = /^[\s\u200B]*[=@+\-]/u.test(text) ? "'" + text : text;
  return '"' + safe.replaceAll('"', '""') + '"';
}
/** @brief Serialize report rows using the export delimiter. */
function csv(rows: unknown[][]) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 150000)
    throw Error('Invalid report size');
  const lines = ['\ufeffИсточник;Начало (UTC);Конец (UTC);Показатель;Значение'];
  let size = 0;
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 5) throw Error('Invalid row');
    const line = row.map(cell).join(';');
    size += Buffer.byteLength(line);
    if (size > 24 * 1024 * 1024) throw Error('Report too large');
    lines.push(line);
  }
  return lines.join('\r\n') + '\r\n';
}
/** @brief Save the report in the downloads folder. */
async function saveReport(directory: string, rows: unknown[][], product: string) {
  const filename =
    product +
    '-Home-' +
    new Date().toISOString().slice(0, 10) +
    '-' +
    randomUUID().slice(0, 8) +
    '.csv';
  await writeFile(join(directory, filename), csv(rows), { flag: 'wx', mode: 0o600 });
  return filename;
}
module.exports = { saveReport, csv };
