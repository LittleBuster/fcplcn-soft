/**
 * @file api.ts
 * @brief Public FCPLCn cloud contracts. Credentials and hub broker keys never enter views.
 */
import type homeIllustrations from './home-illustrations.json';

export type HomeIllustration = keyof typeof homeIllustrations;
export type CloudRole = 'owner' | 'operator' | 'viewer';
export interface CloudUser {
  id: string;
  avatarVersion?: string;
  username: string;
  email: string | null;
  name: string;
  isAdmin: boolean;
  notificationsEnabled: boolean;
  totpEnabled: boolean;
}
export interface AdminUserView extends Omit<CloudUser, 'totpEnabled'> {
  homeIds: string[];
}
export interface AdminUsersView {
  users: AdminUserView[];
  homes: Pick<HomeView, 'id' | 'name'>[];
}
export type AdminUserUpdate = Pick<AdminUserView, 'isAdmin' | 'notificationsEnabled' | 'homeIds'>;
export interface AdminUserCreate extends AdminUserUpdate {
  username: string;
  password: string;
  name?: string;
}
export interface CloudSession {
  authenticated: boolean;
  setupRequired: boolean;
  notificationSinceUs?: number;
  product: { name: string; fullName: string; id: string };
  user: CloudUser | null;
  csrfToken: string | null;
}
export interface HomeView {
  id: string;
  name: string;
  illustration: HomeIllustration;
  role: CloudRole;
  securityControl: boolean;
  canConfigure: boolean;
}
export interface MemberView {
  userId: string;
  username: string;
  email: string | null;
  name: string;
  role: CloudRole;
  securityControl: boolean;
}
export interface HubView {
  id: string;
  homeId: string;
  name: string;
  revoked: boolean;
  online: boolean;
  lastSeenAt: string | null;
}
export interface HomeDetail {
  home: HomeView;
  members: MemberView[];
  hubs: HubView[];
}
export interface CloudAudit {
  id: string;
  at: string;
  actorName: string;
  operation: string;
  target: string;
  status: string;
  detail: string | null;
}
export interface InvitationView {
  token: string;
  url: string;
  expiresAt: string;
}
export interface PairingView {
  code: string;
  expiresAt: string;
}
export interface TOTPSetup {
  secret: string;
  uri: string;
}

/** API surface used by the independent cloud shell; /homes/:id/hub/* mirrors the local panel. */
export const cloudRoutes = {
  session: '/session',
  homes: '/homes',
  adminUsers: '/admin/users',
  setup: '/auth/setup',
  login: '/auth/login',
  logout: '/auth/logout',
  acceptInvite: '/invites/accept',
} as const;
