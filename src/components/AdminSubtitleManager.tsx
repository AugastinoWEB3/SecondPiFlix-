import React, { useState, useRef } from 'react';
import {
  FileText, Music, Upload, Trash2, Check, AlertCircle, Eye, X,
  Globe, Shield, Sparkles, CheckCircle2, ChevronDown, ChevronUp
} from 'lucide-react';
import { SubtitleTrack, SubtitleFormat, TrackKind } from '../types';
import { SUPPORTED_SUBTITLE_LANGUAGES, parseVTT, parseSRT, parseLRC, SubtitleCue, LyricLine } from '../lib/subtitleParser';
import { resolveApiUrl } from '../lib/apiConfig';

interface AdminSubtitleManagerProps {
  contentId: string;
  seriesId?: string;
  seasonId?: string;
  episodeId?: string;
  title?: string;
  tracks: SubtitleTrack[];
  onChange: (tracks: SubtitleTrack[]) => void;
  compact?: boolean;
}

export const AdminSubtitleManager: React.FC<AdminSubtitleManagerProps> = ({
  contentId,
  seriesId,
  seasonId,
  episodeId,
  title,
  tracks = [],
  onChange,
  compact = false
}) => {
  const [selectedLanguage, setSelectedLanguage] = useState<string>('sw');
  const [trackKind, setTrackKind] = useState<TrackKind>('subtitles');
  const [customLabel, setCustomLabel] = useState<string>('');
  const [isDefault, setIsDefault] = useState<boolean>(tracks.length === 0);
  const [isUploading, setIsUploading] = useState<boolean>(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);

  // Preview state
  const [previewTrack, setPreviewTrack] = useState<SubtitleTrack | null>(null);
  const [previewCues, setPreviewCues] = useState<SubtitleCue[]>([]);
  const [previewLyrics, setPreviewLyrics] = useState<LyricLine[]>([]);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [isSectionOpen, setIsSectionOpen] = useState<boolean>(!compact || tracks.length > 0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const currentLangObj = SUPPORTED_SUBTITLE_LANGUAGES.find(l => l.code === selectedLanguage) || SUPPORTED_SUBTITLE_LANGUAGES[0];

  const handleFileUpload = async (file: File) => {
    if (!file) return;

    setUploadError(null);
    setUploadSuccess(null);

    const ext = file.name.split('.').pop()?.toLowerCase();
    if (!ext || !['vtt', 'srt', 'lrc'].includes(ext)) {
      setUploadError('Unsupported format. Please upload .vtt, .srt, or .lrc files.');
      return;
    }

    const detectedKind: TrackKind = ext === 'lrc' ? 'lyrics' : trackKind;
    const defaultLabelSuffix = detectedKind === 'lyrics' ? 'Lyrics' : (detectedKind === 'captions' ? 'CC' : 'Subtitles');
    const finalLabel = customLabel.trim() || `${currentLangObj.name} ${defaultLabelSuffix}`;

    setIsUploading(true);

    try {
      const formData = new FormData();
      formData.append('subtitle', file);
      formData.append('language', currentLangObj.name);
      formData.append('langCode', currentLangObj.code);
      formData.append('kind', detectedKind);
      formData.append('label', finalLabel);
      formData.append('contentId', contentId || 'content');
      if (seriesId) formData.append('seriesId', seriesId);
      if (seasonId) formData.append('seasonId', seasonId);
      if (episodeId) formData.append('episodeId', episodeId);
      formData.append('isDefault', String(isDefault));

      const token = localStorage.getItem('piflix_admin_token') || '';
      const res = await fetch(resolveApiUrl('/api/admin/upload/subtitle'), {
        method: 'POST',
        headers: {
          'x-admin-request': 'true',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: formData
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to upload subtitle track');
      }

      const newTrack: SubtitleTrack = data.track;

      // If set as default, remove default from other tracks of the same kind
      let updatedTracks = [...tracks];
      if (newTrack.isDefault) {
        updatedTracks = updatedTracks.map(t => ({
          ...t,
          isDefault: t.kind === newTrack.kind ? false : t.isDefault
        }));
      }

      // Check if replacing an existing track with the same language and kind
      const existingIdx = updatedTracks.findIndex(t => t.langCode === newTrack.langCode && t.kind === newTrack.kind);
      if (existingIdx > -1) {
        updatedTracks[existingIdx] = newTrack;
      } else {
        updatedTracks.push(newTrack);
      }

      onChange(updatedTracks);
      setUploadSuccess(`Track "${newTrack.label}" (${newTrack.format.toUpperCase()}) uploaded and stored persistently!`);
      setCustomLabel('');
      if (fileInputRef.current) fileInputRef.current.value = '';
    } catch (err: any) {
      setUploadError(err?.message || 'Upload error');
    } finally {
      setIsUploading(false);
    }
  };

  const handleDeleteTrack = (trackId: string) => {
    const updated = tracks.filter(t => t.id !== trackId);
    // If deleted track was default and others remain, make first one default
    if (tracks.find(t => t.id === trackId)?.isDefault && updated.length > 0) {
      updated[0].isDefault = true;
    }
    onChange(updated);
    if (previewTrack?.id === trackId) {
      setPreviewTrack(null);
    }
  };

  const handleToggleDefault = (trackId: string) => {
    const target = tracks.find(t => t.id === trackId);
    if (!target) return;
    const newDefaultState = !target.isDefault;

    const updated = tracks.map(t => {
      if (t.id === trackId) {
        return { ...t, isDefault: newDefaultState };
      }
      if (newDefaultState && t.kind === target.kind) {
        return { ...t, isDefault: false };
      }
      return t;
    });

    onChange(updated);
  };

  const handlePreviewTrack = async (track: SubtitleTrack) => {
    setPreviewTrack(track);
    setPreviewLoading(true);
    setPreviewCues([]);
    setPreviewLyrics([]);

    try {
      const res = await fetch(resolveApiUrl(track.url));
      if (!res.ok) throw new Error(`HTTP ${res.status} retrieving track content`);
      const text = await res.text();

      if (track.format === 'lrc' || track.kind === 'lyrics') {
        const parsed = parseLRC(text);
        setPreviewLyrics(parsed);
      } else if (track.format === 'srt') {
        const parsed = parseSRT(text);
        setPreviewCues(parsed);
      } else {
        const parsed = parseVTT(text);
        setPreviewCues(parsed);
      }
    } catch (err: any) {
      console.warn('Failed to preview track:', err);
    } finally {
      setPreviewLoading(false);
    }
  };

  return (
    <div className={`rounded-xl border ${compact ? 'bg-zinc-950/60 border-zinc-800/80 p-3' : 'bg-zinc-950/90 border-purple-900/50 p-4'} space-y-3`}>
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-purple-600/20 text-purple-400 flex items-center justify-center font-bold text-xs">
            CC
          </div>
          <div>
            <h4 className="text-xs font-bold text-white flex items-center gap-1.5">
              <span>Subtitles / CC & Timed Lyrics</span>
              {tracks.length > 0 && (
                <span className="px-1.5 py-0.2 rounded text-[10px] bg-purple-900/60 text-purple-300 font-mono">
                  {tracks.length} track{tracks.length !== 1 ? 's' : ''}
                </span>
              )}
            </h4>
            <p className="text-[10px] text-zinc-400">
              {title ? `Manage tracks for ${title}` : 'Upload .vtt, .srt subtitles or .lrc timed lyrics directly'}
            </p>
          </div>
        </div>

        {compact && (
          <button
            type="button"
            onClick={() => setIsSectionOpen(!isSectionOpen)}
            className="px-2 py-1 rounded text-[10px] font-semibold text-zinc-400 hover:text-white bg-zinc-900 border border-zinc-800 flex items-center gap-1"
          >
            <span>{isSectionOpen ? 'Hide' : 'Manage'}</span>
            {isSectionOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
        )}
      </div>

      {isSectionOpen && (
        <div className="space-y-3 pt-1">
          {/* Upload Form Card */}
          <div className="p-3 rounded-lg bg-zinc-900/80 border border-zinc-800 space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
              {/* Language Selector */}
              <div className="sm:col-span-4">
                <label className="block text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-1 flex items-center gap-1">
                  <Globe className="w-3 h-3 text-purple-400" />
                  <span>Language *</span>
                </label>
                <select
                  value={selectedLanguage}
                  onChange={e => setSelectedLanguage(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-zinc-950 border border-zinc-700 rounded-lg text-xs text-white focus:outline-none focus:border-purple-500"
                >
                  {SUPPORTED_SUBTITLE_LANGUAGES.map(lang => (
                    <option key={lang.code} value={lang.code}>
                      {lang.name} ({lang.code.toUpperCase()})
                    </option>
                  ))}
                </select>
              </div>

              {/* Track Kind Selector */}
              <div className="sm:col-span-3">
                <label className="block text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-1">
                  Track Kind
                </label>
                <select
                  value={trackKind}
                  onChange={e => setTrackKind(e.target.value as TrackKind)}
                  className="w-full px-2.5 py-1.5 bg-zinc-950 border border-zinc-700 rounded-lg text-xs text-white focus:outline-none focus:border-purple-500"
                >
                  <option value="subtitles">Subtitles</option>
                  <option value="captions">Captions (CC)</option>
                  <option value="lyrics">Timed Lyrics (.lrc)</option>
                </select>
              </div>

              {/* Custom Label */}
              <div className="sm:col-span-5">
                <label className="block text-[10px] font-bold text-zinc-400 uppercase tracking-wider mb-1">
                  Display Label (Optional)
                </label>
                <input
                  type="text"
                  placeholder={`e.g. ${currentLangObj.name} ${trackKind === 'lyrics' ? 'Lyrics' : (trackKind === 'captions' ? 'CC' : 'Subtitles')}`}
                  value={customLabel}
                  onChange={e => setCustomLabel(e.target.value)}
                  className="w-full px-2.5 py-1.5 bg-zinc-950 border border-zinc-700 rounded-lg text-xs text-white placeholder:text-zinc-600 focus:outline-none focus:border-purple-500"
                />
              </div>
            </div>

            {/* Bottom Row: Default Toggle & File Upload Button */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-zinc-800/80">
              <label className="flex items-center gap-2 text-xs text-zinc-300 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isDefault}
                  onChange={e => setIsDefault(e.target.checked)}
                  className="w-3.5 h-3.5 rounded bg-zinc-950 border-zinc-700 text-purple-600 focus:ring-0 focus:ring-offset-0 cursor-pointer"
                />
                <span className="text-[11px] font-medium">Set as default track for this title</span>
              </label>

              <div className="flex items-center gap-2">
                <input
                  type="file"
                  ref={fileInputRef}
                  accept=".vtt,.srt,.lrc,text/vtt,application/x-subrip,text/plain"
                  onChange={e => {
                    if (e.target.files?.[0]) {
                      handleFileUpload(e.target.files[0]);
                    }
                  }}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={isUploading}
                  className="px-3 py-1.5 rounded-lg bg-gradient-to-r from-purple-600 to-indigo-600 hover:from-purple-500 hover:to-indigo-500 text-white font-bold text-xs flex items-center gap-1.5 transition shadow disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  <span>{isUploading ? 'Uploading Track...' : 'Upload Subtitle / Lyrics File'}</span>
                </button>
              </div>
            </div>

            {uploadError && (
              <div className="text-[11px] text-rose-400 bg-rose-950/40 border border-rose-900/50 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>{uploadError}</span>
              </div>
            )}

            {uploadSuccess && (
              <div className="text-[11px] text-emerald-400 bg-emerald-950/40 border border-emerald-900/50 rounded-lg px-2.5 py-1.5 flex items-center gap-1.5">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>{uploadSuccess}</span>
              </div>
            )}
          </div>

          {/* List of Existing Tracks */}
          {tracks.length === 0 ? (
            <div className="py-3 px-4 text-center rounded-lg bg-zinc-900/40 border border-dashed border-zinc-800 text-[11px] text-zinc-500">
              No subtitle or lyric tracks uploaded yet. Videos without tracks play normally.
            </div>
          ) : (
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold text-zinc-400 uppercase tracking-wider flex items-center justify-between">
                <span>Active Tracks ({tracks.length})</span>
                <span className="text-[9px] text-zinc-500">Stored in persistent storage & Firestore</span>
              </div>

              <div className="divide-y divide-zinc-800/60 rounded-lg border border-zinc-800 bg-zinc-900/50 overflow-hidden">
                {tracks.map(track => {
                  const isLyrics = track.kind === 'lyrics' || track.format === 'lrc';
                  return (
                    <div key={track.id} className="p-2.5 flex items-center justify-between gap-2 hover:bg-zinc-800/30 transition">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className={`w-6 h-6 rounded flex items-center justify-center text-[10px] font-bold ${
                          isLyrics ? 'bg-amber-500/20 text-amber-300' : 'bg-purple-500/20 text-purple-300'
                        }`}>
                          {isLyrics ? <Music className="w-3.5 h-3.5" /> : <FileText className="w-3.5 h-3.5" />}
                        </div>

                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="text-xs font-bold text-white truncate">{track.label}</span>
                            <span className="px-1.5 py-0.2 rounded text-[9px] font-mono uppercase bg-zinc-800 text-zinc-300 border border-zinc-700">
                              {track.format}
                            </span>
                            {track.isDefault && (
                              <span className="px-1.5 py-0.2 rounded text-[9px] font-bold bg-emerald-950/80 text-emerald-300 border border-emerald-800/80">
                                Default
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-zinc-400 flex items-center gap-2">
                            <span>{track.language} ({track.langCode})</span>
                            <span>•</span>
                            <span className="capitalize">{track.kind}</span>
                            {track.fileSize && (
                              <>
                                <span>•</span>
                                <span>{(track.fileSize / 1024).toFixed(1)} KB</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Action buttons */}
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => handlePreviewTrack(track)}
                          title="Preview parsed subtitle cues / lyrics"
                          className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-800 text-xs transition"
                        >
                          <Eye className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => handleToggleDefault(track.id)}
                          title={track.isDefault ? 'Remove default status' : 'Set as default track'}
                          className={`px-2 py-1 rounded text-[10px] font-semibold transition ${
                            track.isDefault
                              ? 'bg-emerald-950/70 text-emerald-400 border border-emerald-800/80'
                              : 'text-zinc-400 hover:text-white hover:bg-zinc-800'
                          }`}
                        >
                          {track.isDefault ? 'Default' : 'Make Default'}
                        </button>

                        <button
                          type="button"
                          onClick={() => handleDeleteTrack(track.id)}
                          title="Delete track"
                          className="p-1.5 rounded-lg text-zinc-500 hover:text-rose-400 hover:bg-rose-950/40 transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Cue / Lyrics Preview Modal */}
          {previewTrack && (
            <div className="p-3 rounded-lg bg-zinc-950 border border-purple-500/40 space-y-2">
              <div className="flex items-center justify-between border-b border-zinc-800 pb-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-purple-300">
                    Preview: {previewTrack.label} ({previewTrack.language})
                  </span>
                  <span className="text-[10px] text-zinc-500 font-mono">
                    {previewTrack.kind === 'lyrics' ? `${previewLyrics.length} lines` : `${previewCues.length} cues`}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewTrack(null)}
                  className="text-zinc-400 hover:text-white p-1"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              {previewLoading ? (
                <div className="py-4 text-center text-xs text-zinc-400 animate-pulse">
                  Loading and parsing subtitle cues...
                </div>
              ) : previewTrack.kind === 'lyrics' ? (
                <div className="max-h-48 overflow-y-auto space-y-1 text-xs font-mono scrollbar-thin">
                  {previewLyrics.map((lyr, idx) => (
                    <div key={idx} className="flex gap-2 text-zinc-300 text-[11px] py-0.5 border-b border-zinc-900">
                      <span className="text-amber-400 font-bold shrink-0">
                        [{Math.floor(lyr.time / 60)}:{String(Math.floor(lyr.time % 60)).padStart(2, '0')}]
                      </span>
                      <span>{lyr.text}</span>
                    </div>
                  ))}
                  {previewLyrics.length === 0 && (
                    <div className="text-zinc-500 text-xs py-2 text-center">No lyrics lines parsed.</div>
                  )}
                </div>
              ) : (
                <div className="max-h-48 overflow-y-auto space-y-1.5 text-xs font-mono scrollbar-thin">
                  {previewCues.map((cue, idx) => (
                    <div key={idx} className="text-zinc-300 text-[11px] py-1 border-b border-zinc-900">
                      <div className="text-purple-400 text-[10px] font-bold">
                        {Math.floor(cue.start / 60)}:{String(Math.floor(cue.start % 60)).padStart(2, '0')} ➔ {Math.floor(cue.end / 60)}:{String(Math.floor(cue.end % 60)).padStart(2, '0')}
                      </div>
                      <div className="font-sans text-white text-xs">{cue.text}</div>
                    </div>
                  ))}
                  {previewCues.length === 0 && (
                    <div className="text-zinc-500 text-xs py-2 text-center">No cues found in track.</div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
