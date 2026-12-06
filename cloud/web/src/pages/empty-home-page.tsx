/** @file Начальный экран учётной записи без доступных домов. */
import { Icon } from '../icons';

export function EmptyHomePage({ onCreateHome }: { onCreateHome?: () => void }) {
  return (
    <section class="empty-state panel">
      <div class="empty-art">
        <Icon name="home" />
      </div>
      {onCreateHome ? (
        <>
          <h1>Ваш первый дом</h1>
          <p>Создайте дом, привяжите локальный хаб и пригласите участников.</p>
          <button class="button" onClick={onCreateHome}>
            <Icon name="plus" />
            Добавить дом
          </button>
        </>
      ) : (
        <>
          <h1>Нет доступных домов</h1>
          <p>Попросите администратора предоставить доступ к дому или отправить приглашение.</p>
        </>
      )}
    </section>
  );
}
