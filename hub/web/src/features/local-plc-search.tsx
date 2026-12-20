import { useState } from 'preact/hooks';
import { Icon } from '../icons';

// Only the browser follows this local link. Never pass a LAN address or PLC credentials
// to the cloud API, and never accept a user-supplied path, query or fragment.
function searchLink(input: string): string | undefined {
  const match =
    /^(?:(https?):\/\/)?(localhost|\d{1,3}(?:\.\d{1,3}){3})(?::([1-9]\d{0,4}))?\/?$/i.exec(
      input.trim(),
    );
  if (!match) return;
  const [, scheme = 'http', host, port] = match;
  if (port && Number(port) > 65535) return;
  const address = host.toLowerCase() === 'localhost' ? '127.0.0.1' : host;
  const octets = address.split('.').map(Number);
  if (octets.some((value) => value > 255) || octets.join('.') !== address) return;
  const [a, b] = octets;
  if (
    a === 10 ||
    a === 127 ||
    (a === 192 && b === 168) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 169 && b === 254)
  )
    return `${scheme}://${address}${port ? ':' + port : ''}/#new-devices`;
}

/** Cloud portal users sign in to their hub directly in a separate tab. */
export function LocalPlcSearch() {
  const [address, setAddress] = useState('');
  const [invalid, setInvalid] = useState(false);
  return (
    <form
      class="panel local-plc-search"
      onSubmit={(event) => {
        event.preventDefault();
        const url = searchLink(address);
        if (!url) return setInvalid(true);
        window.open(url, '_blank', 'noopener,noreferrer');
      }}
    >
      <p>
        Подключитесь к сети дома и укажите IP хаба. В новой вкладке войдите на хаб, нажмите «Искать
        PLC» и выберите «Добавить» у нужного контроллера.
      </p>
      <label>
        Локальный адрес хаба
        <input
          required
          value={address}
          placeholder="192.168.0.10:3000"
          maxLength={40}
          autoComplete="off"
          spellcheck={false}
          aria-invalid={invalid}
          onInput={(event) => {
            setAddress(event.currentTarget.value);
            setInvalid(false);
          }}
        />
      </label>
      <button type="submit" class="button small">
        Открыть поиск ПЛК <Icon name="arrow" />
      </button>
      {invalid && (
        <p class="inline-error" role="alert">
          Укажите локальный IPv4 хаба и при необходимости порт.
        </p>
      )}
    </form>
  );
}
