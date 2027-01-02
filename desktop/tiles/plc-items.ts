/**
 * @file plc-items.ts
 * @brief Controller item lists and editor actions.
 */
/** Item tiles and single-item dialogs for the bundled PLC editor. Keep the firmware's
 * cards under their original grid: its renderer reconciles direct children by ID. */
import { h, render } from 'preact';
import { TankDiagram } from '../../hub/web/src/components/tank-diagram';
import { itemState } from './plc-item-state';
import { zoneCameraField } from './plc-zone-camera';
import './plc-items.css';

interface Model {
  id: string;
  title: string;
  singular: string;
  dirtyKey: string;
  baseBootId?: string;
  baseRevision: number | null;
  baseItems: string;
  draft: unknown;
  snapshot: unknown;
  fresh: boolean;
  loaded: boolean;
  noticeKind: string;
  notice: string;
  conflict: boolean;
}
interface Editor {
  renderTankArt(art: HTMLElement, level: number | null, levels: (boolean | null)[]): void;
  controllers: Model[];
  state: { dirty: Set<string>; controllersBusy: boolean; controllersLoadError: string };
  confirmAction(
    button: HTMLButtonElement,
    message: string,
    accept: string,
    danger?: boolean,
  ): Promise<boolean>;
  dirty(key: string, value: boolean): void;
  renderControllers(): void;
  acceptControllerSnapshot(model: Model, snapshot: unknown, replaceDraft: boolean): void;
  controllerNotice(model: Model, message: string, kind?: string): void;
}
const byId = (id: string) => document.getElementById(id)!;
const gear =
  '<svg class="ui-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-settings"/></svg>';
/** @brief Build an accessible control for one module action. */
function button(label: string, className: string, click: () => void) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = className;
  b.textContent = label;
  b.onclick = click;
  return b;
}

/** @brief Bind the item list and controller editor. */
export function setupItems(service: object, layout: (card: HTMLElement) => void) {
  const ui = service as Editor;
  ui.renderTankArt = (art, level, levels) => {
    render(h(TankDiagram, { id: art.id, level, levels }), art);
  };
  const target = window.panelItem;
  const tiles = new WeakMap<HTMLElement, ReturnType<typeof tile>>();
  const waiting = document.createElement('p');
  let active: HTMLElement | undefined;
  let afterRemoval: (() => void) | undefined;
  if (target) {
    document.documentElement.classList.add('direct-item');
    waiting.className = 'item-wait';
    waiting.setAttribute('role', 'status');
    waiting.textContent = 'Загружаем настройки элемента…';
    byId('app-view').before(waiting);
  }
  function checkpoint(model: Model) {
    return { dirty: ui.state.dirty.has(model.dirtyKey), draft: structuredClone(model.draft) };
  }
  function restore(model: Model, before: ReturnType<typeof checkpoint>) {
    if (!before.dirty && model.fresh && model.snapshot) {
      // Another operator might have saved new settings while this window was open.
      ui.acceptControllerSnapshot(model, model.snapshot, true);
    } else {
      model.draft = before.draft;
      ui.dirty(model.dirtyKey, before.dirty);
    }
    ui.renderControllers();
  }

  function tile(model: Model, card: HTMLElement) {
    layout(card);
    const grid = card.parentElement!;
    const preview = card.querySelector<HTMLElement>('.module-preview')!;
    const fields = card.querySelector<HTMLElement>('.module-fields')!;
    if (model.id === 'tanks') {
      // Keep focus order aligned with the two settings rows and the row of contact inputs.
      const levels = fields.querySelector('[data-tank-levels]')!;
      levels.before(
        fields.querySelector('[data-tank-field="fillLevel"]')!.closest('.module-field')!,
      );
    }
    const form = card.closest('form')!;
    const submit = byId(model.id + '-save') as HTMLButtonElement;
    const dialog = document.createElement('dialog');
    dialog.className = 'plc-item-editor';
    dialog.dataset.kind = model.id;
    const header = document.createElement('header');
    header.innerHTML = gear;
    const title = document.createElement('h2');
    const cancel = button('Отмена', 'button secondary', () => finish(false));
    cancel.dataset.itemCancel = '';
    const close = button('×', 'item-close', () => finish(false));
    close.setAttribute('aria-label', 'Закрыть настройки');
    header.append(title, close);
    const body = document.createElement('div');
    body.className = 'item-body';
    body.append(fields);
    const error = document.createElement('p');
    error.className = 'item-message';
    error.setAttribute('role', 'status');
    const footer = document.createElement('footer');
    const save = button('Сохранить', 'button primary', () => {
      if (camera?.changed && !ui.state.dirty.has(model.dirtyKey)) void saveCamera();
      else form.requestSubmit(submit);
    });
    save.dataset.itemSave = '';
    const remove = fields.querySelector<HTMLButtonElement>('.socket-card-header .socket-remove');
    if (remove) footer.append(remove);
    footer.append(cancel, save);
    dialog.append(header, body, error, footer);
    const face = button('', 'item-face', () => {
      const { action } = itemState(model.id, card);
      if (action) action.click();
      else open();
    });
    face.dataset.itemAction = '';
    const name = document.createElement('strong');
    const detail = document.createElement('span');
    face.append(name);
    const temperature = model.id === 'thermostats' ? document.createElement('span') : null;
    if (temperature) {
      temperature.dataset.itemTemperature = '';
      face.append(temperature);
    }
    face.append(detail);
    const settings = button('', 'item-settings', () => open());
    settings.innerHTML = gear;
    settings.setAttribute('aria-haspopup', 'dialog');
    card.append(dialog, face, settings);
    card.classList.add('item-tile');
    preview.inert = true;
    let before: ReturnType<typeof checkpoint> | undefined;
    let saving = false;
    let camera: ReturnType<typeof zoneCameraField>;
    let savingCamera = false;
    let plcSaved = false;
    let closing = false;
    let isNew = false;
    let changed = false;
    let nextCard: Element | null = null;

    async function saveCamera() {
      if (!camera || savingCamera) return;
      savingCamera = body.inert = footer.inert = true;
      if (target) window.panelItemBusy(true);
      update();
      const saved = await camera.save(plcSaved);
      savingCamera = body.inert = footer.inert = false;
      if (target) window.panelItemBusy(false);
      if (saved) finish(true);
      else update();
    }

    function finish(saved: boolean) {
      if (closing || saving || savingCamera) return;
      closing = true;
      active = undefined;
      dialog.close();
      camera?.close();
      camera = undefined;
      preview.inert = true;
      card.prepend(preview);
      if (!saved && changed && before) {
        // No other item is editable while the dialog is modal. Keep sibling drafts
        // and never roll back a newer confirmed snapshot or its revision.
        ui.controllerNotice(model, '');
        restore(model, before);
      }
      before = undefined;
      if (target) window.panelItemClose(saved || plcSaved);
      else if (card.isConnected) settings.focus({ preventScroll: true });
      closing = false;
    }

    function open(initial?: ReturnType<typeof checkpoint>) {
      if (dialog.open || ui.state.controllersBusy) return;
      active = card;
      isNew = !!initial;
      before = initial ?? checkpoint(model);
      changed = isNew;
      const item = itemState(model.id, card);
      plcSaved = false;
      if (model.id === 'security') camera = zoneCameraField(fields, item.id, update);
      title.textContent = isNew ? 'Новый элемент · ' + model.title : item.name;
      dialog.setAttribute('aria-label', 'Настройки · ' + title.textContent);
      error.textContent = '';
      // This is a settings preview. Valve commands remain separate, explicit buttons.
      preview.inert = false;
      if (item.action) item.action.inert = true;
      body.prepend(preview);
      if (remove) remove.hidden = isNew;
      dialog.showModal();
      update();
      fields
        .querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled)')
        ?.focus({ preventScroll: true });
    }
    function edited(event?: Event) {
      if ((event?.target as Element | undefined)?.matches('[data-security-camera]')) return;
      changed = true;
    }
    fields.addEventListener('input', edited);
    fields.addEventListener('change', edited);
    fields.addEventListener('click', (event) => {
      if ((event.target as Element).closest('button')) edited();
    });
    dialog.oncancel = (event) => {
      event.preventDefault();
      finish(false);
    };
    // Stop the original click before awaiting Home's modal. Only the approved click
    // reaches the firmware's existing removal handler and the save listener below.
    let removing = false;
    remove?.addEventListener(
      'click',
      async (event) => {
        if (removing) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const button = event.currentTarget as HTMLButtonElement;
        const editing = before;
        // A poll can replace a clean draft while the dialog is open, even with identical items.
        const { baseBootId, baseRevision, baseItems } = model;
        if (!editing || ui.state.controllersBusy || model.conflict || !model.fresh) return;
        if (
          !(await ui.confirmAction(
            button,
            `Удалить «${itemState(model.id, card).name}»? Изменения настроек модуля сразу сохранятся на ПЛК.`,
            'Удалить',
            true,
          )) ||
          before !== editing ||
          active !== card ||
          card.parentElement !== grid ||
          ui.state.controllersBusy ||
          model.conflict ||
          !model.fresh ||
          savingCamera
        )
          return;
        if (
          model.baseBootId !== baseBootId ||
          model.baseRevision !== baseRevision ||
          model.baseItems !== baseItems
        ) {
          const reason =
            model.baseBootId !== baseBootId ? 'ПЛК перезапущен.' : 'Настройки изменились.';
          ui.controllerNotice(model, reason + ' Проверьте элемент перед удалением.', 'error');
          update();
          return;
        }
        nextCard = card.nextElementSibling;
        removing = true;
        try {
          button.click();
        } finally {
          removing = false;
        }
      },
      true,
    );
    remove?.addEventListener('click', () => {
      if (!ui.state.dirty.has(model.dirtyKey)) return;
      dialog.close();
      camera?.close();
      camera = undefined;
      active = undefined;
      preview.inert = true;
      card.prepend(preview);
      if (target) window.panelItemBusy(true);
      afterRemoval = () => {
        const saved = !ui.state.dirty.has(model.dirtyKey);
        if (!saved && before) {
          if (!card.isConnected)
            grid.insertBefore(card, nextCard?.parentElement === grid ? nextCard : null);
          restore(model, before);
        }
        before = undefined;
        nextCard = null;
        if (target) {
          window.panelItemBusy(false);
          if (saved) window.panelItemClose(true);
        }
      };
      if (!submit.disabled) form.requestSubmit(submit);
      sync();
    });
    function update() {
      const item = itemState(model.id, card);
      const label = item.name || model.singular;
      if (name.textContent !== label) name.textContent = label;
      if (temperature && temperature.textContent !== item.temperature)
        temperature.textContent = item.temperature ?? '';
      const value =
        [item.detail, item.humidity].filter(Boolean).join(' · ') ||
        (item.action ? 'Нет данных' : 'Настроить');
      if (detail.textContent !== value) {
        if (item.humidity) {
          const reading = document.createElement('b');
          reading.dataset.itemHumidity = '';
          reading.textContent = item.humidity;
          detail.replaceChildren(item.detail ? item.detail + ' · ' : '', reading);
        } else detail.textContent = value;
      }
      settings.dataset.itemSettings = item.id;
      settings.title = 'Настройки · ' + label;
      settings.setAttribute('aria-label', settings.title);
      settings.disabled = ui.state.controllersBusy || !model.loaded;
      face.setAttribute('aria-label', [label, item.temperature, value].filter(Boolean).join(' · '));
      face.disabled = item.action ? item.action.disabled : settings.disabled;
      if (item.action)
        face.setAttribute('aria-pressed', item.action.getAttribute('aria-pressed') || 'mixed');
      card.classList.toggle('item-active', item.active);
      if (!dialog.open || closing) return;
      // Keep warnings and distinct status details, without repeating the preview title.
      if (model.id === 'thermostats') {
        const caption = preview.querySelector('.controller-visual-caption')?.textContent;
        for (const status of preview.querySelectorAll<HTMLElement>(
          '.thermostat-enabled-hint,.thermostat-status',
        ))
          status.hidden = status.textContent === caption;
      }
      if (model.id === 'meteo') {
        const badge = preview.querySelector<HTMLElement>('[data-meteo-status]')!;
        const issue = fields.querySelector<HTMLElement>('.field-error');
        badge.hidden = !!issue && !issue.hidden && issue.textContent === badge.textContent;
      }
      const writing = submit.getAttribute('aria-busy') === 'true';
      const dirty = ui.state.dirty.has(model.dirtyKey);
      if (saving !== writing) {
        saving = writing;
        if (!writing && !dirty && camera?.changed) {
          // A new zone must exist on the PLC before it can have a hub binding.
          // If the second write fails, retry only the binding and retain the saved PLC revision.
          plcSaved = true;
          before = checkpoint(model);
          changed = false;
          if (remove) remove.hidden = false;
          void saveCamera();
          return;
        }
        if (target) window.panelItemBusy(writing);
        if (!writing && !dirty) {
          finish(true);
          return;
        }
      }
      const busy = writing || savingCamera;
      camera?.refresh(busy || ui.state.controllersBusy);
      save.disabled =
        busy ||
        model.conflict ||
        !model.fresh ||
        (camera?.changed && !dirty ? ui.state.controllersBusy : submit.disabled);
      if (remove && (model.conflict || !model.fresh)) remove.disabled = true;
      save.textContent = busy
        ? 'Сохраняем…'
        : before?.dirty
          ? 'Сохранить весь модуль'
          : 'Сохранить';
      cancel.disabled = close.disabled = busy;
      const message = model.conflict
        ? 'Настройки ПЛК изменились. Закройте окно и загрузите актуальные данные.'
        : model.noticeKind === 'error'
          ? model.notice
          : ui.state.controllersLoadError || camera?.error || '';
      if (error.textContent !== message) error.textContent = message || '';
    }
    return { update, open };
  }

  const watch = new MutationObserver(sync);
  const grids = Array.from(
    document.querySelectorAll<HTMLElement>('#panel-controllers .socket-grid'),
  ).map((grid) => {
    const model = ui.controllers.find((entry) => entry.id + '-form' === grid.closest('form')!.id)!;
    const add = byId(grid.id.replace(/-items$/, '-add'));
    watch.observe(byId(model.id + '-save'), { attributes: true, attributeFilter: ['aria-busy'] });
    watch.observe(grid, { childList: true });
    add.addEventListener(
      'click',
      () => {
        const count = grid.childElementCount;
        const before = checkpoint(model);
        add.addEventListener(
          'click',
          () => {
            if (grid.childElementCount <= count) return;
            sync();
            tiles.get(grid.lastElementChild as HTMLElement)?.open(before);
          },
          { once: true },
        );
      },
      true,
    );
    return { grid, model };
  });
  function sync() {
    if (afterRemoval) {
      if (ui.state.controllersBusy) return;
      const done = afterRemoval;
      afterRemoval = undefined;
      done();
      if (target) return;
    }
    for (const { grid, model } of grids) {
      for (const card of Array.from(grid.children) as HTMLElement[]) {
        if (!tiles.has(card)) tiles.set(card, tile(model, card));
        tiles.get(card)!.update();
      }
      if (!target || active?.isConnected || target.kind !== model.id) continue;
      waiting.hidden = false;
      if (!model.loaded || !model.fresh || ui.state.controllersBusy) {
        waiting.textContent = ui.state.controllersLoadError || 'Загружаем настройки элемента…';
        continue;
      }
      const selected = (Array.from(grid.children) as HTMLElement[]).find(
        (card) => itemState(model.id, card).id === target.id,
      );
      if (!selected) {
        waiting.textContent = 'Элемент больше не найден на ПЛК. Обновите список устройств.';
        continue;
      }
      waiting.hidden = true;
      byId(model.id + '-open').click();
      if (model.id === 'security')
        document.querySelector<HTMLButtonElement>('[data-security-group=sensors]')?.click();
      tiles.get(selected)!.open();
    }
  }
  window.addEventListener('pagehide', () => watch.disconnect(), { once: true });
}
