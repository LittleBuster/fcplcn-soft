/**
 * @file use-home-drafts.ts
 * @brief Постоянно смонтированные черновики разделов: навигация не уничтожает введённые поля.
 */
import { useEffect, useState } from 'preact/hooks';
import type { CloudRole, HomeDetail, InvitationView, PairingView } from '../../../shared/api.js';

/** @brief Track pending changes to the current home connection. */
export function useConnectionDraft(scope: string, detail: HomeDetail | null) {
  const [homeName, setHomeName] = useState('');
  const [pairing, setPairing] = useState<PairingView | null>(null);

  useEffect(() => setPairing(null), [scope]);
  useEffect(() => {
    if (detail) setHomeName(detail.home.name);
  }, [detail?.home.id, detail?.home.name]);

  return { homeName, setHomeName, pairing, setPairing };
}

/** @brief Keep invitation and membership edits local until submitted. */
export function useAccessDraft(scope: string) {
  const [invitation, setInvitation] = useState<InvitationView | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<CloudRole>('operator');
  const [inviteSecurity, setInviteSecurity] = useState(false);

  useEffect(() => setInvitation(null), [scope]);

  return {
    invitation,
    setInvitation,
    inviteEmail,
    setInviteEmail,
    inviteRole,
    setInviteRole,
    inviteSecurity,
    setInviteSecurity,
  };
}
