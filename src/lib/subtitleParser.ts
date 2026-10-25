/**
 * Subtitle and Timed Lyrics Parser & Utilities
 * Supports WebVTT (.vtt), SubRip (.srt), and Timed Lyrics (.lrc)
 */

export interface SubtitleCue {
  id?: string;
  start: number; // start time in seconds
  end: number;   // end time in seconds
  text: string;
}

export interface LyricLine {
  time: number; // timestamp in seconds
  text: string;
}

export interface LanguageOption {
  name: string;
  code: string;
}

export const SUPPORTED_SUBTITLE_LANGUAGES: LanguageOption[] = [
  { name: 'Swahili', code: 'sw' },
  { name: 'English', code: 'en' },
  { name: 'French', code: 'fr' },
  { name: 'Arabic', code: 'ar' },
  { name: 'Hindi', code: 'hi' },
  { name: 'Chinese', code: 'zh' },
  { name: 'Spanish', code: 'es' },
  { name: 'Portuguese', code: 'pt' },
  { name: 'German', code: 'de' },
  { name: 'Italian', code: 'it' },
  { name: 'Russian', code: 'ru' },
  { name: 'Japanese', code: 'ja' },
  { name: 'Korean', code: 'ko' },
  { name: 'Turkish', code: 'tr' },
  { name: 'Yoruba', code: 'yo' },
  { name: 'Zulu', code: 'zu' },
  { name: 'Amharic', code: 'am' },
  { name: 'Indonesian', code: 'id' }
];

/**
 * Parses timestamp string "hh:mm:ss.mmm" or "mm:ss.mmm" or "hh:mm:ss,mmm" into seconds
 */
export function parseTimestampToSeconds(timestamp: string): number {
  if (!timestamp) return 0;
  const clean = timestamp.trim().replace(',', '.');
  const parts = clean.split(':');
  if (parts.length === 3) {
    const hours = parseFloat(parts[0]) || 0;
    const minutes = parseFloat(parts[1]) || 0;
    const seconds = parseFloat(parts[2]) || 0;
    return hours * 3600 + minutes * 60 + seconds;
  }
  if (parts.length === 2) {
    const minutes = parseFloat(parts[0]) || 0;
    const seconds = parseFloat(parts[1]) || 0;
    return minutes * 60 + seconds;
  }
  return parseFloat(clean) || 0;
}

/**
 * Parses WebVTT (.vtt) file content into subtitle cues
 */
export function parseVTT(content: string): SubtitleCue[] {
  if (!content) return [];
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const cues: SubtitleCue[] = [];
  let currentStart = -1;
  let currentEnd = -1;
  let currentId = '';
  let currentText: string[] = [];

  const timeRegex = /((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (!line) {
      if (currentStart >= 0 && currentEnd >= 0 && currentText.length > 0) {
        cues.push({
          id: currentId || `cue-${cues.length + 1}`,
          start: currentStart,
          end: currentEnd,
          text: currentText.join('\n')
        });
      }
      currentStart = -1;
      currentEnd = -1;
      currentId = '';
      currentText = [];
      continue;
    }

    // Skip WEBVTT header or NOTE blocks
    if (line.startsWith('WEBVTT') || line.startsWith('NOTE') || line.startsWith('STYLE')) {
      continue;
    }

    const timeMatch = line.match(timeRegex);
    if (timeMatch) {
      currentStart = parseTimestampToSeconds(timeMatch[1]);
      currentEnd = parseTimestampToSeconds(timeMatch[2]);
    } else if (currentStart >= 0 && currentEnd >= 0) {
      currentText.push(line);
    } else {
      // Possible cue identifier
      currentId = line;
    }
  }

  // Push final cue if file doesn't end with newline
  if (currentStart >= 0 && currentEnd >= 0 && currentText.length > 0) {
    cues.push({
      id: currentId || `cue-${cues.length + 1}`,
      start: currentStart,
      end: currentEnd,
      text: currentText.join('\n')
    });
  }

  return cues;
}

/**
 * Parses SubRip (.srt) file content into subtitle cues
 */
export function parseSRT(content: string): SubtitleCue[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = normalized.split(/\n\s*\n/);
  const cues: SubtitleCue[] = [];
  const timeRegex = /((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->\s*((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})/;

  for (const block of blocks) {
    const lines = block.split('\n').map(l => l.trim()).filter(Boolean);
    if (lines.length < 2) continue;

    let timeLineIdx = -1;
    let timeMatch: RegExpMatchArray | null = null;

    for (let i = 0; i < lines.length; i++) {
      const match = lines[i].match(timeRegex);
      if (match) {
        timeLineIdx = i;
        timeMatch = match;
        break;
      }
    }

    if (timeLineIdx >= 0 && timeMatch) {
      const start = parseTimestampToSeconds(timeMatch[1]);
      const end = parseTimestampToSeconds(timeMatch[2]);
      const cueId = timeLineIdx > 0 ? lines[0] : `cue-${cues.length + 1}`;
      const textLines = lines.slice(timeLineIdx + 1);

      if (textLines.length > 0) {
        cues.push({
          id: cueId,
          start,
          end,
          text: textLines.join('\n')
        });
      }
    }
  }

  return cues;
}

/**
 * Parses Timed Lyrics (.lrc) file content
 * Matches lines formatted as [mm:ss.xx] or [mm:ss:xx] or [hh:mm:ss.xx]
 */
export function parseLRC(content: string): LyricLine[] {
  if (!content) return [];
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const lyrics: LyricLine[] = [];
  const lrcRegex = /\[(\d{2}:\d{2}(?:[.:]\d{2,3})?)\](.*)/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Filter metadata tags like [ti:...], [ar:...], [al:...]
    if (/^\[(ti|ar|al|by|offset|length):/i.test(line)) {
      continue;
    }

    const match = line.match(lrcRegex);
    if (match) {
      const timeStr = match[1];
      const text = match[2].trim();
      const seconds = parseTimestampToSeconds(timeStr);
      if (text) {
        lyrics.push({ time: seconds, text });
      }
    }
  }

  lyrics.sort((a, b) => a.time - b.time);
  return lyrics;
}

/**
 * Converts SRT file text to valid WebVTT string
 */
export function convertSrtToVtt(srtText: string): string {
  if (!srtText) return 'WEBVTT\n\n';
  const vttCues = parseSRT(srtText);
  let vtt = 'WEBVTT\n\n';

  for (let i = 0; i < vttCues.length; i++) {
    const cue = vttCues[i];
    const startStr = formatVttTimestamp(cue.start);
    const endStr = formatVttTimestamp(cue.end);
    vtt += `${cue.id || i + 1}\n${startStr} --> ${endStr}\n${cue.text}\n\n`;
  }

  return vtt;
}

function formatVttTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${h < 10 ? '0' : ''}${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}.${ms < 100 ? (ms < 10 ? '00' : '0') : ''}${ms}`;
}
