import { icon } from './icons.js';
import { esc } from './views.js';

const cloud = window.homeCloud;
let context;
export function playTone(key) {
  const tones = { chime: [659, 988], pulse: [440, 0, 440, 0, 660], signal: [784, 587, 784, 587] };
  if (!Object.hasOwn(tones, key)) return;
  context ??= new AudioContext();
  void context.resume().then(() => {
    const at = context.currentTime;
    tones[key].forEach((frequency, i) => {
      if (!frequency) return;
      const osc = context.createOscillator(),
        amp = context.createGain();
      const start = at + i * 0.16;
      osc.type = 'sine';
      osc.frequency.value = frequency;
      amp.gain.setValueAtTime(0, start);
      amp.gain.linearRampToValueAtTime(0.14, start + 0.012);
      amp.gain.exponentialRampToValueAtTime(0.0001, start + 0.32);
      osc.connect(amp);
      amp.connect(context.destination);
      osc.start(start);
      osc.stop(start + 0.34);
    });
  });
}

function page(title, body, button, action, cancel) {
  const dialog = document.createElement('dialog');
  dialog.className = 'home-form';
  dialog.setAttribute('aria-label', title);
  dialog.innerHTML =
    '<form><h2>' +
    esc(title) +
    '</h2>' +
    body +
    '<p role="alert" hidden></p><div class="actions"><button type="button" data-dismiss>' +
    (cancel ? 'Выйти' : 'Отмена') +
    '</button><button type="submit" class="primary">' +
    button +
    '</button></div></form>';
  const form = dialog.firstElementChild;
  const feedback = dialog.querySelector('[role=alert]');
  const dismiss = () => {
    if (form.inert) return;
    dialog.close();
    if (cancel) void cancel();
  };
  dialog.querySelector('[data-dismiss]').onclick = dismiss;
  dialog.oncancel = (event) => {
    event.preventDefault();
    dismiss();
  };
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (form.inert) return;
    const values = Object.fromEntries(new FormData(form));
    form.inert = true;
    feedback.hidden = true;
    try {
      if ((await action(values, form)) !== false) dialog.close();
    } catch (error) {
      feedback.textContent = error.message || 'Не удалось выполнить операцию.';
      feedback.hidden = false;
    } finally {
      form.inert = false;
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  return form;
}

export async function preferences(notify, signedIn) {
  if (document.querySelector('.home-form[open]')) return;
  const s = { ...(await cloud.settings()) };
  const hint = signedIn ? await cloud.loginHint().catch(() => null) : null;
  s.restore = hint?.restore === true;
  const option = (name, title, details, available = true) =>
    `<label class="pref"><span><strong>${title}</strong><small>${details}</small></span><input type="checkbox" name="${name}" ${available && s[name] ? 'checked' : ''} ${available ? '' : 'disabled'}></label>`;
  const form = page(
    'Настройки приложения',
    [
      option(
        'restore',
        'Восстанавливать сеанс при запуске',
        hint?.saved
          ? 'Открывать Home без повторного входа, пока сеанс действует'
          : 'При следующем входе выберите «Запомнить меня»',
        !!hint?.saved,
      ),
      option(
        'startup',
        'Автозапуск',
        s.packaged ? 'Открывать Home при входе в систему' : 'Доступно в установленной версии',
        s.packaged,
      ),
      option(
        'background',
        'Оставлять в фоне',
        s.tray
          ? 'Крестик скроет окно. Для выхода используйте меню значка.'
          : 'Значок в области уведомлений недоступен',
        s.tray,
      ),
      option(
        'notifications',
        'Системные уведомления',
        'Тревоги и состояние домов при активном входе в облако',
      ),
      option(
        'camera',
        'Камера при тревоге',
        'Открывать видео в отдельном окне, если камера назначена',
      ),
      `<label class="pref">Звук<select name="sound">${Object.entries({
        system: 'Системный',
        silent: 'Без звука',
        chime: 'Колокольчик',
        pulse: 'Импульс',
        signal: 'Сигнал',
      })
        .map(
          ([v, t]) =>
            '<option value="' +
            v +
            '" ' +
            (v === s.sound ? 'selected' : '') +
            '>' +
            t +
            '</option>',
        )
        .join('')}</select></label>`,
    ].join(''),
    'Сохранить',
    async (values, node) => {
      const checked = (key) => node.elements[key].checked;
      if (hint?.saved && checked('restore') !== s.restore)
        s.restore = await cloud.setRestore(checked('restore'));
      await cloud.saveSettings({
        startup: checked('startup'),
        background: checked('background'),
        notifications: checked('notifications'),
        camera: checked('camera'),
        sound: node.elements.sound.value,
      });
      notify('Настройки приложения сохранены');
    },
  );
  const sync = () => {
    form.elements.camera.disabled = form.elements.sound.disabled =
      !form.elements.notifications.checked;
  };
  form.elements.notifications.onchange = sync;
  sync();
  form.elements.sound.onchange = () => playTone(form.elements.sound.value);
}

const field = (label, key, type = 'text', extra = '') =>
  `<label>${label}<span class="field"><input autocomplete="off" type="${type}" name="${key}" required ${extra}></span></label>`;
const password = () =>
  field(
    'Новый пароль',
    'password',
    'password',
    'minlength="10" maxlength="256" placeholder="Не короче 10 символов"',
  ) + field('Повторите пароль', 'repeat', 'password', 'maxlength="256"');
function confirm(values) {
  if (values.password !== values.repeat) throw Error('Пароли не совпадают.');
  if (new TextEncoder().encode(values.password).length > 256)
    throw Error('Пароль должен занимать не более 256 байт.');
}
export function initialPassword(result, done, signOut) {
  const { user } = result;
  page(
    'Установите пароль',
    '<p>Вы вошли без пароля. Задайте его для учётной записи ' +
      esc(user.username) +
      '.</p>' +
      password() +
      (user.totpEnabled ? field('Код подтверждения', 'code') : ''),
    'Сохранить и войти',
    async (values) => {
      confirm(values);
      await cloud.portal(crypto.randomUUID(), undefined, 'cloud', '/auth/account', 'POST', {
        currentPassword: '',
        password: values.password,
        ...(values.code && { code: values.code }),
      });
      done(result);
    },
    signOut,
  );
}

export function enroll(mode, origin, existing, done) {
  const invite = mode === 'invite';
  let ticket;
  const contact = existing
    ? ''
    : field('Ваше имя', 'name', 'text', 'maxlength="96"') +
      field('Электронная почта', 'email', 'email', 'maxlength="254"') +
      password();
  const fields = invite
    ? field(
        'Ссылка из приглашения',
        'link',
        'url',
        'maxlength="2048" placeholder="https://cloud.example.ru/?invite=…"',
      ) +
      '<p class="invite-status"></p><fieldset hidden disabled>' +
      contact +
      '</fieldset>' +
      (!existing
        ? '<small>Уже есть учётная запись? Войдите и примите приглашение в профиле.</small>'
        : '')
    : field('Адрес облака', 'origin', 'text', 'maxlength="300" value="' + esc(origin) + '"') +
      field('Код первого запуска', 'setupKey', 'password', 'maxlength="512"') +
      contact;
  page(
    invite ? 'Приглашение в дом' : 'Первый запуск облака',
    fields,
    invite ? 'Проверить приглашение' : 'Создать владельца',
    async (values, form) => {
      if (invite && !ticket) {
        let url;
        try {
          url = new URL(values.link);
        } catch {}
        if (
          url?.protocol !== 'https:' ||
          url.username ||
          url.password ||
          url.hash ||
          url.pathname !== '/' ||
          !/^\?invite=[\w-]{43}$/.test(url.search)
        )
          throw Error('Укажите полную HTTPS-ссылку на приглашение.');
        if (existing && origin !== url.origin)
          throw Error('Приглашение относится к другому облаку.');
        const token = url.searchParams.get('invite');
        const info = await cloud.invitation(url.origin, token);
        ticket = { origin: url.origin, token };
        form.elements.link.closest('label').hidden = true;
        form.querySelector('.invite-status').textContent =
          info.homeName +
          ' · ' +
          url.host +
          ' · ' +
          ({ viewer: 'Наблюдатель', operator: 'Пользователь', owner: 'Владелец' }[info.role] ||
            'Участник');
        form.querySelector('fieldset').disabled = form.querySelector('fieldset').hidden = false;
        form.querySelector('button[type=submit]').textContent = 'Принять приглашение';
        return false;
      }
      if (!existing) confirm(values);
      const { email, name, password, setupKey } = values;
      const result = await cloud.enroll({
        mode,
        existing,
        ...(ticket || { origin: values.origin, setupKey }),
        ...(!existing && { email, name, password }),
      });
      done(result);
    },
  );
}
