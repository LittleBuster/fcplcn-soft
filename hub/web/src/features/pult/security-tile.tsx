/**
 * @file security-tile.tsx
 * @brief Плитка состояния охраны с переходом к контроллеру.
 */
import { Icon } from '../../icons';

/** @brief Отображает состояние охранного канала и переход к его контроллеру. */
export function SecurityTile({
  channel,
  open,
  openDevice = open,
}: {
  channel: {
    id: string;
    name: string;
    online: boolean;
    phase?: string | null;
    value: boolean | null;
    deviceName: string;
  };
  open: () => void;
  openDevice?: () => void;
}) {
  const phase = channel.online ? channel.phase : null;
  const alarm = phase === 'alarm';
  const known = channel.online && typeof channel.value === 'boolean';
  const tone = alarm ? 'error' : known ? 'on' : 'unknown';
  const caption = alarm
    ? 'Тревога'
    : phase === 'entry_delay'
      ? 'Время на снятие'
      : phase === 'exit_delay'
        ? 'Постановка на охрану'
        : !known
          ? 'Нет свежих данных'
          : channel.value
            ? 'Под охраной'
            : 'Охрана снята';
  return (
    <article
      class={'pult-tile pult-kind-security pult-state-' + tone}
      data-pult-tile={channel.id}
      data-controller-kind="security"
      data-pult-state={tone}
    >
      <button class="pult-tile-face" type="button" onClick={open}>
        <span class="pult-tile-top">
          <span class="pult-tile-icon">
            <Icon name={alarm ? 'alarm' : 'shield'} />
          </span>
          <span class="pult-tile-power">
            <Icon name="key" />
          </span>
        </span>
        <span class="pult-tile-name">{channel.name}</span>
        <span class="pult-tile-state">
          <span class="pult-state-dot" />
          {caption}
        </span>
      </button>
      <button class="pult-tile-source" type="button" onClick={openDevice}>
        <span>{channel.deviceName}</span>
        <span>
          Охрана <Icon name="arrow" />
        </span>
      </button>
    </article>
  );
}
