import { User } from '../types';
import { isUuidOrInternalId } from './avatar';

export interface ActivePioneerIdentity {
  isAuthenticated: boolean;
  userId: string;
  username: string;
  profileImage?: string;
  profileEmoji: string;
}

export function isInvalidPlaceholderUsername(val: any): boolean {
  if (!val || typeof val !== 'string') return true;
  const lower = val.trim().toLowerCase();
  return (
    !lower ||
    lower === 'pipioneer_alex' ||
    lower === 'alex_pi99' ||
    lower === 'guest' ||
    lower === 'anonymous' ||
    lower === 'demo' ||
    lower === 'test' ||
    isUuidOrInternalId(val)
  );
}

/**
 * Resolves the currently authenticated Pi Network Pioneer using the exact
 * existing PiFlix+ user session and profile fields (no separate auth flow).
 */
export function resolveActivePioneerIdentity(user?: User | null): ActivePioneerIdentity {
  let activeUser = user || null;

  if (!activeUser || activeUser.id === 'usr_demo') {
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('piflix_current_user');
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed && parsed.id && parsed.id !== 'usr_demo') {
            activeUser = parsed;
          }
        }
      } catch {
        // ignore storage parse error
      }
    }
  }

  let storedPiUsername = '';
  if (typeof window !== 'undefined') {
    try {
      const sAuth = localStorage.getItem('piflix_authenticated_pi_username');
      if (sAuth && !isInvalidPlaceholderUsername(sAuth)) {
        storedPiUsername = sAuth.trim();
      }
    } catch {
      // ignore
    }
  }

  let username = '';
  if (activeUser?.piUsername && !isInvalidPlaceholderUsername(activeUser.piUsername)) {
    username = activeUser.piUsername.trim();
  } else if (storedPiUsername) {
    username = storedPiUsername;
  } else if (activeUser?.username && !isInvalidPlaceholderUsername(activeUser.username)) {
    username = activeUser.username.trim();
  }

  let userId = '';
  if (activeUser && activeUser.id && activeUser.id !== 'usr_demo') {
    userId = activeUser.id;
  } else if (username) {
    userId = `usr_pi_${username.toLowerCase().replace(/[^a-z0-9]/g, '')}`;
  }

  const isAuthenticated = Boolean(
    userId &&
    username &&
    !isInvalidPlaceholderUsername(username) &&
    userId !== 'usr_demo' &&
    userId !== 'usr_test' &&
    userId !== 'usr_pioneer_tester' &&
    !userId.toLowerCase().startsWith('usr_test')
  );

  const profileImage = activeUser?.profileImage;
  const profileEmoji = activeUser?.profileEmoji || (profileImage && profileImage.length <= 4 ? profileImage : '🐼');

  return {
    isAuthenticated,
    userId,
    username: username || 'Pioneer',
    profileImage,
    profileEmoji
  };
}
