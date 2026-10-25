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

