/** @file Leak protection zones, exclusive local inputs and confirmed valve control. */
const maxSensors = 16;
const idPattern = /^[a-zA-Z0-9_-]{1,32}$/;
const validId = (id) => typeof id === 'string' && idPattern.test(id);
const validRevision = (value) => Number.isInteger(value) && value >= 1 && value <= 0xffffffff;

export function leakSettings(items) {
  return items.map(({ id, name, relayId, sensors }) => ({
    id,
    name,
    relayId,
    sensors: sensors.map(({ id, name, inputId, contact }) => ({
      id,
      name: name.trim(),
      inputId,
      contact,
    })),
  }));
}

export function validLeakItem(item) {
  return Boolean(
    item &&
    validId(item.id) &&
    typeof item.name === 'string' &&
    typeof item.relayId === 'string' &&
    Array.isArray(item.sensors) &&
    item.sensors.length >= 1 &&
    item.sensors.length <= maxSensors &&
    item.sensors.every(
      (sensor) =>
        sensor &&
        validId(sensor.id) &&
        typeof sensor.name === 'string' &&
        typeof sensor.inputId === 'string' &&
        (sensor.contact === 'no' || sensor.contact === 'nc'),
    ) &&
    new Set(item.sensors.map(({ id }) => id)).size === item.sensors.length,
  );
}

export const leakSensorOwner = (zoneId, sensorId) => `${zoneId}/${sensorId}`;

export function createLeaksUI(context) {
  const { state, hardwareElement: element } = context;
  const savedZone = (model, item) => model.snapshot?.items.find(({ id }) => id === item.id);
  const sameSensor = (left, right) =>
    right && left.inputId === right.inputId && left.contact === right.contact;
  const sameZone = (left, right) =>
    right &&
    left.relayId === right.relayId &&
    left.sensors.length === right.sensors.length &&
    left.sensors.every((sensor) =>
      sameSensor(
        sensor,
        right.sensors.find(({ id }) => id === sensor.id),
      ),
    );
  const unassigned = (ports = [], claims) =>
    ports.find((id) => !claims.some((claim) => claim.portId === id));

  function newLeakBinding(model, claims) {
    const relayId = unassigned(model.snapshot?.ports.relays, claims);
    const inputId = unassigned(model.snapshot?.ports.inputs, claims);
    return relayId && inputId
      ? { relayId, sensors: [{ id: 'sensor-1', name: 'Датчик 1', inputId, contact: 'no' }] }
      : null;
  }

  function validateLeaksSettings(model, items, claims) {
    const reserve = (id, kind, ownerId, name) => {
      if (!model.snapshot.ports[kind].includes(id))
        throw new Error(`Проверьте назначение порта для «${name}».`);
      const owner = claims.find((claim) => claim.portId === id);
      if (owner) throw new Error(`Порт ${id} занят: ${context.ownerLabel(owner)}.`);
      claims.push({ portId: id, controllerId: model.id, ownerId, name });
    };
    for (const item of items) {
      if (!validLeakItem(item)) throw new Error(`Проверьте список датчиков зоны «${item.name}».`);
      reserve(item.relayId, 'relays', item.id, item.name);
      for (const sensor of item.sensors) {
        if (!sensor.name || new TextEncoder().encode(sensor.name).length > 64)
          throw new Error(`Укажите название каждого датчика зоны «${item.name}», до 64 байт.`);
        reserve(sensor.inputId, 'inputs', leakSensorOwner(item.id, sensor.id), sensor.name);
      }
    }
  }

  function canOperate(model, item, open) {
    const saved = savedZone(model, item);
    if (!model.fresh || !saved || !saved.relayId || item.relayId !== saved.relayId) return false;
    return (
      !open ||
      (model.snapshot.enabled &&
        validRevision(model.snapshot.revision) &&
        sameZone(item, saved) &&
        !model.uncertain.has(item.id) &&
        saved.available === true &&
        saved.sensors.every(({ wet }) => wet === false) &&
        (saved.valveOpen !== true || saved.latched === true))
    );
  }

  async function commandValve(model, id, open, button) {
    const draft = () => model.draft.find((item) => item.id === id);
    const item = draft();
    if (state.controllersBusy || !item || !canOperate(model, item, open)) return;
    const baseRevision = model.snapshot.revision;
    if (
      open &&
      !(await context.confirmAction(
        button,
        `Открыть кран зоны «${item.name}»? ПЛК сбросит срабатывание защиты от протечки.`,
        'Открыть кран',
        true,
      ))
    )
      return;
    context.controllerCommand(model, 'state', id, async (version) => {
      const current = draft();
      if (
        !current ||
        !canOperate(model, current, open) ||
        (open && model.snapshot.revision !== baseRevision)
      )
        throw new Error('Состояние зоны изменилось. Проверьте датчики и сохранённые назначения.');
      const reply = await context.post(
        '/controllers/leaks/valve',
        open ? { id, open, baseRevision } : { id, open },
      );
      if (!state.authenticated || state.sessionVersion !== version) return;
      if (
        reply.ok !== true ||
        (open && reply.revision !== baseRevision) ||
        !Array.isArray(reply.items) ||
        reply.items.find((zone) => zone?.id === id)?.valveOpen !== open
      )
        throw new Error('PLC не подтвердил состояние реле крана.');
      context.acceptControllerSnapshot(model, reply);
      model.errors.delete(id);
      context.controllerNotice(
        model,
        open ? 'Реле крана включено. Срабатывание защиты сброшено.' : 'Реле крана выключено.',
        'success',
      );
    });
  }

  function edit(model, apply) {
    if (state.controllersBusy) return;
    apply();
    context.dirty(model.dirtyKey);
    context.renderControllers();
  }

  function settingsField(label, id, tag) {
    const input = document.createElement(tag);
    input.id = id;
    if (tag === 'input') {
      input.maxLength = 64;
      input.required = true;
      input.autocomplete = 'off';
    }
    const caption = element('label', '', label);
    caption.htmlFor = id;
    return [caption, input];
  }

  function action(label, className = 'button secondary') {
    const button = element('button', className, label);
    button.type = 'button';
    return button;
  }

  function createLeakCard(model, item) {
    const draft = () => model.draft.find(({ id }) => id === item.id);
    const card = element('article', 'socket-card leak-card');
    card.dataset.leakId = item.id;
    const visual = context.createControllerVisual();
    visual.dataset.leakVisual = '';
    const status = element('div', 'leak-card-status');
    const valve = element('span', 'badge state-unknown');
    valve.dataset.leakValve = '';
    const latch = element('span', 'badge state-unknown');
    latch.dataset.leakLatch = '';
    status.append(valve, latch);
    const actions = element('div', 'button-row leak-actions');
    const close = action('Закрыть кран');
    close.dataset.leakClose = '';
    close.addEventListener('click', () => commandValve(model, item.id, false));
    const open = action('Открыть кран…', 'button primary');
    open.dataset.leakOpen = '';
    open.addEventListener('click', () => commandValve(model, item.id, true, open));
    actions.append(close, open);

    const heading = element('div', 'socket-card-header');
    const remove = action('Удалить', 'socket-remove');
    remove.dataset.leakRemove = item.id;
    remove.addEventListener('click', () =>
      edit(model, () => {
        model.draft = model.draft.filter(({ id }) => id !== item.id);
      }),
    );
    heading.append(element('span', 'socket-number'), remove);
    card.append(visual, status, actions, heading);
    for (const [field, label, type] of [
      ['name', 'Название зоны', 'input'],
      ['relayId', 'Реле крана', 'select'],
    ]) {
      const [caption, input] = settingsField(label, `leak-${item.id}-${field}`, type);
      input.dataset.leakField = field;
      input.addEventListener(type === 'input' ? 'input' : 'change', () =>
        edit(model, () => {
          draft()[field] = input.value;
        }),
      );
      card.append(caption, input);
    }
    const list = element('div', 'leak-sensors');
    list.dataset.leakSensors = '';
    const add = action('Добавить датчик');
    const plus = element('span', '', '+');
    plus.setAttribute('aria-hidden', 'true');
    add.prepend(plus, ' ');
    add.dataset.leakSensorAdd = '';
    add.addEventListener('click', () => {
      const zone = draft();
      const inputId = unassigned(model.snapshot?.ports.inputs, context.controllerClaims());
      if (!zone || !inputId || zone.sensors.length >= maxSensors) return;
      const ids = new Set(
        [...(savedZone(model, item)?.sensors || []), ...zone.sensors].map(({ id }) => id),
      );
      let suffix = 1;
      while (ids.has(`sensor-${suffix}`)) ++suffix;
      const id = `sensor-${suffix}`;
      edit(model, () =>
        zone.sensors.push({ id, name: `Датчик ${suffix}`, inputId, contact: 'no' }),
      );
      list.querySelector(`[data-leak-sensor-id="${id}"] input`).focus();
    });
    const error = element('p', 'field-error');
    error.dataset.leakError = '';
    error.setAttribute('role', 'status');
    card.append(list, add, error);
    return card;
  }

  function createSensorFields(model, item, sensor) {
    const draft = () => model.draft.find(({ id }) => id === item.id)?.sensors;
    const fields = element('fieldset', 'leak-sensor-fields');
    fields.dataset.leakSensorId = sensor.id;
    fields.append(element('legend', '', 'Датчик протечки'));
    const status = element('span', 'badge state-unknown');
    status.dataset.leakSensorState = '';
    fields.append(status);
    for (const [field, label, type] of [
      ['name', 'Название датчика', 'input'],
      ['inputId', 'Цифровой вход', 'select'],
      ['contact', 'Тип контакта', 'select'],
    ]) {
      const [caption, input] = settingsField(
        label,
        `leak-${item.id}:sensor-${sensor.id}-${field}`,
        type,
      );
      input.dataset.leakSensorField = field;
      if (field === 'contact') {
        input.add(new Option('NO · замыкается при протечке', 'no'));
        input.add(new Option('NC · размыкается при протечке', 'nc'));
      }
      input.addEventListener(type === 'input' ? 'input' : 'change', () =>
        edit(model, () => {
          draft().find(({ id }) => id === sensor.id)[field] = input.value;
        }),
      );
      fields.append(caption, input);
    }
    const remove = action('Удалить датчик', 'socket-remove');
    remove.dataset.leakSensorRemove = '';
    remove.addEventListener('click', () => {
      const rows = draft();
      if (!rows || rows.length <= 1) return;
      edit(model, () =>
        rows.splice(
          rows.findIndex(({ id }) => id === sensor.id),
          1,
        ),
      );
    });
    fields.append(remove);
    return fields;
  }

  function renderSensors(card, model, item, claims) {
    const list = card.querySelector('[data-leak-sensors]');
    const existing = new Map(
      Array.from(list.children).map((child) => [child.dataset.leakSensorId, child]),
    );
    for (const [index, sensor] of item.sensors.entries()) {
      let row = existing.get(sensor.id);
      if (!row) {
        row = createSensorFields(model, item, sensor);
        list.append(row);
      }
      existing.delete(sensor.id);
      row.querySelector('legend').textContent = `Датчик ${index + 1}`;
      const field = (id) => row.querySelector(`[data-leak-sensor-field="${id}"]`);
      if (field('name').value !== sensor.name) field('name').value = sensor.name;
      field('contact').value = sensor.contact;
      context.controllerOptions(
        field('inputId'),
        model.snapshot?.ports.inputs || [],
        sensor.inputId,
        model,
        leakSensorOwner(item.id, sensor.id),
        claims,
        false,
        'Выберите вход',
      );
      const saved = savedZone(model, item)?.sensors.find(({ id }) => id === sensor.id);
      const known = model.fresh && sameSensor(sensor, saved);
      const wet = known ? saved.wet : null;
      const latched = known && saved.latched === true;
      const label = wet === true ? 'Мокро' : wet === false ? 'Сухо' : 'Нет данных';
      const status = row.querySelector('[data-leak-sensor-state]');
      status.textContent = latched && wet !== true ? `${label} · срабатывал` : label;
      status.className = `badge ${wet === true || latched ? 'state-error' : wet === false ? 'state-on' : 'state-unknown'}`;
      const remove = row.querySelector('[data-leak-sensor-remove]');
      remove.disabled = state.controllersBusy || item.sensors.length <= 1;
      remove.setAttribute('aria-label', `Удалить датчик ${sensor.name || index + 1}`);
      for (const input of row.querySelectorAll('input, select'))
        input.disabled = state.controllersBusy;
    }
    for (const row of existing.values()) row.remove();
    card.querySelector('[data-leak-sensor-add]').disabled =
      state.controllersBusy ||
      item.sensors.length >= maxSensors ||
      !unassigned(model.snapshot?.ports.inputs, claims);
  }

  function renderLeakCard(card, model, item, claims) {
    const saved = savedZone(model, item);
    const bound = sameZone(item, saved);
    const fresh = model.fresh && bound && !model.uncertain.has(item.id);
    const wet = fresh && saved.sensors.some((sensor) => sensor.wet === true);
    const breached = fresh && saved.latched === true;
    const valveOpen =
      model.fresh && saved?.relayId === item.relayId && !model.uncertain.has(item.id)
        ? saved.valveOpen
        : null;
    const dry =
      fresh && saved.available === true && saved.sensors.every((sensor) => sensor.wet === false);
    const [caption, tone] = !fresh
      ? ['Нет подтверждённых данных', 'unknown']
      : wet || breached
        ? ['Защита сработала', 'error']
        : !model.snapshot.enabled
          ? ['Модуль выключен', 'off']
          : dry
            ? ['Датчики сухие', 'on']
            : ['Проверьте датчики и реле', 'error'];
    context.renderControllerVisual(card.querySelector('[data-leak-visual]'), {
      icon: 'leak',
      tone: 'sensor',
      state: tone,
      caption,
      label: `${item.name || 'Защита от протечки'} · ${caption}`,
      number: `#${model.draft.findIndex(({ id }) => id === item.id) + 1}`,
    });
    const valve = card.querySelector('[data-leak-valve]');
    valve.textContent =
      valveOpen === true
        ? 'Реле крана включено'
        : valveOpen === false
          ? 'Реле крана выключено'
          : 'Нет данных реле крана';
    valve.className = `badge ${valveOpen === true ? 'state-on' : valveOpen === false ? 'state-off' : 'state-unknown'}`;
    const latch = card.querySelector('[data-leak-latch]');
    latch.textContent = !fresh
      ? 'Срабатывание неизвестно'
      : breached
        ? 'Срабатывание сохранено'
        : 'Срабатывания нет';
    latch.className = `badge ${!fresh ? 'state-unknown' : breached ? 'state-error' : 'state-off'}`;
    card.querySelector('[data-leak-close]').disabled =
      state.controllersBusy || !canOperate(model, item, false);
    card.querySelector('[data-leak-open]').disabled =
      state.controllersBusy || !canOperate(model, item, true);
    const relay = card.querySelector('[data-leak-field="relayId"]');
    context.controllerOptions(
      relay,
      model.snapshot?.ports.relays || [],
      item.relayId,
      model,
      item.id,
      claims,
    );
    for (const input of card.querySelectorAll('[data-leak-field]'))
      input.disabled = state.controllersBusy;
    renderSensors(card, model, item, claims);
    const error = card.querySelector('[data-leak-error]');
    error.textContent = model.errors.get(item.id) || context.errorMessage(fresh && saved.error);
    error.hidden = !error.textContent;
  }

  return { createLeakCard, renderLeakCard, newLeakBinding, validateLeaksSettings };
}
