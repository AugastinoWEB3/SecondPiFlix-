/**
 * Safe HTML Sanitizer & Text Extractor for Admin-authored Rich Text News Articles.
 * Allows clean formatting tags (paragraphs, headings, bold, italic, underline,
 * lists, alignment, safe http/https links) while stripping scripts and event handlers.
 */

const ALLOWED_TAGS = new Set([
  'p',
  'br',
  'h1',
  'h2',
  'h3',
  'h4',
  'strong',
  'b',
  'em',
  'i',
  'u',
  'ul',
  'ol',
  'li',
  'blockquote',
  'a',
  'div',
  'span'
]);

const ALLOWED_TEXT_ALIGN = new Set(['left', 'center', 'right', 'justify']);

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return true;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) return true;
  return false;
}

/**
 * Sanitizes rich HTML both on client (DOMParser) and server/SSR (regex fallback)
 * so raw dangerous HTML/scripts can never execute and raw HTML tags aren't leaked.
 */
export function sanitizeNewsHtml(rawHtml: string): string {
  if (!rawHtml || typeof rawHtml !== 'string') return '';

  // Browser DOMParser path (exact tree sanitization)
  if (typeof window !== 'undefined' && typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(`<div>${rawHtml}</div>`, 'text/html');
      const root = doc.body.firstElementChild;
      if (!root) return '';

      const cleanNode = (node: Node): string => {
        if (node.nodeType === Node.TEXT_NODE) {
          return escapeHtml(node.textContent || '');
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
          return '';
        }

        const el = node as HTMLElement;
        const tag = el.tagName.toLowerCase();

        // Completely drop script/style/iframe/object/svg elements and their contents
        if (['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript', 'form', 'input', 'button'].includes(tag)) {
          return '';
        }

        const childrenHtml = Array.from(el.childNodes).map(cleanNode).join('');

        if (!ALLOWED_TAGS.has(tag)) {
          return childrenHtml;
        }

        if (tag === 'br') {
          return '<br />';
        }

        const attrs: string[] = [];

        // Preserve safe text-align styling
        const styleAlign = el.style?.textAlign?.toLowerCase();
        const alignAttr = el.getAttribute('align')?.toLowerCase();
        const chosenAlign = styleAlign || alignAttr || '';
        if (ALLOWED_TEXT_ALIGN.has(chosenAlign)) {
          attrs.push(`style="text-align: ${chosenAlign}"`);
        }

        if (tag === 'a') {
          const href = el.getAttribute('href') || '';
          const normalizedHref = /^www\./i.test(href.trim()) ? `https://${href.trim()}` : href.trim();
          if (isSafeUrl(normalizedHref)) {
            attrs.push(`href="${escapeHtml(normalizedHref)}"`);
            attrs.push('target="_blank"');
            attrs.push('rel="noopener noreferrer"');
          } else {
            return childrenHtml;
          }
        }

        const attrStr = attrs.length > 0 ? ` ${attrs.join(' ')}` : '';
        return `<${tag}${attrStr}>${childrenHtml}</${tag}>`;
      };

      return Array.from(root.childNodes).map(cleanNode).join('').trim();
    } catch {
      // Fall through to regex sanitizer
    }
  }

  // Server / Node fallback sanitizer
  let cleaned = rawHtml
    .replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?>[\s\S]*?<\/style>/gi, '')
    .replace(/<(iframe|object|embed|svg|form|input|button)[\s\S]*?>[\s\S]*?<\/\1>/gi, '')
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript\s*:/gi, '');

  // Strip disallowed tags while keeping safe ones
  cleaned = cleaned.replace(/<\/?([a-zA-Z0-9-]+)([^>]*)>/g, (match, rawTag, rawAttrs) => {
    const tag = String(rawTag).toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) return '';
    if (match.startsWith('</')) return `</${tag}>`;
    if (tag === 'br') return '<br />';

    const safeAttrs: string[] = [];
    const alignMatch = String(rawAttrs).match(/text-align\s*:\s*(left|center|right|justify)/i)
      || String(rawAttrs).match(/\balign\s*=\s*["']?(left|center|right|justify)["']?/i);
    if (alignMatch && ALLOWED_TEXT_ALIGN.has(alignMatch[1].toLowerCase())) {
      safeAttrs.push(`style="text-align: ${alignMatch[1].toLowerCase()}"`);
    }

    if (tag === 'a') {
      const hrefMatch = String(rawAttrs).match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const rawHref = (hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '').trim();
      const normalizedHref = /^www\./i.test(rawHref) ? `https://${rawHref}` : rawHref;
      if (!isSafeUrl(normalizedHref)) return '';
      safeAttrs.push(`href="${escapeHtml(normalizedHref)}" target="_blank" rel="noopener noreferrer"`);
    }

    return `<${tag}${safeAttrs.length ? ` ${safeAttrs.join(' ')}` : ''}>`;
  });

  return cleaned.trim();
}

/**
 * Extracts clean plain text from rich HTML for previews, share snippets, and validation.
 */
export function extractPlainTextFromHtml(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h1|h2|h3|h4|li|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
