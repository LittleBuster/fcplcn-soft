/** @file Навигация и фильтры хаба; изменения страницы не затрагивают автоматику. */
import { useEffect, useState } from 'preact/hooks';
import type { ControllerKind } from '../../../shared/types.js';
import type { View } from '../app/types';
import type { SceneGroup } from '../features/scenes/types';
import { portal } from '../portal';

type PultSection = SceneGroup | 'cameras' | null;

const pultHashes: Record<NonNullable<PultSection>, string> = {
  instant: '#pult/scenes',
  scheduled: '#pult/scenes/scheduled',
  cameras: '#pult/cameras',
};

function pultSectionFromHash(): PultSection {
  if (window.location.hash === pultHashes.instant) return 'instant';
  if (window.location.hash === pultHashes.scheduled) return 'scheduled';
  if (window.location.hash === pultHashes.cameras) return 'cameras';
  return null;
}

function viewFromHash(): View {
  if (!portal && window.location.hash === '#new-devices') return 'new-devices';
  if (!portal && window.location.hash === '#system/backup') return 'backup';
  if (!portal && window.location.hash === '#system/backup/restore') return 'restore';
  if (window.location.hash === '#pult' || pultSectionFromHash() !== null) return 'pult';
  return window.location.hash === '#cameras' ? 'cameras' : 'overview';
}

/** Держит выбор PLC и фильтры отдельно от серверных данных. */
export function useHubNavigation(clearNotice: () => void) {
  const [view, setView] = useState<View>(viewFromHash);
  // Внешняя ссылка только открывает форму. Поиск запускается действием в панели хаба.
  const [scanOnOpen, setScanOnOpen] = useState(false);
  const [pultSection, setPultSection] = useState(pultSectionFromHash);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<ControllerKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [room, setRoom] = useState('all');
  const [configuration, setConfiguration] = useState<{
    id: string;
    irrigationRule?: string;
  } | null>(null);
  function setConfiguringId(id: string | null) {
    setConfiguration(id ? { id } : null);
  }

  function configureIrrigation(id: string, ruleId = '') {
    openDevice(id);
    setFilter('irrigation');
    setConfiguration({ id, irrigationRule: ruleId });
  }

  useEffect(() => {
    const followLink = () => {
      setConfiguringId(null);
      setSelectedId(null);
      setPultSection(pultSectionFromHash());
      setScanOnOpen(false);
      setView(viewFromHash());
      window.scrollTo({ top: 0, behavior: 'instant' });
    };
    window.addEventListener('hashchange', followLink);
    return () => window.removeEventListener('hashchange', followLink);
  }, []);

  /** Меняет раздел и закрывает выбранный PLC и его настройки. */
  function navigate(next: View) {
    setConfiguringId(null);
    setScanOnOpen(next === 'new-devices');
    setView(next);
    setPultSection(null);
    setSelectedId(null);
    window.history.replaceState(
      null,
      '',
      next === 'backup'
        ? '#system/backup'
        : next === 'restore'
          ? '#system/backup/restore'
          : next === 'pult' || next === 'cameras' || (next === 'new-devices' && !portal)
            ? `#${next}`
            : window.location.pathname + window.location.search,
    );
    window.scrollTo({ top: 0, behavior: 'instant' });
    clearNotice();
  }

  function selectPultSection(section: PultSection) {
    setPultSection(section);
    window.history.replaceState(null, '', section ? pultHashes[section] : '#pult');
    clearNotice();
  }

  /** Открывает PLC с общим фильтром модулей и возвращает страницу к началу. */
  function openDevice(id: string) {
    setConfiguringId(null);
    setSelectedId(id);
    setFilter('all');
    setView('devices');
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
    clearNotice();
    window.scrollTo({ top: 0, behavior: 'instant' });
  }

  return {
    view,
    scanOnOpen,
    selectedId,
    setSelectedId,
    filter,
    setFilter,
    query,
    setQuery,
    room,
    setRoom,
    configuringId: configuration?.id,
    irrigationRule: configuration?.irrigationRule,
    configureIrrigation,
    setConfiguringId,
    navigate,
    pultSceneGroup: pultSection === 'cameras' ? null : pultSection,
    pultCameras: pultSection === 'cameras',
    selectPultSection,
    openDevice,
  };
}

export type HubNavigation = ReturnType<typeof useHubNavigation>;
