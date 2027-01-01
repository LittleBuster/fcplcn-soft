/**
 * @file archive.ts
 * @brief Работа с архивом локального хаба. Пароли передаются только в текущем запросе.
 */
import { api, ApiError, jsonBody } from '../../api';
import { apiBase } from '../../portal';

export const backupPath = '/system/backup';

export interface BackupStatus {
  transfer: boolean;
  recovery: boolean;
  busy: boolean;
  recordingsPath: string;
  recordingsReady: boolean;
  recordingsPaused: boolean;
  restoredAt?: string;
  error?: string;
}

export interface ArchivePreview {
  id: string;
  createdAt: string;
  version: string;
  plcs: number;
  cameras: number;
  screens: number;
  scenes: number;
  historyFrom?: string;
  historyTo?: string;
  requiredBytes: number;
  mqttHost: string;
  mqttPort: number;
  recordingsPath: string;
  cloud: boolean;
}

/** @brief Запрашивает выгрузку резервной копии хаба в ZIP. */
export async function exportZip(password: string, adminPassword: string, transfer: boolean) {
  const response = await fetch(apiBase + backupPath + '/export', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...jsonBody({ password, adminPassword, transfer }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ApiError(data?.error || 'Не удалось создать копию.', response.status);
  }
  const header = response.headers.get('Content-Disposition') || '';
  const filename = /filename="?([a-zA-Z0-9._-]+\.zip)"?/i.exec(header)?.[1];
  const archive = await response.blob();
  if (
    !archive.size ||
    archive.type.includes('application/json') ||
    archive.type.includes('text/html')
  )
    throw new Error('В ответе хаба нет архива. Проверьте состояние переноса.');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(archive);
  link.download = filename || 'hub-backup.zip';
  document.body.append(link);
  link.click();
  link.remove();
  // Браузеру нужно время на начало сохранения, в том числе в Safari.
  window.setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

/** @brief Проверяет выбранный архив перед подтверждением восстановления. */
export function previewZip(file: File, password: string, adminPassword: string) {
  return api<ArchivePreview>(backupPath + '/preview', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/zip',
      'X-Archive-Password': encodeURIComponent(password),
      'X-Admin-Password': encodeURIComponent(adminPassword),
    },
    body: file,
  });
}
