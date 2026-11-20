import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Newspaper, Heart, MessageCircle, Share2, Languages, CheckCircle2, AlertCircle,
  Send, Reply, CornerDownRight, ShieldCheck, Loader2, X, Copy, Check, ExternalLink,
  Trash2, Sparkles, Maximize2, ArrowLeft, BadgeCheck, ChevronDown, ChevronUp
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  NewsPost,
  NewsComment,
  NewsReply,
  NewsMediaItem,
  NewsPostTranslation
} from '../types';
import { UserAvatar } from './UserAvatar';
import { sanitizeNewsHtml, extractPlainTextFromHtml } from '../lib/sanitizeHtml';
import { resolveActivePioneerIdentity } from '../lib/pioneerIdentity';
import { getNewsVideoPlaybackConfig, resolveNewsMediaSrc } from '../lib/newsMediaUrl';
import {
  fetchPublishedNewsPosts,
  fetchNewsComments,
  toggleNewsPostLike,
  createNewsComment,
  toggleNewsCommentLike,
  createNewsReply,
  toggleNewsReplyLike,
  adminDeleteNewsComment,
  adminDeleteNewsReply,
  translateCommentToEnglish,
  translateNewsPostContent,
  computeNewsPostContentHash,
  subscribeToPublishedNewsPosts,
  subscribeToNewsPostComments
} from '../lib/newsApi';
import {
  buildNewsSocialShareLinks,
  copyToClipboard,
  safeClearNewsParams
} from '../lib/sharing';

const POST_TRANSLATION_LANGUAGES = [
  { code: 'en', name: 'English', nativeName: 'English', isRtl: false },
  { code: 'sw', name: 'Kiswahili', nativeName: 'Kiswahili', isRtl: false },
  { code: 'zh', name: 'Chinese (Simplified)', nativeName: '中文 (简体)', isRtl: false },
  { code: 'fr', name: 'French', nativeName: 'Français', isRtl: false },
  { code: 'ar', name: 'Arabic', nativeName: 'العربية', isRtl: true },
  { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', isRtl: false },
  { code: 'es', name: 'Spanish', nativeName: 'Español', isRtl: false },
  { code: 'pt', name: 'Portuguese', nativeName: 'Português', isRtl: false },
  { code: 'de', name: 'German', nativeName: 'Deutsch', isRtl: false },
  { code: 'tr', name: 'Turkish', nativeName: 'Türkçe', isRtl: false },
  { code: 'ja', name: 'Japanese', nativeName: '日本語', isRtl: false },
  { code: 'ko', name: 'Korean', nativeName: '한국어', isRtl: false }
];

function formatNewsDate(iso?: string | null): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

interface ItemTranslationState {
  loading: boolean;
  translatedText?: string;
  detectedLanguage?: string;
  isAlreadyEnglish?: boolean;
  error?: string;
  visible?: boolean;
}

const NewsPostImageItem: React.FC<{
  img: NewsMediaItem;
  postTitle: string;
  totalImages: number;
  isDark: boolean;
  compactPreview?: boolean;
  extraImagesCount?: number;
  onOpenImage: (url: string) => void;
}> = ({ img, postTitle, totalImages, isDark, compactPreview = false, extraImagesCount = 0, onOpenImage }) => {
  const [failed, setFailed] = useState(false);
  const imgSrc = resolveNewsMediaSrc(img.url);

  if (failed) {
    return (
      <div
        className={`rounded-xl border flex flex-col items-center justify-center p-4 text-center ${
          compactPreview ? 'h-44' : totalImages === 1 ? 'h-48' : 'h-48 sm:h-56'
        } ${isDark ? 'bg-zinc-950 border-zinc-800 text-zinc-400' : 'bg-slate-100 border-slate-200 text-slate-500'}`}
      >
        <AlertCircle className="w-5 h-5 text-amber-400 mb-1.5" />
        <p className="text-xs font-semibold">Image unavailable</p>
        <p className="text-[11px] opacity-75">The external image source could not be loaded.</p>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenImage(imgSrc)}
      className={`relative group rounded-xl overflow-hidden border focus:outline-none w-full flex items-center justify-center ${
        isDark ? 'border-zinc-800/70 bg-zinc-950' : 'border-slate-200 bg-slate-100'
      }`}
    >
      <img
        src={imgSrc}
        alt={img.originalName || postTitle}
        loading="lazy"
        onError={() => setFailed(true)}
        className={`group-hover:scale-[1.01] transition duration-300 ${
          compactPreview
            ? 'w-full h-auto max-h-56 sm:max-h-64 object-contain'
            : totalImages === 1
            ? 'w-full h-auto max-h-[460px] object-contain'
            : 'w-full h-48 sm:h-56 object-cover'
        }`}
      />
      {extraImagesCount > 0 && (
        <span className="absolute top-2 right-2 px-2 py-0.5 rounded-md bg-black/75 text-white text-[11px] font-bold border border-white/15">
          +{extraImagesCount} more
        </span>
      )}
      <span className="absolute bottom-2 right-2 p-1.5 rounded-lg bg-black/60 text-white opacity-0 group-hover:opacity-100 transition">
        <Maximize2 className="w-3.5 h-3.5" />
      </span>
    </button>
  );
};

const NewsPostVideoPlayer: React.FC<{
  vid: NewsMediaItem;
  postTitle: string;
  isDark: boolean;
  compactPreview?: boolean;
}> = ({ vid, postTitle, isDark, compactPreview = false }) => {
  const [videoFailed, setVideoFailed] = useState(false);
  const playback = getNewsVideoPlaybackConfig(vid);

  if (playback.kind === 'iframe') {
    return (
      <div
        className={`rounded-xl overflow-hidden border ${
          isDark ? 'bg-black border-zinc-800' : 'bg-zinc-950 border-slate-200'
        } shadow-inner`}
      >
        <div
          className={
            playback.isShort
              ? compactPreview
                ? 'w-full max-w-[210px] mx-auto aspect-[9/16] bg-black'
                : 'w-full max-w-xs sm:max-w-[300px] mx-auto aspect-[9/16] bg-black'
              : compactPreview
              ? 'w-full max-h-60 aspect-video bg-black mx-auto'
              : 'w-full aspect-video bg-black'
          }
        >
          <iframe
            src={playback.embedUrl}
            title={vid.originalName || postTitle || playback.sourceLabel}
            className="w-full h-full"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
        {playback.externalWatchUrl && (
          <div className="px-3 py-1.5 bg-zinc-950/90 border-t border-zinc-800/80 flex items-center justify-between gap-2 text-[11px] text-zinc-400">
            <span className="truncate font-medium">
              {playback.sourceLabel}
              {vid.originalName ? ` • ${vid.originalName}` : ''}
            </span>
            <a
              href={playback.externalWatchUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-purple-400 hover:text-purple-300 font-semibold shrink-0"
            >
              <span>Open</span>
              <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-xl overflow-hidden bg-black border border-zinc-800 shadow-inner">
      {videoFailed ? (
        <div className="py-10 px-4 text-center space-y-2 bg-zinc-950 text-zinc-300">
          <AlertCircle className="w-6 h-6 text-amber-400 mx-auto" />
          <p className="text-xs font-semibold">
            Unable to play this video clip in the current browser.
          </p>
          {playback.externalUrl && (
            <a
              href={playback.externalUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 text-xs font-bold text-purple-400 hover:underline"
            >
              <span>Open external video link</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      ) : (
        <video
          src={playback.videoSrc}
          controls
          playsInline
          preload="metadata"
          onError={() => setVideoFailed(true)}
          className={`w-full mx-auto bg-black ${compactPreview ? 'max-h-56 sm:max-h-64' : 'max-h-[440px]'}`}
        />
      )}
    </div>
  );
};

interface NewsPostCardProps {
  post: NewsPost;
  isDark: boolean;
  isAdmin: boolean;
  isHighlighted: boolean;
  pioneer: ReturnType<typeof resolveActivePioneerIdentity>;
  onPostLikeUpdated: (postId: string, liked: boolean, likesCount: number) => void;
  onPostCommentsCountUpdated: (postId: string, count: number) => void;
  onOpenImage: (url: string) => void;
  onOpenShare: (post: NewsPost) => void;
}

const NewsPostCard: React.FC<NewsPostCardProps> = ({
  post,
  isDark,
  isAdmin,
  isHighlighted,
  pioneer,
  onPostLikeUpdated,
  onPostCommentsCountUpdated,
  onOpenImage,
  onOpenShare
}) => {
  const cardRef = useRef<HTMLDivElement | null>(null);
  const previewTextRef = useRef<HTMLParagraphElement | null>(null);

  // Per-post independent Less / More display state (default: compact Less mode)
  const [isExpanded, setIsExpanded] = useState(false);
  const [previewOverflows, setPreviewOverflows] = useState(false);

  // Like State
  const [likingPost, setLikingPost] = useState(false);
  const [authHint, setAuthHint] = useState<string | null>(null);

  // Per-User Post Multi-Language Translation State (never alters original Admin post or other users)
  const viewerScope = pioneer.isAuthenticated && pioneer.userId ? pioneer.userId : 'guest';
  const postContentHash = computeNewsPostContentHash(post);
  const storageCacheKey = `piflix_news_tr_${viewerScope}_${post.id}`;

  const [selectedTargetLang, setSelectedTargetLang] = useState('en');
  const [translatingPost, setTranslatingPost] = useState(false);
  const [postTranslation, setPostTranslation] = useState<NewsPostTranslation | null>(null);
  const [showingOriginalPost, setShowingOriginalPost] = useState(false);
  const [postTranslateError, setPostTranslateError] = useState<string | null>(null);
  const [lastAttemptedLang, setLastAttemptedLang] = useState<string>('en');
  const postTranslationCacheRef = useRef<Record<string, NewsPostTranslation>>({});
  const translateReqSeqRef = useRef(0);
  const prevContentHashRef = useRef(postContentHash);

  // Comments Drawer & Data
  const [commentsOpen, setCommentsOpen] = useState(isHighlighted);
  const [comments, setComments] = useState<NewsComment[]>([]);
  const [loadingComments, setLoadingComments] = useState(false);
  const [newCommentText, setNewCommentText] = useState('');
  const [submittingComment, setSubmittingComment] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);

  // Reply composer per comment
  const [activeReplyCommentId, setActiveReplyCommentId] = useState<string | null>(null);
  const [replyTexts, setReplyTexts] = useState<Record<string, string>>({});
  const [submittingReplyId, setSubmittingReplyId] = useState<string | null>(null);
  const [replyErrors, setReplyErrors] = useState<Record<string, string>>({});

  // Per-comment & per-reply "Translate to English" state
  const [itemTranslations, setItemTranslations] = useState<Record<string, ItemTranslationState>>({});

  // Liking locks to prevent duplicate rapid taps
  const [likingCommentIds, setLikingCommentIds] = useState<Record<string, boolean>>({});
  const [likingReplyIds, setLikingReplyIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (isHighlighted && cardRef.current) {
      setCommentsOpen(true);
      setTimeout(() => {
        cardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 120);
    }
  }, [isHighlighted]);

  const loadComments = useCallback(async () => {
    setLoadingComments(true);
    try {
      const list = await fetchNewsComments(post.id, pioneer.isAuthenticated ? pioneer.userId : undefined);
      setComments(list);
    } catch {
      // ignore transient error
    } finally {
      setLoadingComments(false);
    }
  }, [post.id, pioneer.isAuthenticated, pioneer.userId]);

  useEffect(() => {
    if (!commentsOpen) return;
    loadComments();
    const unsub = subscribeToNewsPostComments(post.id, () => {
      loadComments();
    });
    return () => unsub();
  }, [commentsOpen, post.id, loadComments]);

  const handleTogglePostLike = async () => {
    if (likingPost) return;
    if (!pioneer.isAuthenticated) {
      setAuthHint('Sign in with your Pi Network account in the top header to like posts.');
      return;
    }
    setAuthHint(null);
    setLikingPost(true);
    try {
      const result = await toggleNewsPostLike(post.id, pioneer);
      onPostLikeUpdated(post.id, result.liked, result.likesCount);
    } catch (err: any) {
      setAuthHint(err?.message || 'Could not update like right now.');
    } finally {
      setLikingPost(false);
    }
  };

  // Restore per-user translation preference & content-versioned cache on mount / user change; invalidate if Admin edited post
  useEffect(() => {
    if (prevContentHashRef.current !== postContentHash) {
      prevContentHashRef.current = postContentHash;
      postTranslationCacheRef.current = {};
      setPostTranslation(null);
      setShowingOriginalPost(false);
      setPostTranslateError(null);
      try {
        localStorage.removeItem(storageCacheKey);
      } catch {
        // ignore storage restrictions
      }
      return;
    }

    try {
      const raw = localStorage.getItem(storageCacheKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved?.contentHash !== postContentHash) {
        localStorage.removeItem(storageCacheKey);
        return;
      }
      if (saved?.translations && typeof saved.translations === 'object') {
        postTranslationCacheRef.current = saved.translations;
      }
      if (saved?.activeLang && POST_TRANSLATION_LANGUAGES.some((l) => l.code === saved.activeLang)) {
        setSelectedTargetLang(saved.activeLang);
        const activeCached = saved.translations?.[saved.activeLang];
        if (activeCached && !saved.showingOriginal) {
          setPostTranslation(activeCached);
          setShowingOriginalPost(false);
        }
      }
    } catch {
      // ignore corrupted storage
    }
  }, [storageCacheKey, postContentHash]);

  const persistUserTranslationCache = useCallback(
    (translationsMap: Record<string, NewsPostTranslation>, activeLang: string, showingOrig: boolean) => {
      try {
        localStorage.setItem(
          storageCacheKey,
          JSON.stringify({
            contentHash: postContentHash,
            activeLang,
            showingOriginal: showingOrig,
            translations: translationsMap
          })
        );
      } catch {
        // ignore storage quota errors gracefully
      }
    },
    [storageCacheKey, postContentHash]
  );

  const handleTranslatePost = async (langCodeOverride?: string, bypassCache = false) => {
    const code = langCodeOverride || selectedTargetLang;
    const langInfo = POST_TRANSLATION_LANGUAGES.find((l) => l.code === code) || POST_TRANSLATION_LANGUAGES[0];
    setLastAttemptedLang(langInfo.code);
    setPostTranslateError(null);
    setShowingOriginalPost(false);

    // Check per-user cache for the exact (postId, contentHash, targetLanguage)
    const cached = !bypassCache ? postTranslationCacheRef.current[langInfo.code] : undefined;
    if (cached) {
      setPostTranslation(cached);
      persistUserTranslationCache(postTranslationCacheRef.current, langInfo.code, false);
      return;
    }

    const reqSeq = ++translateReqSeqRef.current;
    setTranslatingPost(true);

    try {
      const res = await translateNewsPostContent({
        title: post.title,
        contentHtml: post.contentHtml,
        targetLanguageCode: langInfo.code,
        targetLanguageName: langInfo.name,
        isRtl: langInfo.isRtl
      });
      if (reqSeq !== translateReqSeqRef.current) return; // ignore superseded request

      const nextCache = { ...postTranslationCacheRef.current, [langInfo.code]: res };
      postTranslationCacheRef.current = nextCache;
      setPostTranslation(res);
      persistUserTranslationCache(nextCache, langInfo.code, false);
    } catch (err: any) {
      if (reqSeq !== translateReqSeqRef.current) return;
      setPostTranslateError(err?.message || 'Translation failed. Please tap Retry.');
    } finally {
      if (reqSeq === translateReqSeqRef.current) {
        setTranslatingPost(false);
      }
    }
  };

  const handleSubmitComment = async (e: React.FormEvent) => {
    e.preventDefault();
    setCommentError(null);
    if (!pioneer.isAuthenticated) {
      setCommentError('Sign in with your Pi Network account in the top header to comment.');
      return;
    }
    const text = newCommentText.trim();
    if (!text) {
      setCommentError('Please enter a comment before posting.');
      return;
    }
    setSubmittingComment(true);
    try {
      const res = await createNewsComment(post.id, text, pioneer);
      setNewCommentText('');
      setComments((prev) => {
        if (prev.some((c) => c.id === res.comment.id)) return prev;
        return [res.comment, ...prev];
      });
      onPostCommentsCountUpdated(post.id, res.commentsCount);
    } catch (err: any) {
      setCommentError(err?.message || 'Failed to post comment.');
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleToggleCommentLike = async (commentId: string) => {
    if (likingCommentIds[commentId]) return;
    if (!pioneer.isAuthenticated) {
      setCommentError('Sign in with your Pi Network account in the top header to like comments.');
      return;
    }
    setLikingCommentIds((p) => ({ ...p, [commentId]: true }));
    try {
      const res = await toggleNewsCommentLike(commentId, post.id, pioneer);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId ? { ...c, likedByMe: res.liked, likesCount: res.likesCount } : c
        )
      );
    } catch (err: any) {
      setCommentError(err?.message || 'Failed to like comment.');
    } finally {
      setLikingCommentIds((p) => ({ ...p, [commentId]: false }));
    }
  };

  const handleSubmitReply = async (commentId: string) => {
    setReplyErrors((p) => ({ ...p, [commentId]: '' }));
    if (!pioneer.isAuthenticated) {
      setReplyErrors((p) => ({
        ...p,
        [commentId]: 'Sign in with your Pi Network account in the top header to reply.'
      }));
      return;
    }
    const text = (replyTexts[commentId] || '').trim();
    if (!text) {
      setReplyErrors((p) => ({ ...p, [commentId]: 'Please write a reply first.' }));
      return;
    }

    setSubmittingReplyId(commentId);
    try {
      const res = await createNewsReply(commentId, post.id, text, pioneer);
      setReplyTexts((p) => ({ ...p, [commentId]: '' }));
      setActiveReplyCommentId(null);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId
            ? {
                ...c,
                repliesCount: (c.replies?.length || 0) + 1,
                replies: [...(c.replies || []).filter((r) => r.id !== res.reply.id), res.reply]
              }
            : c
        )
      );
      onPostCommentsCountUpdated(post.id, res.commentsCount);
    } catch (err: any) {
      setReplyErrors((p) => ({ ...p, [commentId]: err?.message || 'Failed to post reply.' }));
    } finally {
      setSubmittingReplyId(null);
    }
  };

  const handleToggleReplyLike = async (commentId: string, replyId: string) => {
    if (likingReplyIds[replyId]) return;
    if (!pioneer.isAuthenticated) {
      setCommentError('Sign in with your Pi Network account in the top header to like replies.');
      return;
    }
    setLikingReplyIds((p) => ({ ...p, [replyId]: true }));
    try {
      const res = await toggleNewsReplyLike(replyId, commentId, post.id, pioneer);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId
            ? {
                ...c,
                replies: (c.replies || []).map((r) =>
                  r.id === replyId ? { ...r, likedByMe: res.liked, likesCount: res.likesCount } : r
                )
              }
            : c
        )
      );
    } catch (err: any) {
      setCommentError(err?.message || 'Failed to like reply.');
    } finally {
      setLikingReplyIds((p) => ({ ...p, [replyId]: false }));
    }
  };

  const handleTranslateItem = async (itemId: string, text: string) => {
    const current = itemTranslations[itemId];
    if (current?.visible && current?.translatedText) {
      setItemTranslations((prev) => ({
        ...prev,
        [itemId]: { ...current, visible: false }
      }));
      return;
    }
    if (current?.translatedText) {
      setItemTranslations((prev) => ({
        ...prev,
        [itemId]: { ...current, visible: true }
      }));
      return;
    }

    setItemTranslations((prev) => ({
      ...prev,
      [itemId]: { loading: true, visible: true }
    }));

    try {
      const res = await translateCommentToEnglish(text);
      setItemTranslations((prev) => ({
        ...prev,
        [itemId]: {
          loading: false,
          translatedText: res.translatedText,
          detectedLanguage: res.detectedSourceLanguage,
          isAlreadyEnglish: res.isAlreadyEnglish,
          visible: true
        }
      }));
    } catch (err: any) {
      setItemTranslations((prev) => ({
        ...prev,
        [itemId]: {
          loading: false,
          error: err?.message || 'Could not translate this text right now.',
          visible: true
        }
      }));
    }
  };

  const handleAdminDeleteComment = async (commentId: string) => {
    try {
      await adminDeleteNewsComment(commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
    } catch (err: any) {
      setCommentError(err?.message || 'Failed to delete comment');
    }
  };

  const handleAdminDeleteReply = async (commentId: string, replyId: string) => {
    try {
      await adminDeleteNewsReply(replyId);
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId
            ? { ...c, replies: (c.replies || []).filter((r) => r.id !== replyId) }
            : c
        )
      );
    } catch (err: any) {
      setCommentError(err?.message || 'Failed to delete reply');
    }
  };

  const isTranslatedActive = Boolean(postTranslation && !showingOriginalPost);
  const displayTitle = isTranslatedActive ? postTranslation!.translatedTitle : post.title;
  const displayHtml = sanitizeNewsHtml(isTranslatedActive ? postTranslation!.translatedContentHtml : post.contentHtml);
  const articleDir = isTranslatedActive && postTranslation?.isRtl ? 'rtl' : 'ltr';

  // Readable collapsed preview text (cleanly removes blank HTML line breaks so Less mode shows 2-4 crisp lines)
  const previewPlainText = extractPlainTextFromHtml(displayHtml)
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  const totalMediaCount = (post.images?.length || 0) + (post.videos?.length || 0);
  const hasRichExpandableFormatting =
    /<(ul|ol|blockquote|h1|h2|h3|h4|a\b)/i.test(displayHtml) && previewPlainText.length > 90;
  const hasMultipleMediaInCollapsed = (post.images?.length || 0) > 1 || (post.videos?.length || 0) > 1 || ((post.images?.length || 0) > 0 && (post.videos?.length || 0) > 0);

  useEffect(() => {
    if (isExpanded) return;
    const measure = () => {
      const el = previewTextRef.current;
      if (!el) return;
      setPreviewOverflows(el.scrollHeight > el.clientHeight + 2);
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isExpanded, previewPlainText, articleDir]);

  const showExpandControl =
    isExpanded ||
    previewOverflows ||
    previewPlainText.length > 170 ||
    hasRichExpandableFormatting ||
    hasMultipleMediaInCollapsed;

  const handleToggleExpand = () => {
    if (!isExpanded) {
      setIsExpanded(true);
      return;
    }

    const rectBefore = cardRef.current?.getBoundingClientRect();
    setIsExpanded(false);

    // Maintain a stable reading position on collapse without jumping to the top of the page
    if (rectBefore && rectBefore.top < 68) {
      requestAnimationFrame(() => {
        const cardEl = cardRef.current;
        if (!cardEl) return;
        const rectAfter = cardEl.getBoundingClientRect();
        const targetTop = 84; // comfortable offset below top navigation bar
        window.scrollBy({ top: rectAfter.top - targetTop, behavior: 'auto' });
      });
    }
  };

  return (
    <article
      ref={cardRef}
      id={`news-post-${post.id}`}
      className={`rounded-2xl border transition overflow-hidden ${
        isHighlighted
          ? isDark
            ? 'bg-zinc-900/95 border-purple-500 ring-2 ring-purple-500/30 shadow-2xl shadow-purple-950/50'
            : 'bg-white border-purple-500 ring-2 ring-purple-400/40 shadow-xl'
          : isDark
          ? 'bg-zinc-900/75 border-zinc-800/90 hover:border-zinc-700 shadow-lg'
          : 'bg-white border-slate-200 hover:border-slate-300 shadow-sm'
      }`}
    >
      {/* Card Header: Publisher Identity & Date + Article Translation Bar */}
      <div className={`px-4 sm:px-5 pt-3.5 sm:pt-4 pb-2.5 border-b flex flex-wrap items-center justify-between gap-2.5 ${
        isDark ? 'border-zinc-800/80' : 'border-slate-100'
      }`}>
        <div className="flex items-center gap-3 min-w-0">
          <div
            aria-label="Verified Admin Badge"
            className="w-10 h-10 rounded-full bg-gradient-to-br from-purple-600 to-pink-600 flex items-center justify-center text-white shadow shrink-0"
          >
            <BadgeCheck className="w-5 h-5 text-white" strokeWidth={2.4} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              <span className={`text-sm font-extrabold truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                {post.authorName || 'PiFlix+ Official'}
              </span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-yellow-700 text-yellow-50 border border-yellow-500/60 shadow-2xs">
                <ShieldCheck className="w-3 h-3" />
                Official News
              </span>
            </div>
            <p className={`text-[11px] ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
              {formatNewsDate(post.publishedAt || post.createdAt)}
            </p>
          </div>
        </div>

        {/* Post Translation Selector */}
        <div className="flex items-center gap-1.5 flex-wrap">
          <Languages className="w-3.5 h-3.5 text-purple-400 shrink-0" />
          <select
            aria-label="Select translation language for post"
            value={selectedTargetLang}
            onChange={(e) => {
              const nextLang = e.target.value;
              setSelectedTargetLang(nextLang);
              setPostTranslateError(null);
              if (postTranslation && !showingOriginalPost) {
                handleTranslatePost(nextLang);
              }
            }}
            className={`px-2 py-1 rounded-lg text-[11px] font-semibold border focus:outline-none focus:border-purple-500 ${
              isDark
                ? 'bg-zinc-950 border-zinc-700 text-zinc-200'
                : 'bg-slate-50 border-slate-300 text-slate-800'
            }`}
          >
            {POST_TRANSLATION_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.nativeName}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={translatingPost}
            onClick={() => handleTranslatePost(selectedTargetLang)}
            className="px-2.5 py-1 rounded-lg bg-purple-600 hover:bg-purple-500 text-white border border-purple-500 text-[11px] font-bold shadow-xs transition disabled:opacity-50 flex items-center gap-1"
          >
            {translatingPost ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Languages className="w-3 h-3" />
            )}
            <span>{translatingPost ? 'Translating...' : 'Translate'}</span>
          </button>
        </div>
      </div>

      {/* Translation Status / Error Strip */}
      {isTranslatedActive && postTranslation && (
        <div className={`px-4 sm:px-6 py-2 text-[11px] flex flex-wrap items-center justify-between gap-2 border-b ${
          isDark
            ? 'bg-purple-950/30 border-purple-800/40 text-purple-200'
            : 'bg-purple-50 border-purple-200 text-purple-800'
        }`}>
          <span>
            {postTranslation.isSameLanguage
              ? `This article is already in ${postTranslation.targetLanguageName}.`
              : `Translated from ${postTranslation.detectedSourceLanguage} to ${postTranslation.targetLanguageName}`}
          </span>
          <button
            type="button"
            onClick={() => {
              setShowingOriginalPost(true);
              persistUserTranslationCache(postTranslationCacheRef.current, selectedTargetLang, true);
            }}
            className="font-bold underline hover:opacity-80"
          >
            View Original
          </button>
        </div>
      )}

      {postTranslation && showingOriginalPost && (
        <div className={`px-4 sm:px-6 py-2 text-[11px] flex items-center justify-between gap-2 border-b ${
          isDark ? 'bg-zinc-950/50 border-zinc-800 text-zinc-400' : 'bg-slate-50 border-slate-200 text-slate-600'
        }`}>
          <span>Showing original article</span>
          <button
            type="button"
            onClick={() => {
              setShowingOriginalPost(false);
              persistUserTranslationCache(postTranslationCacheRef.current, postTranslation.targetLanguageCode, false);
            }}
            className="text-purple-400 font-bold underline hover:opacity-80"
          >
            Show {postTranslation.targetLanguageName} Translation
          </button>
        </div>
      )}

      {postTranslateError && (
        <div className="px-4 sm:px-6 py-2 bg-rose-950/40 border-b border-rose-800/50 text-rose-300 text-xs flex items-center justify-between gap-2">
          <span>{postTranslateError}</span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={translatingPost}
              onClick={() => handleTranslatePost(lastAttemptedLang || selectedTargetLang, true)}
              className="px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-bold transition disabled:opacity-50"
            >
              Retry
            </button>
            <button
              type="button"
              aria-label="Dismiss translation error"
              onClick={() => setPostTranslateError(null)}
              className="p-0.5 hover:opacity-80"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Article Headline & Compact Preview / Full Formatted Body (RTL isolated only for translated Arabic text) */}
      <div
        dir={articleDir}
        style={{ direction: articleDir }}
        className="px-4 sm:px-5 py-3 space-y-2 break-words"
      >
        <h2 className={`text-base sm:text-xl font-extrabold tracking-tight leading-snug ${
          isDark ? 'text-white' : 'text-slate-900'
        }`}>
          {displayTitle}
        </h2>

        {isExpanded ? (
          displayHtml ? (
            <div
              className={`text-sm leading-relaxed space-y-2.5 [&_h2]:text-lg [&_h2]:font-extrabold [&_h2]:mt-3 [&_h2]:mb-1.5 [&_h3]:text-base [&_h3]:font-bold [&_h3]:text-purple-400 [&_h3]:mt-2.5 [&_h3]:mb-1 [&_ul]:list-disc [&_ul]:ps-5 [&_ul]:my-2 [&_ol]:list-decimal [&_ol]:ps-5 [&_ol]:my-2 [&_a]:text-purple-400 [&_a]:underline [&_p]:mb-2 ${
                isDark ? 'text-zinc-200 [&_h2]:text-white' : 'text-slate-700 [&_h2]:text-slate-900'
              }`}
              dangerouslySetInnerHTML={{ __html: displayHtml }}
            />
          ) : null
        ) : (
          previewPlainText && (
            <p
              ref={previewTextRef}
              className={`text-xs sm:text-sm leading-relaxed line-clamp-3 ${
                isDark ? 'text-zinc-300' : 'text-slate-700'
              }`}
            >
              {previewPlainText}
            </p>
          )
        )}

        {showExpandControl && (
          <div className="pt-0.5 flex items-center">
            <button
              type="button"
              onClick={handleToggleExpand}
              aria-expanded={isExpanded}
              className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                isDark
                  ? 'text-purple-300 bg-purple-500/10 hover:bg-purple-500/20 border border-purple-500/25'
                  : 'text-purple-700 bg-purple-50 hover:bg-purple-100 border border-purple-200'
              }`}
            >
              <span>{isExpanded ? 'Less' : 'More'}</span>
              {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>
          </div>
        )}
      </div>

      {/* Media Gallery: Main Preview in Less Mode, Complete Gallery in More Mode */}
      {totalMediaCount > 0 && (
        <div className="px-4 sm:px-5 pb-3 space-y-2.5">
          {isExpanded ? (
            <>
              {post.images && post.images.length > 0 && (
                <div
                  className={`grid gap-2.5 ${
                    post.images.length === 1
                      ? 'grid-cols-1'
                      : post.images.length === 2
                      ? 'grid-cols-1 sm:grid-cols-2'
                      : 'grid-cols-2 sm:grid-cols-3'
                  }`}
                >
                  {post.images.map((img) => (
                    <NewsPostImageItem
                      key={img.id}
                      img={img}
                      postTitle={post.title}
                      totalImages={post.images.length}
                      isDark={isDark}
                      onOpenImage={onOpenImage}
                    />
                  ))}
                </div>
              )}

              {post.videos && post.videos.length > 0 && (
                <div className="space-y-3">
                  {post.videos.map((vid) => (
                    <NewsPostVideoPlayer
                      key={vid.id}
                      vid={vid}
                      postTitle={post.title}
                      isDark={isDark}
                    />
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              {post.images && post.images.length > 0 ? (
                <NewsPostImageItem
                  img={post.images[0]}
                  postTitle={post.title}
                  totalImages={1}
                  isDark={isDark}
                  compactPreview
                  extraImagesCount={Math.max(0, post.images.length - 1)}
                  onOpenImage={onOpenImage}
                />
              ) : null}

              {(!post.images || post.images.length === 0) && post.videos && post.videos.length > 0 ? (
                <NewsPostVideoPlayer
                  vid={post.videos[0]}
                  postTitle={post.title}
                  isDark={isDark}
                  compactPreview
                />
              ) : null}
            </>
          )}
        </div>
      )}

      {/* Auth Notice Banner (unobtrusive inline message when guest tries to interact) */}
      {authHint && (
        <div className={`mx-4 sm:mx-5 mb-2.5 px-3.5 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 ${
          isDark
            ? 'bg-amber-950/40 border-amber-700/50 text-amber-200'
            : 'bg-amber-50 border-amber-300 text-amber-800'
        }`}>
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{authHint}</span>
          </span>
          <button type="button" onClick={() => setAuthHint(null)}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Engagement Footer Bar: Like, Comment, Share (always visible in both Less and More modes) */}
      <div className={`px-4 sm:px-5 py-2.5 border-t flex items-center justify-between gap-2 ${
        isDark ? 'border-zinc-800/80 bg-zinc-950/40' : 'border-slate-100 bg-slate-50/70'
      }`}>
        <div className="flex items-center gap-2 sm:gap-3">
          <button
            type="button"
            disabled={likingPost}
            onClick={handleTogglePostLike}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition ${
              post.likedByMe
                ? 'bg-pink-500/20 text-pink-400 border border-pink-500/40'
                : isDark
                ? 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                : 'bg-white hover:bg-slate-100 text-slate-700 border border-slate-200'
            }`}
          >
            <Heart className={`w-4 h-4 ${post.likedByMe ? 'fill-pink-500 text-pink-500' : ''}`} />
            <span>{post.likesCount || 0}</span>
            <span className="hidden sm:inline">{post.likesCount === 1 ? 'Like' : 'Likes'}</span>
          </button>

          <button
            type="button"
            onClick={() => setCommentsOpen((prev) => !prev)}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition ${
              commentsOpen
                ? 'bg-purple-600/20 text-purple-400 border border-purple-500/40'
                : isDark
                ? 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
                : 'bg-white hover:bg-slate-100 text-slate-700 border border-slate-200'
            }`}
          >
            <MessageCircle className="w-4 h-4" />
            <span>{post.commentsCount || 0}</span>
            <span className="hidden sm:inline">Comments</span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => onOpenShare(post)}
          className={`flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold transition ${
            isDark
              ? 'bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800'
              : 'bg-white hover:bg-slate-100 text-slate-700 border border-slate-200'
          }`}
        >
          <Share2 className="w-4 h-4 text-sky-400" />
          <span>Share</span>
        </button>
      </div>

      {/* Comments & Nested Replies Section */}
      {commentsOpen && (
        <div className={`px-4 sm:px-6 py-4 border-t space-y-4 ${
          isDark ? 'border-zinc-800 bg-zinc-950/60' : 'border-slate-200 bg-slate-50/50'
        }`}>
          {/* New Comment Composer */}
          {pioneer.isAuthenticated ? (
            <form onSubmit={handleSubmitComment} className="flex items-start gap-2.5">
              <UserAvatar
                user={{
                  username: pioneer.username,
                  piUsername: pioneer.username,
                  profileImage: pioneer.profileImage || pioneer.profileEmoji,
                  profileEmoji: pioneer.profileEmoji
                }}
                sizeClass="w-8 h-8"
                textClass="text-base"
                isDark={isDark}
              />
              <div className="flex-1 space-y-1.5">
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    value={newCommentText}
                    onChange={(e) => setNewCommentText(e.target.value)}
                    placeholder={`Comment as ${pioneer.username}...`}
                    maxLength={2000}
                    className={`flex-1 px-3.5 py-2 rounded-xl text-xs border focus:outline-none focus:border-purple-500 ${
                      isDark
                        ? 'bg-zinc-900 border-zinc-800 text-white placeholder:text-zinc-500'
                        : 'bg-white border-slate-300 text-slate-900 placeholder:text-slate-400'
                    }`}
                  />
                  <button
                    type="submit"
                    disabled={submittingComment}
                    className="px-3.5 py-2 rounded-xl bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50 shrink-0"
                  >
                    {submittingComment ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                    <span>Post</span>
                  </button>
                </div>
              </div>
            </form>
          ) : (
            <p className={`text-xs px-3 py-2 rounded-xl border ${
              isDark ? 'bg-zinc-900/70 border-zinc-800 text-zinc-400' : 'bg-white border-slate-200 text-slate-600'
            }`}>
              Sign in with your Pi Network account in the top header to join the discussion, like, comment, or reply.
            </p>
          )}

          {commentError && (
            <p className="text-xs text-rose-400">{commentError}</p>
          )}

          {/* Comments List */}
          {loadingComments && comments.length === 0 ? (
            <div className="py-4 text-center text-xs text-zinc-400 flex items-center justify-center gap-2">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-purple-400" />
              <span>Loading discussion...</span>
            </div>
          ) : comments.length === 0 ? (
            <p className={`text-xs text-center py-3 ${isDark ? 'text-zinc-500' : 'text-slate-400'}`}>
              No comments yet. Be the first Pioneer to share your thoughts!
            </p>
          ) : (
            <div className="space-y-3">
              {comments.map((comment) => {
                const cTrans = itemTranslations[comment.id];
                const isReplyingHere = activeReplyCommentId === comment.id;

                return (
                  <div
                    key={comment.id}
                    className={`p-3.5 rounded-xl border space-y-2.5 ${
                      isDark ? 'bg-zinc-900/70 border-zinc-800/80' : 'bg-white border-slate-200'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <UserAvatar
                          user={{
                            username: comment.username,
                            piUsername: comment.username,
                            profileImage: comment.userImage || comment.profileEmoji || '🐼',
                            profileEmoji: comment.profileEmoji
                          }}
                          sizeClass="w-7 h-7"
                          textClass="text-sm"
                          isDark={isDark}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className={`text-xs font-bold truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                              {comment.username}
                            </span>
                            <span className="text-[10px] font-mono text-amber-400 bg-amber-500/10 px-1 rounded">π</span>
                          </div>
                          <span className={`text-[10px] ${isDark ? 'text-zinc-500' : 'text-slate-400'}`}>
                            {formatNewsDate(comment.createdAt)}
                          </span>
                        </div>
                      </div>

                      {isAdmin && (
                        <button
                          type="button"
                          onClick={() => handleAdminDeleteComment(comment.id)}
                          title="Delete comment (Admin)"
                          className="p-1 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-rose-950/40 transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>

                    <p className={`text-xs leading-relaxed whitespace-pre-wrap ${isDark ? 'text-zinc-200' : 'text-slate-700'}`}>
                      {comment.text}
                    </p>

                    {/* Comment Inline English Translation Output */}
                    {cTrans?.visible && (
                      <div className={`px-3 py-2 rounded-lg border text-xs space-y-1 ${
                        isDark
                          ? 'bg-zinc-950 border-purple-800/40 text-zinc-200'
                          : 'bg-purple-50 border-purple-200 text-slate-800'
                      }`}>
                        {cTrans.loading ? (
                          <span className="flex items-center gap-1.5 text-purple-400">
                            <Loader2 className="w-3 h-3 animate-spin" /> Translating to English...
                          </span>
                        ) : cTrans.error ? (
                          <span className="text-rose-400">{cTrans.error}</span>
                        ) : cTrans.isAlreadyEnglish ? (
                          <span className="text-zinc-400 italic">This comment is already in English.</span>
                        ) : (
                          <>
                            <span className="block text-[10px] font-bold text-purple-400">
                              English translation (from {cTrans.detectedLanguage}):
                            </span>
                            <p className="leading-relaxed whitespace-pre-wrap">{cTrans.translatedText}</p>
                          </>
                        )}
                      </div>
                    )}

                    {/* Comment Action Row: Like, Reply, Translate to English */}
                    <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px]">
                      <button
                        type="button"
                        disabled={Boolean(likingCommentIds[comment.id])}
                        onClick={() => handleToggleCommentLike(comment.id)}
                        className={`flex items-center gap-1 font-semibold transition ${
                          comment.likedByMe ? 'text-pink-400' : isDark ? 'text-zinc-400 hover:text-pink-400' : 'text-slate-500 hover:text-pink-500'
                        }`}
                      >
                        <Heart className={`w-3.5 h-3.5 ${comment.likedByMe ? 'fill-pink-500 text-pink-500' : ''}`} />
                        <span>{comment.likesCount || 0}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => setActiveReplyCommentId(isReplyingHere ? null : comment.id)}
                        className={`flex items-center gap-1 font-semibold transition ${
                          isDark ? 'text-zinc-400 hover:text-purple-400' : 'text-slate-500 hover:text-purple-600'
                        }`}
                      >
                        <Reply className="w-3.5 h-3.5" />
                        <span>Reply</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleTranslateItem(comment.id, comment.text)}
                        className={`flex items-center gap-1 font-semibold transition ${
                          isDark ? 'text-zinc-400 hover:text-sky-400' : 'text-slate-500 hover:text-sky-600'
                        }`}
                      >
                        <Languages className="w-3.5 h-3.5" />
                        <span>{cTrans?.visible && cTrans?.translatedText ? 'Hide Translation' : 'Translate to English'}</span>
                      </button>
                    </div>

                    {/* Inline Reply Input */}
                    {isReplyingHere && (
                      <div className="pt-1.5 pl-4 space-y-1.5">
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={replyTexts[comment.id] || ''}
                            onChange={(e) => setReplyTexts((p) => ({ ...p, [comment.id]: e.target.value }))}
                            placeholder={
                              pioneer.isAuthenticated
                                ? `Reply to ${comment.username} as ${pioneer.username}...`
                                : 'Sign in with Pi above to reply...'
                            }
                            maxLength={2000}
                            className={`flex-1 px-3 py-1.5 rounded-lg text-xs border focus:outline-none focus:border-purple-500 ${
                              isDark
                                ? 'bg-zinc-950 border-zinc-800 text-white placeholder:text-zinc-500'
                                : 'bg-slate-50 border-slate-300 text-slate-900 placeholder:text-slate-400'
                            }`}
                          />
                          <button
                            type="button"
                            disabled={submittingReplyId === comment.id}
                            onClick={() => handleSubmitReply(comment.id)}
                            className="px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold disabled:opacity-50"
                          >
                            {submittingReplyId === comment.id ? '...' : 'Reply'}
                          </button>
                        </div>
                        {replyErrors[comment.id] && (
                          <p className="text-[11px] text-rose-400">{replyErrors[comment.id]}</p>
                        )}
                      </div>
                    )}

                    {/* Nested Replies */}
                    {comment.replies && comment.replies.length > 0 && (
                      <div className={`mt-2 pl-4 sm:pl-6 border-l-2 space-y-2.5 ${
                        isDark ? 'border-purple-800/50' : 'border-purple-200'
                      }`}>
                        {comment.replies.map((reply: NewsReply) => {
                          const rTrans = itemTranslations[reply.id];
                          return (
                            <div
                              key={reply.id}
                              className={`p-2.5 rounded-xl border space-y-1.5 ${
                                isDark ? 'bg-zinc-950/70 border-zinc-800/70' : 'bg-slate-50 border-slate-200'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div className="flex items-center gap-2 min-w-0">
                                  <CornerDownRight className="w-3 h-3 text-purple-400 shrink-0" />
                                  <UserAvatar
                                    user={{
                                      username: reply.username,
                                      piUsername: reply.username,
                                      profileImage: reply.userImage || reply.profileEmoji || '🐼',
                                      profileEmoji: reply.profileEmoji
                                    }}
                                    sizeClass="w-6 h-6"
                                    textClass="text-xs"
                                    isDark={isDark}
                                  />
                                  <span className={`text-xs font-bold truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>
                                    {reply.username}
                                  </span>
                                  <span className="text-[9px] font-mono text-amber-400 bg-amber-500/10 px-1 rounded">π</span>
                                  <span className={`text-[10px] ${isDark ? 'text-zinc-500' : 'text-slate-400'}`}>
                                    {formatNewsDate(reply.createdAt)}
                                  </span>
                                </div>

                                {isAdmin && (
                                  <button
                                    type="button"
                                    onClick={() => handleAdminDeleteReply(comment.id, reply.id)}
                                    title="Delete reply (Admin)"
                                    className="p-1 rounded text-zinc-500 hover:text-rose-400"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                )}
                              </div>

                              <p className={`text-xs leading-relaxed whitespace-pre-wrap pl-5 ${isDark ? 'text-zinc-300' : 'text-slate-700'}`}>
                                {reply.text}
                              </p>

                              {rTrans?.visible && (
                                <div className={`ml-5 px-2.5 py-1.5 rounded-lg border text-[11px] space-y-0.5 ${
                                  isDark
                                    ? 'bg-zinc-900 border-purple-800/40 text-zinc-200'
                                    : 'bg-purple-50 border-purple-200 text-slate-800'
                                }`}>
                                  {rTrans.loading ? (
                                    <span className="flex items-center gap-1.5 text-purple-400">
                                      <Loader2 className="w-3 h-3 animate-spin" /> Translating to English...
                                    </span>
                                  ) : rTrans.error ? (
                                    <span className="text-rose-400">{rTrans.error}</span>
                                  ) : rTrans.isAlreadyEnglish ? (
                                    <span className="text-zinc-400 italic">Already in English.</span>
                                  ) : (
                                    <>
                                      <span className="block text-[10px] font-bold text-purple-400">
                                        English translation (from {rTrans.detectedLanguage}):
                                      </span>
                                      <p className="whitespace-pre-wrap">{rTrans.translatedText}</p>
                                    </>
                                  )}
                                </div>
                              )}

                              <div className="flex flex-wrap items-center gap-3 pl-5 text-[11px]">
                                <button
                                  type="button"
                                  disabled={Boolean(likingReplyIds[reply.id])}
                                  onClick={() => handleToggleReplyLike(comment.id, reply.id)}
                                  className={`flex items-center gap-1 font-semibold transition ${
                                    reply.likedByMe ? 'text-pink-400' : isDark ? 'text-zinc-400 hover:text-pink-400' : 'text-slate-500 hover:text-pink-500'
                                  }`}
                                >
                                  <Heart className={`w-3 h-3 ${reply.likedByMe ? 'fill-pink-500 text-pink-500' : ''}`} />
                                  <span>{reply.likesCount || 0}</span>
                                </button>

                                <button
                                  type="button"
                                  onClick={() => handleTranslateItem(reply.id, reply.text)}
                                  className={`flex items-center gap-1 font-semibold transition ${
                                    isDark ? 'text-zinc-400 hover:text-sky-400' : 'text-slate-500 hover:text-sky-600'
                                  }`}
                                >
                                  <Languages className="w-3 h-3" />
                                  <span>{rTrans?.visible && rTrans?.translatedText ? 'Hide Translation' : 'Translate to English'}</span>
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </article>
  );
};

export interface NewsFeedPageProps {
  highlightedPostId?: string | null;
  onClearHighlightedPost?: () => void;
}

export const NewsFeedPage: React.FC<NewsFeedPageProps> = ({
  highlightedPostId,
  onClearHighlightedPost
}) => {
  const { theme, currentUser, isAdmin, setActiveTab } = useApp();
  const isDark = theme === 'dark';

  const pioneer = resolveActivePioneerIdentity(currentUser);

  const [posts, setPosts] = useState<NewsPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [lightboxImageUrl, setLightboxImageUrl] = useState<string | null>(null);
  const [sharePost, setSharePost] = useState<NewsPost | null>(null);
  const [copiedShareLink, setCopiedShareLink] = useState(false);

  const loadPosts = useCallback(async () => {
    try {
      const list = await fetchPublishedNewsPosts(pioneer.isAuthenticated ? pioneer.userId : undefined);
      setPosts(list);
      setError(null);
    } catch (err: any) {
      setError(err?.message || 'Unable to load News Feed right now.');
    } finally {
      setLoading(false);
    }
  }, [pioneer.isAuthenticated, pioneer.userId]);

  useEffect(() => {
    loadPosts();
    const unsub = subscribeToPublishedNewsPosts(() => {
      loadPosts();
    });
    return () => unsub();
  }, [loadPosts]);

  const handlePostLikeUpdated = (postId: string, liked: boolean, likesCount: number) => {
    setPosts((prev) =>
      prev.map((p) => (p.id === postId ? { ...p, likedByMe: liked, likesCount } : p))
    );
  };

  const handlePostCommentsCountUpdated = (postId: string, count: number) => {
    setPosts((prev) =>
      prev.map((p) => (p.id === postId ? { ...p, commentsCount: count } : p))
    );
  };

  const handleOpenShare = async (post: NewsPost) => {
    setCopiedShareLink(false);
    setSharePost(post);
  };

  const handleNativeShare = async (post: NewsPost) => {
    const links = buildNewsSocialShareLinks({
      postId: post.id,
      title: post.title,
      excerpt: post.plainText || extractPlainTextFromHtml(post.contentHtml)
    });
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: post.title,
          text: links.shareText,
          url: links.shareUrl
        });
        return;
      } catch {
        // user cancelled or unsupported in webview; modal stays open
      }
    }
  };

  const sharedPostMissing =
    Boolean(highlightedPostId) &&
    !loading &&
    posts.length > 0 &&
    !posts.some((p) => p.id === highlightedPostId);

  const shareLinks = sharePost
    ? buildNewsSocialShareLinks({
        postId: sharePost.id,
        title: sharePost.title,
        excerpt: sharePost.plainText || extractPlainTextFromHtml(sharePost.contentHtml)
      })
    : null;

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 sm:py-8 space-y-6 animate-fade-in">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className={`text-2xl sm:text-3xl font-black tracking-tight flex items-center gap-3 ${
            isDark ? 'text-white' : 'text-slate-900'
          }`}>
            <span className="p-2 rounded-xl bg-gradient-to-br from-purple-600 to-pink-600 text-white shadow">
              <Newspaper className="w-5 h-5" />
            </span>
            <span>PiFlix+ News & Community</span>
          </h1>
          <p className={`text-xs ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
            Official platform updates, upcoming premieres, and Pioneer community discussions.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            safeClearNewsParams();
            onClearHighlightedPost?.();
            setActiveTab('home');
          }}
          className={`self-start sm:self-auto flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold border transition ${
            isDark
              ? 'bg-zinc-900 hover:bg-zinc-800 border-zinc-800 text-zinc-300'
              : 'bg-white hover:bg-slate-100 border-slate-200 text-slate-700'
          }`}
        >
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Catalog</span>
        </button>
      </div>

      {/* Shared Post Not Found Notice */}
      {sharedPostMissing && (
        <div className={`p-3.5 rounded-xl border flex items-center justify-between gap-3 text-xs ${
          isDark ? 'bg-amber-950/40 border-amber-700/50 text-amber-200' : 'bg-amber-50 border-amber-300 text-amber-800'
        }`}>
          <span>The shared news article is no longer published or could not be found.</span>
          <button
            type="button"
            onClick={() => {
              safeClearNewsParams();
              onClearHighlightedPost?.();
            }}
            className="font-bold underline shrink-0"
          >
            View All News
          </button>
        </div>
      )}

      {/* Error State */}
      {error && (
        <div className="p-4 rounded-xl bg-rose-950/40 border border-rose-700/50 text-rose-200 text-xs flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={loadPosts}
            className="px-3 py-1 rounded-lg bg-rose-600 text-white font-bold"
          >
            Retry
          </button>
        </div>
      )}

      {/* Loading / Empty / Feed List */}
      {loading ? (
        <div className="py-20 text-center space-y-3">
          <Loader2 className="w-8 h-8 text-purple-500 animate-spin mx-auto" />
          <p className={`text-xs font-semibold ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
            Loading latest PiFlix+ news...
          </p>
        </div>
      ) : posts.length === 0 ? (
        <div className={`py-16 px-6 rounded-2xl border text-center space-y-3 ${
          isDark ? 'bg-zinc-900/50 border-zinc-800' : 'bg-white border-slate-200 shadow-xs'
        }`}>
          <div className="w-14 h-14 rounded-2xl bg-purple-500/10 border border-purple-500/20 text-purple-400 flex items-center justify-center mx-auto">
            <Newspaper className="w-7 h-7" />
          </div>
          <h2 className={`text-base font-bold ${isDark ? 'text-white' : 'text-slate-900'}`}>
            No News Updates Yet
          </h2>
          <p className={`text-xs max-w-md mx-auto leading-relaxed ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
            Official PiFlix+ announcements, release schedules, and Pioneer updates will appear here as soon as they are published.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {posts.map((post) => (
            <NewsPostCard
              key={post.id}
              post={post}
              isDark={isDark}
              isAdmin={isAdmin}
              isHighlighted={highlightedPostId === post.id}
              pioneer={pioneer}
              onPostLikeUpdated={handlePostLikeUpdated}
              onPostCommentsCountUpdated={handlePostCommentsCountUpdated}
              onOpenImage={setLightboxImageUrl}
              onOpenShare={handleOpenShare}
            />
          ))}
        </div>
      )}

      {/* Image Lightbox Modal */}
      {lightboxImageUrl && (
        <div
          onClick={() => setLightboxImageUrl(null)}
          className="fixed inset-0 z-[80] bg-black/90 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <button
            type="button"
            onClick={() => setLightboxImageUrl(null)}
            className="absolute top-4 right-4 p-2 rounded-full bg-zinc-900 text-white border border-zinc-700 hover:bg-zinc-800"
          >
            <X className="w-5 h-5" />
          </button>
          <img
            src={lightboxImageUrl}
            alt="Full view"
            onClick={(e) => e.stopPropagation()}
            className="max-w-full max-h-[88vh] rounded-xl object-contain shadow-2xl"
          />
        </div>
      )}

      {/* Share Post Modal */}
      {sharePost && shareLinks && (
        <div
          onClick={() => setSharePost(null)}
          className="fixed inset-0 z-[80] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className={`w-full max-w-md rounded-2xl border p-5 sm:p-6 space-y-4 shadow-2xl ${
              isDark ? 'bg-zinc-950 border-zinc-800 text-white' : 'bg-white border-slate-200 text-slate-900'
            }`}
          >
            <div className="flex items-center justify-between border-b pb-3 border-zinc-800/40">
              <h3 className="text-sm font-extrabold flex items-center gap-2">
                <Share2 className="w-4 h-4 text-sky-400" />
                <span>Share News Article</span>
              </h3>
              <button
                type="button"
                onClick={() => setSharePost(null)}
                className="p-1 rounded-lg hover:bg-zinc-800/60"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className={`text-xs font-semibold line-clamp-2 ${isDark ? 'text-zinc-300' : 'text-slate-700'}`}>
              {sharePost.title}
            </p>

            {/* Copyable URL Box */}
            <div className={`flex items-center gap-2 p-2 rounded-xl border text-xs ${
              isDark ? 'bg-zinc-900 border-zinc-800 text-zinc-300' : 'bg-slate-100 border-slate-200 text-slate-700'
            }`}>
              <span className="flex-1 truncate font-mono text-[11px]">{shareLinks.shareUrl}</span>
              <button
                type="button"
                onClick={async () => {
                  const ok = await copyToClipboard(shareLinks.shareUrl);
                  if (ok) {
                    setCopiedShareLink(true);
                    setTimeout(() => setCopiedShareLink(false), 2500);
                  }
                }}
                className="px-2.5 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white font-bold flex items-center gap-1 shrink-0"
              >
                {copiedShareLink ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                <span>{copiedShareLink ? 'Copied' : 'Copy'}</span>
              </button>
            </div>

            {/* Social Channels */}
            <div className="grid grid-cols-2 gap-2.5 text-xs font-bold">
              <a
                href={shareLinks.whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white transition"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>WhatsApp</span>
              </a>
              <a
                href={shareLinks.telegramUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-sky-600 hover:bg-sky-500 text-white transition"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Telegram</span>
              </a>
              <a
                href={shareLinks.facebookUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white transition"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>Facebook</span>
              </a>
              <a
                href={shareLinks.twitterUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-center gap-2 py-2.5 px-3 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-700 transition"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                <span>X / Twitter</span>
              </a>
            </div>

            {typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (
              <button
                type="button"
                onClick={() => handleNativeShare(sharePost)}
                className="w-full py-2.5 rounded-xl bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 text-white text-xs font-bold flex items-center justify-center gap-2"
              >
                <Sparkles className="w-3.5 h-3.5" />
                <span>More Share Options (Device Sheet)</span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
