import React, { useState, useEffect } from 'react';
import { Play, Plus, Check, Heart, Share2, X, Star, Clock, Globe, Award, Sparkles, Send, Copy, MessageCircle, ArrowLeft, ChevronRight, Tv, Reply, CornerDownRight, Loader2 } from 'lucide-react';
import { Movie, TVSeries, Season, Episode, ContentRatingReview, ReviewReply, User } from '../types';
import { useApp } from '../context/AppContext';
import { MovieCard } from './MovieCard';
import { UserAvatar } from './UserAvatar';
import { formatDuration } from '../lib/formatters';
import { getVisiblePiUsername, isUuidOrInternalId } from '../lib/avatar';
import { formatReviewDateTime, sortReviewsNewestFirst } from '../lib/reviews';
import { db } from '../lib/firebase';
import { collection, query, where, onSnapshot, doc, setDoc, serverTimestamp, arrayUnion } from 'firebase/firestore';
import { buildSocialShareLinks, copyToClipboard, safeReplaceState, safeClearContentParams } from '../lib/sharing';

interface ContentDetailsModalInnerProps {
  content: Movie | TVSeries;
}

const ContentDetailsModalInner: React.FC<ContentDetailsModalInnerProps> = ({ content }) => {
  const selectedContent = content;
  const {
    selectedContentType,
    closeDetails,
    playVideo,
    toggleWatchlist,
    isInWatchlist,
    watchlistPendingIds,
    watchlistError,
    clearWatchlistError,
    likedIds,
    likingContentIds,
    toggleLike,
    refreshContentLikes,
    movies,
    seriesList,
    currentUser,
    refreshContent
  } = useApp();

  const isInvalidPlaceholder = (val: any): boolean => {
    if (!val || typeof val !== 'string') return true;
    const lower = val.trim().toLowerCase();
    return (
      !lower ||
      lower === 'pipioneer_alex' ||
      lower === 'alex_pi99' ||
      lower === 'guest' ||
      lower === 'anonymous' ||
      isUuidOrInternalId(val)
    );
  };

  const resolveActivePioneer = (user?: User | null) => {
    let activeUser = user;

    // Check localStorage if in-memory user is demo or missing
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
        } catch {}
      }
    }

    let storedPiUsername = '';
    if (typeof window !== 'undefined') {
      try {
        const sAuth = localStorage.getItem('piflix_authenticated_pi_username');
        if (sAuth && !isInvalidPlaceholder(sAuth)) {
          storedPiUsername = sAuth.trim();
        }
      } catch {}
    }

    let username = '';
    if (activeUser?.piUsername && !isInvalidPlaceholder(activeUser.piUsername)) {
      username = activeUser.piUsername.trim();
    } else if (storedPiUsername) {
      username = storedPiUsername;
    } else if (activeUser?.username && !isInvalidPlaceholder(activeUser.username)) {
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
      !isInvalidPlaceholder(username) &&
      userId !== 'usr_demo' &&
      userId !== 'usr_test' &&
      userId !== 'usr_pioneer_tester'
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
  };

  const isFakeReview = (r?: { userId?: string; username?: string; id?: string } | null): boolean => {
    if (!r || !r.userId) return true;
    const uid = r.userId.trim().toLowerCase();
    const uname = (r.username || '').trim().toLowerCase();
    const id = (r.id || '').trim().toLowerCase();
    if (uid === 'usr_demo' || uid === 'usr_test' || uid === 'usr_pioneer_tester') return true;
    if (uid.startsWith('usr_test') || uid === 'usr_pi_uid_john_123' || uid === 'usr_pi_uid_mary_456') return true;
    if (uname === 'pipioneer_alex' || uname === 'alex_pi99' || uname === 'demo' || uname === 'guest' || uname === 'anonymous') return true;
    if (id === 'rev-1' || id === 'rev-2') return true;
    return false;
  };

  const isSeries = selectedContentType === 'series' || 'seasonsCount' in selectedContent;
  const inList = isInWatchlist(selectedContent.id);
  const isWatchlistPending = Boolean(watchlistPendingIds[selectedContent.id]);
  const activeWatchlistError = watchlistError?.contentId === selectedContent.id ? watchlistError : null;
  const isLiked = likedIds.includes(selectedContent.id);
  const liveContentItem = (isSeries ? seriesList : movies).find(item => item.id === selectedContent.id);
  const displayedLikesCount = Math.max(0, Number(liveContentItem?.likesCount ?? selectedContent.likesCount ?? 0) || 0);
  const isLikePending = Boolean(likingContentIds[selectedContent.id]);
  const [watchlistFeedback, setWatchlistFeedback] = useState<'added' | 'removed' | null>(null);

  useEffect(() => {
    setWatchlistFeedback(null);
    clearWatchlistError();
  }, [selectedContent.id, clearWatchlistError]);

  useEffect(() => {
    if (!watchlistFeedback) return;
    const timer = setTimeout(() => setWatchlistFeedback(null), 2800);
    return () => clearTimeout(timer);
  }, [watchlistFeedback]);

  const handleWatchlistToggle = async () => {
    if (isWatchlistPending) return;
    const wasInList = inList;
    setWatchlistFeedback(null);
    const nextInList = await toggleWatchlist(selectedContent.id, isSeries ? 'series' : 'movie');
    if (nextInList !== wasInList) {
      setWatchlistFeedback(nextInList ? 'added' : 'removed');
    }
  };

  // TV Series Seasons & Episodes state
  const [seasons, setSeasons] = useState<Season[]>([]);
  const [episodes, setEpisodes] = useState<Episode[]>([]);
  const [selectedSeasonNumber, setSelectedSeasonNumber] = useState<number | null>(null);
  const [loadingEpisodes, setLoadingEpisodes] = useState(false);

  // Reviews state
  const [reviews, setReviews] = useState<ContentRatingReview[]>([]);
  const [newRating, setNewRating] = useState<number>(9);
  const [newReviewText, setNewReviewText] = useState('');
  const [submittingReview, setSubmittingReview] = useState(false);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);

  // Replies state
  const [activeReplyReviewId, setActiveReplyReviewId] = useState<string | null>(null);
  const [replyTextMap, setReplyTextMap] = useState<Record<string, string>>({});
  const [submittingReplyId, setSubmittingReplyId] = useState<string | null>(null);
  const [replyNotices, setReplyNotices] = useState<Record<string, string>>({});

  // Share popup state
  const [showShareModal, setShowShareModal] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  // Trailer preview state
  const [showTrailerPreview, setShowTrailerPreview] = useState(false);

  // Fetch Series details, Likes, and Reviews
  useEffect(() => {
    refreshContentLikes(selectedContent.id);
    if (isSeries) {
      setLoadingEpisodes(true);
      const initialSeasonFromUrl = (() => {
        if (typeof window !== 'undefined') {
          const p = new URLSearchParams(window.location.search);
          const sn = p.get('season');
          if (sn) {
            const parsed = parseInt(sn, 10);
            if (!isNaN(parsed) && parsed > 0) return parsed;
          }
        }
        return null;
      })();
      if (initialSeasonFromUrl) {
        setSelectedSeasonNumber(initialSeasonFromUrl);
      } else {
        setSelectedSeasonNumber(null);
      }

      // Pre-populate if already attached to selectedContent
      let sList: Season[] = [];
      let eList: Episode[] = [];

      if (Array.isArray((selectedContent as any).seasons)) {
        sList = (selectedContent as any).seasons.filter((s: Season) => s.seriesId === selectedContent.id);
      }
      if (Array.isArray((selectedContent as any).episodes)) {
        eList = (selectedContent as any).episodes.filter((e: Episode) => e.seriesId === selectedContent.id);
      }

      if (sList.length > 0) setSeasons(sList);
      if (eList.length > 0) setEpisodes(eList);

      fetch(`/api/series/${selectedContent.id}`)
        .then(r => r.json())
        .then(data => {
          let fetchedSeasons: Season[] = [];
          let fetchedEpisodes: Episode[] = [];

          if (Array.isArray(data.seasons)) {
            fetchedSeasons = data.seasons.filter((sn: Season) => sn.seriesId === selectedContent.id);
          }
          if (Array.isArray(data.episodes)) {
            fetchedEpisodes = data.episodes.filter((ep: Episode) => ep.seriesId === selectedContent.id);
          }

          // Fallback: If seasons list is empty but episodes exist, infer seasons from episodes
          if (fetchedSeasons.length === 0 && fetchedEpisodes.length > 0) {
            const seasonNums = Array.from(new Set(fetchedEpisodes.map(e => e.seasonNumber || 1))).sort((a, b) => a - b);
            fetchedSeasons = seasonNums.map(num => ({
              id: `sn-${selectedContent.id}-${num}`,
              seriesId: selectedContent.id,
              seasonNumber: num,
              title: `Season ${num}`,
              episodesCount: fetchedEpisodes.filter(e => (e.seasonNumber || 1) === num).length
            }));
          } else if (fetchedSeasons.length === 0 && 'seasonsCount' in selectedContent && (selectedContent as TVSeries).seasonsCount) {
            const count = (selectedContent as TVSeries).seasonsCount || 1;
            fetchedSeasons = Array.from({ length: count }, (_, i) => ({
              id: `sn-${selectedContent.id}-${i + 1}`,
              seriesId: selectedContent.id,
              seasonNumber: i + 1,
              title: `Season ${i + 1}`,
              episodesCount: fetchedEpisodes.filter(e => (e.seasonNumber || 1) === (i + 1)).length
            }));
          }

          if (fetchedSeasons.length > 0) setSeasons(fetchedSeasons);
          if (fetchedEpisodes.length > 0) setEpisodes(fetchedEpisodes);
          setLoadingEpisodes(false);
        })
        .catch(() => setLoadingEpisodes(false));
    }

    // Fetch reviews from server API (sorted newest first)
    fetch(`/api/reviews/${selectedContent.id}`)
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data)) {
          const validReviews = data
            .filter(r => !isFakeReview(r))
            .map(r => ({
              ...r,
              replies: (Array.isArray(r.replies) ? r.replies : []).filter(rep => !isFakeReview(rep))
            }));
          setReviews(sortReviewsNewestFirst(validReviews));
        }
      })
      .catch(() => {});

    // Live sync from Firestore (reviews, review_replies, and likes)
    let unsubscribeReviews: (() => void) | null = null;
    let unsubscribeReplies: (() => void) | null = null;
    let unsubscribeLikes: (() => void) | null = null;
    try {
      const q = query(
        collection(db, 'reviews'),
        where('contentId', '==', selectedContent.id)
      );
      unsubscribeReviews = onSnapshot(q, (snapshot) => {
        if (!snapshot.empty) {
          const fsReviews: ContentRatingReview[] = [];
          snapshot.forEach(docSnap => {
            const d = docSnap.data() as ContentRatingReview;
            if (d && d.contentId === selectedContent.id && d.approved !== false && !isFakeReview(d)) {
              fsReviews.push({ ...d, id: docSnap.id });
            }
          });
          if (fsReviews.length > 0) {
            setReviews(prev => {
              const map = new Map<string, ContentRatingReview>();
              for (const r of prev) {
                if (!isFakeReview(r)) map.set(r.id, r);
              }
              for (const r of fsReviews) {
                const existing = map.get(r.id);
                const existingReplies = (existing?.replies || []).filter(rep => !isFakeReview(rep));
                const incomingReplies = (Array.isArray(r.replies) ? r.replies : []).filter(rep => !isFakeReview(rep));
                const replyMap = new Map<string, ReviewReply>();
                existingReplies.forEach(rp => replyMap.set(rp.id, rp));
                incomingReplies.forEach(rp => replyMap.set(rp.id, rp));
                map.set(r.id, {
                  ...existing,
                  ...r,
                  replies: Array.from(replyMap.values()).sort(
                    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
                  )
                });
              }
              return sortReviewsNewestFirst(Array.from(map.values()));
            });
          }
        }
      }, (err) => {
        console.warn('Notice listening to Firestore reviews:', err);
      });

      const qReplies = query(
        collection(db, 'review_replies'),
        where('contentId', '==', selectedContent.id)
      );
      unsubscribeReplies = onSnapshot(qReplies, (snapshot) => {
        if (!snapshot.empty) {
          const fsReplies: ReviewReply[] = [];
          snapshot.forEach(docSnap => {
            const d = docSnap.data() as ReviewReply;
            if (d && d.id && d.reviewId && !isFakeReview(d)) {
              fsReplies.push({ ...d, id: docSnap.id });
            }
          });
          if (fsReplies.length > 0) {
            setReviews(prev => {
              return prev.map(r => {
                const matching = fsReplies.filter(rp => rp.reviewId === r.id);
                if (matching.length === 0) return r;
                const replyMap = new Map<string, ReviewReply>();
                (r.replies || []).filter(rep => !isFakeReview(rep)).forEach(rp => replyMap.set(rp.id, rp));
                matching.forEach(rp => replyMap.set(rp.id, rp));
                return {
                  ...r,
                  replies: Array.from(replyMap.values()).sort(
                    (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
                  )
                };
              });
            });
          }
        }
      }, (err) => {
        console.warn('Notice listening to Firestore review replies:', err);
      });
      const qLikes = query(
        collection(db, 'likes'),
        where('contentId', '==', selectedContent.id)
      );
      let likesInitialDone = false;
      unsubscribeLikes = onSnapshot(qLikes, (snapshot) => {
        if (!likesInitialDone) {
          likesInitialDone = true;
          return;
        }
        if (snapshot.docChanges().length > 0) {
          refreshContentLikes(selectedContent.id);
        }
      }, () => {
        // fallback handled by server polling / AppContext
      });
    } catch {
      // offline / fallback
    }

    return () => {
      if (unsubscribeReviews) unsubscribeReviews();
      if (unsubscribeReplies) unsubscribeReplies();
      if (unsubscribeLikes) unsubscribeLikes();
    };
  }, [selectedContent.id, isSeries, refreshContentLikes]);

  // Filter episodes strictly for the selected TV series and selected season
  const currentSeasonObj = selectedSeasonNumber !== null
    ? (seasons.find(s => s.seasonNumber === selectedSeasonNumber) || null)
    : null;

  const currentSeasonEpisodes = selectedSeasonNumber !== null
    ? episodes
        .filter(ep => {
          if (ep.seriesId && ep.seriesId !== selectedContent.id) return false;
          if (currentSeasonObj?.id && ep.seasonId === currentSeasonObj.id) return true;
          return (ep.seasonNumber || 1) === selectedSeasonNumber;
        })
        .sort((a, b) => (a.episodeNumber || 0) - (b.episodeNumber || 0))
    : [];

  // Recommendation engine: find items with matching genres or language
  const allContent: (Movie | TVSeries)[] = Array.from(
    new Map(
      [...movies, ...seriesList]
        .filter(item => Boolean(item && item.id))
        .map(item => [item.id, item])
    ).values()
  );
  const selectedGenres = Array.isArray(selectedContent.genre) ? selectedContent.genre : (typeof selectedContent.genre === 'string' ? (selectedContent.genre as string).split(',').map(s => s.trim()).filter(Boolean) : []);
  const recommendations = allContent.filter(item => {
    if (item.id === selectedContent.id) return false;
    const itemGenres = Array.isArray(item.genre) ? item.genre : (typeof item.genre === 'string' ? (item.genre as string).split(',').map(s => s.trim()).filter(Boolean) : []);
    const commonGenres = itemGenres.filter(g => selectedGenres.includes(g));
    const sameLanguage = item.language === selectedContent.language;
    return commonGenres.length > 0 || sameLanguage;
  }).slice(0, 6);

  // Submit a review
  const handleReviewSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setReviewNotice(null);

    const pioneer = resolveActivePioneer(currentUser);
    if (!pioneer.isAuthenticated) {
      setReviewNotice('Please authenticate with Pi Network to submit a review.');
      return;
    }

    const trimmedText = newReviewText.trim();
    if (!trimmedText) return;

    setSubmittingReview(true);
    try {
      const res = await fetch('/api/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: pioneer.userId,
          username: pioneer.username,
          userImage: pioneer.profileImage,
          profileEmoji: pioneer.profileEmoji,
          contentId: selectedContent.id,
          rating: newRating,
          review: trimmedText
        })
      });
      const data = await res.json();
      if (data.success && data.review && !isFakeReview(data.review)) {
        // Also persist to Firestore directly for client-side resilience
        try {
          const revDocRef = doc(db, 'reviews', data.review.id);
          setDoc(revDocRef, {
            ...data.review,
            serverCreatedAt: serverTimestamp()
          }, { merge: true }).catch(() => {});
        } catch {
          // ignore
        }

        setReviews(prev => {
          const filtered = prev.filter(r => r.userId !== pioneer.userId && r.id !== data.review.id && !isFakeReview(r));
          return sortReviewsNewestFirst([data.review, ...filtered]);
        });
        setNewReviewText('');
        setReviewNotice(null);
        if (typeof data.averageRating === 'number') {
          selectedContent.rating = data.averageRating;
        }
        refreshContent();
      } else if (data.error) {
        setReviewNotice(data.error);
      }
    } catch (err) {
      console.error(err);
      setReviewNotice('Failed to post review. Please try again.');
    } finally {
      setSubmittingReview(false);
    }
  };

  // Submit a reply to a review
  const handleReplySubmit = async (e: React.FormEvent, reviewId: string) => {
    e.preventDefault();
    const pioneer = resolveActivePioneer(currentUser);
    if (!pioneer.isAuthenticated) {
      setReplyNotices(prev => ({ ...prev, [reviewId]: 'Please authenticate with Pi Network to reply.' }));
      return;
    }
    const text = (replyTextMap[reviewId] || '').trim();
    if (!text || submittingReplyId) return;

    setSubmittingReplyId(reviewId);
    try {
      const res = await fetch(`/api/reviews/${reviewId}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text,
          contentId: selectedContent.id,
          userId: pioneer.userId,
          username: pioneer.username,
          userImage: pioneer.profileImage,
          profileEmoji: pioneer.profileEmoji
        })
      });
      const data = await res.json();
      if (data.success && data.reply && !isFakeReview(data.reply)) {
        // Also persist to Firestore directly for client-side resilience
        try {
          const repDocRef = doc(db, 'review_replies', data.reply.id);
          setDoc(repDocRef, {
            ...data.reply,
            serverCreatedAt: serverTimestamp()
          }, { merge: true }).catch(() => {});

          const revDocRef = doc(db, 'reviews', reviewId);
          setDoc(revDocRef, {
            replies: arrayUnion(data.reply),
            serverUpdatedAt: serverTimestamp()
          }, { merge: true }).catch(() => {});
        } catch {
          // ignore
        }

        // Optimistically update local review state
        setReviews(prev => prev.map(r => {
          if (r.id !== reviewId) return r;
          const currentReplies = (r.replies || []).filter(rep => !isFakeReview(rep));
          if (currentReplies.some(x => x.id === data.reply.id)) return r;
          const updatedReplies = [...currentReplies, data.reply].sort(
            (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()
          );
          return { ...r, replies: updatedReplies };
        }));

        setReplyTextMap(prev => ({ ...prev, [reviewId]: '' }));
        setActiveReplyReviewId(null);
        setReplyNotices(prev => {
          const updated = { ...prev };
          delete updated[reviewId];
          return updated;
        });
      } else if (data.error) {
        setReplyNotices(prev => ({ ...prev, [reviewId]: data.error }));
      }
    } catch (err) {
      console.error('Failed submitting review reply:', err);
      setReplyNotices(prev => ({ ...prev, [reviewId]: 'Failed to send reply. Please try again.' }));
    } finally {
      setSubmittingReplyId(null);
    }
  };

  // Synchronize URL with active content and season so direct link or refresh works seamlessly
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const params = new URLSearchParams(window.location.search);
      params.set('content', selectedContent.id);
      if (selectedSeasonNumber) {
        params.set('season', String(selectedSeasonNumber));
      }
      safeReplaceState(`${window.location.pathname}?${params.toString()}`);
    } catch (e) {
      console.info('[ContentDetailsModal] Safe URL sync skip:', e);
    }

    return () => {
      safeClearContentParams();
    };
  }, [selectedContent.id, selectedSeasonNumber]);

  const shareDetails = buildSocialShareLinks({
    contentId: selectedContent.id,
    title: selectedContent.title,
    isSeries,
    seasonNumber: selectedSeasonNumber,
    seasonName: currentSeasonObj?.seasonName || currentSeasonObj?.title
  });
  const shareUrl = shareDetails.shareUrl;

  const handleCopyLink = async () => {
    const success = await copyToClipboard(shareUrl);
    if (success) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    }
  };

  return (
    <div className="fixed inset-0 z-50 overflow-y-auto bg-black/85 backdrop-blur-md flex justify-center p-0 sm:p-4 md:p-6 animate-fade-in">
      {/* Click outside backdrop */}
      <div className="fixed inset-0" onClick={closeDetails} />

      {/* Modal Card */}
      <div className="relative w-full max-w-5xl bg-[#0e1018] rounded-none sm:rounded-2xl border border-zinc-800/80 shadow-2xl overflow-hidden z-10 my-auto text-zinc-100">
        {/* Close Button */}
        <button
          onClick={closeDetails}
          className="absolute top-4 right-4 z-40 p-2.5 rounded-full bg-black/60 hover:bg-black text-white/80 hover:text-white border border-white/10 backdrop-blur-md transition shadow-lg"
          title="Close details"
        >
          <X className="w-5 h-5" />
        </button>

        {/* HERO SECTION IN MODAL */}
        <div className="relative w-full h-[360px] sm:h-[440px] overflow-hidden bg-zinc-950">
          <img
            src={selectedContent.backdrop || selectedContent.poster}
            alt={selectedContent.title}
            className="w-full h-full object-cover"
          />

          {/* Overlays */}
          <div className="absolute inset-0 bg-gradient-to-t from-[#0e1018] via-[#0e1018]/50 to-transparent" />
          <div className="absolute inset-0 bg-gradient-to-r from-[#0e1018] via-transparent to-transparent w-2/3" />

          {/* Hero Content on Backdrop */}
          <div className="absolute bottom-5 sm:bottom-6 left-5 sm:left-6 right-5 sm:right-6 flex flex-col items-start text-left justify-end gap-2.5 sm:gap-3 max-w-2xl sm:max-w-3xl z-20">
            {/* 1. Top metadata row: Movie/Series badge + VIP badge + year + rating + language + season count / duration */}
            <div className="flex flex-wrap items-center gap-2 text-xs font-semibold">
              {/* Movie/Series type badge */}
              <span className="bg-purple-600/30 text-purple-300 border border-purple-500/40 text-xs px-2.5 py-0.5 rounded-full font-semibold">
                {isSeries ? 'Series' : 'Movie'}
              </span>

              {/* VIP badge when applicable */}
              {selectedContent.isPremium && (
                <span className="bg-gradient-to-r from-amber-500 to-rose-500 text-black font-extrabold text-[10px] px-2 py-0.5 rounded shadow flex items-center gap-1">
                  <Sparkles className="w-3 h-3" />
                  PIFLIX+ VIP
                </span>
              )}

              {/* Year */}
              <span className="text-zinc-300 text-xs font-semibold">{selectedContent.year}</span>

              {/* Rating */}
              <div className="flex items-center gap-1 text-amber-400 font-bold bg-black/40 backdrop-blur-md px-2 py-0.5 rounded border border-white/10 text-xs">
                <Star className="w-3.5 h-3.5 fill-amber-400" />
                <span>{selectedContent.rating} / 10</span>
              </div>

              {/* Language */}
              <span className="text-zinc-400">•</span>
              <span className="text-zinc-300 text-xs">{selectedContent.language}</span>

              {/* Duration for movie */}
              {'duration' in selectedContent && Boolean((selectedContent as Movie).duration) && (
                <>
                  <span className="text-zinc-400">•</span>
                  <span className="flex items-center gap-1 text-zinc-300 text-xs">
                    <Clock className="w-3 h-3 text-zinc-400" />
                    {formatDuration((selectedContent as Movie).duration)}
                  </span>
                </>
              )}

              {/* Season count for series */}
              {isSeries && 'seasonsCount' in selectedContent && (
                <>
                  <span className="text-zinc-400">•</span>
                  <span className="text-purple-300 font-semibold text-xs">
                    {(selectedContent as TVSeries).seasonsCount} Season{(selectedContent as TVSeries).seasonsCount > 1 ? 's' : ''}
                  </span>
                </>
              )}
            </div>

            {/* 2. Secondary metadata: Quality (HD/4K) + age rating */}
            {(selectedContent.qualityBadge || selectedContent.ageClassification) && (
              <div className="flex items-center gap-1.5 text-xs">
                {selectedContent.qualityBadge && (
                  <span className="border border-white/20 text-zinc-300 text-[10px] font-bold px-1.5 py-0.5 rounded bg-black/30 backdrop-blur-sm">
                    {selectedContent.qualityBadge}
                  </span>
                )}
                {selectedContent.ageClassification && (
                  <span className="border border-white/20 text-zinc-300 text-[10px] font-bold px-1.5 py-0.5 rounded bg-black/30 backdrop-blur-sm">
                    {selectedContent.ageClassification}
                  </span>
                )}
              </div>
            )}

            {/* 3. Movie/Series title */}
            <h1 className="text-2xl sm:text-3xl md:text-4xl font-extrabold text-white tracking-tight drop-shadow-md text-left">
              {selectedContent.title}
            </h1>

            {/* 4. Genre tags */}
            {selectedGenres.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300 text-left">
                {selectedGenres.map((g, idx) => (
                  <span key={g} className="flex items-center gap-2">
                    <span className="bg-zinc-900/70 backdrop-blur-md px-2 py-0.5 rounded border border-zinc-700/60 text-zinc-300">
                      {g}
                    </span>
                    {idx < selectedGenres.length - 1 && <span className="text-zinc-600 hidden sm:inline">•</span>}
                  </span>
                ))}
              </div>
            )}

            {/* 5. Action buttons starting from LEFT */}
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 pt-1">
              {/* Watch Now / View Seasons button */}
              <button
                onClick={() => {
                  if (isSeries) {
                    setSelectedSeasonNumber(null);
                    const el = document.getElementById('seasons-section');
                    if (el) {
                      el.scrollIntoView({ behavior: 'smooth' });
                    }
                  } else {
                    playVideo(selectedContent);
                  }
                }}
                className="px-5 sm:px-6 py-2.5 sm:py-3 bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white font-bold rounded-xl text-xs sm:text-sm flex items-center gap-2 shadow-lg hover:scale-105 transition active:scale-95"
              >
                <Play className="w-4 h-4 fill-current" />
                <span>{isSeries ? 'View Seasons' : 'Watch Now'}</span>
              </button>

              {/* My List / add button */}
              <button
                type="button"
                onClick={handleWatchlistToggle}
                disabled={isWatchlistPending}
                aria-busy={isWatchlistPending}
                aria-pressed={inList}
                className={`px-3.5 sm:px-4 py-2.5 sm:py-3 bg-zinc-900/80 hover:bg-zinc-800 text-white font-semibold rounded-xl text-xs sm:text-sm border border-zinc-700/70 transition hover:scale-105 active:scale-95 flex items-center gap-1.5 backdrop-blur-md ${isWatchlistPending ? 'opacity-80 cursor-wait' : ''}`}
                title={inList ? 'In Watchlist' : 'Add to Watchlist'}
              >
                {isWatchlistPending ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
                    <span>{inList ? 'In Watchlist' : 'My List'}</span>
                  </>
                ) : inList ? (
                  <>
                    <Check className="w-4 h-4 text-emerald-400" />
                    <span>In Watchlist</span>
                  </>
                ) : (
                  <>
                    <Plus className="w-4 h-4" />
                    <span>My List</span>
                  </>
                )}
              </button>

              {/* Like / favorite button with real-time numerical count */}
              <button
                onClick={() => toggleLike(selectedContent.id)}
                disabled={isLikePending}
                aria-label={`Like (${displayedLikesCount})`}
                aria-pressed={isLiked}
                className={`px-3.5 sm:px-4 py-2.5 sm:py-3 bg-zinc-900/80 hover:bg-zinc-800 text-white font-semibold rounded-xl text-xs sm:text-sm border border-zinc-700/70 transition hover:scale-105 active:scale-95 flex items-center gap-1.5 backdrop-blur-md ${isLikePending ? 'opacity-75 cursor-wait' : ''}`}
                title={isLiked ? 'Unlike' : 'Like'}
              >
                <Heart className={`w-4 h-4 sm:w-5 sm:h-5 transition-transform ${isLiked ? 'fill-rose-500 text-rose-500 scale-105' : 'text-zinc-300'}`} />
                <span className="tabular-nums text-xs sm:text-sm font-semibold text-zinc-100">
                  {displayedLikesCount.toLocaleString()}
                </span>
              </button>

              {/* Share button */}
              <button
                onClick={() => setShowShareModal(prev => !prev)}
                className="p-2.5 sm:p-3 bg-zinc-900/80 hover:bg-zinc-800 text-white rounded-xl border border-zinc-700/70 transition hover:scale-105 backdrop-blur-md"
                title="Share"
              >
                <Share2 className="w-4 h-4 sm:w-5 sm:h-5 text-zinc-300" />
              </button>
            </div>

            {activeWatchlistError && (
              <div
                role="status"
                className="flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-lg border text-xs backdrop-blur-md bg-zinc-900/90 border-zinc-700/70 text-zinc-200"
              >
                <span className="flex-1">{activeWatchlistError.message}</span>
                <button
                  type="button"
                  onClick={clearWatchlistError}
                  className="p-0.5 transition text-zinc-400 hover:text-white"
                  aria-label="Dismiss My List notice"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {!activeWatchlistError && watchlistFeedback && (
              <div
                role="status"
                className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-black/75 border border-emerald-500/35 text-emerald-300 text-xs font-medium backdrop-blur-md"
              >
                <Check className="w-3.5 h-3.5 text-emerald-400" />
                <span>{watchlistFeedback === 'added' ? 'Added to My List' : 'Removed from My List'}</span>
              </div>
            )}
          </div>
        </div>

        {/* SHARE MODAL POPUP */}
        {showShareModal && (
          <div className="p-4 bg-zinc-900 border-b border-zinc-800 flex flex-wrap items-center justify-between gap-4 animate-fade-in">
            <div className="flex flex-wrap items-center gap-2.5 sm:gap-3 text-xs text-zinc-300">
              <span className="font-semibold text-white">
                Share {selectedSeasonNumber ? `${selectedContent.title} (Season ${selectedSeasonNumber})` : selectedContent.title}:
              </span>
              {/* WhatsApp */}
              <a
                href={shareDetails.whatsappUrl}
                target="_blank"
                rel="noreferrer"
                className="px-3 py-1.5 bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-300 border border-emerald-500/30 rounded-lg flex items-center gap-1.5 transition"
              >
                <MessageCircle className="w-3.5 h-3.5" />
                <span>WhatsApp</span>
              </a>
              {/* Telegram */}
              <a
                href={shareDetails.telegramUrl}
                target="_blank"
                rel="noreferrer"
                className="px-3 py-1.5 bg-sky-600/30 hover:bg-sky-600/50 text-sky-300 border border-sky-500/30 rounded-lg flex items-center gap-1.5 transition"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Telegram</span>
              </a>
              {/* X / Twitter */}
              <a
                href={shareDetails.twitterUrl}
                target="_blank"
                rel="noreferrer"
                className="px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-white border border-zinc-600 rounded-lg flex items-center gap-1.5 transition"
              >
                <span>X / Twitter</span>
              </a>
            </div>

            {/* Copy Link */}
            <button
              type="button"
              onClick={handleCopyLink}
              className="px-3 py-1.5 bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold rounded-lg flex items-center gap-1.5 transition shadow-sm active:scale-95"
            >
              <Copy className="w-3.5 h-3.5" />
              <span>{copiedLink ? 'Copied Link!' : 'Copy Link'}</span>
            </button>
          </div>
        )}

        {/* MODAL BODY */}
        <div className="p-6 md:p-8 space-y-8">
          {/* Main Info Grid */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-8">
            {/* Left 2 Cols: Synopsis & Details */}
            <div className="md:col-span-2 space-y-4">
              <h2 className="text-sm font-bold uppercase tracking-wider text-zinc-400">Synopsis</h2>
              <p className="text-zinc-200 text-sm sm:text-base leading-relaxed">
                {selectedContent.description}
              </p>

              {/* Genre Chips */}
              <div className="pt-2">
                <span className="text-xs font-semibold text-zinc-400 block mb-2">Genres:</span>
                <div className="flex flex-wrap gap-2">
                  {selectedGenres.map(g => (
                    <span
                      key={g}
                      className="px-3 py-1 bg-zinc-800/80 border border-zinc-700 text-zinc-300 text-xs rounded-lg font-medium"
                    >
                      {g}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Right 1 Col: Metadata & Cast Box */}
            <div className="bg-zinc-900/60 p-5 rounded-xl border border-zinc-800/80 space-y-3.5 text-xs">
              <div>
                <span className="text-zinc-500 block mb-0.5">Director</span>
                <span className="text-white font-semibold text-sm">{selectedContent.director}</span>
              </div>

              <div>
                <span className="text-zinc-500 block mb-0.5">Country & Origin</span>
                <span className="text-white font-semibold text-sm flex items-center gap-1.5">
                  <Globe className="w-3.5 h-3.5 text-purple-400" />
                  {selectedContent.country}
                </span>
              </div>

              <div>
                <span className="text-zinc-500 block mb-0.5">Starring Cast</span>
                <p className="text-zinc-300 leading-normal">
                  {selectedContent.cast?.join(', ')}
                </p>
              </div>

              {selectedContent.tags && selectedContent.tags.length > 0 && (
                <div>
                  <span className="text-zinc-500 block mb-1">Tags</span>
                  <div className="flex flex-wrap gap-1">
                    {selectedContent.tags.map(t => (
                      <span key={t} className="text-[10px] bg-zinc-800 text-zinc-400 px-1.5 py-0.5 rounded">
                        #{t}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* TV SERIES SEASONS & EPISODES SECTION */}
          {isSeries && (
            <div id="seasons-section" className="pt-6 border-t border-zinc-800/80 space-y-4">
              {selectedSeasonNumber === null ? (
                /* STEP 1 & 2: SEASONS SCREEN FOR THIS SPECIFIC TV SERIES */
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h2 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
                        <Tv className="w-5 h-5 text-purple-400" />
                        <span>Seasons</span>
                      </h2>
                      <p className="text-xs text-zinc-400 mt-0.5">
                        Select a season to view its episodes
                      </p>
                    </div>

                    <span className="text-xs font-semibold px-2.5 py-1 rounded-full bg-purple-950/70 border border-purple-500/30 text-purple-300">
                      {seasons.length} {seasons.length === 1 ? 'Season' : 'Seasons'} Available
                    </span>
                  </div>

                  {loadingEpisodes ? (
                    <div className="py-12 flex justify-center items-center gap-2 text-zinc-400 text-xs">
                      <div className="w-4 h-4 border-2 border-purple-500 border-t-transparent rounded-full animate-spin" />
                      <span>Loading seasons...</span>
                    </div>
                  ) : seasons.length === 0 ? (
                    <div className="py-8 text-center text-zinc-500 text-sm">
                      No seasons available for this series.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                      {seasons.map(sn => {
                        const count = episodes.filter(
                          ep => ep.seriesId === selectedContent.id && (ep.seasonNumber === sn.seasonNumber || (sn.id && ep.seasonId === sn.id))
                        ).length;
                        return (
                          <button
                            key={sn.id || sn.seasonNumber}
                            onClick={() => setSelectedSeasonNumber(sn.seasonNumber)}
                            className="group flex flex-col justify-between p-4 rounded-xl bg-zinc-900/60 hover:bg-purple-950/40 border border-zinc-800/80 hover:border-purple-500/60 text-left transition-all duration-200 hover:scale-[1.02] shadow-sm cursor-pointer"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="px-2.5 py-1 rounded-md bg-purple-950/80 border border-purple-500/40 text-xs font-extrabold text-purple-300">
                                {sn.seasonName || `Season ${sn.seasonNumber}`}
                              </span>
                              <div className="flex items-center gap-2">
                                <span className="text-xs text-zinc-400 group-hover:text-zinc-300 font-medium">
                                  {count > 0 ? `${count} ${count === 1 ? 'Episode' : 'Episodes'}` : `${sn.episodesCount || 0} Episodes`}
                                </span>
                                <span
                                  role="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedSeasonNumber(sn.seasonNumber);
                                    setShowShareModal(true);
                                  }}
                                  className="p-1 rounded bg-zinc-800/90 hover:bg-purple-600 text-zinc-400 hover:text-white transition cursor-pointer"
                                  title={`Share ${sn.seasonName || `Season ${sn.seasonNumber}`}`}
                                >
                                  <Share2 className="w-3.5 h-3.5" />
                                </span>
                              </div>
                            </div>

                            <div className="mt-3">
                              <h3 className="text-sm font-bold text-white group-hover:text-purple-200 line-clamp-1">
                                {sn.title || sn.seasonName || `Season ${sn.seasonNumber}`}
                              </h3>
                              <div className="mt-2.5 flex items-center gap-1.5 text-xs text-purple-400 font-semibold group-hover:text-purple-300">
                                <span>View Episodes</span>
                                <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
                              </div>
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                /* STEP 3: EPISODES LIST FOR THAT SPECIFIC TV SERIES + SEASON */
                <div id="episodes-section" className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-zinc-800/60">
                    <div className="flex items-center gap-3">
                      <button
                        onClick={() => setSelectedSeasonNumber(null)}
                        className="px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 hover:text-white text-xs font-semibold flex items-center gap-1.5 transition"
                      >
                        <ArrowLeft className="w-3.5 h-3.5" />
                        <span>All Seasons</span>
                      </button>

                      <div className="flex items-center gap-2">
                        <h2 className="text-sm font-bold text-white">
                          {currentSeasonObj?.seasonName || currentSeasonObj?.title || `Season ${selectedSeasonNumber}`}
                        </h2>
                        <span className="text-xs text-zinc-400">
                          ({currentSeasonEpisodes.length} {currentSeasonEpisodes.length === 1 ? 'Episode' : 'Episodes'})
                        </span>
                        <button
                          type="button"
                          onClick={() => setShowShareModal(true)}
                          className="px-2 py-0.5 bg-zinc-800/90 hover:bg-purple-600/40 border border-zinc-700/80 hover:border-purple-500/50 text-zinc-300 hover:text-white rounded-lg text-xs font-semibold flex items-center gap-1 transition ml-1"
                          title="Share this Season"
                        >
                          <Share2 className="w-3 h-3 text-purple-400" />
                          <span>Share Season</span>
                        </button>
                      </div>
                    </div>

                    {/* Quick Season Switcher if multiple seasons exist */}
                    {seasons.length > 1 && (
                      <div className="flex items-center gap-1.5">
                        {seasons.map(sn => (
                          <button
                            key={sn.id || sn.seasonNumber}
                            onClick={() => setSelectedSeasonNumber(sn.seasonNumber)}
                            className={`px-2.5 py-1 text-xs font-semibold rounded-md transition ${
                              selectedSeasonNumber === sn.seasonNumber
                                ? 'bg-purple-600 text-white'
                                : 'bg-zinc-900 text-zinc-400 hover:text-white border border-zinc-800'
                            }`}
                          >
                            {sn.seasonName || `Season ${sn.seasonNumber}`}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Episodes List for this season */}
                  <div className="space-y-2.5">
                    {currentSeasonEpisodes.length === 0 ? (
                      <div className="py-8 text-center text-zinc-500 text-sm">
                        No episodes found for this season.
                      </div>
                    ) : (
                      currentSeasonEpisodes.map(ep => (
                        <div
                          key={ep.id}
                          onClick={() => playVideo(selectedContent, ep)}
                          className="group/ep flex items-center justify-between gap-4 p-3.5 rounded-xl bg-zinc-900/40 hover:bg-zinc-800/60 border border-zinc-800/60 hover:border-purple-500/40 transition cursor-pointer"
                        >
                          <div className="flex items-center gap-3.5 min-w-0 flex-1">
                            <span className="shrink-0 px-2.5 py-1 rounded-md bg-purple-950/80 border border-purple-500/30 text-purple-300 font-extrabold text-xs">
                              Ep {ep.episodeNumber}
                            </span>
                            <div className="min-w-0 flex-1">
                              <h3 className="text-sm font-bold text-white group-hover/ep:text-purple-300 transition truncate">
                                {ep.title}
                              </h3>
                              {ep.description && (
                                <p className="text-xs text-zinc-400 line-clamp-1 leading-relaxed mt-0.5">
                                  {ep.description}
                                </p>
                              )}
                            </div>
                            {ep.duration ? (
                              <span className="shrink-0 text-xs font-medium text-zinc-400">
                                {formatDuration(ep.duration)}
                              </span>
                            ) : null}
                          </div>

                          {/* STEP 4: Play specific episode */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation();
                              playVideo(selectedContent, ep);
                            }}
                            className="shrink-0 px-4 py-2 bg-zinc-800 group-hover/ep:bg-purple-600 text-white text-xs font-semibold rounded-lg transition flex items-center gap-1.5"
                          >
                            <Play className="w-3.5 h-3.5 fill-current" />
                            <span>Play</span>
                          </button>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* USER REVIEWS & RATINGS SECTION */}
          <div className="pt-6 border-t border-zinc-800/80 space-y-4">
            <h2 className="text-lg font-bold text-white tracking-tight flex items-center gap-2">
              <span>Audience Reviews & Community Ratings</span>
              <span className="text-xs text-zinc-500 font-normal">
                ({reviews.length} {reviews.length === 1 ? 'review' : 'reviews'}{reviews.reduce((acc, r) => acc + (r.replies?.length || 0), 0) > 0 ? ` • ${reviews.reduce((acc, r) => acc + (r.replies?.length || 0), 0)} replies` : ''})
              </span>
            </h2>

            {/* Leave a review form */}
            <form onSubmit={handleReviewSubmit} className="bg-zinc-900/60 p-4 rounded-xl border border-zinc-800/80 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-zinc-300">Your Rating</span>
                <div className="flex items-center gap-1">
                  {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(star => (
                    <button
                      type="button"
                      key={star}
                      onClick={() => setNewRating(star)}
                      className={`text-xs px-1.5 py-0.5 rounded transition ${
                        newRating >= star ? 'text-amber-400 font-bold' : 'text-zinc-600 hover:text-zinc-400'
                      }`}
                    >
                      ★ {star}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Share your thoughts about this movie or series..."
                  value={newReviewText}
                  onChange={e => {
                    setNewReviewText(e.target.value);
                    if (reviewNotice) setReviewNotice(null);
                  }}
                  className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-2 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-purple-500"
                />
                <button
                  type="submit"
                  disabled={submittingReview || !newReviewText.trim()}
                  className="px-4 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition flex items-center gap-1.5 cursor-pointer"
                >
                  {submittingReview ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Send className="w-3.5 h-3.5" />
                  )}
                  <span>Post</span>
                </button>
              </div>

              {reviewNotice && (
                <p className="text-[11px] text-amber-400/90 font-medium pl-1">
                  {reviewNotice}
                </p>
              )}
            </form>

            {/* Reviews list */}
            <div className="space-y-3">
              {reviews.length === 0 ? (
                <div className="py-8 px-4 bg-zinc-900/30 rounded-xl border border-zinc-800/40 text-center space-y-1.5">
                  <MessageCircle className="w-7 h-7 text-zinc-600 mx-auto" />
                  <p className="text-xs font-medium text-zinc-400">No reviews yet.</p>
                  <p className="text-[11px] text-zinc-500">Be the first Pioneer to review this {isSeries ? 'series' : 'movie'}!</p>
                </div>
              ) : (
                reviews.map(r => (
                  <div key={r.id} className="p-3.5 bg-zinc-900/40 rounded-xl border border-zinc-800/60 space-y-2 text-xs">
                    {/* Review Header: User Info & Rating */}
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 min-w-0">
                        <UserAvatar
                          user={{
                            username: r.username,
                            profileImage: r.userImage,
                            profileEmoji: (r as any).profileEmoji || (r.userImage && !r.userImage.startsWith('http') && r.userImage.length <= 4 ? r.userImage : undefined)
                          }}
                          sizeClass="w-5 h-5"
                          textClass="text-[10px]"
                          isDark={true}
                        />
                        <span className="font-semibold text-white truncate">{r.username}</span>
                      </div>
                      <div className="flex items-center gap-1 text-amber-400 font-bold shrink-0">
                        <Star className="w-3 h-3 fill-amber-400" />
                        <span>{r.rating}/10</span>
                      </div>
                    </div>

                    {/* Review Content */}
                    <p className="text-zinc-300 leading-relaxed pl-7">{r.review}</p>

                    {/* Review Footer: Timestamp & Reply Action Button */}
                    <div className="pl-7 pt-0.5 flex items-center justify-between text-[10px] text-zinc-400">
                      <div className="flex items-center gap-1.5">
                        <span>{formatReviewDateTime(r.createdAt)}</span>
                        {r.updatedAt && (
                          <span className="text-zinc-500 text-[9px]">(edited)</span>
                        )}
                      </div>

                      {/* Reply Button */}
                      <button
                        type="button"
                        onClick={() => {
                          const pioneer = resolveActivePioneer(currentUser);
                          if (!pioneer.isAuthenticated) {
                            setReplyNotices(prev => ({ ...prev, [r.id]: 'Please authenticate with Pi Network to reply.' }));
                            return;
                          }
                          setActiveReplyReviewId(prev => prev === r.id ? null : r.id);
                        }}
                        className="flex items-center gap-1 px-2 py-0.5 rounded-md hover:bg-zinc-800 text-purple-400 hover:text-purple-300 transition font-medium cursor-pointer"
                        title={`Reply to ${r.username}`}
                      >
                        <Reply className="w-3 h-3" />
                        <span>Reply</span>
                        {r.replies && r.replies.length > 0 && (
                          <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-purple-900/60 text-purple-300 text-[9px] font-bold">
                            {r.replies.length}
                          </span>
                        )}
                      </button>
                    </div>

                    {replyNotices[r.id] && (
                      <p className="text-[11px] text-amber-400/90 font-medium pl-7 pt-1">
                        {replyNotices[r.id]}
                      </p>
                    )}

                    {/* Active Reply Input Field */}
                    {activeReplyReviewId === r.id && (
                      <div className="mt-2.5 pl-7 pt-2.5 border-t border-zinc-800/50">
                        <form onSubmit={(e) => handleReplySubmit(e, r.id)} className="space-y-2">
                          <div className="flex items-center justify-between text-[11px] text-zinc-400">
                            <span className="flex items-center gap-1 text-purple-300">
                              <CornerDownRight className="w-3 h-3" />
                              <span>Replying as <strong className="text-white">@{resolveActivePioneer(currentUser).username}</strong></span>
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveReplyReviewId(null);
                                setReplyNotices(prev => {
                                  const c = { ...prev };
                                  delete c[r.id];
                                  return c;
                                });
                              }}
                              className="text-zinc-500 hover:text-zinc-300 text-[10px] cursor-pointer"
                            >
                              Cancel
                            </button>
                          </div>

                          <div className="flex gap-2">
                            <input
                              type="text"
                              placeholder={`Reply to @${r.username}...`}
                              value={replyTextMap[r.id] || ''}
                              onChange={(e) => setReplyTextMap(prev => ({ ...prev, [r.id]: e.target.value }))}
                              maxLength={1000}
                              className="flex-1 bg-zinc-950 border border-zinc-800 rounded-lg px-3 py-1.5 text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-purple-500"
                              autoFocus
                            />
                            <button
                              type="submit"
                              disabled={submittingReplyId === r.id || !(replyTextMap[r.id] || '').trim()}
                              className="px-3.5 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition flex items-center gap-1 shrink-0 cursor-pointer"
                            >
                              {submittingReplyId === r.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <Send className="w-3 h-3" />
                              )}
                              <span>Send</span>
                            </button>
                          </div>
                        </form>
                      </div>
                    )}

                    {/* Threaded Replies List Underneath Parent Review */}
                    {r.replies && r.replies.length > 0 && (
                      <div className="mt-2.5 pl-4 sm:pl-7 space-y-2 border-l-2 border-purple-500/40 ml-2 sm:ml-3">
                        {r.replies.map(reply => (
                          <div
                            key={reply.id}
                            className="p-2.5 bg-zinc-950/70 rounded-lg border border-zinc-800/60 space-y-1 text-xs"
                          >
                            <div className="flex items-center justify-between">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <UserAvatar
                                  user={{
                                    username: reply.username,
                                    profileImage: reply.userImage,
                                    profileEmoji: reply.profileEmoji
                                  }}
                                  sizeClass="w-4 h-4"
                                  textClass="text-[9px]"
                                  isDark={true}
                                />
                                <span className="font-semibold text-purple-200 truncate text-[11px]">{reply.username}</span>
                                <span className="text-[9px] px-1 py-0.2 rounded bg-purple-950/80 text-purple-400 border border-purple-800/40 font-mono">
                                  Pioneer
                                </span>
                              </div>
                              <span className="text-[10px] text-zinc-500 shrink-0 ml-2">
                                {formatReviewDateTime(reply.createdAt)}
                              </span>
                            </div>
                            <p className="text-zinc-300 leading-relaxed pl-5 text-[11px]">
                              {reply.text}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>

          {/* YOU MAY ALSO LIKE / RECOMMENDATIONS */}
          {recommendations.length > 0 && (
            <div className="pt-6 border-t border-zinc-800/80 space-y-4">
              <h2 className="text-lg font-bold text-white tracking-tight">
                You May Also Like
              </h2>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-6 gap-3 sm:gap-4">
                {recommendations.map(rec => (
                  <MovieCard key={rec.id} content={rec} />
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export const ContentDetailsModal: React.FC = () => {
  const { selectedContent, activePlayingItem } = useApp();

  // If video player is actively playing or selectedContent is null, do not render modal
  if (!selectedContent || Boolean(activePlayingItem)) return null;

  return <ContentDetailsModalInner key={selectedContent.id} content={selectedContent} />;
};
