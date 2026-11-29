import {
  collection,
  doc,
  getDocs,
  getDoc,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  orderBy
} from 'firebase/firestore';
import { db, auth } from './firebase';
import { AppSettings, PublishedRelease, SubtitleTrack } from '../types';
import { resolveApiUrl } from './apiConfig';

export interface EpisodeItem {
  id: string;
  seasonNumber?: number;
  seasonId?: string;
  episodeNumber: number;
  title: string;
  description?: string;
  thumbnail?: string;
  videoUrl: string;
  duration?: number;
  skipIntroSec?: number;
  subtitles?: SubtitleTrack[];
}

export interface SeasonItem {
  id: string;
  seriesId?: string;
  seasonNumber: number;
  seasonName?: string;
  title?: string;
  episodesCount?: number;
}

export interface ContentItem {
  id: string;
  title: string;
  description: string;
  type: 'movie' | 'series';
  coverImageUrl: string;
  videoUrl: string;
  trailerUrl?: string;
  year: number;
  duration?: number;
  genre: string;
  language: string;
  country?: string;
  director?: string;
  cast?: string[];
  rating: number;
  quality: 'HD' | 'FHD' | '4K';
  accessType: 'free' | 'premium';
  published: boolean;
  isFeatured?: boolean;
  isTrending?: boolean;
  createdAt: string;
  updatedAt: string;
  seasonsCount?: number;
  seasons?: SeasonItem[];
  episodes?: EpisodeItem[];
  subtitles?: SubtitleTrack[];
}

const CONTENT_COLLECTION = 'content';
const SETTINGS_COLLECTION = 'settings';
const SETTINGS_DOC_ID = 'app';

// Helper to retrieve current Firebase ID Token for protected API requests
async function getAuthHeaders(): Promise<Record<string, string>> {
  try {
    if (auth.currentUser) {
      const token = await auth.currentUser.getIdToken();
      return { Authorization: `Bearer ${token}` };
    }
    const token = localStorage.getItem('piflix_admin_token');
    if (token) {
      return { Authorization: `Bearer ${token}` };
    }
  } catch (err) {
    console.warn('Error retrieving Firebase Auth token:', err);
  }
  return {};
}

/**
 * Save new or existing content item to Firestore.
 * Also synchronizes with server-side catalog.
 */
export async function saveContent(item: ContentItem, isEditing = false): Promise<ContentItem> {
  const contentDoc = doc(db, CONTENT_COLLECTION, item.id);
  const now = new Date().toISOString();
  const payload: ContentItem = {
    id: String(item.id),
    title: String(item.title || 'Untitled').trim(),
    description: String(item.description || ''),
    type: item.type === 'series' ? 'series' : 'movie',
    coverImageUrl: String(item.coverImageUrl || ''),
    videoUrl: String(item.videoUrl || ''),
    trailerUrl: String(item.trailerUrl || ''),
    year: Number(item.year) || new Date().getFullYear(),
    genre: Array.isArray(item.genre) ? (item.genre as string[]).join(', ') : String(item.genre || 'General'),
    language: String(item.language || 'English'),
    country: item.country || 'International',
    director: item.director || 'Creator',
    cast: Array.isArray(item.cast) ? item.cast : [],
    rating: Number(item.rating) || 8.0,
    quality: (item.quality as 'HD' | 'FHD' | '4K') || 'HD',
    accessType: item.accessType === 'premium' ? 'premium' : 'free',
    published: Boolean(item.published !== false),
    isFeatured: Boolean(item.isFeatured),
    isTrending: Boolean(item.isTrending !== undefined ? item.isTrending : true),
    createdAt: item.createdAt || now,
    updatedAt: now,
    duration: item.duration !== undefined && item.duration !== null ? Number(item.duration) : (item.type === 'movie' ? 90 : undefined),
    subtitles: Array.isArray(item.subtitles) ? item.subtitles : [],
    seasonsCount: item.type === 'series'
      ? (item.seasons?.length || item.seasonsCount || 1)
      : undefined,
    seasons: Array.isArray(item.seasons) ? item.seasons.map((sn, idx) => ({
      id: sn.id || `sn-${item.id}-${sn.seasonNumber || idx + 1}`,
      seasonNumber: Number(sn.seasonNumber) || (idx + 1),
      seasonName: String(sn.seasonName || sn.title || `Season ${sn.seasonNumber || idx + 1}`),
      title: String(sn.title || sn.seasonName || `Season ${sn.seasonNumber || idx + 1}`),
      episodesCount: Number(sn.episodesCount) || 0
    })) : undefined,
    episodes: Array.isArray(item.episodes) ? item.episodes.map((ep, idx) => ({
      id: ep.id || `ep-${item.id}-${idx + 1}`,
      seasonNumber: Number(ep.seasonNumber) || 1,
      seasonId: ep.seasonId || undefined,
      episodeNumber: Number(ep.episodeNumber) || (idx + 1),
      title: String(ep.title || `Episode ${idx + 1}`),
      description: String(ep.description || ''),
      thumbnail: String(ep.thumbnail || item.coverImageUrl || ''),
      videoUrl: String(ep.videoUrl || item.videoUrl || ''),
      duration: Number(ep.duration) || 45,
      skipIntroSec: Number(ep.skipIntroSec) || 0,
      subtitles: Array.isArray(ep.subtitles) ? ep.subtitles : []
    })) : undefined
  };

  try {
    const cleanPayload = JSON.parse(JSON.stringify(payload));
    await setDoc(contentDoc, cleanPayload, { merge: true });
  } catch (err) {
    console.warn('Firestore setDoc failed or restricted, syncing via server API:', err);
  }

  // Also sync to server API for caching and persistence
  try {
    const authHeaders = await getAuthHeaders();
    if (isEditing) {
      const putRes = await fetch(`/api/content/${item.id}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders
        },
        body: JSON.stringify(payload)
      });
      if (!putRes.ok && putRes.status === 404) {
        // If not found for PUT, create it via POST
        await fetch('/api/content', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...authHeaders
          },
          body: JSON.stringify(payload)
        });
      }
    } else {
      await fetch('/api/content', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders
        },
        body: JSON.stringify(payload)
      });
    }
  } catch (err) {
    console.warn('Server content sync error:', err);
  }

  return payload;
}

/**
 * Update an existing content item in Firestore and on the server.
 */
export async function updateContent(id: string, updates: Partial<ContentItem>): Promise<void> {
  const contentDoc = doc(db, CONTENT_COLLECTION, id);
  const patch = {
    ...updates,
    updatedAt: new Date().toISOString()
  };

  try {
    const cleanPatch = JSON.parse(JSON.stringify(patch));
    await updateDoc(contentDoc, cleanPatch);
  } catch (err) {
    console.warn('Firestore updateDoc failed, updating via server API:', err);
  }

  try {
    const authHeaders = await getAuthHeaders();
    await fetch(`/api/content/${id}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders
      },
      body: JSON.stringify(patch)
    });
  } catch (err) {
    console.warn('Server content update error:', err);
  }
}

/**
 * Delete a content item permanently from production Firestore and the server backend.
 */
export async function deleteContent(id: string, token?: string | null): Promise<void> {
  let firestoreSuccess = false;
  let serverSuccess = false;
  let lastError: any = null;

  try {
    await deleteDoc(doc(db, CONTENT_COLLECTION, id));
    // Record in deleted_items registry to synchronize across all clients and server
    await setDoc(doc(db, 'deleted_items', id), { id, deletedAt: new Date().toISOString() });
    firestoreSuccess = true;
  } catch (err: any) {
    lastError = err;
    console.warn(`Firestore client deleteDoc notice for ${id}:`, err?.message || err);
  }

  try {
    const authHeaders = await getAuthHeaders();
    const adminToken = token || localStorage.getItem('piflix_admin_token');
    const apiUrl = resolveApiUrl(`/api/content/${id}`);
    const res = await fetch(apiUrl, {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        'x-admin-request': 'true',
        ...(adminToken ? { Authorization: `Bearer ${adminToken}` } : {}),
        ...authHeaders
      }
    });
    if (res.ok) {
      serverSuccess = true;
    } else {
      console.warn(`Server API delete returned status ${res.status} for ${id}`);
    }
  } catch (err: any) {
    if (!lastError) lastError = err;
    console.warn(`Server API delete request error for ${id}:`, err?.message || err);
  }

  // If neither client-side Firestore nor server could delete it, throw the actual error
  if (!firestoreSuccess && !serverSuccess) {
    throw new Error(lastError?.message || 'Failed to delete content item from database.');
  }
}

/**
 * Real-time listener for permanently deleted content items.
 */
export function subscribeToDeletedItems(
  callback: (deletedIds: string[]) => void,
  onError?: (err: unknown) => void
): () => void {
  try {
    const colRef = collection(db, 'deleted_items');
    return onSnapshot(
      colRef,
      (snapshot) => {
        const ids: string[] = [];
        snapshot.forEach(docSnap => {
          ids.push(docSnap.id);
        });
        callback(ids);
      },
      (err) => {
        console.warn('Firestore deleted_items subscription notice:', err);
        onError?.(err);
      }
    );
  } catch (e) {
    onError?.(e);
    return () => {};
  }
}

/**
 * Toggle published state of a content item.
 */
export async function setPublishedState(id: string, published: boolean): Promise<void> {
  await updateContent(id, { published });
}

/**
 * Fetch all content items, with optional filter for published only.
 */
export async function fetchAllContent(includeUnpublished = false): Promise<ContentItem[]> {
  try {
    const colRef = collection(db, CONTENT_COLLECTION);
    const q = includeUnpublished ? query(colRef) : query(colRef, where('published', '==', true));
    const snap = await getDocs(q);
    
    if (!snap.empty) {
      const items: ContentItem[] = [];
      snap.forEach(docSnap => {
        items.push({ id: docSnap.id, ...docSnap.data() } as ContentItem);
      });
      return items;
    }
  } catch (err) {
    console.warn('Firestore fetch failed, falling back to server API:', err);
  }

  // Fallback to server API
  try {
    const res = await fetch(`/api/content?publishedOnly=${!includeUnpublished}`);
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) return data;
    }
  } catch (e) {
    console.error('Failed to fetch content from server API:', e);
  }

  return [];
}

/**
 * Real-time listener for Firestore content items.
 */
export function subscribeToContent(
  callback: (items: ContentItem[]) => void,
  includeUnpublished = false,
  onError?: (err: unknown) => void
): () => void {
  try {
    const colRef = collection(db, CONTENT_COLLECTION);
    const q = includeUnpublished ? query(colRef) : query(colRef, where('published', '==', true));

    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        const items: ContentItem[] = [];
        snapshot.forEach((docSnap) => {
          items.push({ id: docSnap.id, ...docSnap.data() } as ContentItem);
        });
        callback(items);
      },
      (error) => {
        console.warn('Firestore content subscription error, using polling/API fallback:', error);
        onError?.(error);
      }
    );

    return unsubscribe;
  } catch (e) {
    console.warn('Could not initialize onSnapshot:', e);
    onError?.(e);
    return () => {};
  }
}

/**
 * Fetch application settings directly from Firestore.
 */
export async function fetchSettingsFromFirestore(): Promise<AppSettings | null> {
  try {
    const docRef = doc(db, SETTINGS_COLLECTION, SETTINGS_DOC_ID);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      return docSnap.data() as AppSettings;
    }
  } catch (err) {
    console.warn('Firestore fetchSettings error:', err);
  }
  return null;
}

/**
 * Persist application settings directly to Firestore.
 */
export async function saveSettingsToFirestore(settingsUpdate: Partial<AppSettings>): Promise<boolean> {
  try {
    const docRef = doc(db, SETTINGS_COLLECTION, SETTINGS_DOC_ID);
    const cleanSettings = JSON.parse(JSON.stringify(settingsUpdate));
    await setDoc(docRef, { ...cleanSettings, updatedAt: new Date().toISOString() }, { merge: true });
    return true;
  } catch (err) {
    console.warn('Firestore saveSettings error:', err);
    return false;
  }
}

/**
 * Real-time listener for Firestore application settings.
 */
export function subscribeToSettings(callback: (settings: AppSettings) => void): () => void {
  try {
    const docRef = doc(db, SETTINGS_COLLECTION, SETTINGS_DOC_ID);
    return onSnapshot(
      docRef,
      (docSnap) => {
        if (docSnap.exists()) {
          callback(docSnap.data() as AppSettings);
        }
      },
      (err) => {
        console.warn('Firestore settings subscription warning:', err);
      }
    );
  } catch (err) {
    console.warn('Firestore subscribeToSettings initialization error:', err);
    return () => {};
  }
}

/**
 * Safely audit and correct invalid/temporary media references in Firestore documents without data loss (Requirement Bug 3).
 */
export async function cleanExistingInvalidMedia(): Promise<{ checked: number; updated: number }> {
  let checked = 0;
  let updated = 0;
  try {
    const colRef = collection(db, CONTENT_COLLECTION);
    const snap = await getDocs(colRef);
    const fallbackCover = 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&auto=format&fit=crop&q=80';
    const fallbackVideo = 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4';

    for (const docSnap of snap.docs) {
      checked++;
      const data = docSnap.data();
      const updates: Record<string, any> = {};

      // Check coverImageUrl - only fix if empty or missing
      if (!data.coverImageUrl || typeof data.coverImageUrl !== 'string' || data.coverImageUrl.trim() === '') {
        updates.coverImageUrl = fallbackCover;
      }

      // Check videoUrl - only fix if empty or missing for movies
      if (data.type === 'movie' && (!data.videoUrl || typeof data.videoUrl !== 'string' || data.videoUrl.trim() === '')) {
        updates.videoUrl = fallbackVideo;
      }

      // Check episodes if series
      if (Array.isArray(data.episodes)) {
        let episodesModified = false;
        const cleanedEpisodes = data.episodes.map((ep: any) => {
          let epChanged = false;
          const cleanedEp = { ...ep };
          if (!cleanedEp.videoUrl || typeof cleanedEp.videoUrl !== 'string' || cleanedEp.videoUrl.trim() === '') {
            cleanedEp.videoUrl = fallbackVideo;
            epChanged = true;
          }
          if (!cleanedEp.thumbnail || typeof cleanedEp.thumbnail !== 'string' || cleanedEp.thumbnail.trim() === '') {
            cleanedEp.thumbnail = fallbackCover;
            epChanged = true;
          }
          if (epChanged) episodesModified = true;
          return cleanedEp;
        });
        if (episodesModified) {
          updates.episodes = cleanedEpisodes;
        }
      }

      if (Object.keys(updates).length > 0) {
        updates.updatedAt = new Date().toISOString();
        await updateDoc(docSnap.ref, updates);
        updated++;
      }
    }
  } catch (err) {
    console.warn('[cleanExistingInvalidMedia] Notice:', err);
  }
  return { checked, updated };
}

const RELEASES_COLLECTION = 'releases';
const CURRENT_RELEASE_DOC = 'current';

export interface ReleaseVersionInfo {
  success: boolean;
  releaseId: string;
  revision: number;
  publishedAt: string;
  deletedCount: number;
  counts: {
    movies: number;
    series: number;
    seasons: number;
    episodes: number;
  };
  catalogSignature: string;
}

/**
 * Lightweight version probe (reads from server memory, zero Firestore reads).
 * Uses cache:'no-store' + timestamp query param so it bypasses WebView HTTP cache
 * without triggering unnecessary CORS preflight requests on PiNet/Pi Browser.
 */
export async function fetchReleaseVersion(): Promise<ReleaseVersionInfo | null> {
  try {
    const apiUrl = resolveApiUrl(`/api/release/version?_t=${Date.now()}`);
    const res = await fetch(apiUrl, { cache: 'no-store' });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.success && data.releaseId) {
      return data as ReleaseVersionInfo;
    }
  } catch {
    // Non-blocking: caller handles offline/fallback
  }
  return null;
}

/**
 * Fetch the authoritative published release.
 * Checks the authoritative server API first (with cache-busting & no-store), and falls back to
 * Firestore releases/current (using getDocFromServer to bypass stale local cache).
 */
export async function fetchActiveRelease(): Promise<PublishedRelease | null> {
  // 1. Try authoritative server API with cache-busting and explicit endpoint routing
  try {
    const apiUrl = resolveApiUrl(`/api/release/current?_t=${Date.now()}`);
    const res = await fetch(apiUrl, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (data && data.success && data.release && Array.isArray(data.release.movies)) {
        const rel = data.release as PublishedRelease;
        const delSet = new Set<string>(Array.isArray(rel.deletedContentIds) ? rel.deletedContentIds : []);
        return {
          ...rel,
          movies: rel.movies.filter(m => !delSet.has(m.id)),
          series: (rel.series || []).filter(s => !delSet.has(s.id)),
          counts: {
            movies: rel.movies.filter(m => !delSet.has(m.id)).length,
            series: (rel.series || []).filter(s => !delSet.has(s.id)).length,
            seasons: rel.seasons?.length || 0,
            episodes: rel.episodes?.length || 0
          }
        };
      }
    }
  } catch (err) {
    console.warn('[PiFlix Sync] Server active release fetch notice, trying Firestore server:', err);
  }

  // 2. Fallback to Firestore releases/current - ALWAYS prefer getDocFromServer to bypass stale cache!
  try {
    const docRef = doc(db, RELEASES_COLLECTION, CURRENT_RELEASE_DOC);
    let docSnap;
    try {
      docSnap = await getDocFromServer(docRef);
    } catch {
      docSnap = await getDoc(docRef);
    }

    if (!docSnap.exists()) {
      // Check published_releases/current as secondary fallback
      const pubRelRef = doc(db, 'published_releases', 'current');
      try {
        docSnap = await getDocFromServer(pubRelRef);
      } catch {
        docSnap = await getDoc(pubRelRef);
      }
    }

    if (docSnap.exists()) {
      const rel = docSnap.data() as PublishedRelease;
      if (rel && Array.isArray(rel.movies)) {
        const delSet = new Set<string>(Array.isArray(rel.deletedContentIds) ? rel.deletedContentIds : []);
        return {
          ...rel,
          movies: rel.movies.filter(m => !delSet.has(m.id)),
          series: (rel.series || []).filter(s => !delSet.has(s.id)),
          counts: {
            movies: rel.movies.filter(m => !delSet.has(m.id)).length,
            series: (rel.series || []).filter(s => !delSet.has(s.id)).length,
            seasons: rel.seasons?.length || 0,
            episodes: rel.episodes?.length || 0
          }
        };
      }
    }
  } catch (fsErr) {
    console.warn('[PiFlix Sync] Firestore active release fetch error:', fsErr);
  }

  return null;
}

/**
 * Fetch the authoritative set of deleted content IDs from the server / Firestore.
 */
export async function fetchAuthoritativeDeletedIds(): Promise<string[]> {
  const deletedIds = new Set<string>();

  // 1. Try server API
  try {
    const apiUrl = resolveApiUrl(`/api/deleted-ids?_t=${Date.now()}`);
    const res = await fetch(apiUrl, { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data)) {
        data.forEach(id => deletedIds.add(id));
      }
    }
  } catch {}

  // 2. Fetch from Firestore deleted_items collection
  try {
    const colRef = collection(db, 'deleted_items');
    const snap = await getDocs(colRef);
    snap.forEach(d => deletedIds.add(d.id));
  } catch {}

  return Array.from(deletedIds);
}

/**
 * Real-time listener for the active published release.
 * Whenever an Admin publishes a new release snapshot, all connected clients (Web & Pi Browser)
 * receive the exact canonical release immediately without needing a manual reload.
 */
export function subscribeToActiveRelease(
  callback: (release: PublishedRelease) => void,
  onError?: (err: unknown) => void
): () => void {
  try {
    const docRef = doc(db, RELEASES_COLLECTION, CURRENT_RELEASE_DOC);
    return onSnapshot(
      docRef,
      (docSnap) => {
        if (docSnap.exists()) {
          const rel = docSnap.data() as PublishedRelease;
          if (rel && rel.releaseId && Array.isArray(rel.movies)) {
            const delSet = new Set<string>(Array.isArray(rel.deletedContentIds) ? rel.deletedContentIds : []);
            callback({
              ...rel,
              movies: rel.movies.filter(m => !delSet.has(m.id)),
              series: (rel.series || []).filter(s => !delSet.has(s.id)),
              counts: {
                movies: rel.movies.filter(m => !delSet.has(m.id)).length,
                series: (rel.series || []).filter(s => !delSet.has(s.id)).length,
                seasons: rel.seasons?.length || 0,
                episodes: rel.episodes?.length || 0
              }
            });
          }
        }
      },
      (err) => {
        console.warn('Firestore active release subscription notice:', err);
        onError?.(err);
      }
    );
  } catch (e) {
    console.warn('Could not initialize subscribeToActiveRelease:', e);
    onError?.(e);
    return () => {};
  }
}

/**
 * Admin action: Publish current content state as the new canonical release.
 * Calls /api/admin/publish and persists to Firestore.
 */
export async function publishCatalogRelease(
  adminToken?: string | null,
  payload?: {
    publishedBy?: string;
    currentMovies?: any[];
    currentSeries?: any[];
    deletedIds?: string[];
  }
): Promise<PublishedRelease> {
  const authHeaders = await getAuthHeaders();
  const token = adminToken || localStorage.getItem('piflix_admin_token');

  const apiUrl = resolveApiUrl('/api/admin/publish');
  const res = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-admin-request': 'true',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...authHeaders
    },
    body: JSON.stringify(payload || {})
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData?.error || `Publish failed with status ${res.status}`);
  }

  const data = await res.json();
  if (!data.success || !data.release) {
    throw new Error(data.error || 'Server did not return a valid published release.');
  }

  const release = data.release as PublishedRelease;

  // Non-blocking sync to Firestore releases/current, published_releases/current, and published_snapshots
  try {
    const docRef = doc(db, RELEASES_COLLECTION, CURRENT_RELEASE_DOC);
    await setDoc(docRef, release);
    await setDoc(doc(db, 'published_releases', 'current'), release);
    await setDoc(doc(db, 'published_snapshots', release.releaseId), release);
  } catch (fsErr) {
    console.warn('Firestore release publish sync notice:', fsErr);
  }

  return release;
}

