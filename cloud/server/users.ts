/**
 * @file users.ts
 * @brief Home-scoped membership, invitation and audit transactions.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { isTileLayout, maxTileRevision, type TileLayout } from '../../hub/shared/tile-layout.js';
import type {
  AdminUserUpdate,
  AdminUsersView,
  AdminUserView,
  CloudRole,
  CloudUser,
  HomeIllustration,
  HomeView,
  MemberView,
} from '../shared/api.js';
import homeIllustrations from '../shared/home-illustrations.json' with { type: 'json' };
import { cloudAccessLock, CloudDatabase, type SQL } from './db.js';
import { CloudError, email, label, object, only, uuid } from './errors.js';
import { digest } from './totp.js';
import type { CloudAuth } from './auth.js';
import { historyCutoff } from './storage/history.js';

interface Membership {
  id: string;
  name: string;
  illustration: HomeIllustration;
  role: CloudRole;
  security_control: boolean;
  is_admin: boolean;
}
interface AdminUserRow {
  id: string;
  avatar_version: string | null;
  username: string;
  email: string | null;
  name: string;
  is_admin: boolean;
  notifications_enabled: boolean;
  home_ids: string[];
}
const adminUserProjection = `
  SELECT u.id,u.username,u.email,u.name,u.is_admin,u.notifications_enabled,u.avatar_version,
         ARRAY(SELECT m.home_id FROM cloud_members m WHERE m.user_id=u.id ORDER BY m.home_id) AS home_ids
  FROM cloud_users u`;
/** @brief Project an account and its home assignments into the administrator view. */
const adminUserView = (row: AdminUserRow): AdminUserView => ({
  id: row.id,
  ...(row.avatar_version && { avatarVersion: row.avatar_version }),
  username: row.username,
  email: row.email,
  name: row.name,
  isAdmin: row.is_admin,
  notificationsEnabled: row.notifications_enabled,
  homeIds: row.home_ids,
});
const userAccessFields = ['isAdmin', 'notificationsEnabled', 'homeIds'];
/** @brief Validate the submitted administrator and home access flags. */
function adminUserAccess(input: Record<string, unknown>): AdminUserUpdate {
  const { isAdmin, notificationsEnabled, homeIds } = input;
  if (
    typeof isAdmin !== 'boolean' ||
    typeof notificationsEnabled !== 'boolean' ||
    !Array.isArray(homeIds) ||
    !homeIds.every(uuid)
  )
    throw new CloudError('Укажите права администратора, настройки уведомлений и список домов');
  const normalized = homeIds.map((id) => id.toLowerCase());
  if (new Set(normalized).size !== normalized.length)
    throw new CloudError('Дом указан несколько раз');
  return { isAdmin, notificationsEnabled, homeIds: normalized };
}
/** @brief Map a home and its effective role to the public view. */
export const homeView = (row: Membership): HomeView => ({
  id: row.id,
  name: row.name,
  illustration: row.illustration,
  role: row.role,
  securityControl: row.is_admin || row.role === 'owner' || row.security_control,
  canConfigure: row.is_admin,
});
/** @brief Manage homes, membership, invitations and personal tile layouts. */
export class CloudHomes {
  /** @brief Connect home membership queries to the account service. */
  constructor(
    readonly db: CloudDatabase,
    readonly auth: CloudAuth,
  ) {}
  /** @brief Require site administration privileges for an account operation. */
  async requireAdmin(actor: string, sql: SQL = this.db): Promise<void> {
    if (!(await sql.query('SELECT 1 FROM cloud_users WHERE id=$1 AND is_admin', [actor])).rowCount)
      throw new CloudError('Действие доступно администратору облака', 403);
  }
  /** An explicit target always denotes the administrator route. Omitted data means read, null deletes. */
  async userAvatar(actor: string, target: string | undefined, image?: Buffer | null) {
    const userId = target ?? actor;
    if (!uuid(userId)) throw new CloudError('Пользователь не найден', 404);
    async function access(sql: SQL) {
      const { rows } = await sql.query<{ avatar_jpeg: Buffer | null }>(
        image === undefined
          ? 'SELECT avatar_jpeg FROM cloud_users WHERE id=$1'
          : 'UPDATE cloud_users SET avatar_jpeg=$2,avatar_version=$3 WHERE id=$1 RETURNING avatar_jpeg',
        image === undefined ? [userId] : [userId, image, image ? randomUUID() : null],
      );
      if (!rows[0]) throw new CloudError('Пользователь не найден', 404);
      return { avatar: rows[0].avatar_jpeg?.toString('base64') ?? null };
    }
    if (target === undefined) return access(this.db);
    return this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      await this.requireAdmin(actor, sql);
      return access(sql);
    });
  }
  /** @brief Lock and verify the caller’s configuration grant. */
  async lockConfiguration(sql: SQL, actor: string, homeId: string): Promise<HomeView> {
    if (!uuid(homeId)) throw new CloudError('Дом не найден', 404);
    await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
    await sql.query('SELECT id FROM cloud_homes WHERE id=$1 FOR UPDATE', [homeId]);
    return this.membership(actor, homeId, true, sql);
  }
  /** @brief List accounts and their assigned homes. */
  async adminUsers(actor: string): Promise<AdminUsersView> {
    return this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      await this.requireAdmin(actor, sql);
      const users = await sql.query<AdminUserRow>(
        adminUserProjection + ' ORDER BY lower(u.name),u.id',
      );
      const homes = await sql.query<{ id: string; name: string }>(
        'SELECT id,name FROM cloud_homes ORDER BY lower(name),id',
      );
      return { users: users.rows.map(adminUserView), homes: homes.rows };
    });
  }
  /** @brief Create an account with the selected role and home grants. */
  async createAdminUser(actor: string, input: Record<string, unknown>): Promise<AdminUserView> {
    if (!only(input, ['username', 'password', 'name', ...userAccessFields]))
      throw new CloudError('Некорректные поля создания пользователя');
    const { isAdmin, notificationsEnabled, homeIds } = adminUserAccess(input);
    return this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock($1)', [cloudAccessLock]);
      await this.requireAdmin(actor, sql);
      await this.lockAssignedHomes(sql, homeIds);
      const user = await this.auth.createManagedUser(sql, {
        username: input.username,
        name: input.name,
        password: input.password,
        isAdmin,
        notificationsEnabled,
      });
      await this.assignHomes(sql, actor, user.id, homeIds);
      return adminUserView(await this.adminUserRow(sql, user.id));
    });
  }
  /** @brief Update account privileges and home assignments together. */
  async updateAdminUser(
    actor: string,
    userId: string,
    input: Record<string, unknown>,
  ): Promise<AdminUserView> {
    if (!uuid(userId)) throw new CloudError('Пользователь не найден', 404);
    if (!only(input, userAccessFields)) throw new CloudError('Некорректные поля настроек доступа');
    const { isAdmin, notificationsEnabled, homeIds } = adminUserAccess(input);
    const assigned = new Set(homeIds);
    return this.db.transaction(async (sql) => {
      // The bootstrap and all administrator changes share this lock. The actor is
      // checked again here so an in-flight call cannot write after a demotion.
      await sql.query('SELECT pg_advisory_xact_lock($1)', [cloudAccessLock]);
      await this.requireAdmin(actor, sql);
      const user = await this.adminUserRow(sql, userId);
      if (
        user.is_admin &&
        !isAdmin &&
        !(await sql.query('SELECT 1 FROM cloud_users WHERE is_admin AND id<>$1 LIMIT 1', [userId]))
          .rowCount
      )
        throw new CloudError('В облаке должен остаться хотя бы один администратор', 409);

      // Lock homes in the same scope as invite and member changes before
      // inspecting roles. Existing memberships are never recreated with new roles.
      const lockedHomes = await this.lockAssignedHomes(sql, homeIds, user.home_ids);
      const current = await sql.query<{ home_id: string }>(
        'SELECT home_id FROM cloud_members WHERE user_id=$1 AND home_id=ANY($2::uuid[])',
        [userId, lockedHomes],
      );
      const existing = new Set(current.rows.map((row) => row.home_id));
      for (const { home_id: homeId } of current.rows) {
        if (assigned.has(homeId)) continue;
        await sql.query('DELETE FROM cloud_members WHERE home_id=$1 AND user_id=$2', [
          homeId,
          userId,
        ]);
        await this.revokeConfigurationTokens(sql, userId, homeId);
        await this.audit(homeId, actor, 'member.remove', userId, 'applied', null, sql);
      }
      await this.assignHomes(
        sql,
        actor,
        userId,
        homeIds.filter((id) => !existing.has(id)),
      );
      await sql.query('UPDATE cloud_users SET is_admin=$2,notifications_enabled=$3 WHERE id=$1', [
        userId,
        isAdmin,
        notificationsEnabled,
      ]);
      if (user.is_admin && !isAdmin) await this.revokeConfigurationTokens(sql, userId);
      return adminUserView(await this.adminUserRow(sql, userId));
    });
  }
  /** @brief Read an administrator-visible account row. */
  private async adminUserRow(sql: SQL, userId: string): Promise<AdminUserRow> {
    const { rows } = await sql.query<AdminUserRow>(adminUserProjection + ' WHERE u.id=$1', [
      userId,
    ]);
    if (!rows[0]) throw new CloudError('Пользователь не найден', 404);
    return rows[0];
  }
  /** @brief Lock old and new home assignments before editing access. */
  private async lockAssignedHomes(
    sql: SQL,
    required: string[],
    previous: string[] = [],
  ): Promise<string[]> {
    const { rows } = await sql.query<{ id: string }>(
      'SELECT id FROM cloud_homes WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [[...new Set([...required, ...previous])]],
    );
    const locked = new Set(rows.map(({ id }) => id));
    if (required.some((id) => !locked.has(id))) throw new CloudError('Дом не найден', 404);
    return [...locked];
  }
  /** @brief Apply the requested home grants to one user. */
  private async assignHomes(sql: SQL, actor: string, userId: string, homeIds: string[]) {
    for (const homeId of homeIds) {
      await sql.query(
        "INSERT INTO cloud_members(home_id,user_id,role,security_control) VALUES($1,$2,'operator',false)",
        [homeId, userId],
      );
      await this.audit(homeId, actor, 'member.assign', userId, 'applied', null, sql);
    }
  }
  /** @brief Resolve a user’s effective permissions in a home. */
  async membership(
    userId: string,
    homeId: string,
    configure = false,
    sql: SQL = this.db,
  ): Promise<HomeView> {
    if (!uuid(homeId)) throw new CloudError('Дом не найден', 404);
    const row = (
      await sql.query<Membership>(
        `SELECT h.id,h.name,h.illustration,m.role,m.security_control,u.is_admin
         FROM cloud_homes h JOIN cloud_members m ON m.home_id=h.id
         JOIN cloud_users u ON u.id=m.user_id WHERE h.id=$1 AND m.user_id=$2`,
        [homeId, userId],
      )
    ).rows[0];
    if (!row) throw new CloudError('Дом не найден', 404);
    if (configure && !row.is_admin)
      throw new CloudError('Действие доступно администратору облака', 403);
    return homeView(row);
  }
  /** @brief List homes accessible to the signed-in user. */
  async list(userId: string): Promise<HomeView[]> {
    return (
      await this.db.query<Membership>(
        `SELECT h.id,h.name,h.illustration,m.role,m.security_control,u.is_admin
         FROM cloud_homes h JOIN cloud_members m ON m.home_id=h.id
         JOIN cloud_users u ON u.id=m.user_id WHERE m.user_id=$1 ORDER BY h.created_at,h.id`,
        [userId],
      )
    ).rows.map(homeView);
  }
  /** @brief Create a home and its initial owner membership. */
  async create(userId: string, name: unknown): Promise<HomeView> {
    if (!label(name)) throw new CloudError('Укажите название дома до 96 байт');
    return this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      await this.requireAdmin(userId, sql);
      await sql.query('SELECT id FROM cloud_users WHERE id=$1 FOR UPDATE', [userId]);
      if (
        Number(
          (
            await sql.query(
              "SELECT count(*) FROM cloud_members WHERE user_id=$1 AND role='owner'",
              [userId],
            )
          ).rows[0].count,
        ) >= 32
      )
        throw new CloudError('Достигнут предел домов', 409);
      const id = randomUUID();
      const { rows } = await sql.query<Pick<HomeView, 'id' | 'name' | 'illustration'>>(
        'INSERT INTO cloud_homes(id,name) VALUES($1,$2) RETURNING id,name,illustration',
        [id, name.trim()],
      );
      await sql.query(
        "INSERT INTO cloud_members(home_id,user_id,role,security_control) VALUES($1,$2,'owner',true)",
        [id, userId],
      );
      return { ...rows[0], role: 'owner', securityControl: true, canConfigure: true };
    });
  }
  /** @brief Rename a home after checking access. */
  async rename(userId: string, homeId: string, name: unknown): Promise<HomeView> {
    if (!label(name)) throw new CloudError('Укажите название дома до 96 байт');
    return this.db.transaction(async (sql) => {
      const home = await this.lockConfiguration(sql, userId, homeId);
      await sql.query('UPDATE cloud_homes SET name=$2 WHERE id=$1', [homeId, name.trim()]);
      return { ...home, name: name.trim() };
    });
  }
  /** @brief Save the chosen home illustration. */
  async setIllustration(userId: string, homeId: string, illustration: unknown): Promise<HomeView> {
    if (typeof illustration !== 'string' || !Object.hasOwn(homeIllustrations, illustration))
      throw new CloudError('Выберите изображение дома из списка');
    return this.db.transaction(async (sql) => {
      const home = await this.lockConfiguration(sql, userId, homeId);
      if (home.illustration === illustration) return home;
      const { rows } = await sql.query<{ illustration: HomeIllustration }>(
        'UPDATE cloud_homes SET illustration=$2 WHERE id=$1 RETURNING illustration',
        [homeId, illustration],
      );
      return { ...home, illustration: rows[0].illustration };
    });
  }
  /** @brief Read the user’s tile order for one home. */
  async tileLayout(userId: string, homeId: string): Promise<TileLayout> {
    const { rows } = await this.db.query<TileLayout>(
      `SELECT tile_order AS "order", tile_revision AS revision
       FROM cloud_members WHERE home_id=$1 AND user_id=$2`,
      [homeId, userId],
    );
    if (!rows.length) throw new CloudError('Дом не найден', 404);
    return rows[0];
  }
  /** @brief Replace a personal tile order after checking its revision. */
  async setTileLayout(
    userId: string,
    homeId: string,
    input: Record<string, unknown>,
  ): Promise<TileLayout> {
    if (!isTileLayout(input) || input.revision >= maxTileRevision)
      throw new CloudError('Укажите текущую версию раскладки и до 2048 плиток без повторов');
    const { order, revision } = input;

    // The row and revision are checked together, including after a concurrent update or deletion.
    const { rows } = await this.db.query<TileLayout>(
      `UPDATE cloud_members SET tile_order=$3, tile_revision=tile_revision+1
       WHERE home_id=$1 AND user_id=$2 AND tile_revision=$4
       RETURNING tile_order AS "order", tile_revision AS revision`,
      [homeId, userId, order, revision],
    );
    if (!rows.length) {
      await this.membership(userId, homeId);
      throw new CloudError('Раскладка уже изменена. Обновите список плиток.', 409);
    }
    return rows[0];
  }
  /** @brief List accounts granted access to this home. */
  async members(userId: string, homeId: string): Promise<MemberView[]> {
    await this.membership(userId, homeId, true);
    return (
      await this.db.query<{
        user_id: string;
        username: string;
        email: string | null;
        name: string;
        role: CloudRole;
        security_control: boolean;
      }>(
        'SELECT m.user_id,u.username,u.email,u.name,m.role,m.security_control FROM cloud_members m JOIN cloud_users u ON u.id=m.user_id WHERE m.home_id=$1 ORDER BY u.name,u.id',
        [homeId],
      )
    ).rows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      email: row.email,
      name: row.name,
      role: row.role,
      securityControl: row.role === 'owner' || row.security_control,
    }));
  }
  /** @brief Change or remove a member’s home permissions. */
  async updateMember(
    actor: string,
    homeId: string,
    userId: string,
    patch: unknown,
    remove = false,
  ): Promise<void> {
    if (!uuid(userId)) throw new CloudError('Пользователь не найден', 404);
    if (
      !remove &&
      (!object(patch) ||
        !only(patch, ['role', 'securityControl']) ||
        !['owner', 'operator', 'viewer'].includes(String(patch.role)) ||
        typeof patch.securityControl !== 'boolean')
    )
      throw new CloudError('Укажите роль и доступ к охране');
    await this.db.transaction(async (sql) => {
      await this.lockConfiguration(sql, actor, homeId);
      const current = (
        await sql.query('SELECT role FROM cloud_members WHERE home_id=$1 AND user_id=$2', [
          homeId,
          userId,
        ])
      ).rows[0];
      if (!current) throw new CloudError('Пользователь не найден', 404);
      if (current.role === 'owner' && (remove || (patch as { role: string }).role !== 'owner')) {
        const count = Number(
          (
            await sql.query(
              "SELECT count(*) FROM cloud_members WHERE home_id=$1 AND role='owner'",
              [homeId],
            )
          ).rows[0].count,
        );
        if (count <= 1) throw new CloudError('У дома должен остаться хотя бы один владелец', 409);
      }
      if (remove)
        await sql.query('DELETE FROM cloud_members WHERE home_id=$1 AND user_id=$2', [
          homeId,
          userId,
        ]);
      else {
        const value = patch as { role: CloudRole; securityControl: boolean };
        await sql.query(
          'UPDATE cloud_members SET role=$3,security_control=$4 WHERE home_id=$1 AND user_id=$2',
          [
            homeId,
            userId,
            value.role,
            value.role === 'owner' || (value.role === 'operator' && value.securityControl),
          ],
        );
      }
      if (remove) await this.revokeConfigurationTokens(sql, userId, homeId);
      await this.audit(
        homeId,
        actor,
        remove ? 'member.remove' : 'member.update',
        userId,
        'applied',
        null,
        sql,
      );
    });
  }
  /** @brief Invalidate grants after configuration access is withdrawn. */
  private async revokeConfigurationTokens(
    sql: SQL,
    userId: string,
    homeId?: string,
  ): Promise<void> {
    await sql.query(
      'DELETE FROM cloud_invites WHERE created_by=$1 AND ($2::uuid IS NULL OR home_id=$2) AND consumed_at IS NULL',
      [userId, homeId ?? null],
    );
    await sql.query(
      'DELETE FROM cloud_pair_codes WHERE created_by=$1 AND ($2::uuid IS NULL OR home_id=$2) AND used_at IS NULL',
      [userId, homeId ?? null],
    );
  }
  /** @brief Issue an invitation with a role scoped to one home. */
  async invite(userId: string, homeId: string, input: Record<string, unknown>, origin: string) {
    return this.db.transaction(async (sql) => {
      await this.lockConfiguration(sql, userId, homeId);
      if (
        !only(input, ['email', 'role', 'securityControl']) ||
        !['owner', 'operator', 'viewer'].includes(String(input.role)) ||
        typeof input.securityControl !== 'boolean'
      )
        throw new CloudError('Укажите роль приглашённого пользователя');
      const address = input.email === undefined || input.email === '' ? null : email(input.email);
      const token = randomBytes(32).toString('base64url');
      const { rows } = await sql.query<{ expires_at: Date }>(
        "INSERT INTO cloud_invites(token_hash,home_id,email,role,security_control,created_by,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '7 days') RETURNING expires_at",
        [
          digest(token),
          homeId,
          address,
          input.role,
          input.role === 'owner' || (input.role === 'operator' && input.securityControl),
          userId,
        ],
      );
      await this.audit(homeId, userId, 'invite.create', 'invitation', 'applied', null, sql);
      return {
        token,
        url: `${origin}/?invite=${token}`,
        expiresAt: rows[0].expires_at.toISOString(),
      };
    });
  }
  /** @brief Resolve an outstanding invitation from its token. */
  async invitation(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new CloudError('Приглашение не найдено или истекло', 404);
    const row = (
      await this.db.query(
        `SELECT i.role,i.email,h.name FROM cloud_invites i
         JOIN cloud_homes h ON h.id=i.home_id
         JOIN cloud_members m ON m.home_id=i.home_id AND m.user_id=i.created_by
         JOIN cloud_users u ON u.id=m.user_id AND u.is_admin
         WHERE i.token_hash=$1 AND i.consumed_at IS NULL AND i.expires_at>now()`,
        [digest(token)],
      )
    ).rows[0];
    if (!row) throw new CloudError('Приглашение не найдено или истекло', 404);
    return { homeName: row.name, role: row.role, emailRequired: Boolean(row.email) };
  }
  /** @brief Accept an invitation and establish the account membership. */
  async accept(
    input: Record<string, unknown>,
    existing: CloudUser | null,
  ): Promise<{ user: CloudUser; homeId: string }> {
    if (
      typeof input.token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(input.token) ||
      !only(input, ['token', 'email', 'username', 'name', 'password'])
    )
      throw new CloudError('Укажите действующее приглашение');
    return this.db.transaction(async (sql) => {
      await sql.query('SELECT pg_advisory_xact_lock_shared($1)', [cloudAccessLock]);
      let invite = (
        await sql.query(
          'SELECT * FROM cloud_invites WHERE token_hash=$1 AND consumed_at IS NULL AND expires_at>now()',
          [digest(input.token as string)],
        )
      ).rows[0];
      if (!invite) throw new CloudError('Приглашение не найдено или истекло', 404);
      await sql.query('SELECT id FROM cloud_homes WHERE id=$1 FOR UPDATE', [invite.home_id]);
      invite = (
        await sql.query(
          'SELECT * FROM cloud_invites WHERE token_hash=$1 AND consumed_at IS NULL AND expires_at>now() FOR UPDATE',
          [digest(input.token as string)],
        )
      ).rows[0];
      if (!invite) throw new CloudError('Приглашение не найдено или истекло', 404);
      if (
        !(
          await sql.query(
            `SELECT 1 FROM cloud_members m JOIN cloud_users u ON u.id=m.user_id
             WHERE m.home_id=$1 AND m.user_id=$2 AND u.is_admin`,
            [invite.home_id, invite.created_by],
          )
        ).rowCount
      )
        throw new CloudError('Приглашение отозвано', 404);
      const user = existing || (await this.auth.createUser(sql, input));
      if (invite.email && invite.email !== user.email)
        throw new CloudError('Приглашение предназначено для другой учётной записи', 403);
      const member = (
        await sql.query(
          'SELECT role,security_control FROM cloud_members WHERE home_id=$1 AND user_id=$2',
          [invite.home_id, user.id],
        )
      ).rows[0];
      // Accepting another invitation never silently demotes an existing membership.
      if (!member)
        await sql.query(
          'INSERT INTO cloud_members(home_id,user_id,role,security_control) VALUES($1,$2,$3,$4)',
          [invite.home_id, user.id, invite.role, invite.security_control],
        );
      await sql.query('UPDATE cloud_invites SET consumed_at=now() WHERE token_hash=$1', [
        digest(input.token as string),
      ]);
      return { user, homeId: invite.home_id as string };
    });
  }
  /** @brief Record an attributed home operation for the audit log. */
  async audit(
    homeId: string,
    actor: string | null,
    operation: string,
    target: string,
    status: string,
    detail: string | null = null,
    sql: SQL = this.db,
  ): Promise<string> {
    const id = randomUUID();
    await sql.query(
      'INSERT INTO cloud_audit(id,home_id,actor_id,operation,target,status,detail) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [
        id,
        homeId,
        actor,
        operation.slice(0, 128),
        target.slice(0, 128),
        status.slice(0, 32),
        detail?.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 256) || null,
      ],
    );
    return id;
  }
  /** Complete an existing intent without creating a second operation in the journal. */
  async finishAudit(id: string, status: string): Promise<void> {
    await this.db.query('UPDATE cloud_audit SET status=$2 WHERE id=$1 AND status=$3', [
      id,
      status.slice(0, 32),
      'pending',
    ]);
  }
  /** A restart cannot establish whether a previously dispatched operation reached its target. */
  async recoverPendingAudit(): Promise<void> {
    await this.db.query(
      "UPDATE cloud_audit SET status='unknown',detail=$1 WHERE status='pending'",
      ['Облачный сервер перезапущен до получения подтверждения'],
    );
  }
  /** @brief Read activity visible to the requesting home member. */
  async history(actor: string, homeId: string) {
    await this.membership(actor, homeId);
    return (
      await this.db.query(
        `SELECT a.id,a.created_at,a.operation,a.target,a.status,a.detail,u.name FROM cloud_audit a
         LEFT JOIN cloud_users u ON u.id=a.actor_id
         WHERE home_id=$1 AND a.created_at > ${historyCutoff}
         ORDER BY a.created_at DESC LIMIT 100`,
        [homeId],
      )
    ).rows.map((row) => ({
      id: row.id,
      at: row.created_at.toISOString(),
      actorName: row.name || 'Система',
      operation: row.operation,
      target: row.target,
      status: row.status,
      detail: row.detail,
    }));
  }
}
