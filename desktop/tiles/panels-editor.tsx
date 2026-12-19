/** Embed the local firmware UI in its own document without navigating to a remote site. */
import { useEffect, useRef, useState } from 'preact/hooks';
import { name, fullName } from '../../config/product.json';
import editor from '../../firmware/web/index.html';
import { api, ApiError } from './panel-bridge';
import type { PanelSession } from './panels';

type EditorWindow = Window & {
  panelApi(url: string, options: RequestInit): Promise<Response>;
  panelNotice(notice: { tone: string; text: string } | null): void;
  panelRetry(): void;
};

/** All requests are tied to the PLC selected when this frame was opened. */
function connect(
  frame: HTMLIFrameElement,
  deviceId: string,
  session: PanelSession,
  retry: () => void,
  irrigationRule?: string,
) {
  const page = frame.contentWindow as EditorWindow;
  const doc = page.document;
  const lifetime = new AbortController();
  const base = '/devices/' + encodeURIComponent(deviceId) + '/service';
  const prefix = '/api/v1' + base;
  page.panelRetry = retry;
  page.panelNotice = (notice) => {
    if (notice && !lifetime.signal.aborted) session.notify(notice.text, notice.tone === 'error');
  };
  page.panelApi = async (url, options) => {
    if (!url.startsWith(prefix + '/')) throw new Error('Недопустимый адрес PLC');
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
  if (irrigationRule !== undefined)
    page.location.hash = irrigationRule
      ? 'irrigation/' + encodeURIComponent(irrigationRule)
      : 'irrigation';
  const link = doc.createElement('link');
  link.rel = 'stylesheet';
  link.href = new URL('generated/panels-plc.css', document.baseURI).href;
  const script = doc.createElement('script');
  script.src = new URL('generated/panels-plc.js', document.baseURI).href;
  script.onerror = () => session.notify('Редактор PLC не загрузился.', true);
  doc.head.append(link, script);
  return () => lifetime.abort();
}

export function PLCEditor({
  deviceId,
  supported,
  session,
  irrigationRule,
}: {
  deviceId: string;
  supported: boolean;
  session: PanelSession;
  irrigationRule?: string;
}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [attempt, setAttempt] = useState(0);
  // Keep the editor mounted during a brief outage, preserving a user's draft.
  const [opened, setOpened] = useState(supported);
  useEffect(() => {
    if (supported) setOpened(true);
  }, [supported]);
  useEffect(() => {
    if (!opened || !ref.current) return;
    return connect(ref.current, deviceId, session, () => setAttempt((n) => n + 1), irrigationRule);
  }, [deviceId, session, attempt, irrigationRule, opened]);

  if (!opened) return <p role="status">Для этого PLC удалённая настройка пока недоступна.</p>;
  return (
    <iframe ref={ref} key={attempt} title="Настройки и диагностика PLC" class="home-plc-editor" />
  );
}
