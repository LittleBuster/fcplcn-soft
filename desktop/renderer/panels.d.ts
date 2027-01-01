/**
 * @file panels.d.ts
 * @brief Mounting contract for the bundled configuration panels.
 */
import type { Bridge, Home, Notify, User, Dashboard } from '../model.js';
/** @brief Attach the requested view to its host and return a cleanup function. */
export function mount(
  container: HTMLElement,
  session: {
    tab?: string;
    home: Home;
    homes?: Home[];
    user: User;
    origin?: string;
    api: Bridge;
    signal: AbortSignal;
    expired: () => void;
    adminSection?: string;
    onSection?: (section: string) => void;
    back?: () => void;
    account?: () => Promise<User>;
    refresh?: (homeId?: string) => void;
    unread?: (count: number) => void;
    notify?: Notify;
    status?: (online: boolean) => void;
    entries?: unknown[];
    settings?: Dashboard['pult'];
    secondary?: boolean;
    onClose?: () => void;
    onSaved?: () => void;
  },
): () => void;
