/**
 * @file plc-network.ts
 * @brief Wired and wireless network settings.
 */
/** Reuse the firmware forms, live readings and validation inside the Home editor. */
import { addGroups } from './plc-groups';
import { setupRs485 } from './plc-rs485';
import './plc-network.css';

const byId = (id: string) => document.getElementById(id)!;
const check = (id: string) => byId(id).closest('label')!;

/** @brief Group related network fields. */
function box(className: string, ...children: Element[]) {
  const node = document.createElement('div');
  node.className = className;
  node.append(...children);
  return node;
}

/** @brief Render a heading for the selected network interface. */
function heading(text: string, icon: string) {
  const node = document.createElement('h3');
  node.className = 'icon-heading';
  const picture = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(picture.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + icon);
  picture.setAttribute('class', 'ui-icon');
  picture.setAttribute('aria-hidden', 'true');
  picture.append(use);
  node.append(picture, text);
  return node;
}

/** @brief Render current interface readings. */
function readings(...ids: string[]) {
  const list = document.createElement('dl');
  list.className = 'status-list';
  for (const id of ids) list.append(byId('status-' + id).parentElement!);
  return list;
}

/** @brief Summarize wireless connectivity. */
function wifiStatus() {
  const card = byId('wifi-status-card');
  const ap = box(
    'net-card',
    heading('Точка доступа', 'wifi'),
    card.querySelector('[data-wifi-mode=ap]')!,
    readings('ap-enabled', 'ap-ssid', 'ap-ip', 'ap-clients'),
  );
  const sta = box(
    'net-card',
    heading('Wi-Fi-клиент', 'link'),
    card.querySelector('[data-wifi-mode=sta]')!,
    readings('sta-connected', 'sta-ssid', 'sta-ip', 'sta-rssi'),
  );
  card.classList.remove('card');
  card.classList.add('net-columns');
  card.replaceChildren(byId('wifi-status-title'), ap, sta, byId('status-sta-error'));
  return card;
}

/** @brief Summarize wired connectivity. */
function ethernetStatus() {
  const card = byId('ethernet-status-title').closest('aside')!;
  const link = box(
    'net-card',
    heading('Проводное подключение', 'ethernet'),
    readings('ethernet-enabled', 'ethernet-link', 'ethernet-mac', 'ethernet-dhcp'),
  );
  const ip = box(
    'net-card',
    heading('Параметры сети', 'link'),
    readings('ethernet-ip', 'ethernet-netmask', 'ethernet-gateway', 'ethernet-dns'),
  );
  card.classList.remove('card');
  card.classList.add('net-columns');
  card.replaceChildren(byId('ethernet-status-title'), link, ip, byId('status-ethernet-error'));
  return card;
}

/** @brief Create a labeled network setting. */
function field(id: string) {
  return box('net-field', document.querySelector('label[for="' + id + '"]')!, byId(id));
}

// The first legend stays interactive when the firmware disables its fieldset.
/** @brief Build permitted network setting choices. */
function options(
  fields: HTMLElement,
  title: string,
  icon: string,
  toggle: string,
  ...columns: Element[]
) {
  const legend = document.createElement('legend');
  legend.append(box('net-title', heading(title, icon), check(toggle)));
  fields.classList.add('net-card');
  fields.replaceChildren(legend, box('net-columns', ...columns));
  return fields;
}

/** @brief Build the wireless configuration form. */
function wifiFields(mode: 'ap' | 'sta') {
  const ap = mode === 'ap';
  const fields = byId(mode + '-fields');
  check(mode + '-enabled').querySelector('span')!.textContent = ap
    ? 'Раздавать Wi-Fi'
    : 'Подключаться к сети';
  const name = field(mode + '-ssid');
  const network = ap
    ? box('net-inputs', name, field('ap-channel'), field('ap-ip'), field('ap-netmask'))
    : name;
  const security = box(
    'net-security',
    field(mode + '-password'),
    check(mode + '-open'),
    byId(mode + '-password-state'),
  );
  return options(
    fields,
    ap ? 'Точка доступа ПЛК' : 'Подключение к роутеру',
    ap ? 'wifi' : 'link',
    mode + '-enabled',
    network,
    security,
  );
}

/** @brief Connect fields to the selected interface. */
function setupInterface(kind: 'wifi' | 'ethernet') {
  const form = byId(kind + '-form');
  const wifi = kind === 'wifi';
  const actions = form.querySelector('.form-actions')!;
  const hint = form.querySelector(':scope > .hint')!;
  const toggle = check(kind + '-enabled');
  toggle.querySelector('span')!.textContent = wifi ? 'Радиомодуль' : 'Ethernet';
  toggle.classList.add('net-switch');
  if (wifi) {
    actions.prepend(readings('wifi-enabled'));
    hint.textContent = 'Настройки обоих режимов сохраняются вместе. Связь с ПЛК может прерваться.';
    actions.querySelector('button')!.textContent = 'Применить Wi-Fi';
  } else {
    hint.textContent = 'Смена IP-адреса или отключение Ethernet может прервать связь с ПЛК.';
  }
  actions.prepend(hint);
  form.className = 'config-form network-form';
  const groups = wifi
    ? addGroups(form, kind, 'Режимы Wi-Fi', [
        ['status', 'Состояние', wifiStatus()],
        ['ap', 'Точка доступа (AP)', wifiFields('ap')],
        ['sta', 'Wi-Fi-клиент (STA)', wifiFields('sta')],
      ])
    : addGroups(form, kind, 'Разделы Ethernet', [
        ['status', 'Состояние', ethernetStatus()],
        [
          'address',
          'IP и DHCP',
          options(
            byId('ethernet-static-fields'),
            'Адресация IPv4',
            'ethernet',
            'ethernet-dhcp',
            box('net-inputs', field('ethernet-ip'), field('ethernet-netmask')),
            box('net-inputs', field('ethernet-gateway'), field('ethernet-dns')),
          ),
        ],
      ]);
  groups.append(toggle);
  form.querySelectorAll(':scope > .section-title').forEach((title) => title.remove());
  byId('panel-' + kind).append(form);
}

/** @brief Initialize both PLC network interfaces. */
export function setupNetwork() {
  const panel = byId('panel-network');
  // Keep the firmware navigation handlers in charge of the active interface and polling.
  const grid = panel.querySelector<HTMLElement>('.network-grid')!;
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Сетевые интерфейсы');
  panel.prepend(grid);
  const buttons = Array.from(grid.querySelectorAll<HTMLButtonElement>('[data-network-target]'));
  for (const button of buttons) {
    button.setAttribute('aria-controls', 'panel-' + button.dataset.networkTarget);
  }
  byId('network-open-wifi').querySelector('.network-card-title')!.firstChild!.textContent = 'Wi-Fi';
  setupInterface('wifi');
  setupInterface('ethernet');
  setupRs485();

  const sync = () => {
    if (panel.hidden) return;
    const selected = buttons.find(
      (button) => !byId('panel-' + button.dataset.networkTarget).hidden,
    );
    if (!selected || selected.hidden || selected.disabled) {
      byId('network-open-wifi').click();
      return;
    }
    for (const button of buttons) button.setAttribute('aria-pressed', String(button === selected));
  };
  const observer = new MutationObserver(sync);
  for (const node of [panel, ...buttons, ...panel.querySelectorAll('[data-network-view]')])
    observer.observe(node, { attributes: true, attributeFilter: ['hidden', 'disabled'] });
  window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
}
