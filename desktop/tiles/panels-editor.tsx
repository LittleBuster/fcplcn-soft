/**
 * @file panels-editor.tsx
 * @brief Embedded PLC editor and its session bridge.
 */
/** Embed the local firmware UI in its own document without navigating to a remote site. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { name, fullName } from '../../config/product.json';
import editor from '../../firmware/web/index.html';
import { api, ApiError, canConfigure, jsonBody } from './panel-bridge';
import type { CameraSecurityBindings } from '../../hub/shared/cameras';
import type { ZoneCameraApi } from './plc-zone-camera';
import type { Notice } from '../../hub/web/src/app/types';

type EditorWindow = Window & {
  panelApi(url: string, options: RequestInit): Promise<Response>;
  panelNotice(notice: Notice | null): void;
  panelRetry(): void;
  panelFirmware(): void;
  panelBackup(): Promise<string>;
  panelZoneCameras?: ZoneCameraApi;
  panelItem?: { kind: string; id: string };
  panelItemClose(saved: boolean): void;
  panelItemBusy(busy: boolean): void;
};

export type PLCSection = 'heating' | 'irrigation' | `irrigation/${string}`;

interface EditorActions {
  onNotice: EditorWindow['panelNotice'];
  onFirmware: EditorWindow['panelFirmware'];
  onBackup: EditorWindow['panelBackup'];
  itemTarget?: EditorWindow['panelItem'];
  onItemClose?: EditorWindow['panelItemClose'];
  onItemBusy?: EditorWindow['panelItemBusy'];
  onCameraSaved?: (bindings: CameraSecurityBindings) => void;
}

/** All requests are tied to the PLC selected when this frame was opened. */
function connect(
  frame: HTMLIFrameElement,
  deviceId: string,
  actions: { current: EditorActions },
  retry: () => void,
  section?: PLCSection,
) {
  const page = frame.contentWindow as EditorWindow;
  const doc = page.document;
  const lifetime = new AbortController();
  const device = '/devices/' + encodeURIComponent(deviceId);
  const base = device + '/service';
  const prefix = '/api/v1' + base;
  const target = actions.current.itemTarget;
  if (target) page.panelItem = { kind: target.kind, id: target.id };
  // Camera assignments belong to the hub. Never include them in the PLC configuration.
  if (canConfigure && (!target || target.kind === 'security')) {
    page.panelZoneCameras = async (change) => {
      if (target && change && change.zoneId !== target.id) throw new Error('Неверный датчик.');
      const bindings = await api<CameraSecurityBindings>(device + '/security/cameras', {
        signal: lifetime.signal,
        ...(change && { method: 'PUT', ...jsonBody(change) }),
      });
      if (change && !lifetime.signal.aborted) actions.current.onCameraSaved?.(bindings);
      return bindings;
    };
  }
  page.panelItemClose = (saved) => {
    if (!lifetime.signal.aborted) actions.current.onItemClose?.(saved);
  };
  page.panelItemBusy = (busy) => {
    if (!lifetime.signal.aborted) actions.current.onItemBusy?.(busy);
  };
  page.panelRetry = retry;
  page.panelNotice = (notice) => {
    if (!lifetime.signal.aborted) actions.current.onNotice(notice);
  };
  page.panelFirmware = () => {
    if (!lifetime.signal.aborted) actions.current.onFirmware();
  };
  page.panelBackup = async () => {
    lifetime.signal.throwIfAborted();
    return actions.current.onBackup();
  };
  page.panelApi = async (url, options) => {
    if (!url.startsWith(prefix + '/')) throw new Error('Недопустимый адрес PLC');
    // The local firmware form requests its own status on every visit to System.
    // Home uses only the cloud updater and never sends this background request.
    if (url === prefix + '/firmware') throw new Error('Обновление доступно через облако.');
    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal;
    try {
      const result = await api(base + url.slice(prefix.length), { ...options, signal });
      if (url === prefix + '/user' && options.method === 'POST') retry();
      return Response.json(result);
    } catch (error) {
      if (!(error instanceof ApiError) || !error.status) throw error;
      return Response.json({ error: error.message }, { status: error.status });
    }
  };

  // Only install the bundled body. Discard standalone scripts, root-relative URLs and metadata.
  const source = new DOMParser().parseFromString(editor, 'text/html');
  doc.documentElement.lang = 'ru';
  doc.documentElement.dataset.fcplcnHubEmbedded = 'true';
  doc.body.replaceWith(doc.importNode(source.body, true));
  for (const element of doc.querySelectorAll<HTMLElement>('[data-product-text]'))
    element.textContent = element.dataset.productText === 'name' ? name : fullName;
  for (const [key, content] of [
    ['fcplcn-hub-embedded', 'true'],
    ['fcplcn-api-base', prefix],
  ]) {
    const meta = doc.createElement('meta');
    meta.name = key;
    meta.content = content;
    doc.head.append(meta);
  }
  if (section) page.location.hash = section;
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('generated/panels-plc.css', document.baseURI).href;
  const script = doc.createElement('script');
  script.src = new URL('generated/panels-plc.js', document.baseURI).href;
  script.onerror = () =>
    page.panelNotice({ text: 'Не удалось загрузить редактор ПЛК.', tone: 'error' });
  doc.head.append(link, script);
  return () => lifetime.abort();
}

/** @brief Host the PLC interface in a dedicated frame. */
export function PLCEditor({
  deviceId,
  supported,
  section,
  ...actions
}: EditorActions & {
  deviceId: string;
  supported: boolean;
  section?: PLCSection;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  // A new callback from the live snapshot must not reload the iframe or clear its forms.
  const latest = useRef(actions);
  latest.current = actions;
  const [attempt, setAttempt] = useState(0);
  // Keep the editor mounted during a brief outage, preserving a user's draft.
  const [opened, setOpened] = useState(supported);
  useEffect(() => {
    if (supported) setOpened(true);
  }, [supported]);
  useEffect(() => {
    if (!opened || !ref.current) return;
    return connect(ref.current, deviceId, latest, () => setAttempt((n) => n + 1), section);
  }, [deviceId, attempt, section, opened]);

  if (!opened) return <p role="status">Для этого PLC удалённая настройка пока недоступна.</p>;
  return (
    <iframe ref={ref} key={attempt} title="Настройки и диагностика PLC" class="home-plc-editor" />
  );
}
