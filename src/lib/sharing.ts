/**
 * PiFlix+ Official Content Sharing Helper
 * Base URL: https://apppiflixfat9963.pinet.com
 */

export const PIFLIX_PINET_BASE_URL = 'https://apppiflixfat9963.pinet.com';

export interface ShareOptions {
  contentId: string;
  title: string;
  isSeries?: boolean;
  seasonNumber?: number | null;
  seasonName?: string | null;
}

/**
 * Generates an official, content-specific PiNet share URL.
 * Preserves stable content ID and optional season identifier.
 */
export function buildPiNetShareUrl(contentId: string, seasonNumber?: number | null): string {
  const params = new URLSearchParams();
  params.set('content', contentId);
  if (seasonNumber !== undefined && seasonNumber !== null && seasonNumber > 0) {
    params.set('season', String(seasonNumber));
  }
  return `${PIFLIX_PINET_BASE_URL}?${params.toString()}`;
}

/**
 * Generates engaging, context-aware share titles for movies, series, and seasons.
 */
export function buildShareTitle(opts: ShareOptions): string {
  const { title, isSeries, seasonNumber, seasonName } = opts;
  if (isSeries && seasonNumber) {
    const sLabel = seasonName || `Season ${seasonNumber}`;
    return `Watch ${title} (${sLabel}) on PiFlix+`;
  }
  if (isSeries) {
    return `Watch series "${title}" on PiFlix+`;
  }
  return `Watch "${title}" on PiFlix+`;
}

/**
 * Generates social media share links (WhatsApp, Telegram, X/Twitter).
 */
export function buildSocialShareLinks(opts: ShareOptions) {
  const shareUrl = buildPiNetShareUrl(opts.contentId, opts.seasonNumber);
  const shareTitle = buildShareTitle(opts);

  const whatsappText = `${shareTitle} — Stream now on Pi Network: ${shareUrl}`;
  const whatsappUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(whatsappText)}`;

  const telegramText = `${shareTitle} — Streaming on PiFlix+`;
  const telegramUrl = `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(telegramText)}`;

  const twitterText = `Streaming ${opts.title}${opts.seasonNumber ? ` (Season ${opts.seasonNumber})` : ''} on PiFlix+ #PiNetwork #PiFlix #Crypto`;
  const twitterUrl = `https://twitter.com/intent/tweet?text=${encodeURIComponent(twitterText)}&url=${encodeURIComponent(shareUrl)}`;

  return {
    shareUrl,
    shareTitle,
    whatsappUrl,
    telegramUrl,
    twitterUrl
  };
}

/**
 * Reliable clipboard copy helper with fallback for webviews / iframes.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand
  }

  try {
    const textArea = document.createElement('textarea');
    textArea.value = text;
    textArea.style.position = 'fixed';
    textArea.style.left = '-9999px';
    textArea.style.top = '-9999px';
    textArea.setAttribute('readonly', '');
    document.body.appendChild(textArea);
    textArea.select();
    const successful = document.execCommand('copy');
    document.body.removeChild(textArea);
    return successful;
  } catch {
    return false;
  }
}

/**
 * Safely updates browser URL query parameters without throwing SecurityError / DOMException
 * in sandboxed iframes, Pi Browser webviews, or restricted environments.
 */
export function safeReplaceState(url: string): void {
  if (typeof window === 'undefined') return;
  try {
    if (window.history && typeof window.history.replaceState === 'function') {
      window.history.replaceState({}, '', url);
    }
  } catch (err) {
    // Suppress SecurityError / DOMException in sandboxed webviews
    console.info('[PiFlix Navigation] Safe replaceState skip:', err);
  }
}

export function safeClearContentParams(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('content');
    url.searchParams.delete('season');
    url.searchParams.delete('movie');
    url.searchParams.delete('series');
    safeReplaceState(url.pathname + (url.search ? url.search : ''));
  } catch (err) {
    console.info('[PiFlix Navigation] Safe clear content params skip:', err);
  }
}

export function safeClearNewsParams(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('news');
    url.searchParams.delete('newsPost');
    url.searchParams.delete('tab');
    safeReplaceState(url.pathname + (url.search ? url.search : ''));
  } catch (err) {
    console.info('[PiFlix Navigation] Safe clear news params skip:', err);
  }
}

export function isPiNetOrPiBrowserShareContext(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const ua = window.navigator?.userAgent || '';
    const host = window.location?.hostname || '';
    if (/PiBrowser/i.test(ua)) return true;
    if (host.includes('pinet.com') || host.includes('minepi.com')) return true;
    if (window.location?.search?.includes('pi=1')) return true;
    if ((window as any).PiBrowser || (window as any).PiNetworkBridge) return true;
    if (typeof document !== 'undefined' && document.referrer && /minepi\.com|pinet\.com/i.test(document.referrer)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Generates a direct share URL for a specific News post.
 * Uses the official PiFlix+ PiNet URL when inside Pi Browser / PiNet,
 * and the active web origin when browsing from the normal web app.
 */
export function buildNewsShareUrl(postId: string, forcePiNet?: boolean): string {
  const usePiNet = forcePiNet !== undefined ? forcePiNet : isPiNetOrPiBrowserShareContext();
  const baseOrigin = usePiNet
    ? PIFLIX_PINET_BASE_URL
    : (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : PIFLIX_PINET_BASE_URL);

  const params = new URLSearchParams();
  params.set('tab', 'news');
  params.set('news', postId);
  return `${baseOrigin.replace(/\/+$/, '')}?${params.toString()}`;
}

export interface NewsShareOptions {
  postId: string;
  title: string;
  excerpt?: string;
  forcePiNet?: boolean;
}

export function buildNewsSocialShareLinks(opts: NewsShareOptions) {
  const shareUrl = buildNewsShareUrl(opts.postId, opts.forcePiNet);
  const cleanTitle = (opts.title || 'PiFlix+ News Update').trim();
  const snippet = (opts.excerpt || '').trim().slice(0, 140);
  const shareText = snippet
    ? `${cleanTitle} — ${snippet}... Read on PiFlix+ News`
    : `${cleanTitle} — Read on PiFlix+ News`;

  const whatsappUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(`${shareText}: ${shareUrl}`)}`;
  const telegramUrl = `https://t.me/share/url?url=${encodeURIComponent(shareUrl)}&text=${encodeURIComponent(shareText)}`;
  const facebookUrl = `https://www.facebook.com/sharer/sharer.php?u=${encodeURIComponent(shareUrl)}`;
  const twitterUrl = `https://twitter.com/intent/tweet?text=${encodeURIComponent(`${cleanTitle} — PiFlix+ News #PiNetwork #PiFlix`)}&url=${encodeURIComponent(shareUrl)}`;

  return {
    shareUrl,
    shareText,
    whatsappUrl,
    telegramUrl,
    facebookUrl,
    twitterUrl
  };
}
