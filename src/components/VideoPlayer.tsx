import React, { useState, useEffect, useRef, useMemo } from 'react';
import Hls from 'hls.js';
import { Play, Pause, Volume2, VolumeX, Maximize, Minimize, RotateCcw, RotateCw, SkipForward, ArrowLeft, Settings, Subtitles, ShieldAlert, Sparkles, ExternalLink, Zap, X, Crown, Check, Music } from 'lucide-react';
import { useApp } from '../context/AppContext';
import { resolveApiUrl } from '../lib/apiConfig';
import { Episode, Movie, TVSeries, AdData, User, SubtitleTrack } from '../types';
import { sampleAds } from '../data/mockData';
import { parseVTT, parseSRT, parseLRC, SubtitleCue, LyricLine } from '../lib/subtitleParser';

function formatTime(sec: number) {
  if (isNaN(sec)) return '00:00';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) {
    return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  }
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

/**
 * Determines whether a piece of content or specific episode is VIP Premium (Pi Network).
 * Free to Stream content returns false.
 */
export const isContentItemVIP = (content: Movie | TVSeries, episode?: Episode): boolean => {
  if (episode) {
    if ((episode as any).accessType === 'premium') return true;
    if ((episode as any).accessType === 'free') return false;
    if (typeof (episode as any).isPremium === 'boolean') return Boolean((episode as any).isPremium);
  }
  if (content.accessType === 'premium') return true;
  if (content.accessType === 'free') return false;
  return Boolean(content.isPremium);
};

/**
 * Checks whether the current user has an active, verified VIP subscription.
 * Handles role-based admin access, premium status, active plan, and authoritative expiration.
 */
export const isUserActiveVIP = (user: User | null | undefined): boolean => {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (!user.premiumStatus) return false;
  if (user.subscriptionPlan === 'free') return false;
  if (user.subscriptionExpiry) {
    const expTime = new Date(user.subscriptionExpiry).getTime();
    if (!isNaN(expTime) && expTime <= Date.now()) {
      return false; // Subscription expired
    }
  }
  return true;
};

// Session cache: persists actual playback seconds and next prompt threshold across re-renders and re-openings
const vipPlaybackCache = new Map<string, { actualSeconds: number; nextPromptSeconds: number }>();

/**
 * PiFlix+ VIP Subscription Prompt Interface (Requirements 4, 6, 7)
 */
interface VipSubscriptionPromptModalProps {
  onMaybeLater: () => void;
  onSubscribeNow: () => void;
  monthlyPricePi: number;
  annualPricePi: number;
  contentTitle: string;
}

const VipSubscriptionPromptModal: React.FC<VipSubscriptionPromptModalProps> = ({
  onMaybeLater,
  onSubscribeNow,
  monthlyPricePi,
  annualPricePi,
  contentTitle
}) => {
  return (
    <div className="absolute inset-0 z-50 bg-black/85 backdrop-blur-md flex items-center justify-center p-4 animate-fade-in select-none">
      <div className="relative w-full max-w-md bg-zinc-950/95 border border-purple-500/35 rounded-3xl p-6 sm:p-8 shadow-2xl text-center space-y-6">
        {/* Glow decoration */}
        <div className="absolute -top-10 -left-10 w-44 h-44 bg-purple-600/20 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute -bottom-10 -right-10 w-44 h-44 bg-pink-600/20 rounded-full blur-3xl pointer-events-none" />

        {/* VIP Halo Icon */}
        <div className="relative inline-flex p-3.5 rounded-2xl bg-gradient-to-br from-purple-600/30 via-pink-600/25 to-purple-950/50 border border-purple-500/40 text-purple-300 shadow-xl shadow-purple-950/50">
          <Sparkles className="w-8 h-8 text-amber-300 animate-pulse" />
        </div>

        <div className="space-y-2 relative">
          <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-purple-500/10 border border-purple-500/30 text-purple-300 text-[11px] font-bold uppercase tracking-wider">
            <Crown className="w-3.5 h-3.5 text-amber-300" />
            <span>VIP Premium Stream</span>
          </div>
          <h2 className="text-xl sm:text-2xl font-black text-white tracking-tight">
            Enjoy Unlimited VIP Entertainment
          </h2>
          <p className="text-xs sm:text-sm text-zinc-300 max-w-sm mx-auto leading-relaxed">
            You are enjoying VIP Premium content. Subscribe to VIP to continue watching without interruptions.
          </p>
        </div>

        {/* Feature Highlights */}
        <div className="bg-zinc-900/80 border border-zinc-800/80 rounded-2xl p-3.5 text-left text-xs text-zinc-300 space-y-2 relative">
          <div className="flex items-center gap-2">
            <span className="text-emerald-400 font-bold">✓</span>
            <span>Uninterrupted streaming for all VIP movies & series</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-emerald-400 font-bold">✓</span>
            <span>Access full seasons and new releases instantly</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-purple-400 font-bold">✓</span>
            <span>Decentralized streaming powered by Pi Network</span>
          </div>
        </div>

        {/* Plan Pricing */}
        <div className="flex items-center justify-center gap-2.5 text-xs relative">
          <div className="px-3 py-1.5 rounded-xl bg-purple-950/60 border border-purple-800/50 text-purple-200">
            Monthly: <span className="text-white font-bold">{monthlyPricePi} π</span>
          </div>
          <div className="px-3 py-1.5 rounded-xl bg-pink-950/60 border border-pink-800/50 text-pink-200">
            Annual: <span className="text-white font-bold">{annualPricePi} π</span> <span className="text-[10px] text-amber-300 font-bold uppercase ml-1">Best Value</span>
          </div>
        </div>

        {/* Two Clearly Labelled Functional Buttons */}
        <div className="flex flex-col sm:flex-row items-center gap-3 pt-2 relative">
          {/* Button A: Maybe Later */}
          <button
            type="button"
            onClick={onMaybeLater}
            className="w-full sm:flex-1 py-3 px-4 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 hover:text-white font-bold text-xs border border-zinc-700/80 transition shadow-md active:scale-95"
          >
            Maybe Later
          </button>

          {/* Button B: Subscribe Now */}
          <button
            type="button"
            onClick={onSubscribeNow}
            className="w-full sm:flex-1 py-3 px-4 rounded-xl bg-gradient-to-r from-purple-600 via-pink-600 to-purple-600 hover:from-purple-500 hover:to-pink-500 text-white font-black text-xs shadow-lg shadow-purple-900/50 transition flex items-center justify-center gap-2 active:scale-95 hover:scale-[1.02]"
          >
            <Sparkles className="w-4 h-4 text-amber-300" />
            <span>Subscribe Now</span>
          </button>
        </div>
      </div>
    </div>
  );
};

interface VideoPlayerInnerProps {
  activeItem: {
    content: Movie | TVSeries;
    episode?: Episode;
    initialSeek?: number;
  };
}

const VideoPlayerInner: React.FC<VideoPlayerInnerProps> = ({ activeItem }) => {
  const {
    closePlayer,
    currentUser,
    setCurrentUser,
    settings,
    recordProgress,
    playVideo,
    seriesList,
    openPiPayment,
    setActiveTab
  } = useApp();

  const { content, episode, initialSeek = 0 } = activeItem;
  const isSeries = 'seasonsCount' in content || Boolean(episode);

  // VIP Access & Content Classification (Requirements 1, 2, 8)
  const isVIP = isContentItemVIP(content, episode);
  const isVipUser = isUserActiveVIP(currentUser);
  const contentKey = `${content.id}_${episode?.id || 'main'}`;

  // Session-persisted playback tracking (Requirement 3)
  const initialCache = vipPlaybackCache.get(contentKey) || { actualSeconds: 0, nextPromptSeconds: 300 };
  const actualVipPlaybackSecondsRef = useRef<number>(initialCache.actualSeconds);
  const nextVipPromptThresholdRef = useRef<number>(initialCache.nextPromptSeconds);
  const [showVipPrompt, setShowVipPrompt] = useState(false);
  const wasPausedByVipPromptRef = useRef(false);
  const isSeekingRef = useRef(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const controlsTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Playback state
  const [isPlaying, setIsPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(initialSeek);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.9);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [showControls, setShowControls] = useState(true);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const [selectedQuality, setSelectedQuality] = useState('Auto');

  // Available subtitle and lyrics tracks for this movie / episode (memoized to prevent re-render cascades)
  const availableTracks: SubtitleTrack[] = useMemo(() => {
    if (episode && Array.isArray((episode as any).subtitles) && (episode as any).subtitles.length > 0) {
      return (episode as any).subtitles;
    }
    if (Array.isArray((content as any).subtitles)) {
      return (content as any).subtitles;
    }
    return [];
  }, [episode, content]);

  const subtitleTracks = useMemo(() => {
    return availableTracks.filter(t => t.kind !== 'lyrics' && t.format !== 'lrc');
  }, [availableTracks]);

  const lyricTracks = useMemo(() => {
    return availableTracks.filter(t => t.kind === 'lyrics' || t.format === 'lrc');
  }, [availableTracks]);

  // Initial subtitle track selection (preference -> default -> 'off')
  const [selectedSubtitleTrackId, setSelectedSubtitleTrackId] = useState<string>(() => {
    try {
      const savedLang = localStorage.getItem('piflix_pref_sub_lang');
      if (savedLang) {
        const match = subtitleTracks.find(t => t.langCode === savedLang || t.language.toLowerCase() === savedLang.toLowerCase());
        if (match) return match.id;
      }
    } catch {}
    const def = subtitleTracks.find(t => t.isDefault);
    return def ? def.id : (subtitleTracks.length > 0 ? subtitleTracks[0].id : 'off');
  });

  // Timed Lyrics track selection
  const [selectedLyricTrackId, setSelectedLyricTrackId] = useState<string>(() => {
    const def = lyricTracks.find(t => t.isDefault);
    return def ? def.id : 'off';
  });

  // Parsed cues, lyrics, and error states
  const [activeCues, setActiveCues] = useState<SubtitleCue[]>([]);
  const [activeLyrics, setActiveLyrics] = useState<LyricLine[]>([]);
  const [subtitleLoadError, setSubtitleLoadError] = useState<string | null>(null);

  // Derive active subtitle track and metadata
  const selectedSubTrack = useMemo(() => {
    return subtitleTracks.find(t => t.id === selectedSubtitleTrackId);
  }, [subtitleTracks, selectedSubtitleTrackId]);

  const selectedSubUrl = selectedSubTrack?.url;
  const selectedSubFormat = selectedSubTrack?.format;
  const selectedSubLangCode = selectedSubTrack?.langCode;

  // Derive active lyric track and metadata
  const selectedLyricTrack = useMemo(() => {
    return lyricTracks.find(t => t.id === selectedLyricTrackId);
  }, [lyricTracks, selectedLyricTrackId]);

  const selectedLyricUrl = selectedLyricTrack?.url;

  // Derive active subtitle cue text purely without setting state during playback
  const currentSubtitleText = useMemo(() => {
    if (selectedSubtitleTrackId === 'off' || activeCues.length === 0) return '';
    const activeCue = activeCues.find(c => currentTime >= c.start && currentTime <= c.end);
    return activeCue ? activeCue.text : '';
  }, [selectedSubtitleTrackId, activeCues, currentTime]);

  // Derive active lyric line purely without setting state during playback
  const currentLyricText = useMemo(() => {
    if (selectedLyricTrackId === 'off' || activeLyrics.length === 0) return '';
    for (let i = 0; i < activeLyrics.length; i++) {
      const line = activeLyrics[i];
      const nextLine = activeLyrics[i + 1];
      if (currentTime >= line.time) {
        if (!nextLine || currentTime < nextLine.time) {
          return line.text;
        }
      }
    }
    return '';
  }, [selectedLyricTrackId, activeLyrics, currentTime]);

  const [showSettingsMenu, setShowSettingsMenu] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [resumeNotification, setResumeNotification] = useState<string | null>(
    initialSeek > 10 ? `Resumed from ${formatTime(initialSeek)}` : null
  );

  // Ad Interstitial System State (only for free stream if configured)
  const [isAdPlaying, setIsAdPlaying] = useState(false);
  const [currentAd, setCurrentAd] = useState<AdData | null>(null);
  const [adSecondsLeft, setAdSecondsLeft] = useState(0);
  const [canSkipAd, setCanSkipAd] = useState(false);
  const [adSkipCountdown, setAdSkipCountdown] = useState(5);
  const lastAdWatchedPlaybackTime = useRef<number>(0);
  const adTriggerIntervalRef = useRef<number>(settings.adIntervalMinutes * 60);

  // Free watching limits in seconds (e.g. 5 minutes = 300s)
  const freeThresholdSec = (settings.freeViewingDurationMinutes || 5) * 60;
  const adIntervalSec = (settings.adIntervalMinutes || 2) * 60;

  // Determine raw video URL and resolve authoritative streaming origin across Web and Pi Browser (PiNet)
  const rawStreamUrl = episode?.hlsUrl || episode?.videoUrl || (content as Movie).hlsUrl || (content as Movie).videoUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4';
  const streamUrl = (typeof rawStreamUrl === 'string' && rawStreamUrl.startsWith('/'))
    ? resolveApiUrl(rawStreamUrl)
    : rawStreamUrl;

  // Extract YouTube ID if streamUrl is a YouTube link
  const extractYouTubeId = (url?: string): string | null => {
    if (!url || typeof url !== 'string') return null;
    const trimmed = url.trim();
    const patterns = [
      /(?:youtube\.com\/watch\?(?:.*&)?v=|youtu\.be\/|youtube\.com\/embed\/|youtube\.com\/v\/|youtube\.com\/shorts\/)([a-zA-Z0-9_-]{11})/,
      /^([a-zA-Z0-9_-]{11})$/
    ];
    for (const regex of patterns) {
      const match = trimmed.match(regex);
      if (match && match[1]) {
        return match[1];
      }
    }
    return null;
  };

  const youtubeId = extractYouTubeId(streamUrl);

  // Clear resume notification after 4 seconds
  useEffect(() => {
    if (resumeNotification) {
      const t = setTimeout(() => setResumeNotification(null), 4000);
      return () => clearTimeout(t);
    }
  }, [resumeNotification]);

  // Hls.js stream initialization
  useEffect(() => {
    if (youtubeId) {
      setIsLoading(false);
      setHasError(false);
      return;
    }

    const video = videoRef.current;
    if (!video) return;

    let hls: Hls | null = null;
    setIsLoading(true);
    setHasError(false);

    if (streamUrl.includes('.m3u8')) {
      if (Hls.isSupported()) {
        hls = new Hls({
          enableWorker: true,
          lowLatencyMode: true
        });
        hls.loadSource(streamUrl);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          setIsLoading(false);
          if (initialSeek > 0) {
            video.currentTime = initialSeek;
          }
          video.play().catch(() => setIsPlaying(false));
        });
        hls.on(Hls.Events.ERROR, (_, data) => {
          if (data.fatal) {
            console.warn('HLS fatal error, falling back to MP4 stream', data);
            hls?.destroy();
            video.src = (content as Movie).videoUrl || episode?.videoUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4';
            video.load();
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        // Native Safari/iOS HLS
        video.src = streamUrl;
        video.addEventListener('loadedmetadata', () => {
          setIsLoading(false);
          if (initialSeek > 0) video.currentTime = initialSeek;
          video.play().catch(() => setIsPlaying(false));
        });
      }
    } else {
      video.src = streamUrl;
      video.load();
      if (initialSeek > 0) {
        video.currentTime = initialSeek;
      }
      video
        .play()
        .then(() => {
          setIsLoading(false);
          setIsPlaying(true);
        })
        .catch(() => setIsPlaying(false));
    }

    return () => {
      if (hls) {
        hls.destroy();
      }
    };
  }, [streamUrl]);

  // Subtitle track retrieval, parsing, and caching (depends on stable primitive values)
  useEffect(() => {
    if (selectedSubtitleTrackId === 'off' || !selectedSubUrl) {
      setActiveCues([]);
      setSubtitleLoadError(null);
      return;
    }

    let isMounted = true;
    setSubtitleLoadError(null);

    fetch(resolveApiUrl(selectedSubUrl))
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then(text => {
        if (!isMounted) return;
        let cues: SubtitleCue[] = [];
        if (selectedSubFormat === 'srt') {
          cues = parseSRT(text);
        } else {
          cues = parseVTT(text);
        }
        setActiveCues(cues);
        if (selectedSubLangCode) {
          try {
            localStorage.setItem('piflix_pref_sub_lang', selectedSubLangCode);
          } catch {}
        }
      })
      .catch(err => {
        if (!isMounted) return;
        console.warn('Failed to load subtitle track:', err);
        setSubtitleLoadError('Unable to load subtitle file');
      });

    return () => {
      isMounted = false;
    };
  }, [selectedSubtitleTrackId, selectedSubUrl, selectedSubFormat, selectedSubLangCode]);

  // Timed Lyrics (.lrc) retrieval and parsing (depends on stable primitive values)
  useEffect(() => {
    if (selectedLyricTrackId === 'off' || !selectedLyricUrl) {
      setActiveLyrics([]);
      return;
    }

    let isMounted = true;
    fetch(resolveApiUrl(selectedLyricUrl))
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then(text => {
        if (!isMounted) return;
        const lyrics = parseLRC(text);
        setActiveLyrics(lyrics);
      })
      .catch(err => {
        if (!isMounted) return;
        console.warn('Failed to load lyrics track:', err);
      });

    return () => {
      isMounted = false;
    };
  }, [selectedLyricTrackId, selectedLyricUrl]);

  // Save progress periodically to backend
  useEffect(() => {
    const interval = setInterval(() => {
      if (videoRef.current && duration > 0 && !isAdPlaying) {
        const curr = videoRef.current.currentTime;
        recordProgress(
          content.id,
          isSeries ? 'series' : 'movie',
          curr,
          duration,
          episode?.id
        );
      }
    }, 5000);

    return () => clearInterval(interval);
  }, [content.id, duration, episode?.id, isAdPlaying]);

  // Authoritatively re-verify subscription with backend when playing VIP content (Requirement 2)
  useEffect(() => {
    if (isVIP && currentUser?.id && currentUser.role !== 'admin') {
      const params = new URLSearchParams();
      if (currentUser.id) params.set('userId', currentUser.id);
      if (currentUser.piUsername) params.set('piUsername', currentUser.piUsername);

      fetch(`/api/user/subscription?${params.toString()}`)
        .then(r => r.json())
        .then(data => {
          if (data && data.success && data.user) {
            setCurrentUser(prev => {
              if (
                prev.premiumStatus !== data.user.premiumStatus ||
                prev.subscriptionPlan !== data.user.subscriptionPlan ||
                prev.subscriptionExpiry !== data.user.subscriptionExpiry
              ) {
                return {
                  ...prev,
                  premiumStatus: data.user.premiumStatus,
                  subscriptionPlan: data.user.subscriptionPlan,
                  subscriptionExpiry: data.user.subscriptionExpiry
                };
              }
              return prev;
            });
          }
        })
        .catch(() => {});
    }
  }, [isVIP, currentUser?.id, currentUser?.piUsername]);

  // Section 3: Smart 5-Minute VIP Subscription Prompt Timer (Requirements 1, 2, 3)
  useEffect(() => {
    // Rule 1: Free to Stream content must never show a VIP subscription prompt
    // Rule 2: Active verified VIP users must never be interrupted
    if (!isVIP || isVipUser) {
      if (showVipPrompt) setShowVipPrompt(false);
      return;
    }

    const interval = setInterval(() => {
      // Must measure actual playback time, not wall clock time
      if (showVipPrompt) return;

      if (youtubeId) {
        // YouTube embed playback tracking when active in foreground
        if (document.visibilityState === 'visible') {
          actualVipPlaybackSecondsRef.current += 1;
          vipPlaybackCache.set(contentKey, {
            actualSeconds: actualVipPlaybackSecondsRef.current,
            nextPromptSeconds: nextVipPromptThresholdRef.current
          });

          if (actualVipPlaybackSecondsRef.current >= nextVipPromptThresholdRef.current) {
            setShowVipPrompt(true);
            wasPausedByVipPromptRef.current = true;
            nextVipPromptThresholdRef.current = actualVipPlaybackSecondsRef.current + 300;
            vipPlaybackCache.set(contentKey, {
              actualSeconds: actualVipPlaybackSecondsRef.current,
              nextPromptSeconds: nextVipPromptThresholdRef.current
            });
          }
        }
        return;
      }

      const video = videoRef.current;
      if (!video) return;

      // Start counting when video actually begins playing.
      // Pause timer when video is paused.
      // Do not count buffering time (readyState < 3, isLoading).
      // Do not count seeking time (isSeekingRef.current, video.seeking).
      // Do not count when player is closed or tab is hidden.
      const isActivelyStreaming = 
        !video.paused && 
        !video.ended && 
        !video.seeking && 
        !isSeekingRef.current &&
        video.readyState >= 3 && 
        !isLoading && 
        document.visibilityState === 'visible';

      if (isActivelyStreaming) {
        actualVipPlaybackSecondsRef.current += 1;
        
        // Persist accumulated actual playback seconds to session cache
        vipPlaybackCache.set(contentKey, {
          actualSeconds: actualVipPlaybackSecondsRef.current,
          nextPromptSeconds: nextVipPromptThresholdRef.current
        });

        // Pause playback and show VIP prompt when 5-minute threshold is reached
        if (actualVipPlaybackSecondsRef.current >= nextVipPromptThresholdRef.current) {
          video.pause();
          setIsPlaying(false);
          wasPausedByVipPromptRef.current = true;
          setShowVipPrompt(true);

          // Prepare next threshold (+300s of actual playback)
          nextVipPromptThresholdRef.current = actualVipPlaybackSecondsRef.current + 300;
          vipPlaybackCache.set(contentKey, {
            actualSeconds: actualVipPlaybackSecondsRef.current,
            nextPromptSeconds: nextVipPromptThresholdRef.current
          });
        }
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [isVIP, isVipUser, isLoading, showVipPrompt, contentKey, youtubeId]);

  // Section 6: Stop all VIP subscription pop-ups while VIP is active and auto-resume
  useEffect(() => {
    if (isVipUser && showVipPrompt) {
      setShowVipPrompt(false);
      if (wasPausedByVipPromptRef.current && videoRef.current) {
        wasPausedByVipPromptRef.current = false;
        videoRef.current.play().catch(() => {});
        setIsPlaying(true);
      }
    }
  }, [isVipUser, showVipPrompt]);

  // Button A: "Maybe Later"
  const handleMaybeLater = () => {
    setShowVipPrompt(false);
    wasPausedByVipPromptRef.current = false;

    // Schedule next prompt after another 5 minutes (300 seconds) of actual playback
    if (nextVipPromptThresholdRef.current <= actualVipPlaybackSecondsRef.current) {
      nextVipPromptThresholdRef.current = actualVipPlaybackSecondsRef.current + 300;
    }
    vipPlaybackCache.set(contentKey, {
      actualSeconds: actualVipPlaybackSecondsRef.current,
      nextPromptSeconds: nextVipPromptThresholdRef.current
    });

    // Resume video from the point where it was paused
    if (videoRef.current) {
      videoRef.current.play().catch(() => {});
      setIsPlaying(true);
    }
  };

  // Button B: "Subscribe Now"
  const handleSubscribeNow = () => {
    // Keep current playback position intact (video remains paused)
    openPiPayment('monthly');
  };

  // Check Ad interstitial requirement during playback (only for free stream if configured)
  const checkAdRequirement = (curTime: number) => {
    // VIP content is governed by VIP rules, not ad interstitials!
    if (isVIP) return;
    // If user is premium, completely bypass ads!
    if (currentUser.premiumStatus) return;
    if (isAdPlaying) return;

    // Rule:
    // 1. If curTime >= freeThresholdSec and lastAdWatchedPlaybackTime is 0: trigger first ad
    // 2. If curTime - lastAdWatchedPlaybackTime >= adIntervalSec: trigger recurrent ad
    const timeSinceLastAd = curTime - lastAdWatchedPlaybackTime.current;

    if (
      (lastAdWatchedPlaybackTime.current === 0 && curTime >= freeThresholdSec) ||
      (lastAdWatchedPlaybackTime.current > 0 && timeSinceLastAd >= adIntervalSec)
    ) {
      triggerAdInterstitial();
    }
  };

  const triggerAdInterstitial = () => {
    if (videoRef.current) {
      videoRef.current.pause();
      setIsPlaying(false);
    }
    const chosenAd = sampleAds[Math.floor(Math.random() * sampleAds.length)];
    setCurrentAd(chosenAd);
    setIsAdPlaying(true);
    setAdSecondsLeft(chosenAd.durationSec);
    setAdSkipCountdown(chosenAd.skipAfterSec);
    setCanSkipAd(false);

    // Send impression to API
    fetch('/api/ads/impression', { method: 'POST' }).catch(() => {});
  };

  // Ad countdown timer
  useEffect(() => {
    if (!isAdPlaying) return;
    const interval = setInterval(() => {
      setAdSecondsLeft(prev => {
        if (prev <= 1) {
          finishAd();
          return 0;
        }
        return prev - 1;
      });

      setAdSkipCountdown(prev => {
        if (prev <= 1) {
          setCanSkipAd(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);

    return () => clearInterval(interval);
  }, [isAdPlaying]);

  const finishAd = () => {
    setIsAdPlaying(false);
    setCurrentAd(null);
    if (videoRef.current) {
      lastAdWatchedPlaybackTime.current = videoRef.current.currentTime;
      videoRef.current.play().catch(() => {});
      setIsPlaying(true);
    }
  };

  // Control bar auto-hide
  const handleMouseMove = () => {
    setShowControls(true);
    if (controlsTimeoutRef.current) clearTimeout(controlsTimeoutRef.current);
    controlsTimeoutRef.current = setTimeout(() => {
      if (isPlaying && !isAdPlaying) {
        setShowControls(false);
        setShowSettingsMenu(false);
      }
    }, 3500);
  };

  const togglePlay = () => {
    if (isAdPlaying) return;
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play().catch(() => {});
      setIsPlaying(true);
    } else {
      video.pause();
      setIsPlaying(false);
    }
  };

  const seek = (seconds: number) => {
    if (!videoRef.current || isAdPlaying) return;
    const newTime = Math.max(0, Math.min(duration, videoRef.current.currentTime + seconds));
    videoRef.current.currentTime = newTime;
    setCurrentTime(newTime);
  };

  const handleProgressBarClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!videoRef.current || isAdPlaying || duration <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const pos = (e.clientX - rect.left) / rect.width;
    const target = pos * duration;
    videoRef.current.currentTime = target;
    setCurrentTime(target);
    checkAdRequirement(target);
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    const next = !isMuted;
    videoRef.current.muted = next;
    setIsMuted(next);
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value);
    setVolume(val);
    if (videoRef.current) {
      videoRef.current.volume = val;
      videoRef.current.muted = val === 0;
      setIsMuted(val === 0);
    }
  };

  const toggleFullscreen = () => {
    const container = containerRef.current;
    if (!container) return;
    if (!document.fullscreenElement) {
      container.requestFullscreen?.().catch(() => {});
      setIsFullscreen(true);
    } else {
      document.exitFullscreen?.().catch(() => {});
      setIsFullscreen(false);
    }
  };

  // Episode skip intro
  const skipIntroSec = episode?.skipIntroSec || 12;
  const isWithinIntroWindow = currentTime > 0 && currentTime < skipIntroSec;

  if (youtubeId) {
    return (
      <div
        ref={containerRef}
        className="fixed inset-0 z-[60] bg-black flex flex-col items-center justify-center select-none overflow-hidden"
      >
        {/* Top Header Navigation Bar */}
        <div className="absolute top-0 left-0 right-0 z-40 p-4 bg-gradient-to-b from-black/90 to-transparent flex items-center justify-between">
          <button
            onClick={closePlayer}
            className="flex items-center gap-2 px-3.5 py-2 rounded-xl bg-zinc-900/90 hover:bg-purple-600 text-white text-xs font-semibold border border-white/10 transition shadow-lg"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Back to PiFlix+</span>
          </button>

          <div className="text-center px-4">
            <h1 className="text-sm font-bold text-white truncate max-w-xs md:max-w-md">
              {content.title}
            </h1>
            <div className="flex items-center justify-center gap-2 mt-0.5">
              {episode && (
                <span className="text-xs text-purple-300 truncate">
                  Episode {episode.episodeNumber}: {episode.title}
                </span>
              )}
              {isVIP ? (
                isVipUser ? (
                  <span className="bg-gradient-to-r from-purple-500 to-pink-500 text-white text-[9px] font-extrabold px-2 py-0.5 rounded-full uppercase">
                    VIP Active
                  </span>
                ) : (
                  <span className="bg-purple-950/80 border border-purple-500/40 text-purple-300 text-[9px] font-bold px-2 py-0.5 rounded-full">
                    VIP Preview (5-Min Interval)
                  </span>
                )
              ) : (
                <span className="bg-purple-600 text-white font-bold text-[9px] px-2 py-0.5 rounded">
                  FREE
                </span>
              )}
            </div>
          </div>

          <button
            onClick={closePlayer}
            className="p-2.5 rounded-full bg-zinc-900/90 hover:bg-rose-600 text-white border border-white/10 transition shadow-lg"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* YouTube Responsive Embed */}
        <div className="w-full h-full pt-16 pb-3 px-3 flex items-center justify-center relative">
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&rel=0&modestbranding=1&playsinline=1`}
            title={content.title}
            className="w-full h-full max-w-6xl aspect-video rounded-xl shadow-2xl border border-zinc-800"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
          />
        </div>

        {/* VIP 5-Minute Prompt on YouTube embed */}
        {showVipPrompt && (
          <VipSubscriptionPromptModal
            onMaybeLater={handleMaybeLater}
            onSubscribeNow={handleSubscribeNow}
            monthlyPricePi={settings.monthlyPricePi}
            annualPricePi={settings.annualPricePi}
            contentTitle={content.title}
          />
        )}
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      onMouseMove={handleMouseMove}
      className="fixed inset-0 z-[60] bg-black flex items-center justify-center select-none overflow-hidden"
    >
      {/* Main Streaming Video Element */}
      <video
        ref={videoRef}
        playsInline
        poster={isLoading ? (content.backdrop || content.poster) : undefined}
        className="w-full h-full object-contain cursor-pointer relative z-10"
        onClick={togglePlay}
        onSeeking={() => { isSeekingRef.current = true; }}
        onSeeked={() => { isSeekingRef.current = false; }}
        onCanPlay={() => setIsLoading(false)}
        onLoadedData={() => setIsLoading(false)}
        onPlay={() => {
          setIsPlaying(true);
          setIsLoading(false);
        }}
        onPlaying={() => {
          setIsPlaying(true);
          setIsLoading(false);
        }}
        onTimeUpdate={() => {
          if (videoRef.current) {
            const cur = videoRef.current.currentTime;
            if (cur > 0 && isLoading) {
              setIsLoading(false);
            }
            setCurrentTime(cur);
            checkAdRequirement(cur);
          }
        }}
        onLoadedMetadata={() => {
          if (videoRef.current) {
            setDuration(videoRef.current.duration);
            setIsLoading(false);
          }
        }}
        onWaiting={() => setIsLoading(true)}
        onError={() => {
          setIsLoading(false);
          setHasError(true);
        }}
      />

      {/* Loading Cover Image & Spinner: visible ONLY while genuinely loading before video playback begins */}
      {isLoading && !hasError && !isAdPlaying && (
        <div className="absolute inset-0 z-20 pointer-events-none flex flex-col items-center justify-center bg-black overflow-hidden animate-fade-in">
          {(content.backdrop || content.poster) && (
            <img
              src={content.backdrop || content.poster}
              alt=""
              className="absolute inset-0 w-full h-full object-contain opacity-50 filter blur-xs"
            />
          )}
          <div className="relative z-10 flex flex-col items-center justify-center bg-black/70 backdrop-blur-md px-6 py-5 rounded-2xl border border-white/10 shadow-2xl">
            <div className="w-12 h-12 border-4 border-purple-500/20 border-t-purple-500 rounded-full animate-spin mb-3" />
            <p className="text-sm font-semibold text-white/90">Buffering PiFlix+ Stream...</p>
          </div>
        </div>
      )}

      {/* Playback Error Screen */}
      {hasError && (
        <div className="absolute inset-0 z-40 bg-[#0c0d14]/95 flex flex-col items-center justify-center p-6 text-center select-none">
          <ShieldAlert className="w-14 h-14 text-rose-500 mb-4" />
          <h2 className="text-xl font-bold text-white mb-2">Video Temporarily Unavailable</h2>
          <p className="text-xs sm:text-sm text-zinc-300 max-w-lg mb-6 leading-relaxed">
            Sorry, this video cannot be played right now. Please try again later.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              onClick={() => {
                setHasError(false);
                setIsLoading(true);
                const video = videoRef.current;
                if (video) {
                  const sep = streamUrl.includes('?') ? '&' : '?';
                  const retryUrl = `${streamUrl}${sep}retry=${Date.now()}`;
                  video.src = retryUrl;
                  video.load();
                  video.play().then(() => {
                    setIsLoading(false);
                    setIsPlaying(true);
                  }).catch(() => {
                    // Browser may block autoplay if not user-gestured yet
                  });
                }
              }}
              className="px-5 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white font-semibold rounded-lg text-sm transition active:scale-95"
            >
              Retry Stream
            </button>
            <button
              onClick={closePlayer}
              className="px-5 py-2.5 bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-semibold rounded-lg text-sm transition active:scale-95"
            >
              Exit Player
            </button>
          </div>
        </div>
      )}

      {/* Resume Notification Alert */}
      {resumeNotification && !isAdPlaying && (
        <div className="absolute top-20 left-8 z-30 bg-purple-900/80 backdrop-blur-md border border-purple-500/30 text-white text-xs px-4 py-2 rounded-full shadow-lg flex items-center gap-2 animate-fade-in">
          <Zap className="w-3.5 h-3.5 text-amber-400" />
          <span>{resumeNotification}</span>
        </div>
      )}

      {/* Skip Intro Button */}
      {isWithinIntroWindow && !isAdPlaying && (
        <button
          onClick={() => {
            if (videoRef.current) {
              videoRef.current.currentTime = skipIntroSec;
              setCurrentTime(skipIntroSec);
            }
          }}
          className="absolute bottom-20 xs:bottom-24 sm:bottom-28 right-4 sm:right-8 z-30 bg-white/10 hover:bg-white/20 backdrop-blur-md border border-white/20 text-white text-xs sm:text-sm font-semibold px-4 sm:px-5 py-2 sm:py-2.5 rounded-lg shadow-xl transition flex items-center gap-2 group active:scale-95"
        >
          <SkipForward className="w-3.5 h-3.5 sm:w-4 sm:h-4 text-purple-400 group-hover:translate-x-0.5 transition" />
          <span>Skip Intro</span>
        </button>
      )}

      {/* Demo helper badge: Quick trigger 5-minute VIP prompt (VIP content only) */}
      {isVIP && !isVipUser && !showVipPrompt && (
        <button
          onClick={() => {
            if (videoRef.current) {
              videoRef.current.pause();
              setIsPlaying(false);
            }
            wasPausedByVipPromptRef.current = true;
            setShowVipPrompt(true);
            nextVipPromptThresholdRef.current = actualVipPlaybackSecondsRef.current + 300;
            vipPlaybackCache.set(contentKey, {
              actualSeconds: actualVipPlaybackSecondsRef.current,
              nextPromptSeconds: nextVipPromptThresholdRef.current
            });
          }}
          title="Demo Feature: Instantly preview the 5-Minute VIP Subscription Prompt"
          className="absolute top-20 right-8 z-30 bg-purple-950/80 hover:bg-purple-900 text-purple-200 text-xs px-3 py-1.5 rounded-xl border border-purple-500/40 transition flex items-center gap-1.5 shadow-lg backdrop-blur-md"
        >
          <Sparkles className="w-3.5 h-3.5 text-amber-300 animate-pulse" />
          <span>Test 5-Min VIP Prompt</span>
        </button>
      )}

      {/* Synchronized Subtitle / CC Overlay */}
      {selectedSubtitleTrackId !== 'off' && currentSubtitleText && !isAdPlaying && (
        <div
          className={`absolute left-4 right-4 z-20 flex justify-center pointer-events-none transition-all duration-300 ${
            showControls ? 'bottom-20 sm:bottom-24' : 'bottom-6 sm:bottom-10'
          }`}
        >
          <div className="px-4 py-1.5 rounded-lg bg-black/85 backdrop-blur-xs text-white text-sm sm:text-base md:text-lg font-semibold tracking-wide text-center shadow-xl max-w-2xl border border-white/10 select-none">
            <p className="leading-snug drop-shadow-md whitespace-pre-line">{currentSubtitleText}</p>
          </div>
        </div>
      )}

      {/* Synchronized Timed Lyrics Overlay */}
      {selectedLyricTrackId !== 'off' && currentLyricText && !isAdPlaying && (
        <div
          className={`absolute left-4 right-4 z-20 flex justify-center pointer-events-none transition-all duration-300 ${
            showControls ? 'top-20 sm:top-24' : 'top-6 sm:top-10'
          }`}
        >
          <div className="flex items-center gap-2 px-4 py-2 rounded-2xl bg-black/85 backdrop-blur-md border border-amber-500/40 text-amber-300 shadow-2xl max-w-xl text-center select-none animate-fade-in">
            <Music className="w-4 h-4 text-amber-400 shrink-0 animate-pulse" />
            <span className="text-xs sm:text-sm font-bold tracking-wide">{currentLyricText}</span>
          </div>
        </div>
      )}

      {/* AD INTERSTITIAL SYSTEM OVERLAY (Section 12) */}
      {isAdPlaying && currentAd && (
        <div className="absolute inset-0 z-50 bg-black flex flex-col justify-between p-6 md:p-10 animate-fade-in">
          {/* Ad Top Bar */}
          <div className="flex items-center justify-between z-10">
            <div className="flex items-center gap-3">
              <span className="bg-amber-500 text-black font-extrabold text-[11px] px-2.5 py-1 rounded tracking-wider uppercase">
                Advertisement
              </span>
              <span className="text-white text-sm font-medium opacity-80">
                Sponsored by <strong className="text-white">{currentAd.brandName}</strong>
              </span>
            </div>

            <button
              onClick={() => openPiPayment('monthly')}
              className="bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 text-white text-xs font-semibold px-4 py-2 rounded-full flex items-center gap-2 shadow-lg transition"
            >
              <Sparkles className="w-3.5 h-3.5 text-amber-300" />
              <span>Go Premium with Pi — Remove Ads</span>
            </button>
          </div>

          {/* Ad Video / Content Visual */}
          <div className="relative my-auto w-full max-w-4xl mx-auto rounded-2xl overflow-hidden border border-zinc-800 bg-zinc-950 shadow-2xl">
            <video
              src={currentAd.videoUrl}
              autoPlay
              playsInline
              className="w-full max-h-[60vh] object-cover"
              onEnded={finishAd}
            />

            {/* Ad Banner Card inside */}
            <div className="p-5 bg-gradient-to-t from-zinc-950 via-zinc-950/90 to-transparent flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
              <div>
                <h3 className="text-lg font-bold text-white mb-1">{currentAd.title}</h3>
                <p className="text-xs text-zinc-400">Support free streaming on PiFlix+ by watching sponsored partner messages.</p>
              </div>

              <a
                href={currentAd.clickUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold rounded-lg transition"
              >
                <span>{currentAd.callToAction}</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>

          {/* Ad Bottom Controls: Countdown & Skip Button */}
          <div className="flex items-center justify-between z-10">
            <div className="text-xs text-zinc-400">
              Video resumes in: <span className="text-white font-bold text-sm ml-1">{adSecondsLeft}s</span>
            </div>

            {canSkipAd ? (
              <button
                onClick={finishAd}
                className="px-6 py-2.5 bg-white text-black hover:bg-zinc-200 font-bold text-sm rounded-lg shadow-xl transition flex items-center gap-2"
              >
                <span>Skip Ad & Continue Movie</span>
                <SkipForward className="w-4 h-4" />
              </button>
            ) : (
              <div className="px-5 py-2 bg-zinc-900/90 border border-zinc-700 text-zinc-400 text-xs rounded-lg">
                Skip in <strong className="text-white font-bold">{adSkipCountdown}s</strong>
              </div>
            )}
          </div>
        </div>
      )}

      {/* TOP HEADER CONTROLS */}
      <div
        className={`absolute top-0 left-0 right-0 z-30 px-3 sm:px-6 py-3 sm:py-6 pt-[max(0.75rem,env(safe-area-inset-top))] bg-gradient-to-b from-black/90 via-black/40 to-transparent transition-opacity duration-300 ${
          showControls && !isAdPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="flex items-center justify-between max-w-7xl mx-auto">
          <div className="flex items-center gap-2.5 sm:gap-4 min-w-0">
            <button
              onClick={closePlayer}
              className="p-2 sm:p-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white transition backdrop-blur-md shrink-0 active:scale-95"
              title="Back to Browse"
              aria-label="Back to Browse"
            >
              <ArrowLeft className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <h1 className="text-sm sm:text-lg md:text-xl font-bold text-white tracking-tight truncate max-w-[65vw] sm:max-w-none">
                {isSeries && episode ? `${content.title} — ${episode.title}` : content.title}
              </h1>
              <div className="flex items-center gap-2 text-xs text-zinc-400 mt-0.5">
                <span>{content.year}</span>
                <span>•</span>
                <span>{content.language}</span>
                <span>•</span>
                <span className="text-purple-400 font-semibold">{content.qualityBadge || '4K'}</span>
                {isVIP ? (
                  isVipUser ? (
                    <span className="bg-gradient-to-r from-purple-500 to-pink-500 text-white text-[10px] font-extrabold px-2.5 py-0.5 rounded-full uppercase ml-1 shadow-xs">
                      VIP Active
                    </span>
                  ) : (
                    <span className="bg-purple-950/80 border border-purple-500/40 text-purple-300 text-[10px] font-bold px-2.5 py-0.5 rounded-full ml-1">
                      VIP Preview (5-Min Interval)
                    </span>
                  )
                ) : (
                  <span className="bg-purple-600 text-white font-bold text-[10px] px-2 py-0.5 rounded ml-1">
                    FREE
                  </span>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* BOTTOM CONTROLS BAR */}
      <div
        className={`absolute bottom-0 left-0 right-0 z-30 px-3 sm:px-6 pb-3 sm:pb-6 pt-10 sm:pt-12 pb-[max(0.75rem,env(safe-area-inset-bottom))] bg-gradient-to-t from-black/95 via-black/60 to-transparent transition-opacity duration-300 ${
          showControls && !isAdPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="max-w-7xl mx-auto space-y-2 sm:space-y-3">
          {/* Progress / Seek Bar Row */}
          <div className="flex items-center gap-2.5 sm:gap-3 w-full">
            {/* Seek Bar */}
            <div
              onClick={handleProgressBarClick}
              className="group relative h-2 hover:h-2.5 sm:hover:h-3 flex-1 bg-white/20 rounded-full cursor-pointer transition-all flex items-center"
            >
              {/* Progress fill */}
              <div
                className="h-full bg-gradient-to-r from-purple-500 to-pink-500 rounded-full relative"
                style={{ width: `${duration > 0 ? (currentTime / duration) * 100 : 0}%` }}
              >
                <div className="absolute right-0 top-1/2 -translate-y-1/2 w-3.5 h-3.5 sm:w-4 sm:h-4 bg-white rounded-full shadow-md scale-100 sm:scale-0 sm:group-hover:scale-100 transition-transform" />
              </div>

              {/* Free watching threshold indicator marker */}
              {!currentUser.premiumStatus && freeThresholdSec < duration && (
                <div
                  title="Free watching threshold (Ad required after this)"
                  className="absolute top-0 bottom-0 w-1 bg-amber-400 rounded-full"
                  style={{ left: `${(freeThresholdSec / duration) * 100}%` }}
                />
              )}
            </div>

            {/* Playback time display on mobile (kept beside progress bar so bottom button controls are never crowded or pushed off-screen) */}
            <div className="sm:hidden text-[11px] text-zinc-300 font-medium tracking-tight font-mono shrink-0 select-none">
              <span>{formatTime(currentTime)}</span>
              <span className="mx-0.5 text-zinc-500">/</span>
              <span>{formatTime(duration)}</span>
            </div>
          </div>

          {/* Buttons Row */}
          <div className="flex items-center justify-between gap-1 sm:gap-2 pt-0.5 sm:pt-1">
            {/* Left Controls */}
            <div className="flex items-center gap-1 xs:gap-2 sm:gap-4 md:gap-5 text-white min-w-0">
              {/* Play / Pause */}
              <button
                onClick={togglePlay}
                className="p-1.5 sm:p-2 hover:text-purple-400 transition active:scale-95 shrink-0"
                title={isPlaying ? 'Pause' : 'Play'}
                aria-label={isPlaying ? 'Pause' : 'Play'}
              >
                {isPlaying ? <Pause className="w-5 h-5 sm:w-6 sm:h-6" /> : <Play className="w-5 h-5 sm:w-6 sm:h-6 fill-current" />}
              </button>

              {/* 10s Rewind (Replay) */}
              <button
                onClick={() => seek(-10)}
                className="p-1.5 sm:p-2 hover:text-purple-400 transition active:scale-95 shrink-0"
                title="Rewind / Replay 10 seconds"
                aria-label="Rewind / Replay 10 seconds"
              >
                <RotateCcw className="w-4 h-4 sm:w-5 sm:h-5" />
              </button>

              {/* 10s Forward */}
              <button
                onClick={() => seek(10)}
                className="p-1.5 sm:p-2 hover:text-purple-400 transition active:scale-95 shrink-0"
                title="Forward 10 seconds"
                aria-label="Forward 10 seconds"
              >
                <RotateCw className="w-4 h-4 sm:w-5 sm:h-5" />
              </button>

              {/* Volume */}
              <div className="flex items-center gap-1 sm:gap-2 group/vol shrink-0">
                <button
                  onClick={toggleMute}
                  className="p-1 sm:p-1.5 hover:text-purple-400 transition active:scale-95"
                  title={isMuted || volume === 0 ? 'Unmute' : 'Mute'}
                  aria-label={isMuted || volume === 0 ? 'Unmute' : 'Mute'}
                >
                  {isMuted || volume === 0 ? <VolumeX className="w-4 h-4 sm:w-5 sm:h-5" /> : <Volume2 className="w-4 h-4 sm:w-5 sm:h-5" />}
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  aria-label="Volume"
                  className="w-12 xs:w-16 md:w-20 accent-purple-500 h-1 cursor-pointer"
                />
              </div>

              {/* Time display (desktop / tablet layout) */}
              <div className="hidden sm:flex items-center text-xs text-zinc-300 font-medium tracking-wide font-mono shrink-0 select-none">
                <span>{formatTime(currentTime)}</span>
                <span className="mx-1 text-zinc-500">/</span>
                <span>{formatTime(duration)}</span>
              </div>
            </div>

            {/* Right Controls */}
            <div className="flex items-center gap-1 xs:gap-2 sm:gap-3 md:gap-4 text-white shrink-0">
              {/* Quick Subtitle / CC Toggle Button (when subtitles exist) */}
              {subtitleTracks.length > 0 && (
                <button
                  onClick={() => {
                    if (selectedSubtitleTrackId !== 'off') {
                      setSelectedSubtitleTrackId('off');
                    } else {
                      const def = subtitleTracks.find(t => t.isDefault) || subtitleTracks[0];
                      if (def) setSelectedSubtitleTrackId(def.id);
                    }
                  }}
                  className={`p-1.5 sm:p-2 transition active:scale-95 rounded-lg flex items-center gap-1 ${
                    selectedSubtitleTrackId !== 'off'
                      ? 'text-purple-400 bg-white/10'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                  title={selectedSubtitleTrackId !== 'off' ? 'Subtitles (CC) Active - Click to turn off' : 'Subtitles (CC) Off - Click to enable'}
                  aria-label="Toggle Subtitles"
                >
                  <Subtitles className="w-4 h-4 sm:w-5 sm:h-5" />
                  {selectedSubtitleTrackId !== 'off' && (
                    <span className="hidden md:inline text-[10px] font-bold font-mono px-1 py-0.2 rounded bg-purple-900/60 text-purple-300">
                      {subtitleTracks.find(t => t.id === selectedSubtitleTrackId)?.langCode.toUpperCase() || 'CC'}
                    </span>
                  )}
                </button>
              )}

              {/* Quick Lyrics Toggle Button (when lyrics exist) */}
              {lyricTracks.length > 0 && (
                <button
                  onClick={() => {
                    if (selectedLyricTrackId !== 'off') {
                      setSelectedLyricTrackId('off');
                    } else {
                      const def = lyricTracks.find(t => t.isDefault) || lyricTracks[0];
                      if (def) setSelectedLyricTrackId(def.id);
                    }
                  }}
                  className={`p-1.5 sm:p-2 transition active:scale-95 rounded-lg flex items-center gap-1 ${
                    selectedLyricTrackId !== 'off'
                      ? 'text-amber-400 bg-white/10'
                      : 'text-zinc-400 hover:text-white'
                  }`}
                  title={selectedLyricTrackId !== 'off' ? 'Timed Lyrics Active - Click to turn off' : 'Timed Lyrics Off - Click to enable'}
                  aria-label="Toggle Lyrics"
                >
                  <Music className="w-4 h-4 sm:w-5 sm:h-5" />
                </button>
              )}

              {/* Settings / Quality / Speed Menu Trigger */}
              <div className="relative">
                <button
                  onClick={() => setShowSettingsMenu(prev => !prev)}
                  className={`p-1.5 sm:p-2 transition active:scale-95 rounded-lg ${
                    showSettingsMenu ? 'text-purple-400 bg-white/10' : 'hover:text-purple-400'
                  }`}
                  title="Player Settings"
                  aria-label="Player Settings"
                >
                  <Settings className="w-4 h-4 sm:w-5 sm:h-5" />
                </button>

                {/* Settings Popup */}
                {showSettingsMenu && (
                  <div className="absolute bottom-12 right-0 w-64 sm:w-72 max-w-[calc(100vw-1.5rem)] bg-zinc-900/95 border border-zinc-700/80 backdrop-blur-md rounded-xl p-3 shadow-2xl text-xs space-y-3 z-50">
                    <div>
                      <span className="text-zinc-400 font-semibold block mb-1">Playback Quality</span>
                      <div className="grid grid-cols-4 gap-1">
                        {['Auto', '1080p', '720p', '4K'].map(q => (
                          <button
                            key={q}
                            onClick={() => setSelectedQuality(q)}
                            className={`py-1 rounded text-center font-medium transition ${
                              selectedQuality === q
                                ? 'bg-purple-600 text-white'
                                : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                            }`}
                          >
                            {q}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div>
                      <span className="text-zinc-400 font-semibold block mb-1">Playback Speed</span>
                      <div className="grid grid-cols-4 gap-1">
                        {[0.75, 1, 1.25, 1.5].map(s => (
                          <button
                            key={s}
                            onClick={() => {
                              setPlaybackSpeed(s);
                              if (videoRef.current) videoRef.current.playbackRate = s;
                            }}
                            className={`py-1 rounded text-center font-medium transition ${
                              playbackSpeed === s
                                ? 'bg-purple-600 text-white'
                                : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                            }`}
                          >
                            {s}x
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Subtitles / CC Dynamic Selection */}
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-zinc-400 font-semibold flex items-center gap-1.5">
                          <Subtitles className="w-3.5 h-3.5 text-purple-400" />
                          <span>Subtitles / CC</span>
                        </span>
                        {subtitleTracks.length > 0 && (
                          <span className="text-[10px] text-zinc-500 font-mono">
                            {subtitleTracks.length} available
                          </span>
                        )}
                      </div>

                      {subtitleLoadError && (
                        <div className="text-[10px] text-rose-400 bg-rose-950/40 border border-rose-900/50 rounded p-1 mb-1.5">
                          {subtitleLoadError}
                        </div>
                      )}

                      <div className="flex flex-col gap-1 max-h-36 overflow-y-auto scrollbar-thin">
                        <button
                          onClick={() => setSelectedSubtitleTrackId('off')}
                          className={`w-full py-1.5 px-2.5 rounded text-left text-xs font-medium transition flex items-center justify-between ${
                            selectedSubtitleTrackId === 'off'
                              ? 'bg-purple-600 text-white font-bold'
                              : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                          }`}
                        >
                          <span>Off</span>
                          {selectedSubtitleTrackId === 'off' && <Check className="w-3.5 h-3.5 shrink-0" />}
                        </button>

                        {subtitleTracks.map(track => {
                          const isSelected = selectedSubtitleTrackId === track.id;
                          return (
                            <button
                              key={track.id}
                              onClick={() => setSelectedSubtitleTrackId(track.id)}
                              className={`w-full py-1.5 px-2.5 rounded text-left text-xs font-medium transition flex items-center justify-between gap-1.5 ${
                                isSelected
                                  ? 'bg-purple-600 text-white font-bold'
                                  : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                              }`}
                            >
                              <span className="truncate">{track.label}</span>
                              <div className="flex items-center gap-1 shrink-0">
                                <span className={`text-[9px] uppercase px-1 rounded ${
                                  isSelected ? 'bg-black/30 text-purple-200' : 'bg-zinc-900 text-zinc-400'
                                }`}>
                                  {track.format}
                                </span>
                                {isSelected && <Check className="w-3.5 h-3.5" />}
                              </div>
                            </button>
                          );
                        })}

                        {subtitleTracks.length === 0 && (
                          <div className="text-zinc-500 text-[11px] py-1 px-1 italic text-center">
                            No subtitles uploaded for this title
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Timed Lyrics Selection (when available) */}
                    {lyricTracks.length > 0 && (
                      <div className="pt-2 border-t border-zinc-800">
                        <div className="flex items-center justify-between mb-1.5">
                          <span className="text-zinc-400 font-semibold flex items-center gap-1.5">
                            <Music className="w-3.5 h-3.5 text-amber-400" />
                            <span>Timed Lyrics</span>
                          </span>
                          <span className="text-[10px] text-amber-400 font-mono">
                            {lyricTracks.length} available
                          </span>
                        </div>

                        <div className="flex flex-col gap-1 max-h-28 overflow-y-auto scrollbar-thin">
                          <button
                            onClick={() => setSelectedLyricTrackId('off')}
                            className={`w-full py-1.5 px-2.5 rounded text-left text-xs font-medium transition flex items-center justify-between ${
                              selectedLyricTrackId === 'off'
                                ? 'bg-amber-600 text-white font-bold'
                                : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                            }`}
                          >
                            <span>Off</span>
                            {selectedLyricTrackId === 'off' && <Check className="w-3.5 h-3.5 shrink-0" />}
                          </button>

                          {lyricTracks.map(track => {
                            const isSelected = selectedLyricTrackId === track.id;
                            return (
                              <button
                                key={track.id}
                                onClick={() => setSelectedLyricTrackId(track.id)}
                                className={`w-full py-1.5 px-2.5 rounded text-left text-xs font-medium transition flex items-center justify-between gap-1.5 ${
                                  isSelected
                                    ? 'bg-amber-600 text-white font-bold'
                                    : 'bg-zinc-800 text-zinc-300 hover:bg-zinc-700'
                                }`}
                              >
                                <span className="truncate">{track.label}</span>
                                {isSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Fullscreen Toggle */}
              <button
                onClick={toggleFullscreen}
                className="p-1.5 sm:p-2 hover:text-purple-400 transition active:scale-95"
                title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                aria-label={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              >
                {isFullscreen ? <Minimize className="w-4 h-4 sm:w-5 sm:h-5" /> : <Maximize className="w-4 h-4 sm:w-5 sm:h-5" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* PiFlix+ 5-Minute VIP Subscription Prompt Modal (Requirements 3, 4, 6, 7) */}
      {showVipPrompt && (
        <VipSubscriptionPromptModal
          onMaybeLater={handleMaybeLater}
          onSubscribeNow={handleSubscribeNow}
          monthlyPricePi={settings.monthlyPricePi}
          annualPricePi={settings.annualPricePi}
          contentTitle={content.title}
        />
      )}
    </div>
  );
};

export const VideoPlayer: React.FC = () => {
  const { activePlayingItem } = useApp();

  if (!activePlayingItem) return null;

  return (
    <VideoPlayerInner
      key={activePlayingItem.content.id + (activePlayingItem.episode?.id || '')}
      activeItem={activePlayingItem}
    />
  );
};
