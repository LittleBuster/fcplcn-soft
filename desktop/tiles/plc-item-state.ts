/**
 * @file plc-item-state.ts
 * @brief Presentation of live PLC controller values.
 */
/** Read the firmware editor's live controls, including draft names and its freshness checks. */
const fields: Record<string, string> = {
  sockets: 'socket',
  lights: 'light',
  thermostats: 'thermostat',
  irrigation: 'irrigation',
  tanks: 'tank',
  meteo: 'meteo',
  buttons: 'button',
  power: 'power',
  security: 'security',
  leaks: 'leak',
};

interface ItemState {
  id: string;
  name: string;
  detail: string;
  temperature?: string;
  humidity?: string;
  active: boolean;
  action?: HTMLButtonElement;
}

/** @brief Resolve the status shown on a controller tile. */
export function itemState(kind: string, card: HTMLElement): ItemState {
  const text = (selector: string) => card.querySelector(selector)?.textContent?.trim() || '';
  const value = (selector: string) =>
    card.querySelector<HTMLInputElement | HTMLSelectElement>(selector)?.value.trim() || '';
  const join = (...parts: string[]) => parts.filter(Boolean).join(' · ');
  if (card.hasAttribute('data-leak-sensor-id')) {
    return {
      id: card.dataset.leakSensorId!,
      name: value('[data-leak-sensor-field="name"]') || text('legend'),
      detail: text('[data-leak-sensor-state]'),
      active: Boolean(card.querySelector('[data-leak-sensor-state].state-on')),
    };
  }
  const visual = card.querySelector<HTMLElement>('.controller-visual');
  const caption = text('.controller-visual-caption');
  const active = visual?.dataset.state === 'on';
  if (kind === 'heating' || card.classList.contains('heating-thermostat')) {
    const output = card.querySelector('#heating-boiler-visual, #heating-pump-visual');
    if (output) {
      const boiler = output.id === 'heating-boiler-visual';
      return {
        id: boiler ? 'boiler' : 'pump',
        name: boiler ? 'Котёл' : 'Насос тёплого пола',
        detail: text('.controller-visual-detail') || caption,
        active,
      };
    }
    const thermostat = card.querySelector('select');
    return {
      id: thermostat?.value || thermostat?.id || '',
      name: text('[data-heating-thermostat-name]') || 'Новый термостат',
      detail: join(text('[data-thermostat-temperature].has-value'), caption),
      active,
    };
  }

  const key = fields[kind];
  const id = card.dataset[key + 'Id'] || '';
  const name = value(`[data-${key}-field="name"]`) || id;
  let detail = caption;
  let humidity: string | undefined;
  if (kind === 'meteo') {
    humidity = text('.meteo-humidity:not([hidden]) [data-meteo-humidity].has-value');
    detail = text('[data-meteo-temperature].has-value');
    if (!detail && !humidity) detail = text('[data-meteo-status]');
  } else if (kind === 'tanks') {
    const level = text('[data-tank-percentage]');
    detail = join(level === '—' ? '' : level, text('[data-tank-status]'));
  } else if (kind === 'power') {
    detail = text('.power-status') || caption;
  } else if (kind === 'leaks') {
    detail = join(caption, text('[data-leak-valve]'));
  }

  // Only delegate to the original per-item toggle. Never infer a command from a relay,
  // an alarm, a valve button or the containing module's enabled state.
  const action =
    visual instanceof HTMLButtonElement &&
    visual.matches(
      '[data-socket-toggle], [data-light-toggle], [data-thermostat-enabled], [data-tank-enabled], [data-irrigation-enabled]',
    )
      ? visual
      : undefined;
  const temperature =
    kind === 'thermostats'
      ? text('[data-thermostat-temperature].has-value').replace('.', ',') || '— °C'
      : undefined;
  return { id, name, detail, temperature, humidity, active, action };
}
