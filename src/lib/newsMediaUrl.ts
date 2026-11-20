import { NewsMediaItem } from '../types';
import { resolveApiUrl } from './apiConfig';

export interface ParsedYouTubeUrl {
  videoId: string;
  isShort: boolean;
  provider: 'youtube' | 'youtube_shorts';
  canonicalUrl: string;
  embedUrl: string;
}

export interface ParsedVimeoUrl {
  videoId: string;
  provider: 'vimeo';
  canonicalUrl: string;
  embedUrl: string;
}

export type ResolvedNewsVideoPlayback =
  | {
      kind: 'iframe';
      provider: 'youtube' | 'youtube_shorts' | 'vimeo';
      isShort: boolean;
      embedUrl: string;
      externalWatchUrl: string;
      sourceLabel: string;
    }
  | {
      kind: 'video';
      provider: 'device' | 'direct_video';
      isShort: false;
      videoSrc: string;
      externalUrl?: string;
      sourceLabel: string;
    };

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;
const DIRECT_VIDEO_EXT_REGEX = /\.(mp4|webm|mov|m4v|ogv)(?:[?#].*)?$/i;
const SAFE_IMAGE_EXT_REGEX = /\.(jpe?g|png|webp|gif|avif|bmp)(?:[?#].*)?$/i;

export function normalizeHttpUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^www\./i.test(trimmed)) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

export function isSafeHttpOrHttpsUrl(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /^(javascript|data|vbscript|blob|file):/i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function isSafeMediaItemUrl(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/api/media/')) {
    return true;
  }
  return isSafeHttpOrHttpsUrl(trimmed);
}

export function resolveNewsMediaSrc(raw?: string): string {
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw.trim())) {
    return raw.trim();
  }
  return resolveApiUrl(raw);
}

export function parseYouTubeUrl(rawUrl: string): ParsedYouTubeUrl | null {
  const normalized = normalizeHttpUrl(rawUrl);
  if (!isSafeHttpOrHttpsUrl(normalized)) return null;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  let videoId = '';
  let isShort = false;

  if (host === 'youtu.be') {
    const seg = parsed.pathname.split('/').filter(Boolean)[0] || '';
    videoId = seg;
  } else if (
    host === 'youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'music.youtube.com' ||
    host === 'youtube-nocookie.com'
  ) {
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
      videoId = parsed.searchParams.get('v') || '';
    } else if (segments[0] === 'shorts' && segments[1]) {
      videoId = segments[1];
      isShort = true;
    } else if ((segments[0] === 'embed' || segments[0] === 'v' || segments[0] === 'live') && segments[1]) {
      videoId = segments[1];
    } else if (parsed.searchParams.get('v')) {
      videoId = parsed.searchParams.get('v') || '';
    }
  } else {
    return null;
  }

  if (!YOUTUBE_ID_REGEX.test(videoId)) {
    return null;
  }

  return {
    videoId,
    isShort,
    provider: isShort ? 'youtube_shorts' : 'youtube',
    canonicalUrl: isShort
      ? `https://www.youtube.com/shorts/${videoId}`
      : `https://www.youtube.com/watch?v=${videoId}`,
    embedUrl: `https://www.youtube.com/embed/${videoId}?rel=0&playsinline=1`
  };
}

export function parseVimeoUrl(rawUrl: string): ParsedVimeoUrl | null {
  const normalized = normalizeHttpUrl(rawUrl);
  if (!isSafeHttpOrHttpsUrl(normalized)) return null;

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'vimeo.com' && host !== 'player.vimeo.com') {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  let videoId = '';
  if (host === 'player.vimeo.com' && segments[0] === 'video' && /^\d+$/.test(segments[1] || '')) {
    videoId = segments[1];
  } else if (host === 'vimeo.com') {
    // Support vimeo.com/123456 or vimeo.com/channels/staffpicks/123456
    const numeric = [...segments].reverse().find((seg) => /^\d+$/.test(seg));
    if (numeric) videoId = numeric;
  }

  if (!videoId) return null;

  return {
    videoId,
    provider: 'vimeo',
    canonicalUrl: `https://vimeo.com/${videoId}`,
    embedUrl: `https://player.vimeo.com/video/${videoId}`
  };
}

export function hasDirectVideoExtension(urlStr: string): boolean {
  try {
    const parsed = new URL(normalizeHttpUrl(urlStr));
    return DIRECT_VIDEO_EXT_REGEX.test(parsed.pathname);
  } catch {
    return DIRECT_VIDEO_EXT_REGEX.test(urlStr);
  }
}

export function hasSupportedImageExtension(urlStr: string): boolean {
  try {
    const parsed = new URL(normalizeHttpUrl(urlStr));
    return SAFE_IMAGE_EXT_REGEX.test(parsed.pathname);
  } catch {
    return SAFE_IMAGE_EXT_REGEX.test(urlStr);
  }
}

export function extractFilenameFromUrl(urlStr: string, fallback: string): string {
  try {
    const parsed = new URL(normalizeHttpUrl(urlStr));
    const segs = parsed.pathname.split('/').filter(Boolean);
    const last = segs[segs.length - 1];
    if (last && last.length <= 100) {
      return decodeURIComponent(last);
    }
    return parsed.hostname || fallback;
  } catch {
    return fallback;
  }
}

export function isDeviceMediaItem(item: NewsMediaItem): boolean {
  if (item.sourceType === 'device_upload') return true;
  if (item.sourceType === 'external_url' || item.storageType === 'external_url') return false;
  return item.url.startsWith('/api/') || item.storageType === 'firebase_storage' || item.storageType === 'firestore_cloud' || item.storageType === 'persistent_storage';
}

export function getNewsMediaSourceBadge(item: NewsMediaItem): {
  label: string;
  isExternal: boolean;
} {
  if (isDeviceMediaItem(item)) {
    return { label: 'Device Upload', isExternal: false };
  }
  if (item.type === 'image') {
    return { label: 'Image URL', isExternal: true };
  }
  const yt = item.provider === 'youtube' || item.provider === 'youtube_shorts' ? null : parseYouTubeUrl(item.url);
  if (item.provider === 'youtube_shorts' || yt?.isShort || item.isShort) {
    return { label: 'YouTube Shorts', isExternal: true };
  }
  if (item.provider === 'youtube' || yt) {
    return { label: 'YouTube', isExternal: true };
  }
  if (item.provider === 'vimeo' || parseVimeoUrl(item.url)) {
    return { label: 'Vimeo', isExternal: true };
  }
  return { label: 'Video URL', isExternal: true };
}

export function getNewsVideoPlaybackConfig(vid: NewsMediaItem): ResolvedNewsVideoPlayback {
  // Always guard against YouTube / Vimeo webpage URLs being fed into <video src>
  const yt = parseYouTubeUrl(vid.url);
  if (vid.provider === 'youtube_shorts' || vid.provider === 'youtube' || yt) {
    const videoId = vid.externalId || yt?.videoId || '';
    const isShort = Boolean(vid.isShort || vid.provider === 'youtube_shorts' || yt?.isShort);
    const embedUrl =
      (vid.embedUrl && isSafeHttpOrHttpsUrl(vid.embedUrl) ? vid.embedUrl : '') ||
      (videoId ? `https://www.youtube.com/embed/${videoId}?rel=0&playsinline=1` : '');
    const externalWatchUrl =
      yt?.canonicalUrl ||
      (isSafeHttpOrHttpsUrl(vid.url)
        ? vid.url
        : videoId
        ? `https://www.youtube.com/watch?v=${videoId}`
        : '');

    if (embedUrl) {
      return {
        kind: 'iframe',
        provider: isShort ? 'youtube_shorts' : 'youtube',
        isShort,
        embedUrl,
        externalWatchUrl,
        sourceLabel: isShort ? 'YouTube Shorts' : 'YouTube'
      };
    }
  }

  const vimeo = parseVimeoUrl(vid.url);
  if (vid.provider === 'vimeo' || vimeo) {
    const videoId = vid.externalId || vimeo?.videoId || '';
    const embedUrl =
      (vid.embedUrl && isSafeHttpOrHttpsUrl(vid.embedUrl) ? vid.embedUrl : '') ||
      (videoId ? `https://player.vimeo.com/video/${videoId}` : '');
    if (embedUrl) {
      return {
        kind: 'iframe',
        provider: 'vimeo',
        isShort: false,
        embedUrl,
        externalWatchUrl: vimeo?.canonicalUrl || vid.url,
        sourceLabel: 'Vimeo'
      };
    }
  }

  const device = isDeviceMediaItem(vid);
  return {
    kind: 'video',
    provider: device ? 'device' : 'direct_video',
    isShort: false,
    videoSrc: resolveNewsMediaSrc(vid.url),
    externalUrl: !device && isSafeHttpOrHttpsUrl(vid.url) ? vid.url : undefined,
    sourceLabel: device ? 'Device Upload' : 'Video URL'
  };
}
