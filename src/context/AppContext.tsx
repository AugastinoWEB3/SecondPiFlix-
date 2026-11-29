import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { Movie, TVSeries, Episode, User, AppSettings, WatchHistoryItem, WatchlistItem, LikedItem, AppNotification, ContentType, ContentItem, PublishedRelease } from '../types';
import { initialSettings, defaultUsers, sampleMovies, sampleSeries } from '../data/mockData';
import { subscribeToContent, subscribeToDeletedItems, fetchSettingsFromFirestore, saveSettingsToFirestore, subscribeToSettings, fetchActiveRelease, subscribeToActiveRelease, publishCatalogRelease, fetchAuthoritativeDeletedIds, fetchReleaseVersion } from '../lib/firebaseContent';
import { resolveApiUrl } from '../lib/apiConfig';
import { subscribeToUserNotifications, markNotificationAsRead, markAllNotificationsAsRead, createNotification, dismissNotificationForUser } from '../lib/firebaseNotifications';
import { auth, db } from '../lib/firebase';
import { onAuthStateChanged, User as FirebaseUser } from 'firebase/auth';
import { collection, doc, getDoc, onSnapshot, setDoc } from 'firebase/firestore';
import { loginAdminWithEmail, loginAdminWithGoogle, registerAdminAccount, logoutAdminUser, verifyTokenWithBackend } from '../lib/firebaseAuth';
import { authenticateWithPi } from '../lib/piAuth';
import { getDeterministicEmoji, isUuidOrInternalId, getVisiblePiUsername } from '../lib/avatar';
import { resolveActivePioneerIdentity } from '../lib/pioneerIdentity';

interface AppContextType {
  // Theme
  theme: 'dark' | 'light';
  toggleTheme: () => void;

  // Settings
  settings: AppSettings;
  updateSettings: (newSettings: Partial<AppSettings>) => Promise<void>;

  // User & Auth
  currentUser: User;
  setCurrentUser: React.Dispatch<React.SetStateAction<User>>;
  updateProfileEmoji: (newEmoji: string) => Promise<void>;
  login: (username: string, pass?: string) => Promise<boolean>;
  logout: () => void;
  isAdmin: boolean;
  adminToken: string | null;
  adminLogin: (email: string, password?: string) => Promise<{ success: boolean; error?: string }>;
  adminLoginGoogle: () => Promise<{ success: boolean; error?: string }>;
  adminRegister: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
  adminLogout: () => void;
  firebaseAdminUser: FirebaseUser | null;

  // Pi Network Auth
  isPiAuthenticating: boolean;
  piAuthError: string | null;
  clearPiAuthError: () => void;
  signInWithPi: (silent?: boolean) => Promise<{ success: boolean; error?: string; user?: User }>;

  // Content Data
  movies: Movie[];
  seriesList: TVSeries[];
  refreshContent: () => Promise<void>;
  updateContentItem: (item: ContentItem) => void;
  removeContentItem: (id: string) => void;

  // Authoritative Published Release System (Requirements 1-7)
  currentRelease: PublishedRelease | null;
  isPublishingRelease: boolean;
  publishRelease: (publishedBy?: string, freshMovies?: Movie[], freshSeries?: TVSeries[]) => Promise<PublishedRelease>;
  applyPublishedRelease: (release: PublishedRelease) => void;

  // Navigation / Views
  activeTab: 'home' | 'movies' | 'series' | 'trending' | 'news' | 'search' | 'watchlist' | 'premium' | 'admin' | 'profile';
  setActiveTab: (tab: 'home' | 'movies' | 'series' | 'trending' | 'news' | 'search' | 'watchlist' | 'premium' | 'admin' | 'profile') => void;

  // Details Modal
  selectedContent: Movie | TVSeries | null;
  selectedContentType: ContentType;
  openDetails: (content: Movie | TVSeries, type?: ContentType) => void;
  closeDetails: () => void;

  // Video Player Modal
  activePlayingItem: {
    content: Movie | TVSeries;
    episode?: Episode;
    initialSeek?: number;
  } | null;
  playVideo: (content: Movie | TVSeries, episode?: Episode, initialSeek?: number) => void;
  closePlayer: () => void;

  // Watchlist & History
  watchlist: WatchlistItem[];
  isWatchlistLoading: boolean;
  watchlistPendingIds: Record<string, boolean>;
  watchlistError: { contentId: string; message: string; canRetry?: boolean } | null;
  clearWatchlistError: () => void;
  watchHistory: (WatchHistoryItem & { content?: Movie | TVSeries; episode?: Episode })[];
  toggleWatchlist: (contentId: string, contentType: ContentType) => Promise<boolean>;
  refreshWatchlist: () => Promise<WatchlistItem[]>;
  isInWatchlist: (contentId: string) => boolean;
  recordProgress: (contentId: string, contentType: ContentType, progressSeconds: number, durationSeconds: number, episodeId?: string) => Promise<void>;

  // Likes
  likedIds: string[];
  likingContentIds: Record<string, boolean>;
  toggleLike: (movieId: string) => Promise<void>;
  refreshContentLikes: (contentId?: string) => Promise<void>;

  // Notifications
  notifications: AppNotification[];
  unreadNotifsCount: number;
  markNotificationsRead: (id?: string) => Promise<void>;
  dismissNotification: (id: string) => Promise<void>;

  // Pi Payment Modal
  isPiPaymentOpen: boolean;
  selectedPlanForPayment: 'monthly' | 'annual';
  openPiPayment: (plan?: 'monthly' | 'annual') => void;
  closePiPayment: () => void;
  onPaymentSuccess: (user: User) => void;

  // Subscription Details Modal
  isSubscriptionDetailsOpen: boolean;
  openSubscriptionDetails: () => void;
  closeSubscriptionDetails: () => void;

  // Search
  searchQuery: string;
  setSearchQuery: (query: string) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('piflix_theme');
    return (saved as 'dark' | 'light') || 'dark';
  });

  const [settings, setSettings] = useState<AppSettings>(() => {
    const saved = localStorage.getItem('piflix_app_settings');
    if (saved) {
      try {
        return { ...initialSettings, ...JSON.parse(saved) };
      } catch (e) {
        console.warn('Failed to parse cached app settings:', e);
      }
    }
    return initialSettings;
  });
  const [currentUser, setCurrentUser] = useState<User>(() => {
    const saved = localStorage.getItem('piflix_current_user');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed) {
          if (isUuidOrInternalId(parsed.username)) {
            parsed.username = (parsed.piUsername && !isUuidOrInternalId(parsed.piUsername))
              ? parsed.piUsername
              : 'Pioneer';
          }
          if (parsed.piUsername && isUuidOrInternalId(parsed.piUsername)) {
            parsed.piUsername = undefined;
          }
          if (parsed?.profileImage && (parsed.profileImage.includes('dicebear') || parsed.profileImage.includes('bottts'))) {
            parsed.profileImage = parsed.profileEmoji || '🐼';
          }
          // Restore user-specific cached profileEmoji if present
          const userSpecificKey = `piflix_user_emoji_${parsed.id}`;
          const cachedEmoji = localStorage.getItem(userSpecificKey)
            || (parsed.piUserId ? localStorage.getItem(`piflix_user_emoji_${parsed.piUserId}`) : null);

          if (cachedEmoji) {
            parsed.profileEmoji = cachedEmoji;
            parsed.profileImage = cachedEmoji;
          } else if (!parsed.profileEmoji) {
            if (parsed.profileImage && !parsed.profileImage.startsWith('http') && parsed.profileImage.length <= 4) {
              parsed.profileEmoji = parsed.profileImage;
            } else {
              parsed.profileEmoji = '🐼';
              parsed.profileImage = '🐼';
            }
          }
          localStorage.setItem('piflix_current_user', JSON.stringify(parsed));
          return parsed;
        }
      } catch (e) {
        console.warn('Failed to parse cached user:', e);
      }
    }
    return defaultUsers[1]; // default to demo user
  });

  // Helper to guarantee genre is always a clean string array
  const ensureGenreArray = (genre: any, fallback = 'General'): string[] => {
    if (Array.isArray(genre)) {
      const filtered = genre.filter(Boolean).map(g => String(g).trim());
      return filtered.length > 0 ? filtered : [fallback];
    }
    if (typeof genre === 'string' && genre.trim().length > 0) {
      const parts = genre.split(',').map(s => s.trim()).filter(Boolean);
      return parts.length > 0 ? parts : [fallback];
    }
    return [fallback];
  };

  // Helper to reliably sort items with newest and recently modified content first
  const sortNewestFirst = <T extends { updatedAt?: string; createdAt?: string }>(items: T[]): T[] => {
    return [...items].sort((a, b) => {
      const timeA = new Date(a.updatedAt || (a as any).modifiedAt || a.createdAt || (a as any).publishedAt || 0).getTime();
      const timeB = new Date(b.updatedAt || (b as any).modifiedAt || b.createdAt || (b as any).publishedAt || 0).getTime();
      return timeB - timeA;
    });
  };

  // Authoritative Published Release Snapshot state (Requirements 1-7)
  const [currentRelease, setCurrentRelease] = useState<PublishedRelease | null>(() => {
    try {
      const cached = localStorage.getItem('piflix_active_release');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && parsed.releaseId && Array.isArray(parsed.movies)) return parsed;
      }
    } catch {}
    return null;
  });

  const [isPublishingRelease, setIsPublishingRelease] = useState(false);

  const [movies, setMovies] = useState<Movie[]>(() => {
    try {
      const deleted = new Set<string>();
      try {
        const rawDel = localStorage.getItem('piflix_deleted_content_ids');
        if (rawDel) JSON.parse(rawDel).forEach((id: string) => deleted.add(id));
      } catch {}

      const cachedRelease = localStorage.getItem('piflix_active_release');
      if (cachedRelease) {
        const parsed = JSON.parse(cachedRelease);
        if (parsed && Array.isArray(parsed.movies)) {
          return sortNewestFirst(parsed.movies.filter((m: Movie) => !deleted.has(m.id)).map((m: any) => ({
            ...m,
            genre: ensureGenreArray(m.genre, 'Action')
          })));
        }
      }
      const cached = localStorage.getItem('piflix_cached_movies');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return sortNewestFirst(parsed.filter((m: Movie) => !deleted.has(m.id)).map((m: any) => ({
            ...m,
            genre: ensureGenreArray(m.genre, 'Action')
          })));
        }
      }
      return Array.isArray(sampleMovies) ? sampleMovies.filter(m => !deleted.has(m.id)) : [];
    } catch {}
    return Array.isArray(sampleMovies) ? sampleMovies : [];
  });

  const [seriesList, setSeriesList] = useState<TVSeries[]>(() => {
    try {
      const deleted = new Set<string>();
      try {
        const rawDel = localStorage.getItem('piflix_deleted_content_ids');
        if (rawDel) JSON.parse(rawDel).forEach((id: string) => deleted.add(id));
      } catch {}

      const cachedRelease = localStorage.getItem('piflix_active_release');
      if (cachedRelease) {
        const parsed = JSON.parse(cachedRelease);
        if (parsed && Array.isArray(parsed.series)) {
          return sortNewestFirst(parsed.series.filter((s: TVSeries) => !deleted.has(s.id)).map((s: any) => ({
            ...s,
            genre: ensureGenreArray(s.genre, 'Drama')
          })));
        }
      }
      const cached = localStorage.getItem('piflix_cached_series');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return sortNewestFirst(parsed.filter((s: TVSeries) => !deleted.has(s.id)).map((s: any) => ({
            ...s,
            genre: ensureGenreArray(s.genre, 'Drama')
          })));
        }
      }
      return Array.isArray(sampleSeries) ? sampleSeries.filter(s => !deleted.has(s.id)) : [];
    } catch {}
    return Array.isArray(sampleSeries) ? sampleSeries : [];
  });
  const VALID_TABS = new Set<string>(['home', 'movies', 'series', 'trending', 'news', 'search', 'watchlist', 'premium', 'admin']);
  type AppTab = 'home' | 'movies' | 'series' | 'trending' | 'news' | 'search' | 'watchlist' | 'premium' | 'admin' | 'profile';

  const resolveInitialTab = (): AppTab => {
    if (typeof window === 'undefined') return 'home';
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('news') || params.get('newsPost')) return 'news';
      const tabParam = params.get('tab');
      if (tabParam && VALID_TABS.has(tabParam)) {
        return tabParam as AppTab;
      }
    } catch {
      // ignore URL parse issues
    }
    return 'home';
  };

  const [activeTab, setActiveTabState] = useState<AppTab>(() => resolveInitialTab());
  const activeTabRef = useRef<AppTab>(activeTab);

  const [selectedContent, setSelectedContent] = useState<Movie | TVSeries | null>(null);
  const [selectedContentType, setSelectedContentType] = useState<ContentType>('movie');

  const scrollViewportToTop = useCallback(() => {
    if (typeof window === 'undefined') return;
    const resetScroll = () => {
      try {
        window.scrollTo(0, 0);
        if (document.documentElement) document.documentElement.scrollTop = 0;
        if (document.body) document.body.scrollTop = 0;
      } catch {
        // ignore scroll errors in restricted contexts
      }
    };
    resetScroll();
    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(resetScroll);
    }
  }, []);

  const setActiveTab = useCallback((nextTab: AppTab) => {
    const normalizedTab: AppTab = VALID_TABS.has(nextTab) ? nextTab : 'home';
    const prevTab = activeTabRef.current;
    activeTabRef.current = normalizedTab;

    // Close open content details modal when navigating between pages
    setSelectedContent(prev => {
      if (prev && typeof window !== 'undefined') {
        try {
          const url = new URL(window.location.href);
          url.searchParams.delete('content');
          url.searchParams.delete('season');
          url.searchParams.delete('movie');
          url.searchParams.delete('series');
          if (window.history && typeof window.history.replaceState === 'function') {
            window.history.replaceState(
              window.history.state || {},
              '',
              url.pathname + (url.search ? url.search : '') + url.hash
            );
          }
        } catch {
          // ignore
        }
      }
      return null;
    });

    setActiveTabState(normalizedTab);

    if (typeof window !== 'undefined' && prevTab !== normalizedTab) {
      try {
        const url = new URL(window.location.href);
        if (normalizedTab === 'home') {
          url.searchParams.delete('tab');
        } else {
          url.searchParams.set('tab', normalizedTab);
        }
        if (normalizedTab !== 'news') {
          url.searchParams.delete('news');
          url.searchParams.delete('newsPost');
        }
        url.searchParams.delete('content');
        url.searchParams.delete('season');
        url.searchParams.delete('movie');
        url.searchParams.delete('series');

        const nextUrl = url.pathname + (url.search ? url.search : '') + url.hash;
        if (window.history && typeof window.history.pushState === 'function') {
          window.history.pushState({ piflixTab: normalizedTab }, '', nextUrl);
        }
      } catch (err) {
        console.info('[PiFlix Navigation] Safe pushState skip:', err);
      }
    }

    scrollViewportToTop();
  }, [scrollViewportToTop]);

  // Synchronize Browser & Pi Browser back/forward navigation with activeTab
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      if (window.history && typeof window.history.replaceState === 'function') {
        const currentState = window.history.state;
        if (!currentState || !currentState.piflixTab) {
          window.history.replaceState(
            { ...(currentState || {}), piflixTab: activeTabRef.current },
            '',
            window.location.href
          );
        }
      }
    } catch {
      // ignore sandboxed replaceState restrictions
    }

    const handlePopState = (event: PopStateEvent) => {
      const stateTab = event.state?.piflixTab;
      const targetTab: AppTab =
        stateTab && VALID_TABS.has(stateTab) ? (stateTab as AppTab) : resolveInitialTab();

      activeTabRef.current = targetTab;
      setActiveTabState(targetTab);
      setSelectedContent(null);
      setActivePlayingItem(null);
      setIsPiPaymentOpen(false);
      setIsSubscriptionDetailsOpen(false);
      scrollViewportToTop();
    };

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [scrollViewportToTop]);

  const [activePlayingItem, setActivePlayingItem] = useState<{
    content: Movie | TVSeries;
    episode?: Episode;
    initialSeek?: number;
  } | null>(null);

  const [watchlist, setWatchlist] = useState<WatchlistItem[]>([]);
  const [isWatchlistLoading, setIsWatchlistLoading] = useState<boolean>(false);
  const [watchlistPendingIds, setWatchlistPendingIds] = useState<Record<string, boolean>>({});
  const [watchlistError, setWatchlistError] = useState<{ contentId: string; message: string; canRetry?: boolean } | null>(null);
  const clearWatchlistError = useCallback(() => setWatchlistError(null), []);
  const inFlightWatchlistToggleRef = useRef<Set<string>>(new Set());
  const refreshPiJwtPromiseRef = useRef<Promise<string | null> | null>(null);
  const currentUserRef = useRef<User>(currentUser);
  currentUserRef.current = currentUser;
  const previousLoadedWatchlistUserRef = useRef<string>('');
  const activeWatchlistOwnerRef = useRef<string>(currentUser?.id || '');
  const watchlistSyncEpochRef = useRef<number>(0);
  activeWatchlistOwnerRef.current = currentUser?.id || '';
  const [watchHistory, setWatchHistory] = useState<(WatchHistoryItem & { content?: Movie | TVSeries; episode?: Episode })[]>([]);
  const [likedIds, setLikedIds] = useState<string[]>([]);
  const [likingContentIds, setLikingContentIds] = useState<Record<string, boolean>>({});
  const inFlightLikeToggleRef = useRef<Set<string>>(new Set());
  const liveLikeCountsRef = useRef<Record<string, number>>({});
  const latestReleaseRevisionRef = useRef<number>(currentRelease?.revision || 0);
  const latestServerSignatureRef = useRef<string>('');
  const catalogSyncInFlightRef = useRef<Promise<boolean> | null>(null);
  const lastCatalogCheckAtRef = useRef<number>(0);
  const [notifications, setNotifications] = useState<AppNotification[]>([]);

  const [isPiPaymentOpen, setIsPiPaymentOpen] = useState(false);
  const [selectedPlanForPayment, setSelectedPlanForPayment] = useState<'monthly' | 'annual'>('monthly');

  // Subscription Details Modal state
  const [isSubscriptionDetailsOpen, setIsSubscriptionDetailsOpen] = useState(false);
  const openSubscriptionDetails = () => setIsSubscriptionDetailsOpen(true);
  const closeSubscriptionDetails = () => setIsSubscriptionDetailsOpen(false);

  const [searchQuery, setSearchQuery] = useState('');
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState<boolean>(false);
  const [firebaseAdminUser, setFirebaseAdminUser] = useState<FirebaseUser | null>(null);

  // Pi Network authentication states
  const [isPiAuthenticating, setIsPiAuthenticating] = useState<boolean>(false);
  const [piAuthError, setPiAuthError] = useState<string | null>(null);
  const piAuthInFlightRef = useRef<Promise<{ success: boolean; error?: string; user?: User }> | null>(null);

  const clearPiAuthError = () => setPiAuthError(null);

  const signInWithPi = (silent: boolean = false): Promise<{ success: boolean; error?: string; user?: User }> => {
    if (piAuthInFlightRef.current) {
      return piAuthInFlightRef.current;
    }

    const authPromise = (async (): Promise<{ success: boolean; error?: string; user?: User }> => {
      setIsPiAuthenticating(true);
      setPiAuthError(null);
      try {
        const result = await authenticateWithPi({ isAuto: silent });
        if (result.success && result.user) {
          activeWatchlistOwnerRef.current = result.user.id;
          setCurrentUser(result.user);
          if (typeof window !== 'undefined') {
            const existingJwt = localStorage.getItem('piflix_user_token');
            const hasPiAccessToken = Boolean(localStorage.getItem('piflix_pi_access_token'));
            if (hasPiAccessToken && !isStoredJwtValidForUser(existingJwt, result.user.id)) {
              await refreshPiSessionJwt();
            }
          }
          setIsPiAuthenticating(false);
          return { success: true, user: result.user };
        } else {
          const errMsg = result.error || 'Pi Network authentication failed';
          if (!silent) {
            setPiAuthError(errMsg);
          } else {
            console.info('[Pi Auth] Auto-authentication check:', errMsg);
          }
          setIsPiAuthenticating(false);
          return { success: false, error: errMsg };
        }
      } catch (err: any) {
        const errMsg = err?.message || 'Unexpected error during Pi authentication';
        if (!silent) setPiAuthError(errMsg);
        setIsPiAuthenticating(false);
        return { success: false, error: errMsg };
      } finally {
        piAuthInFlightRef.current = null;
      }
    })();

    piAuthInFlightRef.current = authPromise;
    return authPromise;
  };

  // Requirement: Trigger Pi authentication automatically when the app loads
  useEffect(() => {
    signInWithPi(true);
  }, []);

  // Server-authoritative subscription verification: check persistent data and expiration against server time
  useEffect(() => {
    const verifySubscriptionWithServer = async () => {
      if (!currentUser || currentUser.role === 'admin') return;
      if (!currentUser.id) return;

      try {
        const params = new URLSearchParams();
        if (currentUser.id) params.set('userId', currentUser.id);
        if (currentUser.piUsername) params.set('piUsername', currentUser.piUsername);

        const res = await fetch(`/api/user/subscription?${params.toString()}`);
        if (!res.ok) return;
        const data = await res.json();

        // Requirement 11: When the subscription expires, notify the user clearly that their VIP subscription has expired
        // Store an expiration-notification flag/timestamp so the notification is sent/shown only once
        if (data.subscriptionStatus === 'expired' && data.subscription?.id) {
          const expiredFlagKey = `piflix_expired_notified_${data.subscription.id}`;
          if (!localStorage.getItem(expiredFlagKey)) {
            localStorage.setItem(expiredFlagKey, new Date().toISOString());
            const expiredNotif: AppNotification = {
              id: `notif_exp_${data.subscription.id}`,
              userId: currentUser.id,
              title: '⚠️ VIP Subscription Expired',
              message: 'Your PiFlix+ VIP subscription has expired. Your account has been returned to the Free Tier. Renew your VIP subscription to continue enjoying Premium features.',
              type: 'premium',
              targetTab: 'premium',
              createdAt: data.serverTime || new Date().toISOString(),
              read: false,
              readBy: [],
              metadata: {
                expiredPlan: data.subscription.plan,
                expiredAt: data.subscription.expiresAt || data.subscription.expiryDate
              }
            };
            setNotifications(prev => {
              if (prev.some(n => n.id === expiredNotif.id)) return prev;
              return [expiredNotif, ...prev];
            });
          }
        }

        if (data.success && data.user) {
          const serverPiUsername = (data.user.piUsername && !isUuidOrInternalId(data.user.piUsername))
            ? data.user.piUsername
            : ((data.user.username && !isUuidOrInternalId(data.user.username)) ? data.user.username : undefined);

          setCurrentUser(prev => {
            const updatedUsername = serverPiUsername || (isUuidOrInternalId(prev.username) ? 'Pioneer' : prev.username);
            const updatedPiUsername = serverPiUsername || (isUuidOrInternalId(prev.piUsername) ? undefined : prev.piUsername);

            if (
              prev.premiumStatus !== data.user.premiumStatus ||
              prev.subscriptionPlan !== data.user.subscriptionPlan ||
              prev.subscriptionExpiry !== data.user.subscriptionExpiry ||
              prev.username !== updatedUsername ||
              prev.piUsername !== updatedPiUsername
            ) {
              return {
                ...prev,
                premiumStatus: data.user.premiumStatus,
                subscriptionPlan: data.user.subscriptionPlan,
                subscriptionExpiry: data.user.subscriptionExpiry,
                username: updatedUsername,
                piUsername: updatedPiUsername
              };
            }
            return prev;
          });
        }
      } catch (err) {
        console.warn('[Subscription Sync] Notice verifying subscription:', err);
      }
    };

    verifySubscriptionWithServer();
    const interval = setInterval(verifySubscriptionWithServer, 5 * 60 * 1000);
    return () => clearInterval(interval);
  }, [currentUser?.id, currentUser?.piUsername]);

  // Real Firebase Auth listener for Admin role verification
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (fbUser) => {
      if (fbUser) {
        try {
          const token = await fbUser.getIdToken();
          const verification = await verifyTokenWithBackend(token);
          if (verification.isAdmin) {
            setIsAdmin(true);
            setAdminToken(token);
            setFirebaseAdminUser(fbUser);
            localStorage.setItem('piflix_admin_token', token);
            setCurrentUser(prev => ({
              ...prev,
              id: fbUser.uid,
              username: fbUser.displayName || fbUser.email?.split('@')[0] || 'Administrator',
              email: fbUser.email || '',
              role: 'admin'
            }));
            return;
          }
        } catch (err) {
          console.warn('Firebase Auth state verification error:', err);
        }
      }

      // If user is not authenticated or lacks administrator role
      setIsAdmin(false);
      setAdminToken(null);
      setFirebaseAdminUser(null);
      localStorage.removeItem('piflix_admin_token');
    });

    return () => unsubscribe();
  }, []);

  const adminLogin = async (email: string, password?: string): Promise<{ success: boolean; error?: string }> => {
    if (!password) {
      return { success: false, error: 'Password is required' };
    }
    const result = await loginAdminWithEmail(email, password);
    if (result.success && result.token) {
      setIsAdmin(true);
      setAdminToken(result.token);
      if (result.user) setFirebaseAdminUser(result.user);
      return { success: true };
    }
    return { success: false, error: result.error || 'Authentication failed' };
  };

  const adminLoginGoogle = async (): Promise<{ success: boolean; error?: string }> => {
    const result = await loginAdminWithGoogle();
    if (result.success && result.token) {
      setIsAdmin(true);
      setAdminToken(result.token);
      if (result.user) setFirebaseAdminUser(result.user);
      return { success: true };
    }
    return { success: false, error: result.error || 'Google authentication failed' };
  };

  const adminRegister = async (email: string, password: string): Promise<{ success: boolean; error?: string }> => {
    const result = await registerAdminAccount(email, password);
    if (result.success && result.token) {
      setIsAdmin(true);
      setAdminToken(result.token);
      if (result.user) setFirebaseAdminUser(result.user);
      return { success: true };
    }
    return { success: false, error: result.error || 'Registration failed' };
  };

  const adminLogout = async () => {
    await logoutAdminUser();
    setIsAdmin(false);
    setAdminToken(null);
    setFirebaseAdminUser(null);
    setCurrentUser(defaultUsers[1]);
    setActiveTab('home');
  };

  // Update theme on html element
  useEffect(() => {
    localStorage.setItem('piflix_theme', theme);
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
    }
  }, [theme]);

  // Persist current user
  useEffect(() => {
    localStorage.setItem('piflix_current_user', JSON.stringify(currentUser));
  }, [currentUser]);

  // Persist content to localStorage cache for instant loading without flicker
  useEffect(() => {
    if (movies.length > 0) {
      try {
        localStorage.setItem('piflix_cached_movies', JSON.stringify(movies));
      } catch {}
    }
  }, [movies]);

  useEffect(() => {
    if (seriesList.length > 0) {
      try {
        localStorage.setItem('piflix_cached_series', JSON.stringify(seriesList));
      } catch {}
    }
  }, [seriesList]);

  // Track permanently deleted content IDs across reloads/syncs
  const getDeletedIds = (): Set<string> => {
    try {
      const stored = localStorage.getItem('piflix_deleted_content_ids');
      if (stored) return new Set(JSON.parse(stored));
    } catch {}
    return new Set();
  };

  // Remove a content item immediately from local state and remember its deleted status
  const removeContentItem = (id: string) => {
    try {
      const currentDeleted = getDeletedIds();
      currentDeleted.add(id);
      localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(currentDeleted)));
    } catch {}

    setMovies(prev => prev.filter(m => m.id !== id));
    setSeriesList(prev => prev.filter(s => s.id !== id));
    setCurrentRelease(prev => {
      if (!prev) return null;
      const newMovies = prev.movies.filter(m => m.id !== id);
      const newSeries = prev.series.filter(s => s.id !== id);
      return {
        ...prev,
        movies: newMovies,
        series: newSeries,
        counts: {
          ...prev.counts,
          movies: newMovies.length,
          series: newSeries.length
        }
      };
    });
    setSelectedContent(prev => (prev?.id === id ? null : prev));
    setActivePlayingItem(prev => (prev?.content.id === id ? null : prev));
  };

  const applyLiveLikeCounts = useCallback((countsMap: Record<string, number>, mergeOnly = false) => {
    if (!countsMap || typeof countsMap !== 'object') return;
    if (mergeOnly) {
      liveLikeCountsRef.current = { ...liveLikeCountsRef.current, ...countsMap };
    } else {
      liveLikeCountsRef.current = { ...countsMap };
    }

    const resolveCount = (id: string, fallback = 0): number => {
      if (Object.prototype.hasOwnProperty.call(countsMap, id)) {
        return Number(countsMap[id]) || 0;
      }
      if (!mergeOnly) return 0;
      return fallback;
    };

    setMovies(prev => prev.map(m => {
      const nextCount = resolveCount(m.id, m.likesCount || 0);
      return m.likesCount === nextCount ? m : { ...m, likesCount: nextCount };
    }));
    setSeriesList(prev => prev.map(s => {
      const nextCount = resolveCount(s.id, s.likesCount || 0);
      return s.likesCount === nextCount ? s : { ...s, likesCount: nextCount };
    }));
    setSelectedContent(prev => {
      if (!prev) return prev;
      const nextCount = resolveCount(prev.id, prev.likesCount || 0);
      return prev.likesCount === nextCount ? prev : { ...prev, likesCount: nextCount };
    });
  }, []);

  // Authoritative Published Release Snapshot handler (Requirements 1-7)
  const applyPublishedRelease = useCallback((release: PublishedRelease, options?: { force?: boolean }) => {
    if (!release || !Array.isArray(release.movies)) return;

    const incomingRevision = Number(release.revision) || 0;
    if (!options?.force && latestReleaseRevisionRef.current > 0 && incomingRevision > 0 && incomingRevision < latestReleaseRevisionRef.current) {
      // Prevent stale cached Firestore snapshots from overwriting a newer release already applied
      return;
    }
    if (incomingRevision > 0) {
      latestReleaseRevisionRef.current = options?.force
        ? incomingRevision
        : Math.max(latestReleaseRevisionRef.current, incomingRevision);
    }

    const deleted = getDeletedIds();

    // Incorporate any deleted content IDs from the canonical release
    if (Array.isArray(release.deletedContentIds)) {
      release.deletedContentIds.forEach(id => deleted.add(id));
      try { localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(deleted))); } catch {}
    }

    const countsSnapshot = liveLikeCountsRef.current;
    const cleanMovies = sortNewestFirst(release.movies.filter(m => !deleted.has(m.id)).map((m: any) => ({
      ...m,
      likesCount: Object.prototype.hasOwnProperty.call(countsSnapshot, m.id) ? countsSnapshot[m.id] : (Number(m.likesCount) || 0),
      genre: ensureGenreArray(m.genre, 'Action')
    })));
    const cleanSeries = sortNewestFirst(release.series.filter(s => !deleted.has(s.id)).map((s: any) => ({
      ...s,
      likesCount: Object.prototype.hasOwnProperty.call(countsSnapshot, s.id) ? countsSnapshot[s.id] : (Number(s.likesCount) || 0),
      genre: ensureGenreArray(s.genre, 'Drama')
    })));

    // STRICT CANONICAL REPLACEMENT: Both Web & Pi Network environments replace rather than merge!
    setMovies(cleanMovies);
    setSeriesList(cleanSeries);
    setCurrentRelease(release);

    try {
      localStorage.setItem('piflix_active_release', JSON.stringify(release));
      localStorage.setItem('piflix_current_release_id', release.releaseId);
      localStorage.setItem('piflix_current_release_revision', String(release.revision));
      localStorage.setItem('piflix_cached_movies', JSON.stringify(cleanMovies));
      localStorage.setItem('piflix_cached_series', JSON.stringify(cleanSeries));
    } catch {}

    setSelectedContent(prev => {
      if (!prev) return null;
      if (deleted.has(prev.id)) return null;
      const updated = cleanMovies.find(m => m.id === prev.id) || cleanSeries.find(s => s.id === prev.id);
      return updated ? { ...prev, ...updated, likesCount: updated.likesCount } : prev;
    });
    setActivePlayingItem(prev => (prev && deleted.has(prev.content.id) ? null : prev));
  }, []);

  // Admin action to publish current catalog to canonical release
  const publishRelease = async (publishedBy?: string, freshMovies?: Movie[], freshSeries?: TVSeries[]): Promise<PublishedRelease> => {
    setIsPublishingRelease(true);
    try {
      const deletedIds = Array.from(getDeletedIds());
      const effMovies = (freshMovies || movies).filter(m => !deletedIds.includes(m.id));
      const effSeries = (freshSeries || seriesList).filter(s => !deletedIds.includes(s.id));
      const release = await publishCatalogRelease(adminToken, {
        publishedBy: publishedBy || currentUser.email || 'Admin',
        ...(freshMovies ? { currentMovies: effMovies } : {}),
        ...(freshSeries ? { currentSeries: effSeries } : {}),
        deletedIds
      });
      applyPublishedRelease(release);
      setIsPublishingRelease(false);
      return release;
    } catch (err) {
      setIsPublishingRelease(false);
      throw err;
    }
  };

  const unmarkDeleted = (id: string) => {
    try {
      const currentDeleted = getDeletedIds();
      if (currentDeleted.has(id)) {
        currentDeleted.delete(id);
        localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(currentDeleted)));
      }
    } catch {}
  };

  // Immediate optimistic and cache-persisted update for any saved/edited content
  const updateContentItem = (item: ContentItem) => {
    unmarkDeleted(item.id);
    const now = new Date().toISOString();
    if (item.type === 'movie' || (!item.type && !item.id.startsWith('s-'))) {
      const movieObj: Movie = {
        id: item.id,
        title: item.title,
        description: item.description,
        poster: item.coverImageUrl || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
        backdrop: item.coverImageUrl || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
        coverImageUrl: item.coverImageUrl,
        videoUrl: item.videoUrl || '',
        trailerUrl: item.trailerUrl || '',
        year: Number(item.year) || new Date().getFullYear(),
        duration: Number(item.duration) || 95,
        genre: Array.isArray(item.genre) ? item.genre : String(item.genre || 'General').split(',').map(s => s.trim()),
        language: item.language || 'English',
        country: item.country || 'International',
        director: item.director || 'Creator',
        cast: item.cast || [],
        rating: Number(item.rating) || 8.0,
        ageClassification: 'PG-13',
        isPremium: item.accessType === 'premium',
        accessType: item.accessType || 'free',
        isFeatured: Boolean(item.isFeatured),
        isTrending: item.isTrending !== undefined ? item.isTrending : true,
        isPublished: item.published !== false,
        published: item.published !== false,
        qualityBadge: item.quality || 'HD',
        viewsCount: 0,
        likesCount: 0,
        createdAt: item.createdAt || now,
        updatedAt: item.updatedAt || now
      };
      setMovies(prev => {
        const next = [movieObj, ...prev.filter(m => m.id !== item.id)];
        try { localStorage.setItem('piflix_cached_movies', JSON.stringify(next)); } catch {}
        return next;
      });
      setSelectedContent(prev => (prev?.id === item.id ? movieObj : prev));
    } else {
      const seriesObj: TVSeries = {
        id: item.id,
        title: item.title,
        description: item.description,
        poster: item.coverImageUrl || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
        backdrop: item.coverImageUrl || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
        coverImageUrl: item.coverImageUrl,
        trailerUrl: item.trailerUrl || '',
        year: Number(item.year) || new Date().getFullYear(),
        genre: Array.isArray(item.genre) ? item.genre : String(item.genre || 'General').split(',').map(s => s.trim()),
        language: item.language || 'English',
        country: item.country || 'International',
        director: item.director || 'Creator',
        cast: item.cast || [],
        rating: Number(item.rating) || 8.5,
        ageClassification: 'PG-13',
        isPremium: item.accessType === 'premium',
        accessType: item.accessType || 'free',
        isFeatured: Boolean(item.isFeatured),
        isTrending: item.isTrending !== undefined ? item.isTrending : true,
        isPublished: item.published !== false,
        published: item.published !== false,
        qualityBadge: item.quality || 'HD',
        viewsCount: 0,
        likesCount: 0,
        seasonsCount: item.seasonsCount || (item.seasons ? item.seasons.length : 1),
        seasons: item.seasons as any,
        episodes: item.episodes as any,
        createdAt: item.createdAt || now,
        updatedAt: item.updatedAt || now
      };
      setSeriesList(prev => {
        const next = [seriesObj, ...prev.filter(s => s.id !== item.id)];
        try { localStorage.setItem('piflix_cached_series', JSON.stringify(next)); } catch {}
        return next;
      });
      setSelectedContent(prev => (prev?.id === item.id ? seriesObj : prev));
    }
  };

  // Helper to merge ContentItems into Movie / TVSeries state
  const mergeContentItems = useCallback((items: ContentItem[]) => {
    if (!items || !Array.isArray(items) || items.length === 0) return;
    const deleted = getDeletedIds();
    const activeItems = items.filter(i => !deleted.has(i.id) && i.published !== false);

    const moviesFromItems = activeItems.filter(i => i.type === 'movie' || (!i.type && !i.id.startsWith('s-')));
    const seriesFromItems = activeItems.filter(i => i.type === 'series' || (!i.type && i.id.startsWith('s-')));

    setMovies(prev => {
      const prevMap = new Map(prev.map(m => [m.id, m]));
      const countsSnapshot = liveLikeCountsRef.current;
      // Build incoming movies map
      const incomingMoviesMap = new Map<string, Movie>();
      moviesFromItems.forEach(item => {
        const existingLikesCount = Object.prototype.hasOwnProperty.call(countsSnapshot, item.id)
          ? countsSnapshot[item.id]
          : (prevMap.get(item.id)?.likesCount ?? Number((item as any).likesCount) ?? 0);
        incomingMoviesMap.set(item.id, {
          id: item.id,
          title: item.title,
          description: item.description,
          poster: item.coverImageUrl || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
          backdrop: item.coverImageUrl || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
          coverImageUrl: item.coverImageUrl || '',
          videoUrl: item.videoUrl || '',
          trailerUrl: item.trailerUrl || '',
          year: item.year || new Date().getFullYear(),
          duration: Number(item.duration) || 95,
          genre: Array.isArray(item.genre) ? item.genre : (item.genre ? String(item.genre).split(',').map(s => s.trim()) : ['Action']),
          language: item.language || 'English',
          country: item.country || 'International',
          director: item.director || 'Creator',
          cast: Array.isArray(item.cast) ? item.cast : [],
          rating: item.rating !== undefined ? Number(item.rating) : 8.0,
          ageClassification: (item as any).ageClassification || 'PG-13',
          isPremium: item.accessType === 'premium',
          accessType: item.accessType || (item.accessType === 'premium' ? 'premium' : 'free'),
          isFeatured: item.isFeatured !== undefined ? item.isFeatured : false,
          isTrending: item.isTrending !== undefined ? item.isTrending : true,
          isPublished: item.published !== false,
          published: item.published !== false,
          qualityBadge: item.quality || 'HD',
          viewsCount: prevMap.get(item.id)?.viewsCount ?? 0,
          likesCount: existingLikesCount,
          createdAt: item.createdAt || new Date().toISOString(),
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      });

      // The live Firestore content snapshot directly updates movies state:
      return sortNewestFirst(Array.from(incomingMoviesMap.values()).filter(m => !deleted.has(m.id)));
    });

    setSeriesList(prev => {
      const prevMap = new Map(prev.map(s => [s.id, s]));
      const countsSnapshot = liveLikeCountsRef.current;
      const incomingSeriesMap = new Map<string, TVSeries>();
      seriesFromItems.forEach(item => {
        const resolvedSeasons = item.seasons;
        const resolvedEpisodes = (item.episodes as any);
        const resolvedCount = item.seasonsCount || (resolvedSeasons ? resolvedSeasons.length : 1);
        const existingLikesCount = Object.prototype.hasOwnProperty.call(countsSnapshot, item.id)
          ? countsSnapshot[item.id]
          : (prevMap.get(item.id)?.likesCount ?? Number((item as any).likesCount) ?? 0);

        incomingSeriesMap.set(item.id, {
          id: item.id,
          title: item.title,
          description: item.description,
          poster: item.coverImageUrl || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
          backdrop: item.coverImageUrl || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
          coverImageUrl: item.coverImageUrl || '',
          trailerUrl: item.trailerUrl || '',
          year: item.year || new Date().getFullYear(),
          genre: Array.isArray(item.genre) ? item.genre : (item.genre ? String(item.genre).split(',').map(s => s.trim()) : ['Drama']),
          language: item.language || 'English',
          country: item.country || 'International',
          director: item.director || 'Creator',
          cast: Array.isArray(item.cast) ? item.cast : [],
          rating: item.rating !== undefined ? Number(item.rating) : 8.5,
          ageClassification: (item as any).ageClassification || 'PG-13',
          isPremium: item.accessType === 'premium',
          accessType: item.accessType || (item.accessType === 'premium' ? 'premium' : 'free'),
          isFeatured: item.isFeatured !== undefined ? item.isFeatured : false,
          isTrending: item.isTrending !== undefined ? item.isTrending : true,
          isPublished: item.published !== false,
          published: item.published !== false,
          qualityBadge: item.quality || 'HD',
          viewsCount: prevMap.get(item.id)?.viewsCount ?? 0,
          likesCount: existingLikesCount,
          seasonsCount: resolvedCount,
          seasons: resolvedSeasons,
          episodes: resolvedEpisodes,
          createdAt: item.createdAt || new Date().toISOString(),
          updatedAt: item.updatedAt || new Date().toISOString()
        });
      });

      // The live Firestore content snapshot directly updates series state:
      return sortNewestFirst(Array.from(incomingSeriesMap.values()).filter(s => !deleted.has(s.id)));
    });

    setSelectedContent(prev => {
      if (!prev) return null;
      if (deleted.has(prev.id)) return null;
      const updatedItem = activeItems.find(i => i.id === prev.id);
      if (!updatedItem) return prev;
      const countsSnapshot = liveLikeCountsRef.current;
      const nextLikesCount = Object.prototype.hasOwnProperty.call(countsSnapshot, prev.id)
        ? countsSnapshot[prev.id]
        : (prev.likesCount ?? Number((updatedItem as any).likesCount) ?? 0);
      return {
        ...prev,
        title: updatedItem.title || prev.title,
        description: updatedItem.description ?? prev.description,
        poster: updatedItem.coverImageUrl || prev.poster,
        backdrop: updatedItem.coverImageUrl || prev.backdrop,
        coverImageUrl: updatedItem.coverImageUrl || prev.coverImageUrl,
        genre: ensureGenreArray(updatedItem.genre, prev.genre?.[0] || 'General'),
        year: updatedItem.year || prev.year,
        rating: updatedItem.rating !== undefined ? Number(updatedItem.rating) : prev.rating,
        likesCount: nextLikesCount,
        updatedAt: updatedItem.updatedAt || prev.updatedAt,
        ...(updatedItem.seasons ? { seasons: updatedItem.seasons as any } : {}),
        ...(updatedItem.episodes ? { episodes: updatedItem.episodes as any } : {})
      };
    });
  }, []);

  const getEffectiveLikeUserId = useCallback((): string => {
    const cu = currentUserRef.current;
    const pioneer = resolveActivePioneerIdentity(cu);
    return pioneer.isAuthenticated ? pioneer.userId : (cu?.id || 'usr_demo');
  }, []);

  const deduplicateWatchlistItems = useCallback((items: WatchlistItem[]): WatchlistItem[] => {
    const seen = new Set<string>();
    const out: WatchlistItem[] = [];
    for (const item of items) {
      if (!item?.contentId || seen.has(item.contentId)) continue;
      seen.add(item.contentId);
      out.push(item);
    }
    return out;
  }, []);

  const getLatestEffectiveUser = useCallback((): User | null => {
    const cu = currentUserRef.current;
    if (cu && cu.id && cu.id !== 'usr_demo') {
      return cu;
    }
    if (typeof window !== 'undefined') {
      try {
        const rawStored = localStorage.getItem('piflix_current_user');
        if (rawStored) {
          const parsed = JSON.parse(rawStored);
          if (parsed && parsed.id && parsed.id !== 'usr_demo') {
            return parsed;
          }
        }
      } catch {
        // ignore storage parse failure
      }
    }
    return cu || null;
  }, []);

  const isStoredJwtValidForUser = useCallback((token: string | null, expectedUserId: string): boolean => {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    try {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
      const payload = JSON.parse(atob(padded));
      const nowSec = Math.floor(Date.now() / 1000);
      if (payload.exp && Number(payload.exp) <= nowSec + 30) return false;
      const tokenUserId = String(payload.userId || payload.sub || '').trim();
      if (!tokenUserId || (expectedUserId && tokenUserId !== expectedUserId)) return false;
      return true;
    } catch {
      return false;
    }
  }, []);

  const refreshPiSessionJwt = useCallback(async (): Promise<string | null> => {
    if (typeof window === 'undefined') return null;
    if (refreshPiJwtPromiseRef.current) {
      return refreshPiJwtPromiseRef.current;
    }

    const promise = (async (): Promise<string | null> => {
      try {
        const rawPiToken = localStorage.getItem('piflix_pi_access_token');
        const piAccessToken = rawPiToken && rawPiToken !== 'undefined' && rawPiToken !== 'null' ? rawPiToken.trim() : '';
        if (!piAccessToken) return null;

        const activeUser = getLatestEffectiveUser();
        const pioneer = resolveActivePioneerIdentity(activeUser);
        const resolvedUid =
          activeUser?.piUserId ||
          (typeof activeUser?.id === 'string' && activeUser.id.startsWith('usr_pi_')
            ? activeUser.id.slice(7)
            : undefined);

        const res = await fetch(resolveApiUrl('/api/auth/pi'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${piAccessToken}`
          },
          body: JSON.stringify({
            accessToken: piAccessToken,
            userId: activeUser?.id && activeUser.id !== 'usr_demo' ? activeUser.id : undefined,
            username: pioneer.isAuthenticated ? pioneer.username : (activeUser?.piUsername || activeUser?.username),
            piUsername: pioneer.isAuthenticated ? pioneer.username : (activeUser?.piUsername || activeUser?.username),
            uid: resolvedUid
          })
        });
        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        if (data?.success && typeof data.token === 'string' && data.token.split('.').length === 3) {
          localStorage.setItem('piflix_user_token', data.token);

          if (data.user && data.user.id && data.user.id !== 'usr_demo') {
            const preservedEmoji = activeUser?.profileEmoji || data.user.profileEmoji || '🐼';
            const syncedUser: User = {
              ...data.user,
              isPiUser: true,
              profileEmoji: preservedEmoji,
              profileImage: data.user.profileImage || preservedEmoji
            };
            try {
              localStorage.setItem('piflix_current_user', JSON.stringify(syncedUser));
              const visibleName = getVisiblePiUsername(syncedUser);
              if (visibleName && visibleName !== 'Pioneer' && !isUuidOrInternalId(visibleName)) {
                localStorage.setItem('piflix_authenticated_pi_username', visibleName);
              }
            } catch {
              // ignore storage write errors
            }
            activeWatchlistOwnerRef.current = syncedUser.id;
            setCurrentUser(prev => {
              if (
                prev?.id === syncedUser.id &&
                prev?.piUsername === syncedUser.piUsername &&
                prev?.username === syncedUser.username &&
                prev?.premiumStatus === syncedUser.premiumStatus
              ) {
                return prev;
              }
              return syncedUser;
            });
          }

          return data.token;
        }
      } catch {
        // ignore transient auth refresh error
      } finally {
        refreshPiJwtPromiseRef.current = null;
      }
      return null;
    })();

    refreshPiJwtPromiseRef.current = promise;
    return promise;
  }, [getLatestEffectiveUser]);

  const resolveWatchlistSessionToken = useCallback(async (forceRefresh: boolean = false): Promise<string | null> => {
    if (typeof window === 'undefined') return null;

    const activeUser = getLatestEffectiveUser();
    const isAdminSession = isAdmin || activeUser?.role === 'admin';
    if (isAdminSession) {
      if (auth.currentUser) {
        try {
          const freshAdminToken = await auth.currentUser.getIdToken(forceRefresh);
          if (freshAdminToken) {
            setAdminToken(freshAdminToken);
            localStorage.setItem('piflix_admin_token', freshAdminToken);
            return freshAdminToken;
          }
        } catch {
          // fallback to cached admin token if available
        }
      }
      const adm = adminToken || localStorage.getItem('piflix_admin_token');
      if (adm && !forceRefresh) return adm;
      if (adm) return adm;
    }

    const pioneer = resolveActivePioneerIdentity(activeUser);
    const rawStoredUserToken = localStorage.getItem('piflix_user_token');
    const storedUserToken = rawStoredUserToken && rawStoredUserToken !== 'undefined' && rawStoredUserToken !== 'null' ? rawStoredUserToken.trim() : null;
    const rawPiAccessToken = localStorage.getItem('piflix_pi_access_token');
    const piAccessToken = rawPiAccessToken && rawPiAccessToken !== 'undefined' && rawPiAccessToken !== 'null' ? rawPiAccessToken.trim() : '';
    const hasPiIdentity =
      pioneer.isAuthenticated ||
      Boolean(
        activeUser?.id &&
        activeUser.id !== 'usr_demo' &&
        !activeUser.id.toLowerCase().startsWith('usr_test') &&
        (activeUser.isPiUser || activeUser.piUserId || activeUser.id.startsWith('usr_pi_'))
      ) ||
      Boolean(piAccessToken);

    if (!hasPiIdentity) {
      if (!forceRefresh && isStoredJwtValidForUser(storedUserToken, activeUser?.id && activeUser.id !== 'usr_demo' ? activeUser.id : '')) {
        return storedUserToken;
      }
      return null;
    }

    const expectedUserId = pioneer.userId || (activeUser?.id && activeUser.id !== 'usr_demo' ? activeUser.id : '');
    if (!forceRefresh && isStoredJwtValidForUser(storedUserToken, expectedUserId)) {
      return storedUserToken;
    }

    if (piAccessToken) {
      const refreshed = await refreshPiSessionJwt();
      if (refreshed) return refreshed;
      return piAccessToken;
    }

    if (isStoredJwtValidForUser(storedUserToken, '')) {
      return storedUserToken;
    }

    return null;
  }, [isAdmin, adminToken, getLatestEffectiveUser, isStoredJwtValidForUser, refreshPiSessionJwt]);

  const fetchAuthenticatedWatchlist = useCallback(async (): Promise<WatchlistItem[]> => {
    if (piAuthInFlightRef.current) {
      try {
        await piAuthInFlightRef.current;
      } catch {
        // continue with available stored session
      }
    }

    const activeUser = getLatestEffectiveUser();
    const pioneer = resolveActivePioneerIdentity(activeUser);
    const ownerIdSnapshot = pioneer.isAuthenticated ? pioneer.userId : (activeUser?.id || '');
    const startEpoch = watchlistSyncEpochRef.current;
    const token = await resolveWatchlistSessionToken(false);
    if (!token) {
      if (activeWatchlistOwnerRef.current === ownerIdSnapshot && watchlistSyncEpochRef.current === startEpoch) {
        setWatchlist([]);
      }
      return [];
    }

    setIsWatchlistLoading(true);
    try {
      const doFetch = (bearer: string) =>
        fetch(resolveApiUrl(`/api/watchlist?_t=${Date.now()}`), {
          headers: { Authorization: `Bearer ${bearer}` }
        });

      let res = await doFetch(token);
      if (res.status === 401 || res.status === 403) {
        const refreshedToken = await resolveWatchlistSessionToken(true);
        if (refreshedToken && refreshedToken !== token) {
          res = await doFetch(refreshedToken);
        }
        if ((res.status === 401 || res.status === 403) && !isAdmin && activeUser?.role !== 'admin') {
          const rawFallbackPi = localStorage.getItem('piflix_pi_access_token');
          const fallbackPiToken = rawFallbackPi && rawFallbackPi !== 'undefined' && rawFallbackPi !== 'null' ? rawFallbackPi.trim() : '';
          if (fallbackPiToken && fallbackPiToken !== token && fallbackPiToken !== refreshedToken) {
            res = await doFetch(fallbackPiToken);
          }
        }
      }

      if (!res.ok) {
        return [];
      }
      const data = await res.json().catch(() => []);
      if (!Array.isArray(data)) return [];
      const deduped = deduplicateWatchlistItems(data);
      if (watchlistSyncEpochRef.current === startEpoch && (activeWatchlistOwnerRef.current !== 'usr_demo' || isAdmin)) {
        setWatchlist(deduped);
      }
      return deduped;
    } finally {
      setIsWatchlistLoading(false);
    }
  }, [getLatestEffectiveUser, isAdmin, resolveWatchlistSessionToken, deduplicateWatchlistItems]);

  const refreshContentLikes = useCallback(async (contentId?: string) => {
    try {
      const effectiveUserId = getEffectiveLikeUserId();
      const ts = Date.now();
      if (contentId) {
        const res = await fetch(
          resolveApiUrl(`/api/content/${encodeURIComponent(contentId)}/likes?userId=${encodeURIComponent(effectiveUserId)}&_t=${ts}`)
        );
        if (!res.ok) return;
        const data = await res.json();
        if (data?.success) {
          const nextCount = Number(data.likesCount) || 0;
          applyLiveLikeCounts({ [contentId]: nextCount }, true);
          setLikedIds(prev => (data.liked ? Array.from(new Set([...prev, contentId])) : prev.filter(id => id !== contentId)));
        }
        return;
      }

      const [countsRes, userLikesRes] = await Promise.all([
        fetch(resolveApiUrl(`/api/likes/counts?_t=${ts}`)).then(r => r.json()).catch(() => null),
        fetch(resolveApiUrl(`/api/likes?userId=${encodeURIComponent(effectiveUserId)}&_t=${ts}`)).then(r => r.json()).catch(() => null)
      ]);
      if (countsRes?.success && countsRes.counts && typeof countsRes.counts === 'object') {
        applyLiveLikeCounts(countsRes.counts, false);
      }
      if (Array.isArray(userLikesRes)) {
        setLikedIds(userLikesRes);
      }
    } catch {
      // ignore transient network error
    }
  }, [getEffectiveLikeUserId, applyLiveLikeCounts]);

  // Lightweight catalog-only version check & revalidation for active PiNet / Pi Browser sessions
  const refreshCatalogOnly = useCallback(async (forceFullSync = false): Promise<boolean> => {
    if (catalogSyncInFlightRef.current) {
      return catalogSyncInFlightRef.current;
    }

    const op = (async (): Promise<boolean> => {
      try {
        lastCatalogCheckAtRef.current = Date.now();
        const versionInfo = await fetchReleaseVersion();

        if (
          !forceFullSync &&
          versionInfo &&
          latestServerSignatureRef.current &&
          versionInfo.catalogSignature === latestServerSignatureRef.current
        ) {
          return false;
        }

        const timestamp = Date.now();
        const deleted = getDeletedIds();
        const [authoritativeDeletedIds, releaseRes] = await Promise.all([
          fetchAuthoritativeDeletedIds().catch(() => []),
          fetchActiveRelease()
        ]);

        if (Array.isArray(authoritativeDeletedIds) && authoritativeDeletedIds.length > 0) {
          authoritativeDeletedIds.forEach(id => deleted.add(id));
          try { localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(deleted))); } catch {}
        }

        if (releaseRes && releaseRes.releaseId && Array.isArray(releaseRes.movies)) {
          try {
            localStorage.removeItem('piflix_cached_movies');
            localStorage.removeItem('piflix_cached_series');
          } catch {}
          applyPublishedRelease(releaseRes, { force: true });
          if (versionInfo?.catalogSignature) {
            latestServerSignatureRef.current = versionInfo.catalogSignature;
          }
          refreshContentLikes().catch(() => {});
          return true;
        }

        const [moviesRes, seriesRes] = await Promise.all([
          fetch(resolveApiUrl(`/api/movies?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => []),
          fetch(resolveApiUrl(`/api/series?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => [])
        ]);
        if (Array.isArray(moviesRes)) {
          const cleanMovies = sortNewestFirst(moviesRes.filter((m: Movie) => !deleted.has(m.id)).map((m: any) => ({
            ...m,
            likesCount: Object.prototype.hasOwnProperty.call(liveLikeCountsRef.current, m.id) ? liveLikeCountsRef.current[m.id] : (Number(m.likesCount) || 0),
            genre: ensureGenreArray(m.genre, 'Action')
          })));
          setMovies(cleanMovies);
          try { localStorage.setItem('piflix_cached_movies', JSON.stringify(cleanMovies)); } catch {}
        }
        if (Array.isArray(seriesRes)) {
          const cleanSeries = sortNewestFirst(seriesRes.filter((s: TVSeries) => !deleted.has(s.id)).map((s: any) => ({
            ...s,
            likesCount: Object.prototype.hasOwnProperty.call(liveLikeCountsRef.current, s.id) ? liveLikeCountsRef.current[s.id] : (Number(s.likesCount) || 0),
            genre: ensureGenreArray(s.genre, 'Drama')
          })));
          setSeriesList(cleanSeries);
          try { localStorage.setItem('piflix_cached_series', JSON.stringify(cleanSeries)); } catch {}
        }
        if (versionInfo?.catalogSignature) {
          latestServerSignatureRef.current = versionInfo.catalogSignature;
        }
        return true;
      } catch {
        return false;
      } finally {
        catalogSyncInFlightRef.current = null;
      }
    })();

    catalogSyncInFlightRef.current = op;
    return op;
  }, [applyPublishedRelease, refreshContentLikes]);

  // Load initial content & settings from authoritative source with safe cache revalidation
  const refreshContent = async () => {
    try {
      const deleted = getDeletedIds();
      const timestamp = Date.now();
      const effectiveUserId = getEffectiveLikeUserId();
      const [authoritativeDeletedIds, releaseRes, versionRes, settingsRes, historyRes, watchlistRes, notifsRes, likesRes, likeCountsRes] = await Promise.all([
        fetchAuthoritativeDeletedIds().catch(() => []),
        fetchActiveRelease(),
        fetchReleaseVersion().catch(() => null),
        fetch(resolveApiUrl(`/api/settings?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => null),
        fetch(resolveApiUrl(`/api/history?userId=${encodeURIComponent(effectiveUserId)}&_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => []),
        fetchAuthenticatedWatchlist().catch(() => []),
        fetch(resolveApiUrl(`/api/notifications?userId=${encodeURIComponent(effectiveUserId)}&_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => []),
        fetch(resolveApiUrl(`/api/likes?userId=${encodeURIComponent(effectiveUserId)}&_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => []),
        fetch(resolveApiUrl(`/api/likes/counts?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => null)
      ]);

      if (likeCountsRes?.success && likeCountsRes.counts && typeof likeCountsRes.counts === 'object') {
        liveLikeCountsRef.current = { ...likeCountsRes.counts };
      }

      if (Array.isArray(authoritativeDeletedIds) && authoritativeDeletedIds.length > 0) {
        authoritativeDeletedIds.forEach(id => deleted.add(id));
        try { localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(deleted))); } catch {}
      }

      if (versionRes?.catalogSignature) {
        latestServerSignatureRef.current = versionRes.catalogSignature;
      }

      // If authoritative release is available, adopt it directly as canonical source
      if (releaseRes && releaseRes.releaseId && Array.isArray(releaseRes.movies)) {
        // Safe cache invalidation / revalidation:
        const cachedReleaseId = localStorage.getItem('piflix_current_release_id');
        const cachedRevision = localStorage.getItem('piflix_current_release_revision');
        const isStale = cachedReleaseId !== releaseRes.releaseId ||
                        Number(cachedRevision) !== releaseRes.revision ||
                        (Array.isArray(releaseRes.deletedContentIds) && releaseRes.deletedContentIds.some(id => !deleted.has(id)));

        if (isStale) {
          try {
            localStorage.removeItem('piflix_cached_movies');
            localStorage.removeItem('piflix_cached_series');
          } catch {}
        }

        applyPublishedRelease(releaseRes, { force: true });

        // Development diagnostic logging (Requirement Step 8)
        console.info('[PiFlix Catalog Sync]', {
          source: 'Authoritative Published Release',
          releaseId: releaseRes.releaseId,
          revision: releaseRes.revision,
          moviesCount: releaseRes.counts?.movies ?? releaseRes.movies.length,
          seriesCount: releaseRes.counts?.series ?? releaseRes.series.length,
          environment: typeof window !== 'undefined' && window.location.hostname.includes('pinet.com') ? 'Pi Browser (PiNet)' : 'Normal Web',
          cacheStatus: isStale ? 'INVALIDATED_AND_REVALIDATED' : 'CONSISTENT'
        });
      } else {
        // Fallback to /api/movies and /api/series if no release was packaged yet
        const [moviesRes, seriesRes] = await Promise.all([
          fetch(resolveApiUrl(`/api/movies?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => []),
          fetch(resolveApiUrl(`/api/series?_t=${timestamp}`), { cache: 'no-store' }).then(r => r.json()).catch(() => [])
        ]);
        if (Array.isArray(moviesRes)) {
          const cleanMovies = sortNewestFirst(moviesRes.filter((m: Movie) => !deleted.has(m.id)).map((m: any) => ({
            ...m,
            likesCount: Object.prototype.hasOwnProperty.call(liveLikeCountsRef.current, m.id) ? liveLikeCountsRef.current[m.id] : (Number(m.likesCount) || 0),
            genre: ensureGenreArray(m.genre, 'Action')
          })));
          setMovies(cleanMovies);
          try { localStorage.setItem('piflix_cached_movies', JSON.stringify(cleanMovies)); } catch {}
        }
        if (Array.isArray(seriesRes)) {
          const cleanSeries = sortNewestFirst(seriesRes.filter((s: TVSeries) => !deleted.has(s.id)).map((s: any) => ({
            ...s,
            likesCount: Object.prototype.hasOwnProperty.call(liveLikeCountsRef.current, s.id) ? liveLikeCountsRef.current[s.id] : (Number(s.likesCount) || 0),
            genre: ensureGenreArray(s.genre, 'Drama')
          })));
          setSeriesList(cleanSeries);
          try { localStorage.setItem('piflix_cached_series', JSON.stringify(cleanSeries)); } catch {}
        }
      }

      if (likeCountsRes?.success && likeCountsRes.counts && typeof likeCountsRes.counts === 'object') {
        applyLiveLikeCounts(likeCountsRes.counts, false);
      }
      if (settingsRes && settingsRes.appName) {
        setSettings(prev => {
          const merged = { ...prev, ...settingsRes };
          localStorage.setItem('piflix_app_settings', JSON.stringify(merged));
          return merged;
        });
      }
      if (Array.isArray(historyRes)) setWatchHistory(historyRes);
      if (Array.isArray(notifsRes)) setNotifications(notifsRes);
      if (Array.isArray(likesRes)) setLikedIds(likesRes);
    } catch (err) {
      console.warn('Backend fetch error, relying on initial state', err);
    }
  };

  // Real-time Firestore Published Release Sync:
  // When Admin publishes a new release snapshot, all connected clients (Web and Pi Browser)
  // immediately update to the canonical release snapshot without needing a manual reload!
  useEffect(() => {
    const unsubscribe = subscribeToActiveRelease(
      (remoteRelease) => {
        if (remoteRelease && remoteRelease.releaseId) {
          applyPublishedRelease(remoteRelease);
        }
      },
      () => {
        refreshCatalogOnly(true);
      }
    );
    return () => unsubscribe();
  }, [applyPublishedRelease, refreshCatalogOnly]);

  // Real-time Firestore sync: Any newly added or updated content syncs immediately!
  useEffect(() => {
    const unsubscribe = subscribeToContent(
      (items) => {
        mergeContentItems(items);
      },
      false,
      () => {
        refreshCatalogOnly(true);
      }
    );
    return () => unsubscribe();
  }, [mergeContentItems, refreshCatalogOnly]);

  // Real-time Firestore Likes sync: Multi-user live like counts across Movies & Series
  useEffect(() => {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let initialDone = false;
    const unsubscribe = onSnapshot(collection(db, 'likes'), (snapshot) => {
      const firestoreUniqueUsers = new Map<string, Set<string>>();
      const currentUserId = getEffectiveLikeUserId();
      const myLikedInFirestore: string[] = [];

      snapshot.forEach(docSnap => {
        const d = docSnap.data() as Partial<LikedItem>;
        if (!d?.contentId || !d?.userId) return;
        let usersSet = firestoreUniqueUsers.get(d.contentId);
        if (!usersSet) {
          usersSet = new Set<string>();
          firestoreUniqueUsers.set(d.contentId, usersSet);
        }
        usersSet.add(d.userId);
        if (d.userId === currentUserId) {
          myLikedInFirestore.push(d.contentId);
        }
      });

      const fsCounts: Record<string, number> = {};
      firestoreUniqueUsers.forEach((set, cid) => {
        fsCounts[cid] = set.size;
      });

      if (snapshot.docChanges().length > 0 && initialDone) {
        applyLiveLikeCounts(fsCounts, false);
        setLikedIds(Array.from(new Set(myLikedInFirestore)));
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          refreshContentLikes();
        }, 250);
      } else {
        initialDone = true;
      }
    }, (err) => {
      console.warn('[Firestore Likes Listener Notice]:', err);
    });

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubscribe();
    };
  }, [getEffectiveLikeUserId, applyLiveLikeCounts, refreshContentLikes]);

  // Real-time Firestore deleted items registry sync: Instantly removes deleted titles across all app views
  useEffect(() => {
    const unsubscribe = subscribeToDeletedItems(
      (ids) => {
        if (Array.isArray(ids) && ids.length > 0) {
          const deletedSet = getDeletedIds();
          let changed = false;
          ids.forEach(id => {
            if (!deletedSet.has(id)) {
              deletedSet.add(id);
              changed = true;
            }
          });
          if (changed) {
            try {
              localStorage.setItem('piflix_deleted_content_ids', JSON.stringify(Array.from(deletedSet)));
              const rawM = localStorage.getItem('piflix_cached_movies');
              if (rawM) {
                const parsedM = JSON.parse(rawM);
                if (Array.isArray(parsedM)) {
                  localStorage.setItem('piflix_cached_movies', JSON.stringify(parsedM.filter((m: any) => !deletedSet.has(m.id))));
                }
              }
              const rawS = localStorage.getItem('piflix_cached_series');
              if (rawS) {
                const parsedS = JSON.parse(rawS);
                if (Array.isArray(parsedS)) {
                  localStorage.setItem('piflix_cached_series', JSON.stringify(parsedS.filter((s: any) => !deletedSet.has(s.id))));
                }
              }
              const rawRel = localStorage.getItem('piflix_active_release');
              if (rawRel) {
                const parsedRel = JSON.parse(rawRel);
                if (parsedRel && Array.isArray(parsedRel.movies)) {
                  parsedRel.movies = parsedRel.movies.filter((m: any) => !deletedSet.has(m.id));
                  parsedRel.series = (parsedRel.series || []).filter((s: any) => !deletedSet.has(s.id));
                  parsedRel.counts = {
                    ...parsedRel.counts,
                    movies: parsedRel.movies.length,
                    series: parsedRel.series.length
                  };
                  localStorage.setItem('piflix_active_release', JSON.stringify(parsedRel));
                }
              }
            } catch {}
            setMovies(prev => prev.filter(m => !deletedSet.has(m.id)));
            setSeriesList(prev => prev.filter(s => !deletedSet.has(s.id)));
            setCurrentRelease(prev => {
              if (!prev) return null;
              return {
                ...prev,
                movies: prev.movies.filter(m => !deletedSet.has(m.id)),
                series: prev.series.filter(s => !deletedSet.has(s.id)),
                counts: {
                  ...prev.counts,
                  movies: prev.movies.filter(m => !deletedSet.has(m.id)).length,
                  series: prev.series.filter(s => !deletedSet.has(s.id)).length
                }
              };
            });
            setSelectedContent(prev => (prev && deletedSet.has(prev.id) ? null : prev));
            setActivePlayingItem(prev => (prev && deletedSet.has(prev.content.id) ? null : prev));
          }
        }
      },
      () => {
        refreshCatalogOnly(true);
      }
    );
    return () => unsubscribe();
  }, [refreshCatalogOnly]);

  // Foreground, WebView-resume, reconnect, and lightweight version polling for PiNet / Pi Browser
  // Guarantees already-open Pi Browser / PiNet sessions stay synchronized when WebView sockets suspend or drop
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const triggerDebouncedVersionCheck = (forceFull = false) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (!forceFull && now - lastCatalogCheckAtRef.current < 1500) return;
      refreshCatalogOnly(forceFull);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        triggerDebouncedVersionCheck(false);
      }
    };

    const handleFocus = () => {
      triggerDebouncedVersionCheck(false);
    };

    const handlePageShow = () => {
      triggerDebouncedVersionCheck(false);
    };

    const handleOnline = () => {
      triggerDebouncedVersionCheck(true);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);
    window.addEventListener('online', handleOnline);

    const pollInterval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        refreshCatalogOnly(false);
      }
    }, 12000);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
      window.clearInterval(pollInterval);
    };
  }, [refreshCatalogOnly]);

  // Real-time Firestore Settings sync: Settings updates propagate in real time across the platform!
  useEffect(() => {
    fetchSettingsFromFirestore().then((fbSettings) => {
      if (fbSettings && fbSettings.appName) {
        setSettings(prev => {
          const merged = { ...prev, ...fbSettings };
          localStorage.setItem('piflix_app_settings', JSON.stringify(merged));
          return merged;
        });
      }
    });

    const unsubscribe = subscribeToSettings((firestoreSettings) => {
      if (firestoreSettings && firestoreSettings.appName) {
        setSettings(prev => {
          const merged = { ...prev, ...firestoreSettings };
          localStorage.setItem('piflix_app_settings', JSON.stringify(merged));
          return merged;
        });
      }
    });

    return () => unsubscribe();
  }, []);

  useEffect(() => {
    refreshContent();
  }, [currentUser.id]);

  // Real-time Firestore Notifications sync: Persistent across page reloads and devices
  useEffect(() => {
    const unsubscribe = subscribeToUserNotifications(currentUser.id, (userNotifs) => {
      setNotifications(userNotifs);
    });
    return () => unsubscribe();
  }, [currentUser.id]);

  const toggleTheme = () => {
    setTheme(prev => (prev === 'dark' ? 'light' : 'dark'));
  };

  const updateSettings = async (newSettings: Partial<AppSettings>) => {
    // 1. Optimistically update local state & disk cache immediately
    setSettings(prev => {
      const merged = { ...prev, ...newSettings };
      localStorage.setItem('piflix_app_settings', JSON.stringify(merged));
      return merged;
    });

    // 2. Persist to production Firestore database
    try {
      await saveSettingsToFirestore(newSettings);
    } catch (fsErr) {
      console.warn('Firestore settings write notice:', fsErr);
    }

    // 3. Persist to backend server API
    try {
      const token = adminToken || localStorage.getItem('piflix_admin_token');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
      const res = await fetch('/api/settings', {
        method: 'PUT',
        headers,
        body: JSON.stringify(newSettings)
      });
      const data = await res.json();
      if (data && data.settings) {
        setSettings(prev => {
          const merged = { ...prev, ...data.settings };
          localStorage.setItem('piflix_app_settings', JSON.stringify(merged));
          return merged;
        });
      }
    } catch (err) {
      console.warn('Backend settings update notice:', err);
    }
  };

  const login = async (username: string) => {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username })
      });
      const data = await res.json();
      if (data.success && data.user) {
        if (typeof data.token === 'string' && data.token.split('.').length === 3) {
          localStorage.setItem('piflix_user_token', data.token);
        }
        setCurrentUser(data.user);
        return true;
      }
    } catch (e) {
      console.error(e);
    }
    return false;
  };

  // User switching data isolation: Load user-specific watchlist, history, likes, and profileEmoji whenever currentUser.id changes
  useEffect(() => {
    if (!currentUser?.id) return;

    // User profile emoji resolution & isolation:
    const userSpecificKey = `piflix_user_emoji_${currentUser.id}`;
    const piUserKey = currentUser.piUserId ? `piflix_user_emoji_${currentUser.piUserId}` : null;
    const cachedEmoji = localStorage.getItem(userSpecificKey) || (piUserKey ? localStorage.getItem(piUserKey) : null);

    if (cachedEmoji) {
      if (currentUser.profileEmoji !== cachedEmoji) {
        setCurrentUser(prev => ({
          ...prev,
          profileEmoji: cachedEmoji,
          profileImage: cachedEmoji
        }));
      }
    } else if (currentUser.profileEmoji) {
      localStorage.setItem(userSpecificKey, currentUser.profileEmoji);
      if (piUserKey) localStorage.setItem(piUserKey, currentUser.profileEmoji);
    } else {
      // Check if this user has a saved profileEmoji in Firestore or server
      const userDocRef = doc(db, 'users', currentUser.id);
      getDoc(userDocRef).then((snap) => {
        if (snap.exists() && snap.data()?.profileEmoji) {
          const savedEmoji = snap.data().profileEmoji;
          localStorage.setItem(userSpecificKey, savedEmoji);
          if (piUserKey) localStorage.setItem(piUserKey, savedEmoji);
          setCurrentUser(prev => ({
            ...prev,
            profileEmoji: savedEmoji,
            profileImage: savedEmoji
          }));
        } else {
          // First-time Pi User: set default to 🐼, persist it to that user's profile, display 🐼
          const defaultEmoji = '🐼';
          localStorage.setItem(userSpecificKey, defaultEmoji);
          if (piUserKey) localStorage.setItem(piUserKey, defaultEmoji);
          setCurrentUser(prev => ({
            ...prev,
            profileEmoji: defaultEmoji,
            profileImage: (prev.profileImage && !prev.profileImage.startsWith('http') && prev.profileImage.length <= 4) ? prev.profileImage : defaultEmoji
          }));
          fetch('/api/user/emoji', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: currentUser.id, emoji: defaultEmoji })
          }).catch(() => {});
          setDoc(userDocRef, { profileEmoji: defaultEmoji }, { merge: true }).catch(() => {});
        }
      }).catch(() => {
        if (!currentUser.profileEmoji) {
          setCurrentUser(prev => ({ ...prev, profileEmoji: '🐼' }));
        }
      });
    }

    // Clear previous user's private My List only when actually switching between different accounts
    if (previousLoadedWatchlistUserRef.current && previousLoadedWatchlistUserRef.current !== currentUser.id) {
      setWatchlist([]);
    }
    previousLoadedWatchlistUserRef.current = currentUser.id;

    const fetchUserData = async () => {
      try {
        const effectiveUserId = getEffectiveLikeUserId();
        const ts = Date.now();
        const [histRes, , likesRes, likeCountsRes] = await Promise.all([
          fetch(resolveApiUrl(`/api/history?userId=${encodeURIComponent(effectiveUserId)}&_t=${ts}`)).then(r => r.json()).catch(() => []),
          fetchAuthenticatedWatchlist().catch(() => []),
          fetch(resolveApiUrl(`/api/likes?userId=${encodeURIComponent(effectiveUserId)}&_t=${ts}`)).then(r => r.json()).catch(() => []),
          fetch(resolveApiUrl(`/api/likes/counts?_t=${ts}`)).then(r => r.json()).catch(() => null)
        ]);
        if (Array.isArray(histRes)) setWatchHistory(histRes);
        if (Array.isArray(likesRes)) setLikedIds(likesRes);
        if (likeCountsRes?.success && likeCountsRes.counts && typeof likeCountsRes.counts === 'object') {
          applyLiveLikeCounts(likeCountsRes.counts, false);
        }
      } catch (err) {
        console.warn('Failed loading user-specific data:', err);
      }
    };
    fetchUserData();
  }, [currentUser?.id, isAdmin, getEffectiveLikeUserId, applyLiveLikeCounts, fetchAuthenticatedWatchlist]);

  const updateProfileEmoji = async (newEmoji: string) => {
    if (!currentUser?.id) return;
    const cleanEmoji = newEmoji.trim();
    const updatedUser: User = {
      ...currentUser,
      profileEmoji: cleanEmoji,
      profileImage: cleanEmoji
    };

    // 1. Immediately update active user state (Navbar button and profile panel update immediately)
    setCurrentUser(updatedUser);

    // 2. Persist to isolated user-specific local storage cache
    const userSpecificKey = `piflix_user_emoji_${currentUser.id}`;
    localStorage.setItem(userSpecificKey, cleanEmoji);
    if (currentUser.piUserId) {
      localStorage.setItem(`piflix_user_emoji_${currentUser.piUserId}`, cleanEmoji);
    }
    localStorage.setItem('piflix_current_user', JSON.stringify(updatedUser));

    // 3. Persist to server store via API
    try {
      await fetch('/api/user/emoji', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: currentUser.id, emoji: cleanEmoji })
      });
    } catch (err) {
      console.warn('Notice saving emoji to server:', err);
    }

    // 4. Persist to Firestore directly for authenticated user resilience
    try {
      const userDocRef = doc(db, 'users', currentUser.id);
      await setDoc(userDocRef, { profileEmoji: cleanEmoji, profileImage: cleanEmoji }, { merge: true });
    } catch (fsErr) {
      console.warn('Notice saving profileEmoji to Firestore:', fsErr);
    }
  };

  const logout = () => {
    watchlistSyncEpochRef.current += 1;
    localStorage.removeItem('piflix_pi_access_token');
    localStorage.removeItem('piflix_user_token');
    localStorage.removeItem('piflix_current_user');
    localStorage.removeItem('piflix_authenticated_pi_username');
    setWatchlist([]);
    setWatchlistPendingIds({});
    setWatchlistError(null);
    setWatchHistory([]);
    setLikedIds([]);
    setCurrentUser(defaultUsers[1]); // revert to demo user
    setActiveTab('home');
  };

  const openDetails = (content: Movie | TVSeries, type?: ContentType) => {
    const determinedType = type || ('seasonsCount' in content ? 'series' : 'movie');
    setSelectedContent(content);
    setSelectedContentType(determinedType);
    const pioneer = resolveActivePioneerIdentity(currentUser);
    if (pioneer.isAuthenticated || isAdmin) {
      void fetchAuthenticatedWatchlist();
    }
  };

  const closeDetails = () => {
    setSelectedContent(null);
  };

  const playVideo = (content: Movie | TVSeries, episode?: Episode, initialSeek?: number) => {
    const isSeries = 'seasonsCount' in content;
    if (isSeries && !episode) {
      openDetails(content, 'series');
      return;
    }
    setActivePlayingItem({
      content,
      episode,
      initialSeek
    });
  };

  const closePlayer = () => {
    setActivePlayingItem(null);
    // Refresh history
    fetch(`/api/history?userId=${currentUser.id}`)
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data)) setWatchHistory(data);
      })
      .catch(() => {});
  };

  const toggleWatchlist = async (contentId: string, contentType: ContentType): Promise<boolean> => {
    const currentlyInList = watchlist.some(w => w.contentId === contentId);
    if (!contentId || inFlightWatchlistToggleRef.current.has(contentId)) {
      return currentlyInList;
    }

    inFlightWatchlistToggleRef.current.add(contentId);
    setWatchlistPendingIds(prev => ({ ...prev, [contentId]: true }));
    setWatchlistError(prev => (prev?.contentId === contentId ? null : prev));

    try {
      // Wait cleanly if initial Pi authentication on app load is still settling
      if (piAuthInFlightRef.current) {
        try {
          await piAuthInFlightRef.current;
        } catch {
          // continue using stored session fallback
        }
      }

      const activeUser = getLatestEffectiveUser();
      const token = await resolveWatchlistSessionToken(false);

      if (!token) {
        setWatchlistError({
          contentId,
          message: 'My List is saved per signed-in Pioneer account.',
          canRetry: false
        });
        return currentlyInList;
      }

      const resolvedPioneer = resolveActivePioneerIdentity(activeUser);
      const ownerSnapshot =
        activeWatchlistOwnerRef.current && activeWatchlistOwnerRef.current !== 'usr_demo'
          ? activeWatchlistOwnerRef.current
          : (resolvedPioneer.isAuthenticated ? resolvedPioneer.userId : (activeUser?.id || ''));

      const sendToggle = (bearer: string) =>
        fetch(resolveApiUrl('/api/watchlist/toggle'), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bearer}`
          },
          body: JSON.stringify({
            contentId,
            contentType
          })
        });

      let res = await sendToggle(token);
      if (res.status === 401 || res.status === 403) {
        const refreshedToken = await resolveWatchlistSessionToken(true);
        if (refreshedToken && refreshedToken !== token) {
          res = await sendToggle(refreshedToken);
        }
        if ((res.status === 401 || res.status === 403) && !isAdmin && activeUser?.role !== 'admin') {
          const rawFallbackPi = localStorage.getItem('piflix_pi_access_token');
          const fallbackPiToken = rawFallbackPi && rawFallbackPi !== 'undefined' && rawFallbackPi !== 'null' ? rawFallbackPi.trim() : '';
          if (fallbackPiToken && fallbackPiToken !== token && fallbackPiToken !== refreshedToken) {
            res = await sendToggle(fallbackPiToken);
          }
        }
      }

      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        if (res.status === 404) {
          setWatchlistError({
            contentId,
            message: 'This title is currently unavailable to add to My List.',
            canRetry: false
          });
        } else if (res.status === 401 || res.status === 403) {
          setWatchlistError({
            contentId,
            message: 'Unable to update My List right now. Please try again later.',
            canRetry: false
          });
        } else {
          setWatchlistError({
            contentId,
            message: 'Unable to save to My List right now. Please check your connection.',
            canRetry: false
          });
        }
        return currentlyInList;
      }

      const inWatchlist = Boolean(data.inWatchlist);
      watchlistSyncEpochRef.current += 1;
      setWatchlistError(null);

      const confirmedOwner = data.item?.userId || ownerSnapshot;
      if (confirmedOwner && confirmedOwner !== 'usr_demo') {
        activeWatchlistOwnerRef.current = confirmedOwner;
      }

      if (activeWatchlistOwnerRef.current !== 'usr_demo' || isAdmin) {
        if (Array.isArray(data.items)) {
          setWatchlist(deduplicateWatchlistItems(data.items));
        } else if (inWatchlist) {
          const movie = movies.find(m => m.id === contentId);
          const series = seriesList.find(s => s.id === contentId);
          const confirmedItem: WatchlistItem & { content?: Movie | TVSeries } = {
            id: data.item?.id || `wl-${Date.now()}`,
            userId: confirmedOwner || ownerSnapshot,
            contentId,
            contentType: data.item?.contentType || contentType,
            addedAt: data.item?.addedAt || new Date().toISOString(),
            content: data.item?.content || movie || series
          };
          setWatchlist(prev => deduplicateWatchlistItems([confirmedItem, ...prev.filter(w => w.contentId !== contentId)]));
        } else {
          setWatchlist(prev => prev.filter(w => w.contentId !== contentId));
        }
      }

      return inWatchlist;
    } catch (e: any) {
      console.warn('[My List] Failed to persist watchlist update; keeping true persisted state:', e);
      setWatchlistError({
        contentId,
        message: 'Unable to save to My List right now. Please check your connection.',
        canRetry: false
      });
      return currentlyInList;
    } finally {
      inFlightWatchlistToggleRef.current.delete(contentId);
      setWatchlistPendingIds(prev => {
        const next = { ...prev };
        delete next[contentId];
        return next;
      });
    }
  };

  const isInWatchlist = (contentId: string) => {
    return watchlist.some(w => w.contentId === contentId);
  };

  const toggleLike = async (contentId: string) => {
    if (!contentId || inFlightLikeToggleRef.current.has(contentId)) {
      return;
    }

    inFlightLikeToggleRef.current.add(contentId);
    setLikingContentIds(prev => ({ ...prev, [contentId]: true }));

    try {
      const effectiveUserId = getEffectiveLikeUserId();
      const res = await fetch(resolveApiUrl(`/api/content/${encodeURIComponent(contentId)}/like`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: effectiveUserId })
      });
      const data = await res.json();
      if (res.ok && data?.success) {
        const nextCount = Number(data.likesCount) || 0;
        liveLikeCountsRef.current = {
          ...liveLikeCountsRef.current,
          [contentId]: nextCount
        };
        if (data.liked) {
          setLikedIds(prev => Array.from(new Set([...prev, contentId])));
        } else {
          setLikedIds(prev => prev.filter(id => id !== contentId));
        }
        setMovies(prev =>
          prev.map(m => (m.id === contentId ? { ...m, likesCount: nextCount } : m))
        );
        setSeriesList(prev =>
          prev.map(s => (s.id === contentId ? { ...s, likesCount: nextCount } : s))
        );
        setSelectedContent(prev =>
          prev && prev.id === contentId ? { ...prev, likesCount: nextCount } : prev
        );
      } else {
        await refreshContentLikes(contentId);
      }
    } catch (e) {
      console.warn('Like toggle failed:', e);
      await refreshContentLikes(contentId);
    } finally {
      inFlightLikeToggleRef.current.delete(contentId);
      setLikingContentIds(prev => {
        const next = { ...prev };
        delete next[contentId];
        return next;
      });
    }
  };

  const recordProgress = async (
    contentId: string,
    contentType: ContentType,
    progressSeconds: number,
    durationSeconds: number,
    episodeId?: string
  ) => {
    try {
      await fetch('/api/history', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: currentUser.id,
          contentId,
          contentType,
          episodeId,
          progressSeconds,
          durationSeconds
        })
      });
    } catch (e) {
      console.warn('Failed recording watch progress', e);
    }
  };

  const markNotificationsRead = async (id?: string) => {
    try {
      if (id) {
        const success = await markNotificationAsRead(id, currentUser.id);
        if (success) {
          setNotifications(prev =>
            prev.map(n => (n.id === id ? { ...n, read: true } : n))
          );
        }
      } else {
        const success = await markAllNotificationsAsRead(notifications, currentUser.id);
        if (success) {
          setNotifications(prev =>
            prev.map(n => ({ ...n, read: true }))
          );
        }
      }

      // Background sync to server endpoint
      fetch('/api/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, userId: currentUser.id })
      }).catch(() => {});
    } catch (e) {
      console.error('[Notifications] Failed marking as read:', e);
    }
  };

  const dismissNotification = async (id: string) => {
    if (!id || !currentUser?.id) return;
    // 1. Optimistically update local state immediately for instant responsive feedback
    setNotifications(prev => prev.filter(n => n.id !== id));
    // 2. Persist user-specific dismissal in Firestore, localStorage, and backend
    try {
      await dismissNotificationForUser(id, currentUser.id);
    } catch (e) {
      console.warn('[Notifications] Failed to persist dismissal:', e);
    }
  };

  const openPiPayment = (plan: 'monthly' | 'annual' = 'monthly') => {
    setSelectedPlanForPayment(plan);
    setIsPiPaymentOpen(true);
  };

  const closePiPayment = () => {
    setIsPiPaymentOpen(false);
  };

  const onPaymentSuccess = async (updatedUser: User) => {
    setCurrentUser(updatedUser);
    setIsPiPaymentOpen(false);
    refreshContent();

    // Create confirmation notification in Firestore (Requirement 4)
    try {
      const planName = selectedPlanForPayment === 'annual' ? 'Annual VIP' : 'Monthly VIP';
      const duration = selectedPlanForPayment === 'annual' ? '1 Year' : '1 Month';
      await createNotification({
        id: `notif_vip_${updatedUser.id}_${Date.now()}`,
        userId: updatedUser.id,
        title: '⭐ Premium Activated',
        message: 'Your PiFlix+ Premium membership has been successfully activated.',
        type: 'premium',
        targetTab: 'premium',
        createdAt: new Date().toISOString(),
        read: false,
        readBy: [],
        metadata: {
          plan: planName,
          duration: duration
        }
      });
    } catch (err) {
      console.error('[Notifications] Failed creating VIP notification in Firestore:', err);
    }
  };

  const unreadNotifsCount = notifications.filter(n => !n.read).length;

  return (
    <AppContext.Provider
      value={{
        theme,
        toggleTheme,
        settings,
        updateSettings,
        currentUser,
        setCurrentUser,
        updateProfileEmoji,
        login,
        logout,
        isAdmin,
        adminToken,
        adminLogin,
        adminLoginGoogle,
        adminRegister,
        adminLogout,
        firebaseAdminUser,
        isPiAuthenticating,
        piAuthError,
        clearPiAuthError,
        signInWithPi,
        movies,
        seriesList,
        refreshContent,
        updateContentItem,
        removeContentItem,
        currentRelease,
        isPublishingRelease,
        publishRelease,
        applyPublishedRelease,
        activeTab,
        setActiveTab,
        selectedContent,
        selectedContentType,
        openDetails,
        closeDetails,
        activePlayingItem,
        playVideo,
        closePlayer,
        watchlist,
        isWatchlistLoading,
        watchlistPendingIds,
        watchlistError,
        clearWatchlistError,
        watchHistory,
        toggleWatchlist,
        refreshWatchlist: fetchAuthenticatedWatchlist,
        isInWatchlist,
        recordProgress,
        likedIds,
        likingContentIds,
        toggleLike,
        refreshContentLikes,
        notifications,
        unreadNotifsCount,
        markNotificationsRead,
        dismissNotification,
        isPiPaymentOpen,
        selectedPlanForPayment,
        openPiPayment,
        closePiPayment,
        onPaymentSuccess,
        isSubscriptionDetailsOpen,
        openSubscriptionDetails,
        closeSubscriptionDetails,
        searchQuery,
        setSearchQuery
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used within AppProvider');
  return context;
};
