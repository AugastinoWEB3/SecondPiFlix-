import express, { Express, Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import dns from 'dns';
import crypto from 'crypto';
import multer from 'multer';
import { GoogleGenAI, Type, ThinkingLevel } from '@google/genai';
import {
  collection as firestoreCollection,
  doc as firestoreDoc,
  getDocs as firestoreGetDocs,
  getDoc as firestoreGetDoc,
  setDoc as firestoreSetDoc,
  deleteDoc as firestoreDeleteDoc,
  onSnapshot as firestoreOnSnapshot,
  query as firestoreQuery,
  where as firestoreWhere,
  Firestore
} from 'firebase/firestore';
import {
  NewsPost,
  NewsComment,
  NewsReply,
  NewsLike,
  NewsMediaItem,
  User
} from '../src/types';
import { sanitizeNewsHtml, extractPlainTextFromHtml } from '../src/lib/sanitizeHtml';
import {
  normalizeHttpUrl,
  isSafeHttpOrHttpsUrl,
  isSafeMediaItemUrl,
  parseYouTubeUrl,
  parseVimeoUrl,
  hasDirectVideoExtension,
  hasSupportedImageExtension,
  extractFilenameFromUrl
} from '../src/lib/newsMediaUrl';

export interface NewsModuleDeps {
  app: Express;
  dataDir: string;
  uploadsDir: string;
  verifyAdmin: (req: Request, res: Response, next: () => void) => Promise<any> | any;
  getFirestoreDb: () => Firestore | null;
  getUsers: () => User[];
  firebaseConfig: {
    projectId?: string;
    apiKey?: string;
    firestoreDatabaseId?: string;
    storageBucket?: string;
  };
  isFakeOrTestIdentity: (userId?: string, username?: string, id?: string) => boolean;
  getVisiblePiUsername: (user?: { username?: string; piUsername?: string } | null, fallback?: string) => string;
}

const DEFAULT_PROJECT_ID = 'empyrean-patrol-bvxch';
const DEFAULT_DATABASE_ID = 'ai-studio-piflix-2d1bb7c4-88f0-466a-95d5-c25d95f2c9a6';

const NEWS_VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4'
};

function isPrivateOrLocalIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').toLowerCase();
  if (clean === '::1' || clean === '::' || clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd')) {
    return true;
  }
  const mapped = clean.startsWith('::ffff:') ? clean.slice(7) : clean;
  const parts = mapped.split('.').map((n) => parseInt(n, 10));
  if (parts.length === 4 && parts.every((p) => !Number.isNaN(p) && p >= 0 && p <= 255)) {
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

async function isPublicExternalHttpUrl(rawUrl: string): Promise<{ ok: boolean; url?: URL; reason?: string }> {
  if (!isSafeHttpOrHttpsUrl(rawUrl)) {
    return { ok: false, reason: 'Please enter a valid external URL starting with https:// or http://.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'Invalid URL format.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localhost') ||
    isPrivateOrLocalIp(host)
  ) {
    return { ok: false, reason: 'Local or private network URLs are not allowed for security reasons.' };
  }

  try {
    const resolved = await dns.promises.lookup(host, { all: true });
    if (resolved.some((entry) => isPrivateOrLocalIp(entry.address))) {
      return { ok: false, reason: 'Private or internal network addresses cannot be used.' };
    }
  } catch {
    // Allow DNS failures to surface as unreachable host during fetch probe below
  }

  return { ok: true, url: parsed };
}

async function probeExternalMediaUrl(targetUrl: string): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  finalUrl: string;
  error?: string;
}> {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: '*/*'
  };

  const tryFetch = async (method: 'HEAD' | 'GET', extraHeaders?: Record<string, string>) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8500);
    try {
      const res = await fetch(targetUrl, {
        method,
        headers: { ...headers, ...(extraHeaders || {}) },
        redirect: 'follow',
        signal: controller.signal
      });
      // Immediately cancel body download so large files aren't pulled into memory
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let res = await tryFetch('HEAD');
    const headType = (res.headers.get('content-type') || '').toLowerCase();
    // Many CDNs reject HEAD (403/405/501) or omit content-type on HEAD
    if (!res.ok && (res.status === 403 || res.status === 405 || res.status === 501 || res.status === 400)) {
      res = await tryFetch('GET', { Range: 'bytes=0-1023' });
    } else if (res.ok && !headType) {
      res = await tryFetch('GET', { Range: 'bytes=0-1023' });
    }

    const finalUrl = res.url || targetUrl;
    const safety = await isPublicExternalHttpUrl(finalUrl);
    if (!safety.ok) {
      return {
        ok: false,
        status: 400,
        contentType: '',
        finalUrl,
        error: safety.reason
      };
    }

    const contentType = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return {
      ok: res.ok || res.status === 206,
      status: res.status,
      contentType,
      finalUrl
    };
  } catch (err: any) {
    const isAbort = err?.name === 'AbortError';
    return {
      ok: false,
      status: 0,
      contentType: '',
      finalUrl: targetUrl,
      error: isAbort
        ? 'Timed out while verifying this external URL. The remote server took too long to respond.'
        : 'Could not reach this external URL. Please check the link and try again.'
    };
  }
}

function sanitizeIncomingNewsMediaList(list: any, expectedType: 'image' | 'video'): NewsMediaItem[] {
  if (!Array.isArray(list)) return [];
  const cleanItems: NewsMediaItem[] = [];

  for (const raw of list) {
    if (!raw || typeof raw !== 'object' || raw.type !== expectedType) continue;
    const rawUrl = String(raw.url || '').trim();
    if (!isSafeMediaItemUrl(rawUrl)) continue;

    const isLocalDevice = rawUrl.startsWith('/api/media/');
    if (expectedType === 'image') {
      const storageType: NewsMediaItem['storageType'] = isLocalDevice
        ? raw.storageType === 'firebase_storage' || raw.storageType === 'firestore_cloud' || raw.storageType === 'persistent_storage'
          ? raw.storageType
          : 'firestore_cloud'
        : 'external_url';

      cleanItems.push({
        id: String(raw.id || `nimg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        type: 'image',
        url: rawUrl,
        ...(raw.assetUrl && isSafeMediaItemUrl(String(raw.assetUrl)) ? { assetUrl: String(raw.assetUrl) } : {}),
        ...(raw.filename ? { filename: String(raw.filename).slice(0, 200) } : {}),
        ...(raw.originalName ? { originalName: String(raw.originalName).slice(0, 200) } : {}),
        ...(raw.mimeType ? { mimeType: String(raw.mimeType).slice(0, 80) } : {}),
        ...(typeof raw.size === 'number' && raw.size > 0 ? { size: raw.size } : {}),
        storageType,
        sourceType: isLocalDevice ? 'device_upload' : 'external_url',
        provider: isLocalDevice ? 'device' : 'external_image'
      });
      continue;
    }

    // expectedType === 'video'
    if (isLocalDevice) {
      cleanItems.push({
        id: String(raw.id || `nvid_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        type: 'video',
        url: rawUrl,
        ...(raw.filename ? { filename: String(raw.filename).slice(0, 200) } : {}),
        ...(raw.originalName ? { originalName: String(raw.originalName).slice(0, 200) } : {}),
        ...(raw.mimeType ? { mimeType: String(raw.mimeType).slice(0, 80) } : {}),
        ...(typeof raw.size === 'number' && raw.size > 0 ? { size: raw.size } : {}),
        ...(typeof raw.durationSeconds === 'number' && raw.durationSeconds > 0 ? { durationSeconds: raw.durationSeconds } : {}),
        storageType:
          raw.storageType === 'firebase_storage' || raw.storageType === 'firestore_cloud' || raw.storageType === 'persistent_storage'
            ? raw.storageType
            : 'firestore_cloud',
        sourceType: 'device_upload',
        provider: 'device'
      });
      continue;
    }

    // External Video: normalize YouTube / Vimeo / direct video cleanly
    const yt = parseYouTubeUrl(rawUrl);
    if (yt) {
      cleanItems.push({
        id: String(raw.id || `nvid_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        type: 'video',
        url: yt.canonicalUrl,
        embedUrl: yt.embedUrl,
        externalId: yt.videoId,
        isShort: yt.isShort,
        provider: yt.provider,
        sourceType: 'external_url',
        storageType: 'external_url',
        ...(raw.originalName ? { originalName: String(raw.originalName).slice(0, 200) } : {}),
        mimeType: 'text/html'
      });
      continue;
    }

    const vimeo = parseVimeoUrl(rawUrl);
    if (vimeo) {
      cleanItems.push({
        id: String(raw.id || `nvid_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        type: 'video',
        url: vimeo.canonicalUrl,
        embedUrl: vimeo.embedUrl,
        externalId: vimeo.videoId,
        isShort: false,
        provider: 'vimeo',
        sourceType: 'external_url',
        storageType: 'external_url',
        ...(raw.originalName ? { originalName: String(raw.originalName).slice(0, 200) } : {}),
        mimeType: 'text/html'
      });
      continue;
    }

    cleanItems.push({
      id: String(raw.id || `nvid_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
      type: 'video',
      url: rawUrl,
      provider: 'direct_video',
      sourceType: 'external_url',
      storageType: 'external_url',
      ...(raw.originalName ? { originalName: String(raw.originalName).slice(0, 200) } : {}),
      ...(raw.mimeType ? { mimeType: String(raw.mimeType).slice(0, 80) } : {})
    });
  }

  return cleanItems;
}

function toFirestoreValue(val: any): any {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'string') return { stringValue: val };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { integerValue: String(val) };
    return { doubleValue: val };
  }
  if (Array.isArray(val)) {
    return { arrayValue: { values: val.map(toFirestoreValue) } };
  }
  if (typeof val === 'object') {
    const fields: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== undefined) {
        fields[k] = toFirestoreValue(v);
      }
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(val) };
}

function toFirestoreFields(obj: Record<string, any>): Record<string, any> {
  const fields: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      fields[k] = toFirestoreValue(v);
    }
  }
  return fields;
}

export function registerNewsModule(deps: NewsModuleDeps) {
  const {
    app,
    dataDir,
    uploadsDir,
    verifyAdmin,
    getFirestoreDb,
    getUsers,
    firebaseConfig,
    isFakeOrTestIdentity,
    getVisiblePiUsername
  } = deps;

  const projectId = firebaseConfig.projectId || DEFAULT_PROJECT_ID;
  const databaseId = firebaseConfig.firestoreDatabaseId || DEFAULT_DATABASE_ID;

  const newsImagesDir = path.join(uploadsDir, 'news-images');
  const newsVideosDir = path.join(uploadsDir, 'news-videos');
  if (!fs.existsSync(newsImagesDir)) fs.mkdirSync(newsImagesDir, { recursive: true });
  if (!fs.existsSync(newsVideosDir)) fs.mkdirSync(newsVideosDir, { recursive: true });

  const uploadNewsImageMulter = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, newsImagesDir),
      filename: (_req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
        cb(null, `nimg_${Date.now()}_${baseName}${ext}`);
      }
    }),
    limits: { fileSize: 15 * 1024 * 1024 }
  });

  // Persistent JSON Store (zero mock/seed posts - starts empty until real admin creates posts)
  const NEWS_STORE_FILE = path.join(dataDir, 'news_store.json');

  let newsPosts: NewsPost[] = [];
  let newsLikes: NewsLike[] = []; // targetType === 'post'
  let newsComments: NewsComment[] = [];
  let newsReplies: NewsReply[] = [];
  let newsCommentLikes: NewsLike[] = []; // targetType === 'comment'
  let newsReplyLikes: NewsLike[] = []; // targetType === 'reply'

  function loadNewsStore() {
    try {
      if (fs.existsSync(NEWS_STORE_FILE)) {
        const raw = JSON.parse(fs.readFileSync(NEWS_STORE_FILE, 'utf-8'));
        if (Array.isArray(raw.newsPosts)) newsPosts = raw.newsPosts;
        if (Array.isArray(raw.newsLikes)) {
          newsLikes = raw.newsLikes.filter((l: any) => l && l.userId && !isFakeOrTestIdentity(l.userId, l.username, l.id));
        }
        if (Array.isArray(raw.newsComments)) {
          newsComments = raw.newsComments.filter((c: any) => c && c.userId && !isFakeOrTestIdentity(c.userId, c.username, c.id));
        }
        if (Array.isArray(raw.newsReplies)) {
          newsReplies = raw.newsReplies.filter((r: any) => r && r.userId && !isFakeOrTestIdentity(r.userId, r.username, r.id));
        }
        if (Array.isArray(raw.newsCommentLikes)) {
          newsCommentLikes = raw.newsCommentLikes.filter((l: any) => l && l.userId && !isFakeOrTestIdentity(l.userId, l.username, l.id));
        }
        if (Array.isArray(raw.newsReplyLikes)) {
          newsReplyLikes = raw.newsReplyLikes.filter((l: any) => l && l.userId && !isFakeOrTestIdentity(l.userId, l.username, l.id));
        }
        recomputeAllCounts();
        console.info(`[NewsStore] Loaded ${newsPosts.length} news posts, ${newsComments.length} comments, ${newsReplies.length} replies.`);
        return;
      }
    } catch (err) {
      console.warn('[NewsStore] Notice loading news_store.json:', err);
    }
    saveNewsStore();
  }

  function saveNewsStore() {
    try {
      fs.writeFileSync(
        NEWS_STORE_FILE,
        JSON.stringify(
          {
            newsPosts,
            newsLikes,
            newsComments,
            newsReplies,
            newsCommentLikes,
            newsReplyLikes
          },
          null,
          2
        ),
        'utf-8'
      );
    } catch (err) {
      console.error('[NewsStore] Failed to save news_store.json:', err);
    }
  }

  function recomputeAllCounts() {
    for (const r of newsReplies) {
      r.likesCount = newsReplyLikes.filter((l) => l.targetId === r.id).length;
    }
    for (const c of newsComments) {
      c.likesCount = newsCommentLikes.filter((l) => l.targetId === c.id).length;
      c.repliesCount = newsReplies.filter((r) => r.commentId === c.id).length;
    }
    for (const p of newsPosts) {
      p.likesCount = newsLikes.filter((l) => l.postId === p.id).length;
      p.commentsCount =
        newsComments.filter((c) => c.postId === p.id).length +
        newsReplies.filter((r) => r.postId === p.id).length;
    }
  }

  function sortPostsNewestFirst(posts: NewsPost[]): NewsPost[] {
    return [...posts].sort((a, b) => {
      const tA = new Date(a.publishedAt || a.createdAt).getTime() || 0;
      const tB = new Date(b.publishedAt || b.createdAt).getTime() || 0;
      return tB - tA;
    });
  }

  function cleanDocObj<T extends Record<string, any>>(obj: T): Record<string, any> {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k] = v;
    }
    return out;
  }

  // Firestore REST helper for admin-protected collections (uses admin's Firebase ID token)
  async function syncPostToFirestoreRest(
    post: NewsPost,
    bearerToken?: string,
    deleted = false
  ): Promise<{ ok: boolean; status?: number; error?: string }> {
    try {
      const docUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/news_posts/${encodeURIComponent(post.id)}`;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (bearerToken && bearerToken !== 'admin_session') {
        headers['Authorization'] = `Bearer ${bearerToken}`;
      }

      if (deleted) {
        const delRes = await fetch(docUrl, { method: 'DELETE', headers });
        if (!delRes.ok && delRes.status !== 404) {
          const errText = await delRes.text().catch(() => '');
          console.warn(`[News Firestore Post Delete Notice] ${post.id} HTTP ${delRes.status}:`, errText.slice(0, 300));
          return { ok: false, status: delRes.status, error: `Firestore delete failed (HTTP ${delRes.status})` };
        }
        return { ok: true, status: delRes.status };
      }

      const payload = cleanDocObj({
        id: post.id,
        title: post.title,
        contentHtml: post.contentHtml,
        plainText: post.plainText || extractPlainTextFromHtml(post.contentHtml),
        images: post.images || [],
        videos: post.videos || [],
        authorId: post.authorId,
        authorName: post.authorName,
        authorRole: 'admin',
        status: post.status,
        publishedAt: post.publishedAt || '',
        createdAt: post.createdAt,
        updatedAt: post.updatedAt,
        likesCount: Number(post.likesCount || 0),
        commentsCount: Number(post.commentsCount || 0)
      });

      const fbRes = await fetch(docUrl, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ fields: toFirestoreFields(payload) })
      });
      if (!fbRes.ok) {
        const errText = await fbRes.text().catch(() => '');
        console.warn(`[News Firestore Post Sync Notice] ${post.id} HTTP ${fbRes.status}:`, errText.slice(0, 300));
        return {
          ok: false,
          status: fbRes.status,
          error: `Cloud database sync returned HTTP ${fbRes.status}`
        };
      }
      return { ok: true, status: fbRes.status };
    } catch (err: any) {
      console.warn(`[News Firestore Post Sync Notice] ${post.id}:`, err);
      return { ok: false, error: err?.message || 'Cloud database sync error' };
    }
  }

  function fromFirestoreValue(val: any): any {
    if (!val || typeof val !== 'object') return val;
    if ('stringValue' in val) return val.stringValue;
    if ('booleanValue' in val) return val.booleanValue;
    if ('integerValue' in val) return Number(val.integerValue);
    if ('doubleValue' in val) return Number(val.doubleValue);
    if ('nullValue' in val) return null;
    if ('timestampValue' in val) return val.timestampValue;
    if ('arrayValue' in val) {
      return Array.isArray(val.arrayValue?.values) ? val.arrayValue.values.map(fromFirestoreValue) : [];
    }
    if ('mapValue' in val) {
      const obj: Record<string, any> = {};
      const fields = val.mapValue?.fields || {};
      for (const [k, v] of Object.entries(fields)) {
        obj[k] = fromFirestoreValue(v);
      }
      return obj;
    }
    return val;
  }

  function fromFirestoreDoc(docJson: any): Record<string, any> | null {
    if (!docJson?.fields) return null;
    const obj: Record<string, any> = {};
    for (const [k, v] of Object.entries(docJson.fields)) {
      obj[k] = fromFirestoreValue(v);
    }
    return obj;
  }

  async function fetchAdminPostsViaFirestoreRest(bearerToken?: string): Promise<NewsPost[]> {
    if (!bearerToken || bearerToken === 'admin_session') return [];
    try {
      const listUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/news_posts?pageSize=200`;
      const res = await fetch(listUrl, {
        headers: { Authorization: `Bearer ${bearerToken}` }
      });
      if (!res.ok) return [];
      const data = await res.json().catch(() => ({}));
      const docs = Array.isArray(data?.documents) ? data.documents : [];
      const parsed: NewsPost[] = [];
      for (const d of docs) {
        const item = fromFirestoreDoc(d) as NewsPost | null;
        if (item?.id && item?.title) {
          parsed.push({
            ...item,
            publishedAt: item.publishedAt || null,
            images: Array.isArray(item.images) ? item.images : [],
            videos: Array.isArray(item.videos) ? item.videos : []
          });
        }
      }
      return parsed;
    } catch {
      return [];
    }
  }

  async function fetchSinglePostViaFirestoreRest(postId: string, bearerToken?: string): Promise<NewsPost | null> {
    if (!bearerToken || bearerToken === 'admin_session') return null;
    try {
      const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/news_posts/${encodeURIComponent(postId)}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${bearerToken}` } });
      if (!res.ok) return null;
      const docJson = await res.json().catch(() => null);
      const item = fromFirestoreDoc(docJson) as NewsPost | null;
      if (!item?.id) return null;
      return {
        ...item,
        publishedAt: item.publishedAt || null,
        images: Array.isArray(item.images) ? item.images : [],
        videos: Array.isArray(item.videos) ? item.videos : []
      };
    } catch {
      return null;
    }
  }

  async function syncInteractionDocToFirestore(
    collectionName: string,
    docId: string,
    data: Record<string, any> | null,
    deleted = false
  ) {
    const db = getFirestoreDb();
    if (!db) return;
    try {
      const ref = firestoreDoc(db, collectionName, docId);
      if (deleted || !data) {
        await firestoreDeleteDoc(ref);
      } else {
        await firestoreSetDoc(ref, cleanDocObj(data), { merge: true });
      }
    } catch (err) {
      console.warn(`[News Firestore Sync Notice] ${collectionName}/${docId}:`, err);
    }
  }

  function resolveVerifiedPioneer(body: any): {
    ok: boolean;
    userId: string;
    username: string;
    userImage?: string;
    profileEmoji: string;
    error?: string;
  } {
    const rawUserId = typeof body?.userId === 'string' ? body.userId.trim() : '';
    const rawUsername = typeof body?.username === 'string' ? body.username.trim() : '';

    if (!rawUserId || isFakeOrTestIdentity(rawUserId, rawUsername)) {
      return {
        ok: false,
        userId: '',
        username: '',
        profileEmoji: '🐼',
        error: 'Authentication required. Please sign in with your Pi Network account to interact.'
      };
    }

    const users = getUsers();
    const matchedUser = users.find(
      (u) =>
        u.id === rawUserId ||
        u.piUserId === rawUserId ||
        (rawUsername && u.piUsername && u.piUsername.toLowerCase() === rawUsername.toLowerCase())
    );

    const safeUsername = matchedUser
      ? getVisiblePiUsername(matchedUser, rawUsername)
      : rawUsername.slice(0, 80);

    if (!safeUsername || isFakeOrTestIdentity(rawUserId, safeUsername)) {
      return {
        ok: false,
        userId: '',
        username: '',
        profileEmoji: '🐼',
        error: 'Valid Pi Network Pioneer identity required.'
      };
    }

    const profileImage = body?.userImage || matchedUser?.profileImage;
    const profileEmoji =
      body?.profileEmoji ||
      matchedUser?.profileEmoji ||
      (profileImage && profileImage.length <= 4 ? profileImage : '🐼');

    return {
      ok: true,
      userId: rawUserId,
      username: safeUsername,
      userImage: profileImage,
      profileEmoji
    };
  }

  let lastPublishedSyncAtMs = 0;
  let firestoreListenerActive = false;
  let initialFirestoreSyncPromise: Promise<void> | null = null;
  let recentLocalWriteAtMs = 0;

  function mergePublishedSnapshotDocs(docs: any[], allowPruneRemovedPublished = false): boolean {
    let dirty = false;
    const remotePublishedIds = new Set<string>();

    for (const snap of docs) {
      const remote = (typeof snap.data === 'function' ? snap.data() : snap) as NewsPost;
      if (!remote?.id || remote.status !== 'published') continue;
      remotePublishedIds.add(remote.id);

      const idx = newsPosts.findIndex((p) => p.id === remote.id);
      if (idx >= 0) {
        const localTime = new Date(newsPosts[idx].updatedAt || 0).getTime();
        const remoteTime = new Date(remote.updatedAt || 0).getTime();
        if (remoteTime >= localTime || newsPosts[idx].status !== 'published') {
          newsPosts[idx] = {
            ...newsPosts[idx],
            ...remote,
            publishedAt: remote.publishedAt || null,
            images: Array.isArray(remote.images) ? remote.images : [],
            videos: Array.isArray(remote.videos) ? remote.videos : []
          };
          dirty = true;
        }
      } else {
        newsPosts.push({
          ...remote,
          publishedAt: remote.publishedAt || null,
          images: Array.isArray(remote.images) ? remote.images : [],
          videos: Array.isArray(remote.videos) ? remote.videos : []
        });
        dirty = true;
      }
    }

    // Only prune a previously-published post if query succeeded cleanly, not within 5s of a local write
    if (allowPruneRemovedPublished && Date.now() - recentLocalWriteAtMs > 5000) {
      const before = newsPosts.length;
      newsPosts = newsPosts.filter((p) => {
        if (p.status !== 'published') return true; // always preserve drafts
        return remotePublishedIds.has(p.id);
      });
      if (newsPosts.length !== before) dirty = true;
    }

    return dirty;
  }

  async function refreshPublishedPostsFromFirestore(force = false): Promise<void> {
    const db = getFirestoreDb();
    if (!db) return;
    if (!force && Date.now() - lastPublishedSyncAtMs < 12000 && newsPosts.some((p) => p.status === 'published')) {
      return;
    }
    try {
      const publishedQuery = firestoreQuery(
        firestoreCollection(db, 'news_posts'),
        firestoreWhere('status', '==', 'published')
      );
      const postsSnap = await firestoreGetDocs(publishedQuery);
      lastPublishedSyncAtMs = Date.now();
      const dirty = mergePublishedSnapshotDocs(postsSnap.docs, true);
      if (dirty) {
        recomputeAllCounts();
        saveNewsStore();
      }
    } catch (err) {
      console.warn('[News Firestore Published Sync Notice]:', err);
    }
  }

  // Initial sync from Firestore when available (strictly using published filter so Firestore rules allow server read)
  async function syncNewsFromFirestore() {
    const db = getFirestoreDb();
    if (!db) return;

    try {
      // 1. Sync published news_posts from Firestore (filtered query satisfies allow read: if resource.data.status == 'published')
      const publishedQuery = firestoreQuery(
        firestoreCollection(db, 'news_posts'),
        firestoreWhere('status', '==', 'published')
      );
      const postsSnap = await firestoreGetDocs(publishedQuery);
      lastPublishedSyncAtMs = Date.now();
      mergePublishedSnapshotDocs(postsSnap.docs, false);

      // 2. Sync likes, comments, replies
      const [likesSnap, commentsSnap, repliesSnap, cLikesSnap, rLikesSnap] = await Promise.all([
        firestoreGetDocs(firestoreCollection(db, 'news_likes')).catch(() => null),
        firestoreGetDocs(firestoreCollection(db, 'news_comments')).catch(() => null),
        firestoreGetDocs(firestoreCollection(db, 'news_comment_replies')).catch(() => null),
        firestoreGetDocs(firestoreCollection(db, 'news_comment_likes')).catch(() => null),
        firestoreGetDocs(firestoreCollection(db, 'news_reply_likes')).catch(() => null)
      ]);

      likesSnap?.forEach((d) => {
        const item = d.data() as any;
        if (item?.postId && item?.userId && !isFakeOrTestIdentity(item.userId, item.username, d.id)) {
          if (!newsLikes.some((l) => l.postId === item.postId && l.userId === item.userId)) {
            newsLikes.push({
              id: d.id,
              targetType: 'post',
              postId: item.postId,
              targetId: item.postId,
              userId: item.userId,
              username: item.username,
              createdAt: item.createdAt || new Date().toISOString()
            });
          }
        }
      });

      commentsSnap?.forEach((d) => {
        const c = d.data() as NewsComment;
        if (c?.id && c?.postId && c?.userId && !isFakeOrTestIdentity(c.userId, c.username, c.id)) {
          if (!newsComments.some((existing) => existing.id === c.id)) {
            newsComments.push(c);
          }
        }
      });

      repliesSnap?.forEach((d) => {
        const r = d.data() as NewsReply;
        if (r?.id && r?.postId && r?.commentId && r?.userId && !isFakeOrTestIdentity(r.userId, r.username, r.id)) {
          if (!newsReplies.some((existing) => existing.id === r.id)) {
            newsReplies.push(r);
          }
        }
      });

      cLikesSnap?.forEach((d) => {
        const l = d.data() as any;
        const targetId = l.commentId || l.targetId;
        if (targetId && l.userId && !isFakeOrTestIdentity(l.userId, l.username, d.id)) {
          if (!newsCommentLikes.some((x) => x.targetId === targetId && x.userId === l.userId)) {
            newsCommentLikes.push({
              id: d.id,
              targetType: 'comment',
              postId: l.postId || '',
              targetId,
              commentId: targetId,
              userId: l.userId,
              username: l.username,
              createdAt: l.createdAt || new Date().toISOString()
            });
          }
        }
      });

      rLikesSnap?.forEach((d) => {
        const l = d.data() as any;
        const targetId = l.replyId || l.targetId;
        if (targetId && l.userId && !isFakeOrTestIdentity(l.userId, l.username, d.id)) {
          if (!newsReplyLikes.some((x) => x.targetId === targetId && x.userId === l.userId)) {
            newsReplyLikes.push({
              id: d.id,
              targetType: 'reply',
              postId: l.postId || '',
              targetId,
              commentId: l.commentId || '',
              replyId: targetId,
              userId: l.userId,
              username: l.username,
              createdAt: l.createdAt || new Date().toISOString()
            });
          }
        }
      });

      recomputeAllCounts();
      saveNewsStore();

      // Realtime listener strictly filtered on status == 'published' so Firestore security rules permit it
      if (!firestoreListenerActive) {
        firestoreListenerActive = true;
        firestoreOnSnapshot(
          publishedQuery,
          (snap) => {
            lastPublishedSyncAtMs = Date.now();
            let dirty = false;
            snap.docChanges().forEach((change) => {
              const remote = change.doc.data() as NewsPost;
              if (change.type === 'removed') {
                const existing = newsPosts.find((p) => p.id === change.doc.id);
                if (existing && existing.status === 'published' && Date.now() - recentLocalWriteAtMs > 5000) {
                  newsPosts = newsPosts.filter((p) => p.id !== change.doc.id);
                  dirty = true;
                }
              } else if (remote?.id && remote.status === 'published') {
                const idx = newsPosts.findIndex((p) => p.id === remote.id);
                if (idx >= 0) {
                  const localTs = new Date(newsPosts[idx].updatedAt || 0).getTime();
                  const remoteTs = new Date(remote.updatedAt || 0).getTime();
                  if (remoteTs >= localTs || newsPosts[idx].status !== 'published') {
                    newsPosts[idx] = {
                      ...newsPosts[idx],
                      ...remote,
                      publishedAt: remote.publishedAt || null,
                      images: Array.isArray(remote.images) ? remote.images : [],
                      videos: Array.isArray(remote.videos) ? remote.videos : []
                    };
                    dirty = true;
                  }
                } else {
                  newsPosts.push({
                    ...remote,
                    publishedAt: remote.publishedAt || null,
                    images: Array.isArray(remote.images) ? remote.images : [],
                    videos: Array.isArray(remote.videos) ? remote.videos : []
                  });
                  dirty = true;
                }
              }
            });
            if (dirty) {
              recomputeAllCounts();
              saveNewsStore();
            }
          },
          (listenErr) => {
            firestoreListenerActive = false;
            console.warn('[News Firestore Listener Notice]:', listenErr?.message || listenErr);
          }
        );
      }
    } catch (err) {
      console.warn('[News Firestore Init Sync Notice]:', err);
    }
  }

  function startOrGetInitialFirestoreSync(): Promise<void> {
    if (!initialFirestoreSyncPromise) {
      initialFirestoreSyncPromise = syncNewsFromFirestore().catch(() => {});
    }
    return initialFirestoreSyncPromise;
  }

  loadNewsStore();
  // Trigger initial Firestore sync right away (and ensure GET /api/news awaits it if needed)
  setTimeout(() => {
    startOrGetInitialFirestoreSync();
  }, 50);

  // ============================================================================
  // 1. News Media Persistent Serving & Upload Endpoints
  // ============================================================================

  // Serve News Image with Firestore cloud recovery across restarts
  app.get('/api/media/news/images/:assetId', async (req: Request, res: Response) => {
    const assetId = path.basename(req.params.assetId).replace(/[^a-zA-Z0-9._-]/g, '');
    if (!assetId) return res.status(400).json({ error: 'Invalid image ID' });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    // 1. Check disk cache
    try {
      const files = fs.readdirSync(newsImagesDir);
      const match = files.find((f) => f === assetId || f.startsWith(`${assetId}.`) || f.includes(assetId));
      if (match) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return res.sendFile(path.join(newsImagesDir, match));
      }
    } catch {}

    // 2. Recover from Firestore media_assets
    const db = getFirestoreDb();
    if (db) {
      try {
        const snap = await firestoreGetDoc(firestoreDoc(db, 'media_assets', assetId));
        if (snap.exists()) {
          const data = snap.data();
          const b64 = data?.data;
          const mimeType = data?.mimeType || 'image/jpeg';
          if (b64) {
            const buf = Buffer.from(String(b64).replace(/^data:[^;]+;base64,/, ''), 'base64');
            const ext = mimeType.includes('png') ? '.png' : mimeType.includes('webp') ? '.webp' : mimeType.includes('gif') ? '.gif' : '.jpg';
            try {
              fs.writeFileSync(path.join(newsImagesDir, `${assetId}${ext}`), buf);
            } catch {}
            res.setHeader('Content-Type', mimeType);
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return res.send(buf);
          }
        }
      } catch (err) {
        console.warn('[News Image Recovery Notice]:', err);
      }
    }

    return res.status(404).json({ error: 'News image not found' });
  });

  // Serve News Short Video with HTTP 206 Byte-Range streaming & Firestore chunk recovery
  app.get('/api/media/news/videos/:fileId', async (req: Request, res: Response) => {
    const rawParam = path.basename(req.params.fileId);
    const fileId = rawParam.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!fileId) return res.status(400).json({ error: 'Invalid video ID' });

    let diskFile: string | null = null;
    try {
      const files = fs.readdirSync(newsVideosDir);
      const match = files.find((f) => path.basename(f, path.extname(f)) === fileId || f.startsWith(fileId));
      if (match) {
        const candidate = path.join(newsVideosDir, match);
        if (fs.statSync(candidate).size > 0) diskFile = candidate;
      }
    } catch {}

    // Recover from Firestore chunks if container restarted and wiped local disk
    const db = getFirestoreDb();
    if (!diskFile && db) {
      try {
        const metaSnap = await firestoreGetDoc(firestoreDoc(db, 'video_files', fileId));
        if (metaSnap.exists()) {
          const meta = metaSnap.data();
          const totalChunks = Number(meta?.chunkCount || 0);
          const storedFilename = meta?.storedFilename || `${fileId}.mp4`;
          if (totalChunks > 0) {
            const recoveredPath = path.join(newsVideosDir, storedFilename);
            const writeFd = fs.openSync(recoveredPath, 'w');
            try {
              for (let i = 0; i < totalChunks; i++) {
                const chunkSnap = await firestoreGetDoc(firestoreDoc(db, 'video_files', fileId, 'chunks', `part_${i}`));
                if (!chunkSnap.exists()) throw new Error(`Missing Firestore video chunk part_${i}`);
                const chunkData = chunkSnap.data();
                const buf = Buffer.from(String(chunkData?.data || ''), 'base64');
                fs.writeSync(writeFd, buf);
              }
            } finally {
              fs.closeSync(writeFd);
            }
            if (fs.existsSync(recoveredPath) && fs.statSync(recoveredPath).size > 0) {
              diskFile = recoveredPath;
            }
          }
        }
      } catch (recErr) {
        console.warn('[News Video Firestore Recovery Notice]:', recErr);
      }
    }

    if (!diskFile) {
      return res.status(404).json({ error: 'News video not available in storage.' });
    }

    const stat = fs.statSync(diskFile);
    const fileSize = stat.size;
    const ext = path.extname(diskFile).toLowerCase();
    const contentType = NEWS_VIDEO_MIME[ext] || 'video/mp4';

    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const MAX_CHUNK = 4 * 1024 * 1024;
      let end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + MAX_CHUNK - 1, fileSize - 1);
      if (isNaN(start) || start >= fileSize) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.sendStatus(416);
      }
      if (isNaN(end) || end >= fileSize) end = fileSize - 1;
      if (end < start) end = start;

      const stream = fs.createReadStream(diskFile, { start, end });
      req.on('close', () => stream.destroy());
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${fileSize}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType
      });
      return stream.pipe(res);
    }

    const stream = fs.createReadStream(diskFile);
    req.on('close', () => stream.destroy());
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes'
    });
    return stream.pipe(res);
  });

  // Upload News Image (Admin Only) + Persist in Firestore media_assets
  app.post(
    '/api/admin/news/upload-image',
    verifyAdmin,
    uploadNewsImageMulter.single('image'),
    async (req: Request, res: Response) => {
      try {
        if (!req.file) {
          return res.status(400).json({ success: false, error: 'No image file provided.' });
        }

        const assetId = `nimg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
        const ext = path.extname(req.file.filename) || '.jpg';
        const finalFilename = `${assetId}${ext}`;
        const finalPath = path.join(newsImagesDir, finalFilename);
        fs.renameSync(req.file.path, finalPath);

        let persistent = false;
        let firestoreError: string | undefined;
        const base64Str = fs.readFileSync(finalPath).toString('base64');
        // Firestore doc size limit is 1 MiB (1,048,576 bytes); reserve margin for metadata fields
        if (Buffer.byteLength(base64Str, 'utf8') <= 960000) {
          try {
            const docUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/media_assets/${assetId}`;
            const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            if (token && token !== 'admin_session') {
              headers['Authorization'] = `Bearer ${token}`;
            }
            const fbRes = await fetch(docUrl, {
              method: 'PATCH',
              headers,
              body: JSON.stringify({
                fields: toFirestoreFields({
                  assetId,
                  filename: finalFilename,
                  mimeType: req.file.mimetype || 'image/jpeg',
                  data: base64Str,
                  kind: 'news_image',
                  createdAt: new Date().toISOString()
                })
              })
            });
            persistent = fbRes.ok;
            if (!fbRes.ok) {
              firestoreError = `HTTP ${fbRes.status}`;
              const errBody = await fbRes.text().catch(() => '');
              console.warn(`[News Image Firestore Backup Notice] HTTP ${fbRes.status}:`, errBody.slice(0, 200));
            }
          } catch (fbErr: any) {
            firestoreError = fbErr?.message || 'Firestore backup error';
            console.warn('[News Image Firestore Backup Notice]:', fbErr);
          }
        } else {
          firestoreError = 'Image exceeds Firestore single-document size after compression.';
        }

        return res.json({
          success: true,
          assetId,
          url: `/api/media/news/images/${assetId}`,
          assetUrl: `/api/media/news/images/${assetId}`,
          filename: finalFilename,
          originalName: req.file.originalname,
          size: req.file.size,
          mimeType: req.file.mimetype || 'image/jpeg',
          persistent,
          ...(firestoreError ? { firestoreError } : {})
        });
      } catch (err: any) {
        console.error('[Admin News Image Upload Error]:', err);
        return res.status(500).json({ success: false, error: err?.message || 'Image upload failed' });
      }
    }
  );

  // Upload Short Video in Chunks (Admin Only) + Persist chunks in Firestore video_files
  app.post(
    '/api/admin/news/upload-video-chunk',
    verifyAdmin,
    express.raw({ type: 'application/octet-stream', limit: '10mb' }),
    async (req: Request, res: Response) => {
      try {
        const uploadId = String(req.headers['x-upload-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '');
        const chunkIndex = parseInt(String(req.headers['x-chunk-index'] || '0'), 10);
        const totalChunks = parseInt(String(req.headers['x-total-chunks'] || '1'), 10);
        const mimeType = String(req.headers['x-mime-type'] || 'video/mp4');
        const durationSeconds = parseInt(String(req.headers['x-duration-seconds'] || '0'), 10) || undefined;
        let originalName = 'news_video.mp4';
        try {
          originalName = decodeURIComponent(String(req.headers['x-original-name'] || 'news_video.mp4'));
        } catch {}

        if (!uploadId) {
          return res.status(400).json({ success: false, error: 'x-upload-id is required' });
        }
        if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) {
          return res.status(400).json({ success: false, error: `Chunk ${chunkIndex} is empty.` });
        }

        const chunkDir = path.join(uploadsDir, 'news-video-chunks', uploadId);
        if (!fs.existsSync(chunkDir)) fs.mkdirSync(chunkDir, { recursive: true });
        fs.writeFileSync(path.join(chunkDir, `part_${chunkIndex}`), req.body);

        if (chunkIndex < totalChunks - 1) {
          return res.json({ success: true, completed: false, chunkIndex, totalChunks });
        }

        // Assemble final video file on server disk
        const ext = path.extname(originalName).toLowerCase() || '.mp4';
        const safeExt = ['.mp4', '.webm', '.mov', '.m4v'].includes(ext) ? ext : '.mp4';
        const fileId = uploadId;
        const storedFilename = `${fileId}${safeExt}`;
        const finalPath = path.join(newsVideosDir, storedFilename);

        let totalBytes = 0;
        const fd = fs.openSync(finalPath, 'w');
        try {
          for (let i = 0; i < totalChunks; i++) {
            const p = path.join(chunkDir, `part_${i}`);
            if (!fs.existsSync(p)) {
              throw new Error(`Missing chunk ${i} of ${totalChunks}`);
            }
            const buf = fs.readFileSync(p);
            totalBytes += buf.length;
            fs.writeSync(fd, buf);
          }
        } finally {
          fs.closeSync(fd);
        }

        if (totalBytes === 0) {
          try { fs.unlinkSync(finalPath); } catch {}
          return res.status(400).json({ success: false, error: 'Uploaded video file is empty.' });
        }

        // Persist video chunks into Firestore video_files/{fileId}/chunks for cloud durability across container restarts
        let persistent = false;
        const db = getFirestoreDb();
        if (db && totalBytes <= 25 * 1024 * 1024) {
          try {
            let chunkWriteOk = true;
            for (let i = 0; i < totalChunks; i++) {
              const buf = fs.readFileSync(path.join(chunkDir, `part_${i}`));
              const b64 = buf.toString('base64');
              await firestoreSetDoc(
                firestoreDoc(db, 'video_files', fileId, 'chunks', `part_${i}`),
                {
                  index: i,
                  size: buf.length,
                  data: b64
                },
                { merge: true }
              );
            }
            if (chunkWriteOk) {
              await firestoreSetDoc(
                firestoreDoc(db, 'video_files', fileId),
                {
                  fileId,
                  filename: originalName,
                  storedFilename,
                  mimeType,
                  fileSize: totalBytes,
                  chunkCount: totalChunks,
                  durationSeconds: durationSeconds || null,
                  storageType: 'firestore_chunked_news',
                  url: `/api/media/news/videos/${fileId}`,
                  verified: true,
                  updatedAt: new Date().toISOString()
                },
                { merge: true }
              );
              persistent = true;
            }
          } catch (fsErr) {
            console.warn('[News Video Firestore Chunk Backup Notice]:', fsErr);
          }
        }

        // Clean up temp chunks directory
        try {
          fs.rmSync(chunkDir, { recursive: true, force: true });
        } catch {}

        return res.json({
          success: true,
          completed: true,
          fileId,
          filename: storedFilename,
          originalName,
          url: `/api/media/news/videos/${fileId}`,
          size: totalBytes,
          mimeType,
          durationSeconds,
          persistent
        });
      } catch (err: any) {
        console.error('[Admin News Video Upload Error]:', err);
        return res.status(500).json({ success: false, error: err?.message || 'Short video upload failed' });
      }
    }
  );

  // Validate External Image URL or Video URL (Admin Only, never downloads external assets)
  app.post('/api/admin/news/validate-media-url', verifyAdmin, async (req: Request, res: Response) => {
    try {
      const mediaKind = req.body?.mediaKind === 'video' ? 'video' : req.body?.mediaKind === 'image' ? 'image' : null;
      if (!mediaKind) {
        return res.status(400).json({ success: false, error: 'mediaKind must be image or video.' });
      }

      const normalizedUrl = normalizeHttpUrl(String(req.body?.url || ''));
      if (!normalizedUrl) {
        return res.status(400).json({
          success: false,
          error: mediaKind === 'image' ? 'Please paste an Image URL first.' : 'Please paste a Video URL first.'
        });
      }

      const safety = await isPublicExternalHttpUrl(normalizedUrl);
      if (!safety.ok) {
        return res.status(400).json({ success: false, error: safety.reason });
      }

      if (mediaKind === 'image') {
        const probe = await probeExternalMediaUrl(normalizedUrl);
        if (!probe.ok) {
          return res.status(422).json({
            success: false,
            error:
              probe.error ||
              `This Image URL is inaccessible (HTTP ${probe.status || 'error'}). Please confirm the image link is public.`
          });
        }

        const ct = probe.contentType;
        if (ct === 'image/svg+xml') {
          return res.status(422).json({
            success: false,
            error: 'SVG image URLs are not supported for security reasons. Please use JPG, PNG, WebP, GIF, or AVIF.'
          });
        }

        const isRasterImageMime =
          ct === 'image/jpeg' ||
          ct === 'image/jpg' ||
          ct === 'image/png' ||
          ct === 'image/webp' ||
          ct === 'image/gif' ||
          ct === 'image/avif' ||
          ct === 'image/bmp';
        const isGenericBinaryWithImageExt =
          (!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream') &&
          hasSupportedImageExtension(probe.finalUrl || normalizedUrl);

        if (!isRasterImageMime && !isGenericBinaryWithImageExt) {
          return res.status(422).json({
            success: false,
            error: ct.startsWith('text/html')
              ? 'This URL points to a webpage rather than a direct image file. Right-click the image and copy its direct image address (.jpg, .png, .webp, .gif).'
              : `Unsupported image content type (${ct || 'unknown'}). Please provide a direct JPG, PNG, WebP, GIF, or AVIF image URL.`
          });
        }

        const item: NewsMediaItem = {
          id: `nimg_url_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          type: 'image',
          url: normalizedUrl,
          originalName: extractFilenameFromUrl(normalizedUrl, 'External Image'),
          mimeType: isRasterImageMime ? ct : 'image/jpeg',
          storageType: 'external_url',
          sourceType: 'external_url',
          provider: 'external_image'
        };
        return res.json({ success: true, item });
      }

      // mediaKind === 'video'
      // 1. Check YouTube / YouTube Shorts
      const yt = parseYouTubeUrl(normalizedUrl);
      if (yt) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const oembedRes = await fetch(
            `https://www.youtube.com/oembed?url=${encodeURIComponent(yt.canonicalUrl)}&format=json`,
            { signal: controller.signal }
          );
          if (oembedRes.status === 401 || oembedRes.status === 403) {
            return res.status(422).json({
              success: false,
              error: 'This YouTube video has embedding disabled or is private and cannot be played in News posts.'
            });
          }
          if (!oembedRes.ok) {
            return res.status(422).json({
              success: false,
              error: 'This YouTube video could not be found or is unavailable. Please check the YouTube link.'
            });
          }
          const oembedData = (await oembedRes.json().catch(() => ({}))) as { title?: string };
          const item: NewsMediaItem = {
            id: `nvid_yt_${yt.videoId}_${Date.now()}`,
            type: 'video',
            url: yt.canonicalUrl,
            embedUrl: yt.embedUrl,
            externalId: yt.videoId,
            isShort: yt.isShort,
            provider: yt.provider,
            sourceType: 'external_url',
            storageType: 'external_url',
            mimeType: 'text/html',
            originalName: oembedData?.title || (yt.isShort ? 'YouTube Short' : 'YouTube Video')
          };
          return res.json({ success: true, item });
        } catch (ytErr: any) {
          return res.status(422).json({
            success: false,
            error:
              ytErr?.name === 'AbortError'
                ? 'Timed out while checking YouTube video availability. Please try again.'
                : 'Could not verify YouTube video availability right now. Please try again.'
          });
        } finally {
          clearTimeout(timer);
        }
      }

      // 2. Check Vimeo
      const vimeo = parseVimeoUrl(normalizedUrl);
      if (vimeo) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8000);
        try {
          const oembedRes = await fetch(
            `https://vimeo.com/api/oembed.json?url=${encodeURIComponent(vimeo.canonicalUrl)}`,
            { signal: controller.signal }
          );
          if (oembedRes.status === 401 || oembedRes.status === 403) {
            return res.status(422).json({
              success: false,
              error: 'This Vimeo video has embedding restricted by its owner and cannot play inside News posts.'
            });
          }
          if (!oembedRes.ok) {
            return res.status(422).json({
              success: false,
              error: 'This Vimeo video could not be found or is unavailable.'
            });
          }
          const oembedData = (await oembedRes.json().catch(() => ({}))) as { title?: string };
          const item: NewsMediaItem = {
            id: `nvid_vm_${vimeo.videoId}_${Date.now()}`,
            type: 'video',
            url: vimeo.canonicalUrl,
            embedUrl: vimeo.embedUrl,
            externalId: vimeo.videoId,
            isShort: false,
            provider: 'vimeo',
            sourceType: 'external_url',
            storageType: 'external_url',
            mimeType: 'text/html',
            originalName: oembedData?.title || 'Vimeo Video'
          };
          return res.json({ success: true, item });
        } catch {
          return res.status(422).json({
            success: false,
            error: 'Could not verify Vimeo video availability right now. Please try again.'
          });
        } finally {
          clearTimeout(timer);
        }
      }

      // 3. Detect unsupported social webpage hosts early with clear guidance
      const host = (safety.url?.hostname || '').toLowerCase().replace(/^www\./, '');
      const unsupportedHosts = [
        'tiktok.com',
        'vm.tiktok.com',
        'instagram.com',
        'facebook.com',
        'fb.watch',
        'twitter.com',
        'x.com',
        'dailymotion.com',
        'twitch.tv',
        'rumble.com'
      ];
      if (unsupportedHosts.some((h) => host === h || host.endsWith(`.${h}`))) {
        return res.status(422).json({
          success: false,
          error: `${host} webpage links cannot be embedded directly for playback. Please use a YouTube URL, YouTube Shorts URL, Vimeo URL, or a direct MP4/WebM/MOV video file URL.`
        });
      }

      // 4. Probe Direct Playable Video File URL (.mp4, .webm, .mov, .m4v, .ogv)
      const probe = await probeExternalMediaUrl(normalizedUrl);
      if (!probe.ok) {
        return res.status(422).json({
          success: false,
          error:
            probe.error ||
            `This Video URL is inaccessible (HTTP ${probe.status || 'error'}). Please verify the URL or upload the video directly.`
        });
      }

      const ct = probe.contentType;
      const isSupportedVideoMime =
        ct === 'video/mp4' ||
        ct === 'video/webm' ||
        ct === 'video/quicktime' ||
        ct === 'video/x-m4v' ||
        ct === 'video/ogg';
      const isGenericBinaryWithVideoExt =
        (!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream') &&
        hasDirectVideoExtension(probe.finalUrl || normalizedUrl);

      if (!isSupportedVideoMime && !isGenericBinaryWithVideoExt) {
        return res.status(422).json({
          success: false,
          error: ct.startsWith('text/html')
            ? 'This URL points to a webpage rather than a supported video player or direct MP4/WebM/MOV file. Please paste a YouTube, YouTube Shorts, Vimeo, or direct video file URL.'
            : `Unsupported video format (${ct || 'unknown'}). Only YouTube, YouTube Shorts, Vimeo, or direct MP4/WebM/MOV/OGV URLs are supported.`
        });
      }

      const item: NewsMediaItem = {
        id: `nvid_url_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        type: 'video',
        url: normalizedUrl,
        originalName: extractFilenameFromUrl(normalizedUrl, 'External Video'),
        mimeType: isSupportedVideoMime ? ct : 'video/mp4',
        storageType: 'external_url',
        sourceType: 'external_url',
        provider: 'direct_video'
      };
      return res.json({ success: true, item });
    } catch (err: any) {
      console.error('[Admin Validate News Media URL Error]:', err);
      return res.status(500).json({ success: false, error: err?.message || 'Failed to validate media URL.' });
    }
  });

  // ============================================================================
  // 2. Public News Feed & Interactions Endpoints
  // ============================================================================

  // List published news posts (newest first). Drafts strictly excluded.
  app.get('/api/news', async (req: Request, res: Response) => {
    const viewerUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
    const postIdFilter = typeof req.query.postId === 'string' ? req.query.postId.trim() : '';

    // Ensure initial Firestore sync (and fresh refresh if empty or stale) completes before serving
    await Promise.race([
      startOrGetInitialFirestoreSync(),
      new Promise<void>((resolve) => setTimeout(resolve, 4000))
    ]);
    await refreshPublishedPostsFromFirestore(newsPosts.filter((p) => p.status === 'published').length === 0);

    recomputeAllCounts();
    let published = newsPosts.filter((p) => p.status === 'published');
    if (postIdFilter) {
      published = published.filter((p) => p.id === postIdFilter);
    }

    const sorted = sortPostsNewestFirst(published).map((p) => ({
      ...p,
      likedByMe: viewerUserId ? newsLikes.some((l) => l.postId === p.id && l.userId === viewerUserId) : false
    }));

    return res.json({ success: true, posts: sorted });
  });

  // Toggle Like / Unlike on a Published News Post (strictly 1 like per authenticated Pioneer)
  app.post('/api/news/:postId/like', async (req: Request, res: Response) => {
    try {
      const { postId } = req.params;
      const pioneer = resolveVerifiedPioneer(req.body);
      if (!pioneer.ok) {
        return res.status(401).json({ success: false, error: pioneer.error });
      }

      const post = newsPosts.find((p) => p.id === postId && p.status === 'published');
      if (!post) {
        return res.status(404).json({ success: false, error: 'Published news post not found' });
      }

      const likeDocId = `plike_${postId}_${pioneer.userId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      const existingIdx = newsLikes.findIndex((l) => l.postId === postId && l.userId === pioneer.userId);

      let liked = false;
      if (existingIdx >= 0) {
        const [removed] = newsLikes.splice(existingIdx, 1);
        liked = false;
        syncInteractionDocToFirestore('news_likes', removed.id, null, true).catch(() => {});
      } else {
        const newLike: NewsLike = {
          id: likeDocId,
          targetType: 'post',
          postId,
          targetId: postId,
          userId: pioneer.userId,
          username: pioneer.username,
          createdAt: new Date().toISOString()
        };
        newsLikes.push(newLike);
        liked = true;
        syncInteractionDocToFirestore('news_likes', likeDocId, newLike, false).catch(() => {});
      }

      recomputeAllCounts();
      saveNewsStore();

      return res.json({
        success: true,
        postId,
        liked,
        likesCount: post.likesCount
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to update like' });
    }
  });

  // Get Comments + Replies + Like states for a News Post
  app.get('/api/news/:postId/comments', (req: Request, res: Response) => {
    const { postId } = req.params;
    const viewerUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';

    const post = newsPosts.find((p) => p.id === postId && p.status === 'published');
    if (!post) {
      return res.status(404).json({ success: false, error: 'Published news post not found' });
    }

    recomputeAllCounts();

    const postComments = newsComments
      .filter((c) => c.postId === postId && !isFakeOrTestIdentity(c.userId, c.username, c.id))
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .map((c) => {
        const cReplies = newsReplies
          .filter((r) => r.commentId === c.id && !isFakeOrTestIdentity(r.userId, r.username, r.id))
          .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
          .map((r) => ({
            ...r,
            likedByMe: viewerUserId
              ? newsReplyLikes.some((l) => l.targetId === r.id && l.userId === viewerUserId)
              : false
          }));

        return {
          ...c,
          likedByMe: viewerUserId
            ? newsCommentLikes.some((l) => l.targetId === c.id && l.userId === viewerUserId)
            : false,
          replies: cReplies
        };
      });

    return res.json({ success: true, comments: postComments });
  });

  // Create a Comment on a News Post (authenticated Pioneer only)
  app.post('/api/news/:postId/comments', (req: Request, res: Response) => {
    try {
      const { postId } = req.params;
      const pioneer = resolveVerifiedPioneer(req.body);
      if (!pioneer.ok) {
        return res.status(401).json({ success: false, error: pioneer.error });
      }

      const post = newsPosts.find((p) => p.id === postId && p.status === 'published');
      if (!post) {
        return res.status(404).json({ success: false, error: 'Published news post not found' });
      }

      const text = String(req.body?.text || '').trim().slice(0, 2000);
      if (!text) {
        return res.status(400).json({ success: false, error: 'Comment cannot be empty.' });
      }

      // Duplicate submission protection within 3 seconds
      const nowMs = Date.now();
      const dup = newsComments.find(
        (c) =>
          c.postId === postId &&
          c.userId === pioneer.userId &&
          c.text === text &&
          Math.abs(nowMs - new Date(c.createdAt).getTime()) < 3000
      );
      if (dup) {
        return res.json({ success: true, comment: { ...dup, replies: [] }, commentsCount: post.commentsCount });
      }

      const commentId = `ncmt_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newComment: NewsComment = {
        id: commentId,
        postId,
        userId: pioneer.userId,
        username: pioneer.username,
        userImage: pioneer.userImage,
        profileEmoji: pioneer.profileEmoji,
        text,
        likesCount: 0,
        repliesCount: 0,
        createdAt: new Date().toISOString()
      };

      newsComments.unshift(newComment);
      recomputeAllCounts();
      saveNewsStore();
      syncInteractionDocToFirestore('news_comments', commentId, newComment, false).catch(() => {});

      return res.json({
        success: true,
        comment: { ...newComment, likedByMe: false, replies: [] },
        commentsCount: post.commentsCount
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to post comment' });
    }
  });

  // Like / Unlike a News Comment (1 like per authenticated Pioneer)
  app.post('/api/news/comments/:commentId/like', (req: Request, res: Response) => {
    try {
      const { commentId } = req.params;
      const pioneer = resolveVerifiedPioneer(req.body);
      if (!pioneer.ok) {
        return res.status(401).json({ success: false, error: pioneer.error });
      }

      const comment = newsComments.find((c) => c.id === commentId);
      if (!comment) {
        return res.status(404).json({ success: false, error: 'Comment not found' });
      }

      const likeId = `clike_${commentId}_${pioneer.userId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      const existingIdx = newsCommentLikes.findIndex((l) => l.targetId === commentId && l.userId === pioneer.userId);

      let liked = false;
      if (existingIdx >= 0) {
        const [removed] = newsCommentLikes.splice(existingIdx, 1);
        liked = false;
        syncInteractionDocToFirestore('news_comment_likes', removed.id, null, true).catch(() => {});
      } else {
        const newLike: NewsLike = {
          id: likeId,
          targetType: 'comment',
          postId: comment.postId,
          targetId: commentId,
          commentId,
          userId: pioneer.userId,
          username: pioneer.username,
          createdAt: new Date().toISOString()
        };
        newsCommentLikes.push(newLike);
        liked = true;
        syncInteractionDocToFirestore('news_comment_likes', likeId, newLike, false).catch(() => {});
      }

      recomputeAllCounts();
      saveNewsStore();

      return res.json({
        success: true,
        commentId,
        liked,
        likesCount: comment.likesCount
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to update comment like' });
    }
  });

  // Reply to a News Comment (authenticated Pioneer only)
  app.post('/api/news/comments/:commentId/reply', (req: Request, res: Response) => {
    try {
      const { commentId } = req.params;
      const pioneer = resolveVerifiedPioneer(req.body);
      if (!pioneer.ok) {
        return res.status(401).json({ success: false, error: pioneer.error });
      }

      const parentComment = newsComments.find((c) => c.id === commentId);
      if (!parentComment) {
        return res.status(404).json({ success: false, error: 'Parent comment not found' });
      }

      const post = newsPosts.find((p) => p.id === parentComment.postId && p.status === 'published');
      if (!post) {
        return res.status(404).json({ success: false, error: 'Published news post not found' });
      }

      const text = String(req.body?.text || '').trim().slice(0, 2000);
      if (!text) {
        return res.status(400).json({ success: false, error: 'Reply cannot be empty.' });
      }

      const nowMs = Date.now();
      const dup = newsReplies.find(
        (r) =>
          r.commentId === commentId &&
          r.userId === pioneer.userId &&
          r.text === text &&
          Math.abs(nowMs - new Date(r.createdAt).getTime()) < 3000
      );
      if (dup) {
        return res.json({ success: true, reply: dup, commentsCount: post.commentsCount });
      }

      const replyId = `nrep_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      const newReply: NewsReply = {
        id: replyId,
        postId: parentComment.postId,
        commentId,
        userId: pioneer.userId,
        username: pioneer.username,
        userImage: pioneer.userImage,
        profileEmoji: pioneer.profileEmoji,
        text,
        likesCount: 0,
        createdAt: new Date().toISOString()
      };

      newsReplies.push(newReply);
      recomputeAllCounts();
      saveNewsStore();
      syncInteractionDocToFirestore('news_comment_replies', replyId, newReply, false).catch(() => {});

      return res.json({
        success: true,
        reply: { ...newReply, likedByMe: false },
        commentsCount: post.commentsCount
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to post reply' });
    }
  });

  // Like / Unlike a News Reply (1 like per authenticated Pioneer)
  app.post('/api/news/replies/:replyId/like', (req: Request, res: Response) => {
    try {
      const { replyId } = req.params;
      const pioneer = resolveVerifiedPioneer(req.body);
      if (!pioneer.ok) {
        return res.status(401).json({ success: false, error: pioneer.error });
      }

      const reply = newsReplies.find((r) => r.id === replyId);
      if (!reply) {
        return res.status(404).json({ success: false, error: 'Reply not found' });
      }

      const likeId = `rlike_${replyId}_${pioneer.userId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
      const existingIdx = newsReplyLikes.findIndex((l) => l.targetId === replyId && l.userId === pioneer.userId);

      let liked = false;
      if (existingIdx >= 0) {
        const [removed] = newsReplyLikes.splice(existingIdx, 1);
        liked = false;
        syncInteractionDocToFirestore('news_reply_likes', removed.id, null, true).catch(() => {});
      } else {
        const newLike: NewsLike = {
          id: likeId,
          targetType: 'reply',
          postId: reply.postId,
          targetId: replyId,
          commentId: reply.commentId,
          replyId,
          userId: pioneer.userId,
          username: pioneer.username,
          createdAt: new Date().toISOString()
        };
        newsReplyLikes.push(newLike);
        liked = true;
        syncInteractionDocToFirestore('news_reply_likes', likeId, newLike, false).catch(() => {});
      }

      recomputeAllCounts();
      saveNewsStore();

      return res.json({
        success: true,
        replyId,
        liked,
        likesCount: reply.likesCount
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to update reply like' });
    }
  });

  // ============================================================================
  // 3. Server-Side Real Translation Endpoint (Gemini API + Content-Hash Cache)
  // ============================================================================

  const translationCache = new Map<string, { payload: any; cachedAt: number }>();

  function setTranslationCache(key: string, payload: any) {
    if (translationCache.size >= 500) {
      const oldestKey = translationCache.keys().next().value;
      if (oldestKey) translationCache.delete(oldestKey);
    }
    translationCache.set(key, { payload, cachedAt: Date.now() });
  }

  function parseGeminiJsonResponse(rawText: string | undefined): Record<string, any> {
    const cleaned = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    if (!cleaned) throw new Error('Empty response from translation service');
    return JSON.parse(cleaned);
  }

  async function runGeminiJsonWithRetry(
    contents: string,
    responseSchema: any
  ): Promise<Record<string, any>> {
    const apiKey = process.env.GEMINI_API_KEY;
    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: { headers: { 'User-Agent': 'aistudio-build' } }
    });

    const attempts: Array<{ model: string; level: ThinkingLevel; delayMs: number }> = [
      { model: 'gemini-4-hydrogen', level: ThinkingLevel.LOW, delayMs: 0 },
      { model: 'gemini-3.1-flash-lite', level: ThinkingLevel.MINIMAL, delayMs: 250 },
      { model: 'gemini-4-hydrogen', level: ThinkingLevel.LOW, delayMs: 800 }
    ];

    let lastError: any;
    for (let i = 0; i < attempts.length; i++) {
      const { model, level, delayMs } = attempts[i];
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      try {
        const response = await ai.models.generateContent({
          model,
          contents,
          config: {
            thinkingConfig: { thinkingLevel: level },
            responseMimeType: 'application/json',
            responseSchema
          }
        });
        return parseGeminiJsonResponse(response.text);
      } catch (err: any) {
        lastError = err;
        const msg = String(err?.message || '').toLowerCase();
        const status = Number(err?.status || err?.code || 0);
        const isRecoverable =
          status === 429 ||
          status === 500 ||
          status === 502 ||
          status === 503 ||
          status === 504 ||
          msg.includes('429') ||
          msg.includes('503') ||
          msg.includes('resource_exhausted') ||
          msg.includes('timeout') ||
          msg.includes('fetch') ||
          msg.includes('network') ||
          msg.includes('econnreset') ||
          msg.includes('json');
        if (!isRecoverable && i === attempts.length - 1) {
          throw err;
        }
      }
    }
    throw lastError;
  }

  app.post('/api/news/translate', async (req: Request, res: Response) => {
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
        return res.status(503).json({
          success: false,
          error: 'Translation service is not configured on the server right now.'
        });
      }

      const mode = req.body?.mode === 'post' ? 'post' : 'comment';
      const targetLanguageCode = String(req.body?.targetLanguageCode || 'en').trim().toLowerCase();
      const targetLanguageName = String(req.body?.targetLanguageName || 'English').trim();

      if (mode === 'comment') {
        const text = String(req.body?.text || '').trim();
        if (!text) {
          return res.status(400).json({ success: false, error: 'Text to translate is required.' });
        }

        const commentCacheKey = crypto.createHash('sha256').update(`c|${targetLanguageCode}|${text}`).digest('hex');
        const cached = translationCache.get(commentCacheKey);
        if (cached) {
          return res.json({ success: true, cached: true, ...cached.payload });
        }

        const parsed = await runGeminiJsonWithRetry(
          `Auto-detect the language of the following user comment/reply and translate it accurately into natural English.\nIf the text is already written in English, set isAlreadyEnglish to true and return the text cleanly.\nPreserve @mentions, emojis, tone, and meaning.\n\nText:\n"""\n${text}\n"""`,
          {
            type: Type.OBJECT,
            properties: {
              detectedSourceLanguage: { type: Type.STRING },
              isAlreadyEnglish: { type: Type.BOOLEAN },
              translatedText: { type: Type.STRING }
            },
            required: ['detectedSourceLanguage', 'isAlreadyEnglish', 'translatedText']
          }
        );

        const resultPayload = {
          detectedSourceLanguage: parsed.detectedSourceLanguage || 'Detected',
          isAlreadyEnglish: Boolean(parsed.isAlreadyEnglish),
          translatedText: parsed.translatedText || text
        };
        setTranslationCache(commentCacheKey, resultPayload);
        return res.json({ success: true, ...resultPayload });
      }

      // Full News Post Translation (Title + Formatted HTML)
      const title = String(req.body?.title || '').trim();
      const contentHtml = String(req.body?.contentHtml || '').trim();
      if (!title && !contentHtml) {
        return res.status(400).json({ success: false, error: 'Article title or content is required for translation.' });
      }

      const postCacheKey = crypto
        .createHash('sha256')
        .update(`p|${targetLanguageCode}|${title}\n${contentHtml}`)
        .digest('hex');
      const cachedPost = translationCache.get(postCacheKey);
      if (cachedPost) {
        return res.json({ success: true, cached: true, ...cachedPost.payload });
      }

      const parsed = await runGeminiJsonWithRetry(
        `Translate the following PiFlix+ News article headline and HTML content accurately into ${targetLanguageName} (language code: ${targetLanguageCode}).
Requirements:
1. Auto-detect the primary language(s) of the article.
2. Only set isSameLanguage to true if BOTH the title AND the entire article body are already written exclusively in ${targetLanguageName}. If the article is bilingual or contains substantial sentences in any other language, set isSameLanguage to false and translate everything cleanly into ${targetLanguageName}.
3. Translate the COMPLETE title and ALL readable text across every heading, paragraph, list item, and blockquote without omitting or truncating any section.
4. Preserve ALL HTML formatting tags (<p>, <h2>, <h3>, <strong>, <b>, <em>, <i>, <u>, <ul>, <ol>, <li>, <br>, <blockquote>, <div>, <span>, <a href="...">, style="text-align:...") and URLs/attributes intact; never alter href links or hashtags like #PiFlix+.
5. Preserve proper brand names such as "PiFlix+", "Pi Network", "Pi Browser", and technical terms/numbers.

Article Title:
${title}

Article HTML Content:
${contentHtml}`,
        {
          type: Type.OBJECT,
          properties: {
            detectedSourceLanguage: { type: Type.STRING },
            isSameLanguage: { type: Type.BOOLEAN },
            translatedTitle: { type: Type.STRING },
            translatedContentHtml: { type: Type.STRING }
          },
          required: ['detectedSourceLanguage', 'isSameLanguage', 'translatedTitle', 'translatedContentHtml']
        }
      );

      const resultPayload = {
        detectedSourceLanguage: parsed.detectedSourceLanguage || 'Detected',
        isSameLanguage: Boolean(parsed.isSameLanguage),
        translatedTitle: parsed.translatedTitle || title,
        translatedContentHtml: sanitizeNewsHtml(parsed.translatedContentHtml || contentHtml)
      };
      setTranslationCache(postCacheKey, resultPayload);

      return res.json({
        success: true,
        ...resultPayload
      });
    } catch (err: any) {
      const msg = String(err?.message || '');
      const status = Number(err?.status || err?.code || 0);
      console.error('[News Translation Error]:', msg || err);
      if (status === 429 || msg.includes('429') || msg.toLowerCase().includes('quota')) {
        return res.status(429).json({
          success: false,
          error: 'Translation service is temporarily busy. Please tap Retry in a moment.'
        });
      }
      return res.status(502).json({
        success: false,
        error: 'Could not complete translation right now. Please tap Retry.'
      });
    }
  });

  // ============================================================================
  // 4. Strictly Admin-Only News Management Endpoints
  // ============================================================================

  app.get('/api/admin/news', verifyAdmin, async (req: Request, res: Response) => {
    await Promise.race([
      startOrGetInitialFirestoreSync(),
      new Promise<void>((resolve) => setTimeout(resolve, 3500))
    ]);

    const bearerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
    const remotePosts = await fetchAdminPostsViaFirestoreRest(bearerToken);
    if (remotePosts.length > 0) {
      let dirty = false;
      for (const remote of remotePosts) {
        const idx = newsPosts.findIndex((p) => p.id === remote.id);
        if (idx >= 0) {
          const localTime = new Date(newsPosts[idx].updatedAt || 0).getTime();
          const remoteTime = new Date(remote.updatedAt || 0).getTime();
          if (remoteTime >= localTime) {
            newsPosts[idx] = { ...newsPosts[idx], ...remote };
            dirty = true;
          }
        } else {
          newsPosts.push(remote);
          dirty = true;
        }
      }
      if (dirty) saveNewsStore();
    }

    recomputeAllCounts();
    const sorted = [...newsPosts].sort((a, b) => {
      const tA = new Date(a.updatedAt || a.createdAt).getTime() || 0;
      const tB = new Date(b.updatedAt || b.createdAt).getTime() || 0;
      return tB - tA;
    });
    return res.json({ success: true, posts: sorted });
  });

  app.post('/api/admin/news', verifyAdmin, async (req: Request, res: Response) => {
    try {
      const title = String(req.body?.title || '').trim().slice(0, 300);
      const rawHtml = String(req.body?.contentHtml || '');
      const cleanHtml = sanitizeNewsHtml(rawHtml);
      const plainText = extractPlainTextFromHtml(cleanHtml);

      if (!title) {
        return res.status(400).json({ success: false, error: 'News headline/title is required.' });
      }
      if (!plainText && (!Array.isArray(req.body?.images) || req.body.images.length === 0) && (!Array.isArray(req.body?.videos) || req.body.videos.length === 0)) {
        return res.status(400).json({ success: false, error: 'Article content or media is required.' });
      }

      const status = req.body?.status === 'published' ? 'published' : 'draft';
      const nowIso = new Date().toISOString();
      const adminUser = (req as any).adminUser;

      const images: NewsMediaItem[] = sanitizeIncomingNewsMediaList(req.body?.images, 'image');
      const videos: NewsMediaItem[] = sanitizeIncomingNewsMediaList(req.body?.videos, 'video');

      const newPost: NewsPost = {
        id: `news_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        title,
        contentHtml: cleanHtml,
        plainText,
        images,
        videos,
        authorId: adminUser?.uid || 'owner_frank_gwaza',
        authorName: String(req.body?.authorName || 'PiFlix+ Official').trim().slice(0, 80) || 'PiFlix+ Official',
        authorRole: 'admin',
        status,
        publishedAt: status === 'published' ? nowIso : null,
        createdAt: nowIso,
        updatedAt: nowIso,
        likesCount: 0,
        commentsCount: 0
      };

      const bearerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();
      recentLocalWriteAtMs = Date.now();
      const fsSync = await syncPostToFirestoreRest(newPost, bearerToken, false);
      if (!fsSync.ok && fsSync.status === 400) {
        return res.status(400).json({
          success: false,
          firestorePersisted: false,
          error: fsSync.error || 'Post rejected by cloud database validation.'
        });
      }

      newsPosts.unshift(newPost);
      saveNewsStore();

      return res.json({
        success: true,
        post: newPost,
        firestorePersisted: fsSync.ok,
        ...(fsSync.error ? { firestoreError: fsSync.error } : {})
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to create news post' });
    }
  });

  app.put('/api/admin/news/:postId', verifyAdmin, async (req: Request, res: Response) => {
    try {
      const { postId } = req.params;
      const bearerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();

      let idx = newsPosts.findIndex((p) => p.id === postId);
      if (idx === -1) {
        // Recover post from Firestore if this container missed a draft or restarted recently
        const remote = await fetchSinglePostViaFirestoreRest(postId, bearerToken);
        if (remote) {
          newsPosts.push(remote);
          idx = newsPosts.length - 1;
        }
      }
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'News post not found' });
      }

      const existing = newsPosts[idx];
      const nextTitle = req.body?.title !== undefined
        ? String(req.body.title).trim().slice(0, 300)
        : existing.title;
      if (!nextTitle) {
        return res.status(400).json({ success: false, error: 'News headline/title cannot be empty.' });
      }

      const nextHtml = req.body?.contentHtml !== undefined
        ? sanitizeNewsHtml(String(req.body.contentHtml))
        : existing.contentHtml;

      const nextStatus = req.body?.status === 'published'
        ? 'published'
        : req.body?.status === 'draft'
        ? 'draft'
        : existing.status;

      const nowIso = new Date().toISOString();
      const updated: NewsPost = {
        ...existing,
        title: nextTitle,
        contentHtml: nextHtml,
        plainText: extractPlainTextFromHtml(nextHtml),
        images: Array.isArray(req.body?.images)
          ? sanitizeIncomingNewsMediaList(req.body.images, 'image')
          : existing.images,
        videos: Array.isArray(req.body?.videos)
          ? sanitizeIncomingNewsMediaList(req.body.videos, 'video')
          : existing.videos,
        authorName: req.body?.authorName
          ? String(req.body.authorName).trim().slice(0, 80)
          : existing.authorName,
        status: nextStatus,
        publishedAt:
          nextStatus === 'published'
            ? existing.publishedAt || nowIso
            : existing.publishedAt || null,
        updatedAt: nowIso
      };

      recentLocalWriteAtMs = Date.now();
      const fsSync = await syncPostToFirestoreRest(updated, bearerToken, false);
      if (!fsSync.ok && fsSync.status === 400) {
        return res.status(400).json({
          success: false,
          firestorePersisted: false,
          error: fsSync.error || 'Post update rejected by cloud database validation.'
        });
      }

      newsPosts[idx] = updated;
      recomputeAllCounts();
      saveNewsStore();

      return res.json({
        success: true,
        post: updated,
        firestorePersisted: fsSync.ok,
        ...(fsSync.error ? { firestoreError: fsSync.error } : {})
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to update news post' });
    }
  });

  app.delete('/api/admin/news/:postId', verifyAdmin, async (req: Request, res: Response) => {
    try {
      const { postId } = req.params;
      const bearerToken = req.headers.authorization?.replace(/^Bearer\s+/i, '').trim();

      let idx = newsPosts.findIndex((p) => p.id === postId);
      if (idx === -1) {
        const remote = await fetchSinglePostViaFirestoreRest(postId, bearerToken);
        if (remote) {
          newsPosts.push(remote);
          idx = newsPosts.length - 1;
        }
      }
      if (idx === -1) {
        return res.status(404).json({ success: false, error: 'News post not found' });
      }

      const [deleted] = newsPosts.splice(idx, 1);

      // Cascade delete associated likes, comments, replies
      const deletedLikes = newsLikes.filter((l) => l.postId === postId);
      const deletedComments = newsComments.filter((c) => c.postId === postId);
      const deletedReplies = newsReplies.filter((r) => r.postId === postId);
      const deletedCommentLikes = newsCommentLikes.filter((l) => l.postId === postId);
      const deletedReplyLikes = newsReplyLikes.filter((l) => l.postId === postId);

      newsLikes = newsLikes.filter((l) => l.postId !== postId);
      newsComments = newsComments.filter((c) => c.postId !== postId);
      newsReplies = newsReplies.filter((r) => r.postId !== postId);
      newsCommentLikes = newsCommentLikes.filter((l) => l.postId !== postId);
      newsReplyLikes = newsReplyLikes.filter((l) => l.postId !== postId);

      saveNewsStore();

      recentLocalWriteAtMs = Date.now();
      const fsSync = await syncPostToFirestoreRest(deleted, bearerToken, true);
      deletedLikes.forEach((l) => syncInteractionDocToFirestore('news_likes', l.id, null, true).catch(() => {}));
      deletedComments.forEach((c) => syncInteractionDocToFirestore('news_comments', c.id, null, true).catch(() => {}));
      deletedReplies.forEach((r) => syncInteractionDocToFirestore('news_comment_replies', r.id, null, true).catch(() => {}));
      deletedCommentLikes.forEach((l) => syncInteractionDocToFirestore('news_comment_likes', l.id, null, true).catch(() => {}));
      deletedReplyLikes.forEach((l) => syncInteractionDocToFirestore('news_reply_likes', l.id, null, true).catch(() => {}));

      return res.json({
        success: true,
        deletedPostId: postId,
        firestorePersisted: fsSync.ok,
        ...(fsSync.error ? { firestoreError: fsSync.error } : {})
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err?.message || 'Failed to delete news post' });
    }
  });

  app.delete('/api/admin/news/comments/:commentId', verifyAdmin, (req: Request, res: Response) => {
    const { commentId } = req.params;
    const idx = newsComments.findIndex((c) => c.id === commentId);
    if (idx === -1) return res.status(404).json({ success: false, error: 'Comment not found' });

    const [removed] = newsComments.splice(idx, 1);
    const removedReplies = newsReplies.filter((r) => r.commentId === commentId);
    newsReplies = newsReplies.filter((r) => r.commentId !== commentId);
    newsCommentLikes = newsCommentLikes.filter((l) => l.targetId !== commentId);
    newsReplyLikes = newsReplyLikes.filter((l) => l.commentId !== commentId);

    recomputeAllCounts();
    saveNewsStore();
    syncInteractionDocToFirestore('news_comments', removed.id, null, true).catch(() => {});
    removedReplies.forEach((r) => syncInteractionDocToFirestore('news_comment_replies', r.id, null, true).catch(() => {}));

    return res.json({ success: true, deletedCommentId: commentId });
  });

  app.delete('/api/admin/news/replies/:replyId', verifyAdmin, (req: Request, res: Response) => {
    const { replyId } = req.params;
    const idx = newsReplies.findIndex((r) => r.id === replyId);
    if (idx === -1) return res.status(404).json({ success: false, error: 'Reply not found' });

    const [removed] = newsReplies.splice(idx, 1);
    newsReplyLikes = newsReplyLikes.filter((l) => l.targetId !== replyId);

    recomputeAllCounts();
    saveNewsStore();
    syncInteractionDocToFirestore('news_comment_replies', removed.id, null, true).catch(() => {});

    return res.json({ success: true, deletedReplyId: replyId });
  });
}
