export type Role = 'admin' | 'user';
export type ContentType = 'movie' | 'series';
export type AgeClassification = 'All' | 'PG' | 'PG-13' | '16+' | '18+';

export interface User {
  id: string;
  username: string;
  email: string;
  profileImage: string;
  profileEmoji?: string;
  role: Role;
  premiumStatus: boolean;
  subscriptionPlan: 'free' | 'monthly' | 'annual';
  subscriptionExpiry?: string;
  piUsername?: string;
  piWalletAddress?: string;
  isPiUser?: boolean;
  piUserId?: string;
  createdAt: string;
  notificationSettings: {
    newMovies: boolean;
    newEpisodes: boolean;
    announcements: boolean;
    subscription: boolean;
  };
}

export type SubtitleFormat = 'vtt' | 'srt' | 'lrc';
export type TrackKind = 'subtitles' | 'captions' | 'lyrics';

export interface SubtitleTrack {
  id: string;
  label: string;
  language: string;
  langCode: string;
  url: string;
  format: SubtitleFormat;
  kind: TrackKind;
  isDefault?: boolean;
  contentId?: string;
  seriesId?: string;
  seasonId?: string;
  episodeId?: string;
  fileSize?: number;
  uploadedAt?: string;
}

export interface Movie {
  id: string;
  title: string;
  description: string;
  poster: string;
  backdrop: string;
  coverImageUrl?: string;
  trailerUrl: string;
  videoUrl: string;
  hlsUrl?: string;
  year: number;
  duration: number; // minutes
  genre: string[];
  language: string;
  country: string;
  director: string;
  cast: string[];
  rating: number; // 0 to 10
  ageClassification: AgeClassification;
  isPremium: boolean;
  accessType?: 'free' | 'premium';
  isFeatured: boolean;
  isTrending: boolean;
  isPublished: boolean;
  published?: boolean;
  qualityBadge: 'HD' | 'FHD' | '4K';
  viewsCount: number;
  likesCount: number;
  tags?: string[];
  subtitles?: SubtitleTrack[];
  createdAt: string;
  updatedAt: string;
}

export interface TVSeries {
  id: string;
  title: string;
  description: string;
  poster: string;
  backdrop: string;
  coverImageUrl?: string;
  trailerUrl: string;
  year: number;
  genre: string[];
  language: string;
  country: string;
  director: string;
  cast: string[];
  rating: number;
  ageClassification: AgeClassification;
  isPremium: boolean;
  accessType?: 'free' | 'premium';
  isFeatured: boolean;
  isTrending: boolean;
  isPublished: boolean;
  published?: boolean;
  qualityBadge: 'HD' | 'FHD' | '4K';
  viewsCount: number;
  likesCount: number;
  tags?: string[];
  seasonsCount: number;
  subtitles?: SubtitleTrack[];
  createdAt: string;
  updatedAt: string;
  seasons?: Season[];
  episodes?: Episode[];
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
  subtitles?: SubtitleTrack[];
  createdAt: string;
  updatedAt: string;
  seasonsCount?: number;
  seasons?: Season[];
  episodes?: {
    id: string;
    seriesId?: string;
    seasonId?: string;
    seasonNumber?: number;
    seasonName?: string;
    episodeNumber: number;
    title: string;
    description?: string;
    thumbnail?: string;
    videoUrl: string;
    duration?: number;
    skipIntroSec?: number;
    subtitles?: SubtitleTrack[];
  }[];
}

export interface Season {
  id: string;
  seriesId?: string;
  seasonNumber: number;
  seasonName?: string;
  title?: string;
  episodesCount?: number;
}

export interface Episode {
  id: string;
  seriesId: string;
  seasonId: string;
  seasonNumber?: number;
  seasonName?: string;
  episodeNumber: number;
  title: string;
  description: string;
  thumbnail: string;
  videoUrl: string;
  hlsUrl?: string;
  duration: number; // minutes
  skipIntroSec?: number;
  subtitles?: SubtitleTrack[];
  createdAt: string;
}

export interface WatchHistoryItem {
  id: string;
  userId: string;
  contentId: string;
  contentType: ContentType;
  episodeId?: string;
  progressSeconds: number;
  durationSeconds: number;
  completionPercentage: number;
  lastWatched: string;
}

export interface WatchlistItem {
  id: string;
  userId: string;
  contentId: string;
  contentType: ContentType;
  addedAt: string;
}

export interface LikedItem {
  id: string;
  userId: string;
  contentId: string;
  contentType: ContentType;
  likedAt: string;
}

export interface ReviewReply {
  id: string;
  reviewId: string; // parent comment / review ID
  contentId: string;
  userId: string;
  username: string;
  userImage?: string;
  profileEmoji?: string;
  text: string;
  createdAt: string;
  updatedAt?: string;
}

export interface ContentRatingReview {
  id: string;
  userId: string;
  username: string;
  userImage?: string;
  profileEmoji?: string;
  contentId: string;
  rating: number; // 1-10 or 1-5
  review?: string;
  createdAt: string;
  updatedAt?: string;
  approved: boolean;
  replies?: ReviewReply[];
}

export interface Subscription {
  id: string;
  userId: string;
  piUsername?: string;
  piUserId?: string;
  plan: 'monthly' | 'annual';
  pricePi: number;
  transactionId: string;
  paymentId?: string;
  paymentStatus?: 'pending' | 'approved' | 'completed' | 'failed' | 'cancelled';
  status: 'pending' | 'active' | 'expired' | 'cancelled';
  subscriptionStatus?: 'active' | 'expired' | 'cancelled' | 'pending';
  durationPurchased?: 'monthly' | 'yearly';
  purchaseDate?: string;
  startDate: string;
  startAt?: string;
  expiryDate: string;
  expiresAt?: string;
  expirationNotifiedAt?: string;
  expiryReminderNotifiedAt?: string;
  updatedAt?: string;
}

export interface PaymentRecord {
  id: string;
  userId: string;
  transactionId: string;
  amount: number;
  currency: 'Pi';
  status: 'pending' | 'approved' | 'completed' | 'failed' | 'cancelled';
  plan: 'monthly' | 'annual';
  piPaymentId?: string;
  createdAt: string;
}

export interface AppSettings {
  appName: string;
  tagline: string;
  logoUrl?: string;
  freeViewingDurationMinutes: number; // e.g. 5
  adIntervalMinutes: number; // e.g. 2
  monthlyPricePi: number; // e.g. 3.14
  annualPricePi: number; // e.g. 29.99
  heroSlideIntervalSec: number;
  announcement?: string;
  enableAds: boolean;
  termsContent?: string;
  privacyContent?: string;
  dmcaContent?: string;
  contactEmail?: string;
}

export interface AppNotification {
  id: string;
  userId: string; // 'all' or specific user id
  title: string;
  message: string;
  type: 'new_movie' | 'new_series' | 'new_episode' | 'premium' | 'announcement';
  contentId?: string;
  contentType?: 'movie' | 'series';
  coverImageUrl?: string;
  targetTab?: 'movies' | 'series' | 'premium' | 'home';
  createdAt: string;
  read: boolean;
  readBy?: string[];
  dismissedBy?: string[];
  metadata?: {
    plan?: string;
    duration?: string;
    amount?: number;
    [key: string]: any;
  };
}

export interface AdData {
  id: string;
  title: string;
  brandName: string;
  durationSec: number;
  skipAfterSec: number;
  videoUrl: string;
  clickUrl: string;
  callToAction: string;
  thumbnail: string;
}

export interface FilterOptions {
  searchQuery?: string;
  genre?: string;
  language?: string;
  year?: number;
  ratingMin?: number;
  country?: string;
  sortBy?: 'popular' | 'latest' | 'rating' | 'title';
  contentType?: 'all' | 'movie' | 'series';
}

export interface PlatformOverviewStats {
  totalUsers: number;
  activeUsers: number;
  totalMovies: number;
  totalTVSeries: number;
  totalEpisodes: number;
  totalViews: number;
  totalWatchTimeHours: number;
  premiumSubscribers: number;
  piRevenue: number;
  adViews: number;
}

export type VisitorTrafficSource = 'pi_browser' | 'external_web' | 'public_link';

export interface VisitorRecord {
  visitorId: string;
  source: VisitorTrafficSource;
  piUserId?: string;
  piUsername?: string;
  firstSeen: string;
  lastSeen: string;
  visitDates: string[];
  visitCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface VisitorAnalyticsMetrics {
  today: number;
  thisWeek: number;
  thisMonth: number;
  thisYear: number;
  totalVisitors: number;
}

export interface VisitorTrafficSources {
  piBrowser: number;
  externalWeb: number;
}

export interface RecentVisitorItem {
  visitorId: string;
  source: VisitorTrafficSource;
  piUsername?: string;
  firstSeen: string;
  lastSeen: string;
  visitCount: number;
}

export interface VisitorAnalyticsData {
  metrics: VisitorAnalyticsMetrics;
  trafficSources: VisitorTrafficSources;
  recentVisitors: RecentVisitorItem[];
  hourlyToday: Record<number, number>;
  serverTime: string;
}

export interface PublishedRelease {
  releaseId: string;
  revision: number;
  publishedAt: string;
  publishedBy?: string;
  counts: {
    movies: number;
    series: number;
    seasons: number;
    episodes: number;
  };
  movies: Movie[];
  series: TVSeries[];
  seasons: Season[];
  episodes: Episode[];
  deletedContentIds: string[];
}

export interface PublishedReleaseStatus {
  releaseId: string;
  revision: number;
  publishedAt: string;
  publishedBy?: string;
  counts: {
    movies: number;
    series: number;
    seasons: number;
    episodes: number;
  };
}

// ============================================================================
// PiFlix+ News Feed & Pioneer Community Types
// ============================================================================

export interface NewsMediaItem {
  id: string;
  type: 'image' | 'video';
  url: string;
  assetUrl?: string;
  filename?: string;
  originalName?: string;
  mimeType?: string;
  size?: number;
  durationSeconds?: number;
  storageType?: 'firebase_storage' | 'firestore_cloud' | 'persistent_storage' | 'external_url';
  sourceType?: 'device_upload' | 'external_url';
  provider?: 'device' | 'external_image' | 'youtube' | 'youtube_shorts' | 'vimeo' | 'direct_video';
  embedUrl?: string;
  externalId?: string;
  isShort?: boolean;
}

export type NewsPostStatus = 'draft' | 'published';

export interface NewsReply {
  id: string;
  postId: string;
  commentId: string;
  userId: string;
  username: string;
  userImage?: string;
  profileEmoji?: string;
  text: string;
  likesCount: number;
  likedByMe?: boolean;
  createdAt: string;
  updatedAt?: string;
}

export interface NewsComment {
  id: string;
  postId: string;
  userId: string;
  username: string;
  userImage?: string;
  profileEmoji?: string;
  text: string;
  likesCount: number;
  repliesCount: number;
  likedByMe?: boolean;
  createdAt: string;
  updatedAt?: string;
  replies?: NewsReply[];
}

export interface NewsLike {
  id: string;
  targetType: 'post' | 'comment' | 'reply';
  postId: string;
  targetId: string;
  commentId?: string;
  replyId?: string;
  userId: string;
  username: string;
  createdAt: string;
}

export interface NewsPost {
  id: string;
  title: string;
  contentHtml: string;
  plainText?: string;
  images: NewsMediaItem[];
  videos: NewsMediaItem[];
  authorId: string;
  authorName: string;
  authorRole: 'admin';
  status: NewsPostStatus;
  publishedAt?: string | null;
  createdAt: string;
  updatedAt: string;
  likesCount: number;
  commentsCount: number;
  likedByMe?: boolean;
}

export interface NewsPostTranslation {
  targetLanguageCode: string;
  targetLanguageName: string;
  detectedSourceLanguage: string;
  isSameLanguage: boolean;
  isRtl: boolean;
  translatedTitle: string;
  translatedContentHtml: string;
}
