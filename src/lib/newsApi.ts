import {
  collection,
  query,
  where,
  onSnapshot,
  doc,
  getDocs,
  getDocsFromServer,
  setDoc,
  deleteDoc
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { resolveApiUrl } from './apiConfig';
import {
  NewsPost,
  NewsComment,
  NewsReply,
  NewsMediaItem,
  NewsPostStatus,
  NewsPostTranslation
} from '../types';
import { ActivePioneerIdentity } from './pioneerIdentity';

async function getAdminHeaders(): Promise<Record<string, string>> {
  let token = '';
  try {
    if (auth.currentUser) {
      token = await auth.currentUser.getIdToken();
    }
  } catch {
    // ignore
  }
  if (!token && typeof window !== 'undefined') {
    token = localStorage.getItem('piflix_admin_token') || '';
  }
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    'x-admin-request': 'true'
  };
}

/**
 * Deterministic content version hash based on title, body HTML, and updatedAt.
 * Automatically invalidates outdated translation caches whenever an Admin edits a post.
 */
export function computeNewsPostContentHash(
  post: Pick<NewsPost, 'title' | 'contentHtml' | 'updatedAt'>
): string {
  const input = `${post.updatedAt || ''}|${post.title || ''}|${post.contentHtml || ''}`;
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

// ============================================================================
// Public News Feed API
// ============================================================================

function normalizeFirestoreNewsPost(raw: any): NewsPost | null {
  if (!raw || !raw.id || !raw.title) return null;
  return {
    id: String(raw.id),
    title: String(raw.title),
    contentHtml: String(raw.contentHtml || ''),
    plainText: String(raw.plainText || ''),
    images: Array.isArray(raw.images) ? raw.images : [],
    videos: Array.isArray(raw.videos) ? raw.videos : [],
    authorId: String(raw.authorId || 'owner_frank_gwaza'),
    authorName: String(raw.authorName || 'PiFlix+ Official'),
    authorRole: 'admin',
    status: raw.status === 'published' ? 'published' : 'draft',
    publishedAt: raw.publishedAt || null,
    createdAt: String(raw.createdAt || new Date().toISOString()),
    updatedAt: String(raw.updatedAt || raw.createdAt || new Date().toISOString()),
    likesCount: Number(raw.likesCount || 0),
    commentsCount: Number(raw.commentsCount || 0),
    likedByMe: Boolean(raw.likedByMe)
  };
}

function sortNewsPostsNewestFirst(posts: NewsPost[]): NewsPost[] {
  return [...posts].sort((a, b) => {
    const tA = new Date(a.publishedAt || a.createdAt).getTime() || 0;
    const tB = new Date(b.publishedAt || b.createdAt).getTime() || 0;
    return tB - tA;
  });
}

async function fetchPublishedPostsFromFirestoreDirect(): Promise<NewsPost[]> {
  const q = query(collection(db, 'news_posts'), where('status', '==', 'published'));
  let snap;
  try {
    snap = await getDocsFromServer(q);
  } catch {
    snap = await getDocs(q);
  }
  const list: NewsPost[] = [];
  snap.forEach((d) => {
    const item = normalizeFirestoreNewsPost(d.data());
    if (item && item.status === 'published') list.push(item);
  });
  return list;
}

export async function fetchPublishedNewsPosts(userId?: string): Promise<NewsPost[]> {
  const qs = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  const [apiRes, firestoreRes] = await Promise.allSettled([
    (async () => {
      const res = await fetch(resolveApiUrl(`/api/news${qs}`));
      if (!res.ok) throw new Error(`Failed to load news feed (HTTP ${res.status})`);
      const data = await res.json();
      const rawList = Array.isArray(data?.posts) ? data.posts : Array.isArray(data) ? data : [];
      return rawList
        .map(normalizeFirestoreNewsPost)
        .filter((p: NewsPost | null): p is NewsPost => Boolean(p && p.status === 'published'));
    })(),
    fetchPublishedPostsFromFirestoreDirect()
  ]);

  const apiPosts = apiRes.status === 'fulfilled' ? apiRes.value : null;
  const fsPosts = firestoreRes.status === 'fulfilled' ? firestoreRes.value : null;

  if (!apiPosts && !fsPosts) {
    throw (apiRes.status === 'rejected' ? apiRes.reason : new Error('Failed to load news feed'));
  }

  // Merge authoritative server counts/likedByMe with direct Firestore published snapshot
  const merged = new Map<string, NewsPost>();
  if (fsPosts) {
    for (const p of fsPosts) {
      merged.set(p.id, p);
    }
  }
  if (apiPosts) {
    for (const p of apiPosts) {
      const existing = merged.get(p.id);
      if (!existing) {
        merged.set(p.id, p);
      } else {
        const apiTime = new Date(p.updatedAt || 0).getTime();
        const fsTime = new Date(existing.updatedAt || 0).getTime();
        merged.set(p.id, apiTime >= fsTime ? p : { ...existing, likedByMe: p.likedByMe });
      }
    }
  }

  return sortNewsPostsNewestFirst(Array.from(merged.values()));
}

export async function toggleNewsPostLike(
  postId: string,
  pioneer: ActivePioneerIdentity
): Promise<{ liked: boolean; likesCount: number }> {
  const res = await fetch(resolveApiUrl(`/api/news/${encodeURIComponent(postId)}/like`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId: pioneer.userId,
      username: pioneer.username
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Could not update like');
  }
  return { liked: Boolean(data.liked), likesCount: Number(data.likesCount || 0) };
}

export async function fetchNewsComments(postId: string, userId?: string): Promise<NewsComment[]> {
  const qs = userId ? `?userId=${encodeURIComponent(userId)}` : '';
  const res = await fetch(resolveApiUrl(`/api/news/${encodeURIComponent(postId)}/comments${qs}`));
  if (!res.ok) {
    throw new Error('Failed to load comments');
  }
  const data = await res.json();
  return Array.isArray(data?.comments) ? data.comments : (Array.isArray(data) ? data : []);
}

export async function createNewsComment(
  postId: string,
  text: string,
  pioneer: ActivePioneerIdentity
): Promise<{ comment: NewsComment; commentsCount: number }> {
  const res = await fetch(resolveApiUrl(`/api/news/${encodeURIComponent(postId)}/comments`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId: pioneer.userId,
      username: pioneer.username,
      userImage: pioneer.profileImage,
      profileEmoji: pioneer.profileEmoji,
      text
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.comment) {
    throw new Error(data?.error || 'Could not submit comment');
  }
  return {
    comment: data.comment,
    commentsCount: Number(data.commentsCount || 0)
  };
}

export async function toggleNewsCommentLike(
  commentId: string,
  postId: string,
  pioneer: ActivePioneerIdentity
): Promise<{ liked: boolean; likesCount: number }> {
  const res = await fetch(resolveApiUrl(`/api/news/comments/${encodeURIComponent(commentId)}/like`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      postId,
      userId: pioneer.userId,
      username: pioneer.username
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Could not update comment like');
  }
  return { liked: Boolean(data.liked), likesCount: Number(data.likesCount || 0) };
}

export async function createNewsReply(
  commentId: string,
  postId: string,
  text: string,
  pioneer: ActivePioneerIdentity
): Promise<{ reply: NewsReply; commentsCount: number }> {
  const res = await fetch(resolveApiUrl(`/api/news/comments/${encodeURIComponent(commentId)}/reply`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      postId,
      userId: pioneer.userId,
      username: pioneer.username,
      userImage: pioneer.profileImage,
      profileEmoji: pioneer.profileEmoji,
      text
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.reply) {
    throw new Error(data?.error || 'Could not submit reply');
  }
  return {
    reply: data.reply,
    commentsCount: Number(data.commentsCount || 0)
  };
}

export async function toggleNewsReplyLike(
  replyId: string,
  commentId: string,
  postId: string,
  pioneer: ActivePioneerIdentity
): Promise<{ liked: boolean; likesCount: number }> {
  const res = await fetch(resolveApiUrl(`/api/news/replies/${encodeURIComponent(replyId)}/like`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      postId,
      commentId,
      userId: pioneer.userId,
      username: pioneer.username
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Could not update reply like');
  }
  return { liked: Boolean(data.liked), likesCount: Number(data.likesCount || 0) };
}

// ============================================================================
// Admin News Management API
// ============================================================================

export interface AdminNewsPostPayload {
  title: string;
  contentHtml: string;
  images: NewsMediaItem[];
  videos: NewsMediaItem[];
  status: NewsPostStatus;
  authorName?: string;
}

export async function fetchAdminNewsPosts(): Promise<NewsPost[]> {
  const headers = await getAdminHeaders();
  const [apiRes, fsRes] = await Promise.allSettled([
    (async () => {
      const res = await fetch(resolveApiUrl('/api/admin/news'), { headers });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || `Failed to load admin news (HTTP ${res.status})`);
      }
      return Array.isArray(data?.posts) ? (data.posts as NewsPost[]) : [];
    })(),
    (async () => {
      if (!auth.currentUser) return [] as NewsPost[];
      const snap = await getDocsFromServer(collection(db, 'news_posts')).catch(() =>
        getDocs(collection(db, 'news_posts'))
      );
      const list: NewsPost[] = [];
      snap.forEach((d) => {
        const item = normalizeFirestoreNewsPost(d.data());
        if (item) list.push(item);
      });
      return list;
    })()
  ]);

  const apiPosts = apiRes.status === 'fulfilled' ? apiRes.value : null;
  const fsPosts = fsRes.status === 'fulfilled' ? fsRes.value : null;

  if (!apiPosts && !fsPosts) {
    throw (apiRes.status === 'rejected' ? apiRes.reason : new Error('Failed to load admin news'));
  }

  const merged = new Map<string, NewsPost>();
  if (fsPosts) {
    for (const p of fsPosts) merged.set(p.id, p);
  }
  if (apiPosts) {
    for (const p of apiPosts) {
      const existing = merged.get(p.id);
      if (!existing || new Date(p.updatedAt || 0).getTime() >= new Date(existing.updatedAt || 0).getTime()) {
        merged.set(p.id, p);
      }
    }
  }

  return [...merged.values()].sort((a, b) => {
    const tA = new Date(a.updatedAt || a.createdAt).getTime() || 0;
    const tB = new Date(b.updatedAt || b.createdAt).getTime() || 0;
    return tB - tA;
  });
}

function toFirestoreWritePayload(post: NewsPost): Record<string, any> {
  return {
    id: post.id,
    title: post.title,
    contentHtml: post.contentHtml,
    plainText: post.plainText || '',
    images: Array.isArray(post.images) ? post.images : [],
    videos: Array.isArray(post.videos) ? post.videos : [],
    authorId: post.authorId,
    authorName: post.authorName,
    authorRole: 'admin',
    status: post.status,
    publishedAt: post.publishedAt || '',
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    likesCount: Number(post.likesCount || 0),
    commentsCount: Number(post.commentsCount || 0)
  };
}

export async function createAdminNewsPost(payload: AdminNewsPostPayload): Promise<NewsPost> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl('/api/admin/news'), {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.post) {
    throw new Error(data?.error || 'Failed to save news post');
  }

  let persisted = Boolean(data.firestorePersisted);
  let directError = '';
  if (auth.currentUser) {
    try {
      await setDoc(doc(db, 'news_posts', data.post.id), toFirestoreWritePayload(data.post), { merge: true });
      persisted = true;
    } catch (err: any) {
      directError = err?.message || 'Firestore write failed';
    }
  }

  if (!persisted) {
    // Roll back unpersisted server entry so Admin is never misled with a temporary-only post
    await fetch(resolveApiUrl(`/api/admin/news/${encodeURIComponent(data.post.id)}`), {
      method: 'DELETE',
      headers
    }).catch(() => {});
    throw new Error(
      data?.firestoreError || directError
        ? `Could not persist news post to permanent database (${data?.firestoreError || directError}). Please sign in again as Admin and retry.`
        : 'Could not persist news post to permanent database. Please verify your Admin session and retry.'
    );
  }

  return data.post;
}

export async function updateAdminNewsPost(
  postId: string,
  payload: Partial<AdminNewsPostPayload>
): Promise<NewsPost> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl(`/api/admin/news/${encodeURIComponent(postId)}`), {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.post) {
    throw new Error(data?.error || 'Failed to update news post');
  }

  let persisted = Boolean(data.firestorePersisted);
  let directError = '';
  if (auth.currentUser) {
    try {
      await setDoc(doc(db, 'news_posts', data.post.id), toFirestoreWritePayload(data.post), { merge: true });
      persisted = true;
    } catch (err: any) {
      directError = err?.message || 'Firestore update failed';
    }
  }

  if (!persisted) {
    throw new Error(
      data?.firestoreError || directError
        ? `Could not save update to permanent database (${data?.firestoreError || directError}). Please verify Admin authentication and retry.`
        : 'Could not save update to permanent database. Please verify Admin authentication and retry.'
    );
  }

  return data.post;
}

export async function deleteAdminNewsPost(postId: string): Promise<void> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl(`/api/admin/news/${encodeURIComponent(postId)}`), {
    method: 'DELETE',
    headers
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Failed to delete news post');
  }
  let persisted = Boolean(data.firestorePersisted);
  if (auth.currentUser) {
    try {
      await deleteDoc(doc(db, 'news_posts', postId));
      persisted = true;
    } catch {
      // ignore if server REST already deleted it
    }
  }
  if (!persisted && data?.firestoreError) {
    throw new Error(`Could not permanently delete post (${data.firestoreError}). Please retry.`);
  }
}

export async function adminDeleteNewsComment(commentId: string): Promise<void> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl(`/api/admin/news/comments/${encodeURIComponent(commentId)}`), {
    method: 'DELETE',
    headers
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Failed to delete comment');
  }
  if (auth.currentUser) {
    deleteDoc(doc(db, 'news_comments', commentId)).catch(() => {});
  }
}

export async function adminDeleteNewsReply(replyId: string): Promise<void> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl(`/api/admin/news/replies/${encodeURIComponent(replyId)}`), {
    method: 'DELETE',
    headers
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Failed to delete reply');
  }
  if (auth.currentUser) {
    deleteDoc(doc(db, 'news_comment_replies', replyId)).catch(() => {});
  }
}

export async function validateNewsMediaUrl(
  url: string,
  mediaKind: 'image' | 'video'
): Promise<NewsMediaItem> {
  const headers = await getAdminHeaders();
  const res = await fetch(resolveApiUrl('/api/admin/news/validate-media-url'), {
    method: 'POST',
    headers,
    body: JSON.stringify({ url, mediaKind })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.item) {
    throw new Error(
      data?.error ||
        (mediaKind === 'image'
          ? 'Could not validate this Image URL. Please check that it links directly to an accessible image.'
          : 'Could not validate this Video URL. Please use a valid YouTube, YouTube Shorts, Vimeo, or direct MP4/WebM/MOV URL.')
    );
  }
  return data.item as NewsMediaItem;
}

// ============================================================================
// Translation API (Server-Side Gemini)
// ============================================================================

export async function translateCommentToEnglish(text: string): Promise<{
  detectedSourceLanguage: string;
  isAlreadyEnglish: boolean;
  translatedText: string;
}> {
  const res = await fetch(resolveApiUrl('/api/news/translate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'comment',
      text,
      targetLanguageCode: 'en',
      targetLanguageName: 'English'
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Translation unavailable right now. Please try again.');
  }
  return {
    detectedSourceLanguage: data.detectedSourceLanguage || 'Unknown',
    isAlreadyEnglish: Boolean(data.isAlreadyEnglish),
    translatedText: data.translatedText || text
  };
}

export async function translateNewsPostContent(params: {
  title: string;
  contentHtml: string;
  targetLanguageCode: string;
  targetLanguageName: string;
  isRtl?: boolean;
}): Promise<NewsPostTranslation> {
  const res = await fetch(resolveApiUrl('/api/news/translate'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      mode: 'post',
      title: params.title,
      contentHtml: params.contentHtml,
      targetLanguageCode: params.targetLanguageCode,
      targetLanguageName: params.targetLanguageName,
      isRtl: Boolean(params.isRtl)
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || 'Post translation unavailable right now. Please try again.');
  }
  return {
    targetLanguageCode: params.targetLanguageCode,
    targetLanguageName: params.targetLanguageName,
    detectedSourceLanguage: data.detectedSourceLanguage || 'Unknown',
    isSameLanguage: Boolean(data.isSameLanguage),
    isRtl: Boolean(params.isRtl || params.targetLanguageCode === 'ar'),
    translatedTitle: data.translatedTitle || params.title,
    translatedContentHtml: data.translatedContentHtml || params.contentHtml
  };
}

// ============================================================================
// Real-time Firestore Subscriptions
// ============================================================================

export function subscribeToPublishedNewsPosts(onUpdate: () => void): () => void {
  try {
    const q = query(collection(db, 'news_posts'), where('status', '==', 'published'));
    const unsubPosts = onSnapshot(q, () => onUpdate(), (err) => {
      console.warn('[News Firestore Posts Listener Notice]:', err?.message || err);
    });
    const unsubLikes = onSnapshot(collection(db, 'news_likes'), () => onUpdate(), () => {});
    const unsubComments = onSnapshot(collection(db, 'news_comments'), () => onUpdate(), () => {});
    const unsubReplies = onSnapshot(collection(db, 'news_comment_replies'), () => onUpdate(), () => {});
    return () => {
      unsubPosts();
      unsubLikes();
      unsubComments();
      unsubReplies();
    };
  } catch {
    return () => {};
  }
}

export function subscribeToNewsPostComments(postId: string, onUpdate: () => void): () => void {
  try {
    const qComments = query(collection(db, 'news_comments'), where('postId', '==', postId));
    const qReplies = query(collection(db, 'news_comment_replies'), where('postId', '==', postId));
    const qCommentLikes = query(collection(db, 'news_comment_likes'), where('postId', '==', postId));
    const qReplyLikes = query(collection(db, 'news_reply_likes'), where('postId', '==', postId));

    const u1 = onSnapshot(qComments, () => onUpdate(), () => {});
    const u2 = onSnapshot(qReplies, () => onUpdate(), () => {});
    const u3 = onSnapshot(qCommentLikes, () => onUpdate(), () => {});
    const u4 = onSnapshot(qReplyLikes, () => onUpdate(), () => {});

    return () => {
      u1();
      u2();
      u3();
      u4();
    };
  } catch {
    return () => {};
  }
}
