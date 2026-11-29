import React, { useEffect, useMemo } from 'react';
import { AppProvider, useApp } from './context/AppContext';
import { Navbar } from './components/Navbar';
import { HeroBanner } from './components/HeroBanner';
import { ContentRow } from './components/ContentRow';
import { ContentDetailsModal } from './components/ContentDetailsModal';
import { VideoPlayer } from './components/VideoPlayer';
import { PiPaymentModal } from './components/PiPaymentModal';
import { SubscriptionDetailsModal } from './components/SubscriptionDetailsModal';
import { MobileBottomNav } from './components/MobileBottomNav';
import { Footer } from './components/Footer';
import { SearchPage } from './components/SearchPage';
import { WatchlistPage } from './components/WatchlistPage';
import { PremiumPage } from './components/PremiumPage';
import { AdminDashboard } from './components/AdminDashboard';
import { NewsFeedPage } from './components/NewsFeedPage';
import { MovieCard } from './components/MovieCard';
import { Flame, Film, Tv, Sparkles, Compass, Star, TrendingUp, Play, Bell } from 'lucide-react';
import { Movie, TVSeries } from './types';
import { trackVisitorAccess } from './lib/visitorTracking';
import { ErrorBoundary } from './components/ErrorBoundary';
import { safeClearContentParams } from './lib/sharing';

const MainAppContent: React.FC = () => {
  const {
    activeTab,
    setActiveTab,
    movies,
    seriesList,
    settings,
    watchHistory,
    playVideo,
    openDetails,
    selectedContent,
    theme,
    currentUser,
    isAdmin
  } = useApp();

  const [contentUnavailable, setContentUnavailable] = React.useState(false);
  const [highlightedNewsPostId, setHighlightedNewsPostId] = React.useState<string | null>(null);
  const handledDeepLinkRef = React.useRef<string | null>(null);

  // News Feed Deep-Link Resolver (?tab=news&news=<postId> or ?news=<postId>)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const newsPostId = searchParams.get('news') || searchParams.get('newsPost');
      const tabParam = searchParams.get('tab');
      if (newsPostId) {
        setHighlightedNewsPostId(newsPostId);
        setActiveTab('news');
      } else if (tabParam === 'news') {
        setActiveTab('news');
      }
    } catch {
      // ignore URL parse issues
    }
  }, [setActiveTab]);

  // Public visitor analytics session recording (ignores admin sessions, deduplicates refreshes)
  useEffect(() => {
    trackVisitorAccess({
      user: currentUser,
      isAdmin,
      forceUpdate: false
    });
  }, [currentUser?.id, currentUser?.isPiUser, currentUser?.piUsername, isAdmin]);

  // Deep Link & Content-Specific Shared URL Resolver (Requirement 3)
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const searchParams = new URLSearchParams(window.location.search);
      const rawIdParam = searchParams.get('id');
      const isIdContentFormat = rawIdParam && (/^[ms]-[0-9a-zA-Z_-]+$/.test(rawIdParam) || rawIdParam.startsWith('m-') || rawIdParam.startsWith('s-'));
      const targetId = searchParams.get('content') || searchParams.get('series') || searchParams.get('movie') || (isIdContentFormat ? rawIdParam : null);
      if (!targetId) return;

      // Avoid duplicate work if already open or already evaluated
      if (selectedContent?.id === targetId || handledDeepLinkRef.current === targetId) return;

      // Check existing loaded catalog first
      const foundMovie = movies.find(m => m.id === targetId);
      if (foundMovie) {
        handledDeepLinkRef.current = targetId;
        openDetails(foundMovie, 'movie');
        return;
      }

      const foundSeries = seriesList.find(s => s.id === targetId);
      if (foundSeries) {
        handledDeepLinkRef.current = targetId;
        openDetails(foundSeries, 'series');
        return;
      }

      // If movies or series are available or once fetched, query API directly
      let isCancelled = false;
      Promise.all([
        fetch(`/api/movies/${targetId}`).then(r => (r.ok ? r.json() : null)).catch(() => null),
        fetch(`/api/series/${targetId}`).then(r => (r.ok ? r.json() : null)).catch(() => null)
      ]).then(([m, s]) => {
        if (isCancelled) return;
        handledDeepLinkRef.current = targetId;
        if (m && m.id) {
          openDetails(m, 'movie');
        } else if (s && s.id) {
          openDetails(s, 'series');
        } else if (movies.length > 0 || seriesList.length > 0) {
          setContentUnavailable(true);
        }
      }).catch((err) => {
        console.info('[DeepLink] Safe catch on query:', err);
      });

      return () => {
        isCancelled = true;
      };
    } catch (e) {
      console.info('[DeepLink] Safe resolver skip:', e);
    }
  }, [movies, seriesList, selectedContent?.id]);

  // Helper to resolve reliable item timestamp (updatedAt -> modifiedAt -> createdAt -> publishedAt)
  const getItemTimestamp = (item: any): number => {
    if (!item) return 0;
    const dateStr = item.updatedAt || item.modifiedAt || item.createdAt || item.publishedAt;
    if (!dateStr) return 0;
    const time = new Date(dateStr).getTime();
    return isNaN(time) ? 0 : time;
  };

  const uniqueAllContent = useMemo(() => {
    const map = new Map<string, Movie | TVSeries>();
    for (const item of [...movies, ...seriesList]) {
      if (item && item.id && !map.has(item.id)) {
        map.set(item.id, item);
      }
    }
    return Array.from(map.values());
  }, [movies, seriesList]);

  // Filter categories with newest and recently modified priority
  const latestReleases = useMemo(() => {
    return [...uniqueAllContent].sort((a, b) => {
      return getItemTimestamp(b) - getItemTimestamp(a);
    });
  }, [uniqueAllContent]);

  const sortedMovies = useMemo(() => {
    const map = new Map<string, Movie>();
    for (const m of movies) {
      if (m && m.id && !map.has(m.id)) map.set(m.id, m);
    }
    return Array.from(map.values()).sort((a, b) => getItemTimestamp(b) - getItemTimestamp(a));
  }, [movies]);

  const sortedSeries = useMemo(() => {
    const map = new Map<string, TVSeries>();
    for (const s of seriesList) {
      if (s && s.id && !map.has(s.id)) map.set(s.id, s);
    }
    return Array.from(map.values()).sort((a, b) => getItemTimestamp(b) - getItemTimestamp(a));
  }, [seriesList]);

  const trendingItems = useMemo(() => {
    const direct = uniqueAllContent.filter(item => item.isTrending);
    return direct.length > 0 ? direct : uniqueAllContent.slice(0, 10);
  }, [uniqueAllContent]);

  const actionSciFi = useMemo(() => {
    return sortedMovies.filter(m => {
      const gList = Array.isArray(m.genre) ? m.genre : (typeof m.genre === 'string' ? (m.genre as string).split(',').map(s => s.trim()).filter(Boolean) : []);
      return gList.some(g => /action|sci-fi|cyberpunk|martial|kung fu|adventure|thriller/i.test(g));
    });
  }, [sortedMovies]);

  const wildlifeNature = useMemo(() => {
    return sortedMovies.filter(m => {
      const gList = Array.isArray(m.genre) ? m.genre : (typeof m.genre === 'string' ? (m.genre as string).split(',').map(s => s.trim()).filter(Boolean) : []);
      return gList.some(g => /wildlife|nature|documentary|drama|crime/i.test(g));
    });
  }, [sortedMovies]);

  const topRated = useMemo(() => {
    return uniqueAllContent.filter(item => (item.rating || 0) >= 8.0);
  }, [uniqueAllContent]);

  const premiumExclusives = useMemo(() => {
    return uniqueAllContent.filter(item => item.isPremium || item.accessType === 'premium');
  }, [uniqueAllContent]);

  // Continue watching
  const continueWatchingItems = watchHistory
    .filter(h => h.progressSeconds > 10 && h.progressSeconds < (h.durationSeconds * 0.95))
    .slice(0, 5);

  const isDark = theme === 'dark';

  return (
    <div className={`min-h-screen ${isDark ? 'bg-[#0a0b12] text-zinc-100' : 'bg-[#f8fafc] text-slate-900'} flex flex-col font-['Plus_Jakarta_Sans'] selection:bg-purple-600 selection:text-white transition-colors duration-200`}>
      {/* Announcement Banner (from Admin settings) */}
      {settings.announcement && (
        <div className="w-full bg-gradient-to-r from-purple-700 via-pink-600 to-rose-600 text-white text-xs font-semibold py-2 px-4 text-center flex items-center justify-center gap-2 shadow-md relative z-30">
          <Bell className="w-3.5 h-3.5 animate-bounce" />
          <span>{settings.announcement}</span>
        </div>
      )}

      {/* Top Navbar */}
      <Navbar />

      {/* Main View Switcher */}
      <ErrorBoundary onReset={() => setActiveTab('home')}>
        <main className="flex-1 pb-16 md:pb-0">
        {/* VIEW 1: HOME FEED */}
        {activeTab === 'home' && (
          <div className="space-y-6">
            <HeroBanner />

            {/* Continue Watching Carousel if available */}
            {continueWatchingItems.length > 0 && (
              <div className="max-w-7xl mx-auto px-4 sm:px-5 md:px-6 lg:px-8 pt-4">
                <div className="flex items-center justify-between mb-3">
                  <h2 className={`text-base sm:text-lg font-bold flex items-center gap-2 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                    <Play className="w-4 h-4 text-purple-500 fill-current" />
                    <span>Continue Watching</span>
                  </h2>
                  <button
                    onClick={() => setActiveTab('watchlist')}
                    className="text-xs text-purple-500 hover:text-purple-600 font-semibold"
                  >
                    View All
                  </button>
                </div>

                <div className="flex gap-3 overflow-x-auto scrollbar-none pb-2">
                  {continueWatchingItems.map(h => {
                    const content = h.content || movies.find(m => m.id === h.contentId) || seriesList.find(s => s.id === h.contentId);
                    if (!content) return null;
                    const percent = Math.round((h.progressSeconds / h.durationSeconds) * 100);

                    return (
                      <div
                        key={h.id}
                        onClick={() => playVideo(content, h.episode, h.progressSeconds)}
                        className={`shrink-0 w-64 sm:w-72 rounded-xl overflow-hidden border hover:border-purple-500/60 cursor-pointer group transition ${
                          isDark ? 'bg-zinc-900 border-zinc-800' : 'bg-white border-slate-200 shadow-xs'
                        }`}
                      >
                        <div className="relative aspect-video bg-zinc-950">
                          <img
                            src={h.episode?.thumbnail || content.backdrop || content.poster}
                            alt={content.title}
                            className="w-full h-full object-cover group-hover:scale-105 transition"
                          />
                          <div className="absolute inset-0 bg-black/40 flex items-center justify-center opacity-0 group-hover:opacity-100 transition">
                            <Play className="w-8 h-8 text-white fill-current drop-shadow" />
                          </div>
                          <div className="absolute bottom-0 left-0 right-0 h-1.5 bg-black/60">
                            <div
                              className="h-full bg-gradient-to-r from-purple-500 to-pink-500"
                              style={{ width: `${percent}%` }}
                            />
                          </div>
                        </div>

                        <div className="p-3">
                          <h3 className={`text-xs font-bold truncate ${isDark ? 'text-white' : 'text-slate-900'}`}>{content.title}</h3>
                          <div className="flex items-center justify-between text-[10px] text-zinc-400 mt-1">
                            <span>{percent}% completed</span>
                            <span className="text-purple-500 font-semibold">Resume</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Category Rows & Content Covers Overview */}
            <ContentRow
              title="Latest Releases"
              items={latestReleases}
              icon={<Sparkles className="w-5 h-5 text-purple-500" />}
              onSeeAll={() => setActiveTab('movies')}
            />

            <ContentRow
              title="Trending"
              items={trendingItems}
              icon={<Flame className="w-5 h-5 text-amber-500" />}
              onSeeAll={() => setActiveTab('trending')}
            />

            <ContentRow
              title="Movies"
              items={sortedMovies}
              icon={<Film className="w-5 h-5 text-purple-500" />}
              onSeeAll={() => setActiveTab('movies')}
            />

            <ContentRow
              title="Series"
              items={sortedSeries}
              aspectRatio="backdrop"
              icon={<Tv className="w-5 h-5 text-pink-500" />}
              onSeeAll={() => setActiveTab('series')}
            />

            <ContentRow
              title="Action & Thrillers"
              items={actionSciFi}
              icon={<Compass className="w-5 h-5 text-sky-500" />}
              onSeeAll={() => setActiveTab('movies')}
            />

            <ContentRow
              title="VIP Pioneer Exclusives"
              items={premiumExclusives}
              icon={<Sparkles className="w-5 h-5 text-pink-500" />}
              onSeeAll={() => setActiveTab('premium')}
            />

            {wildlifeNature.length > 0 && (
              <ContentRow
                title="Documentaries & Nature"
                items={wildlifeNature}
                aspectRatio="backdrop"
                icon={<Film className="w-5 h-5 text-emerald-500" />}
                onSeeAll={() => setActiveTab('movies')}
              />
            )}

            <ContentRow
              title="Highest Rated Masterpieces (★ 8.0+)"
              items={topRated}
              icon={<Star className="w-5 h-5 text-amber-400 fill-amber-400" />}
              onSeeAll={() => setActiveTab('movies')}
            />
          </div>
        )}

        {/* VIEW 2: MOVIES BROWSER */}
        {activeTab === 'movies' && (
          <div className="max-w-7xl mx-auto px-4 sm:px-5 md:px-6 lg:px-8 py-6 sm:py-8 space-y-6 sm:space-y-8 animate-fade-in">
            <div className="space-y-2">
              <h1 className={`text-2xl sm:text-3xl font-black tracking-tight flex items-center gap-3 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                <Film className="w-7 h-7 text-purple-500" />
                <span>Movies</span>
              </h1>
              <p className={`text-xs ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
                Stream full-length cinematic blockbusters, sci-fi epics, action thrillers, and nature documentaries.
              </p>
            </div>

            {sortedMovies.length > 0 ? (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4 md:gap-4.5">
                {sortedMovies.filter(m => Boolean(m && m.id)).map(movie => (
                  <MovieCard key={movie.id} content={movie} />
                ))}
              </div>
            ) : (
              <div className="py-16 text-center space-y-3">
                <Film className="w-10 h-10 text-purple-500/40 mx-auto animate-pulse" />
                <p className={`text-sm font-semibold ${isDark ? 'text-zinc-400' : 'text-slate-600'}`}>Loading movies catalog...</p>
              </div>
            )}
          </div>
        )}

        {/* VIEW 3: SERIES BROWSER */}
        {activeTab === 'series' && (
          <div className="max-w-7xl mx-auto px-4 sm:px-5 md:px-6 lg:px-8 py-6 sm:py-8 space-y-6 sm:space-y-8 animate-fade-in">
            <div className="space-y-2">
              <h1 className={`text-2xl sm:text-3xl font-black tracking-tight flex items-center gap-3 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                <Tv className="w-7 h-7 text-pink-500" />
                <span>Series</span>
              </h1>
              <p className={`text-xs ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
                Binge multi-season narrative series with complete episodic streaming and skip-intro support.
              </p>
            </div>

            {sortedSeries.length > 0 ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
                {sortedSeries.filter(s => Boolean(s && s.id)).map(series => (
                  <div key={series.id} className="space-y-2">
                    <MovieCard content={series} aspectRatio="backdrop" />
                  </div>
                ))}
              </div>
            ) : (
              <div className="py-16 text-center space-y-3">
                <Tv className="w-10 h-10 text-pink-500/40 mx-auto animate-pulse" />
                <p className={`text-sm font-semibold ${isDark ? 'text-zinc-400' : 'text-slate-600'}`}>Loading series catalog...</p>
              </div>
            )}
          </div>
        )}

        {/* VIEW 4: TRENDING TOP 10 */}
        {activeTab === 'trending' && (
          <div className="max-w-7xl mx-auto px-4 sm:px-5 md:px-6 lg:px-8 py-6 sm:py-8 space-y-6 sm:space-y-8 animate-fade-in">
            <div className="space-y-2">
              <h1 className={`text-2xl sm:text-3xl font-black tracking-tight flex items-center gap-3 ${isDark ? 'text-white' : 'text-slate-900'}`}>
                <TrendingUp className="w-7 h-7 text-amber-500" />
                <span>Top 10 Trending Titles Today</span>
              </h1>
              <p className={`text-xs ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
                The most watched and talked-about movies and TV shows across the global Pi community this week.
              </p>
            </div>

            <div className="space-y-4">
              {uniqueAllContent
                .sort((a, b) => (b.viewsCount || 0) - (a.viewsCount || 0))
                .slice(0, 10)
                .map((item, idx) => (
                  <div
                    key={item.id}
                    className={`flex items-center gap-4 p-3.5 border rounded-2xl transition cursor-pointer group ${
                      isDark
                        ? 'bg-zinc-900/60 hover:bg-zinc-800/60 border-zinc-800'
                        : 'bg-white hover:bg-slate-50 border-slate-200 shadow-xs'
                    }`}
                    onClick={() => 'seasonsCount' in item ? openDetails(item, 'series') : playVideo(item)}
                  >
                    {/* Rank Badge with huge typographic number */}
                    <span className={`w-10 text-center font-black text-2xl sm:text-3xl transition font-['Outfit'] ${
                      isDark ? 'text-zinc-600 group-hover:text-purple-400' : 'text-slate-300 group-hover:text-purple-600'
                    }`}>
                      #{idx + 1}
                    </span>

                    <img
                      src={item.poster}
                      alt={item.title}
                      className="w-12 h-16 sm:w-16 sm:h-22 object-cover rounded-xl shrink-0 group-hover:scale-105 transition"
                    />

                    <div className="flex-1 min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <h3 className={`text-sm sm:text-base font-bold transition truncate ${
                          isDark ? 'text-white group-hover:text-purple-300' : 'text-slate-900 group-hover:text-purple-600'
                        }`}>
                          {item.title}
                        </h3>
                        {item.isPremium && (
                          <span className="bg-gradient-to-r from-amber-500 to-rose-500 text-black text-[9px] font-extrabold px-2 py-0.5 rounded">
                            VIP
                          </span>
                        )}
                      </div>
                      <div className={`flex items-center gap-3 text-xs ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
                        <span>{item.year}</span>
                        <span>•</span>
                        <span>{Array.isArray(item.genre) ? item.genre[0] : (item.genre || 'Feature')}</span>
                        <span>•</span>
                        <span className="text-amber-500 font-bold">★ {item.rating}</span>
                      </div>
                      <p className={`text-xs line-clamp-1 hidden sm:block ${isDark ? 'text-zinc-400' : 'text-slate-500'}`}>
                        {item.description}
                      </p>
                    </div>

                    <button className="px-4 py-2 bg-gradient-to-r from-purple-600 to-pink-600 hover:opacity-95 text-white text-xs font-bold rounded-xl shadow transition flex items-center gap-2 shrink-0">
                      <Play className="w-3.5 h-3.5 fill-current" />
                      <span className="hidden sm:inline">Watch Now</span>
                    </button>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* VIEW 5: SEARCH */}
        {activeTab === 'search' && <SearchPage />}

        {/* VIEW 6: WATCHLIST & LIBRARY */}
        {activeTab === 'watchlist' && <WatchlistPage />}

        {/* VIEW 7: PREMIUM SUBSCRIPTION */}
        {activeTab === 'premium' && <PremiumPage />}

        {/* VIEW 8: NEWS FEED & PIONEER COMMUNITY */}
        {activeTab === 'news' && (
          <NewsFeedPage
            highlightedPostId={highlightedNewsPostId}
            onClearHighlightedPost={() => setHighlightedNewsPostId(null)}
          />
        )}

        {/* VIEW 9: ADMIN CMS DASHBOARD */}
        {activeTab === 'admin' && <AdminDashboard />}
      </main>
      </ErrorBoundary>

      {/* Global Modals */}
      <ContentDetailsModal />
      <VideoPlayer />
      <PiPaymentModal />
      <SubscriptionDetailsModal />

      {/* Friendly Content Unavailable Modal (Requirement 3) */}
      {contentUnavailable && (
        <div className="fixed inset-0 z-[70] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 animate-fade-in select-none">
          <div className="relative w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-2xl p-6 sm:p-7 shadow-2xl text-center space-y-4">
            <div className="w-14 h-14 rounded-full bg-purple-500/10 border border-purple-500/20 text-purple-400 flex items-center justify-center mx-auto">
              <Film className="w-7 h-7" />
            </div>
            <div className="space-y-1.5">
              <h2 className="text-lg font-bold text-white tracking-tight">Content Unavailable</h2>
              <p className="text-xs text-zinc-400 leading-relaxed max-w-sm mx-auto">
                The requested movie or series is no longer available in the PiFlix+ catalog, or the link may be outdated.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setContentUnavailable(false);
                safeClearContentParams();
              }}
              className="w-full py-2.5 px-4 bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white font-bold text-xs rounded-xl transition shadow-lg active:scale-95"
            >
              Browse PiFlix+ Catalog
            </button>
          </div>
        </div>
      )}

      {/* Footer */}
      <Footer />

      {/* Mobile Bottom Bar */}
      <MobileBottomNav />
    </div>
  );
};

export default function App() {
  return (
    <ErrorBoundary fallbackTitle="PiFlix+ Temporary Display Notice">
      <AppProvider>
        <MainAppContent />
      </AppProvider>
    </ErrorBoundary>
  );
}
