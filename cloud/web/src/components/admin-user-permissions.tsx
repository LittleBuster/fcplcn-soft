/**
 * @file admin-user-permissions.tsx
 * @brief Shared administrator, notification and home access controls for account forms.
 */
import type { AdminUserUpdate, AdminUsersView } from '../../../shared/api.js';

/** @brief Edit role, notifications and accessible homes in one permission form. */
export function AdminUserPermissions({
  value,
  homes,
  disabled,
  onChange,
}: {
  value: AdminUserUpdate;
  homes: AdminUsersView['homes'];
  disabled: boolean;
  onChange: (update: Partial<AdminUserUpdate>) => void;
}) {
  return (
    <>
      <div class="admin-user-options">
        <label class="checkbox">
          <input
            type="checkbox"
            checked={value.isAdmin}
            disabled={disabled}
            onChange={(event) => onChange({ isAdmin: event.currentTarget.checked })}
          />
          Администратор
        </label>
        <label class="checkbox">
          <input
            type="checkbox"
            checked={value.notificationsEnabled}
            disabled={disabled}
            onChange={(event) => onChange({ notificationsEnabled: event.currentTarget.checked })}
          />
          Получать уведомления в облаке
        </label>
      </div>
      <fieldset class="admin-user-homes" disabled={disabled}>
        <legend>Доступ к домам</legend>
        {homes.length ? (
          <div class="admin-user-home-list">
            {homes.map((home) => (
              <label class="checkbox" key={home.id}>
                <input
                  type="checkbox"
                  checked={value.homeIds.includes(home.id)}
                  onChange={(event) =>
                    onChange({
                      homeIds: event.currentTarget.checked
                        ? [...value.homeIds, home.id]
                        : value.homeIds.filter((id) => id !== home.id),
                    })
                  }
                />
                <span>{home.name}</span>
              </label>
            ))}
          </div>
        ) : (
          <p>В облаке пока нет домов.</p>
        )}
      </fieldset>
    </>
  );
}
