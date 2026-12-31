/**
 * @file use-hub-navigation.ts
 * @brief Навигация и фильтры хаба; изменения страницы не затрагивают автоматику.
 */
import { useEffect, useState } from 'preact/hooks';
import type { DeviceModuleKind } from '../model';
import { isSystemPage, systemPages, type View } from '../app/types';
import type { SceneGroup } from '../features/scenes/types';
import { portal } from '../portal';

type PultSection = SceneGroup | 'cameras' | null;

const pultHashes: Record<NonNullable<PultSection>, string> = {
  instant: '#pult/scenes',
  scheduled: '#pult/scenes/scheduled',
  cameras: '#pult/cameras',
};

/** @brief Определяет раздел пульта по фрагменту адреса. */
function pultSectionFromHash(): PultSection {
  if (window.location.hash === pultHashes.instant) return 'instant';
  if (window.location.hash === pultHashes.scheduled) return 'scheduled';
  if (window.location.hash === pultHashes.cameras) return 'cameras';
  return null;
}

/** @brief Выбирает доступный экран для адреса локального хаба или портала. */
function viewFromHash(): View {
  if (!portal && window.location.hash === '#new-devices') return 'new-devices';
  if (!portal) {
    for (const page of Object.keys(systemPages) as (keyof typeof systemPages)[]) {
      if (window.location.hash === systemPages[page]) return page;
    }
  }
  if (window.location.hash === '#pult' || pultSectionFromHash() !== null) return 'pult';
  return window.location.hash === '#cameras' ? 'cameras' : 'overview';
}

/** @brief Держит выбор PLC и фильтры отдельно от серверных данных. */
export function useHubNavigation(clearNotice: () => void) {
  const [view, setView] = useState<View>(viewFromHash);
  // Внешняя ссылка только открывает форму. Поиск запускается действием в панели хаба.
  const [scanOnOpen, setScanOnOpen] = useState(false);
  const [pultSection, setPultSection] = useState(pultSectionFromHash);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<DeviceModuleKind | 'all'>('all');
  const [query, setQuery] = useState('');
  const [room, setRoom] = useState('all');
  const [configuration, setConfiguration] = useState<{
    id: string;
    irrigationRule?: string;
  } | null>(null);
  /** @brief Открывает настройки указанного ПЛК либо закрывает редактор. */
  function setConfiguringId(id: string | null) {
    setConfiguration(id ? { id } : null);
  }

  /** @brief Переходит сразу к выбранному правилу полива на указанном ПЛК. */
  function configureIrrigation(id: string, ruleId = '') {
    openDevice(id);
    setFilter('irrigation');
    setConfiguration({ id, irrigationRule: ruleId });
  }

  useEffect(() => {
    /** @brief Синхронизирует активный экран с изменением адреса в браузере. */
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

  /** @brief Меняет раздел и закрывает выбранный PLC и его настройки. */
  function navigate(next: View) {
    setConfiguringId(null);
    setScanOnOpen(next === 'new-devices');
    setView(next);
    setPultSection(null);
    setSelectedId(null);
    window.history.replaceState(
      null,
      '',
      isSystemPage(next)
        ? systemPages[next]
        : next === 'pult' || next === 'cameras' || (next === 'new-devices' && !portal)
          ? `#${next}`
          : window.location.pathname + window.location.search,
    );
    window.scrollTo({ top: 0, behavior: 'instant' });
    clearNotice();
  }

  /** @brief Запоминает текущий раздел пульта в адресе страницы. */
  function selectPultSection(section: PultSection) {
    setPultSection(section);
    window.history.replaceState(null, '', section ? pultHashes[section] : '#pult');
    clearNotice();
  }

  /** @brief Открывает PLC с общим фильтром модулей и возвращает страницу к началу. */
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
