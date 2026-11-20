import React, { useState, useEffect, useRef } from 'react';
import {
  Newspaper, Plus, Edit2, Trash2, Eye, Send, Save, CheckCircle2, AlertTriangle,
  Bold, Italic, Underline, List, ListOrdered, AlignLeft, AlignCenter, AlignRight,
  Link2, Heading2, Heading3, Pilcrow, RemoveFormatting, Image as ImageIcon,
  FileVideo, Upload, RefreshCw, X, Globe, Lock, Loader2, Heart, MessageCircle,
  ExternalLink
} from 'lucide-react';
import { useApp } from '../context/AppContext';
import { NewsMediaItem, NewsPost } from '../types';
import { sanitizeNewsHtml } from '../lib/sanitizeHtml';
import { uploadNewsImage, uploadNewsVideo } from '../lib/newsMediaStorage';
import {
  fetchAdminNewsPosts,
  createAdminNewsPost,
  updateAdminNewsPost,
  deleteAdminNewsPost,
  validateNewsMediaUrl
} from '../lib/newsApi';
import {
  getNewsMediaSourceBadge,
  getNewsVideoPlaybackConfig,
  resolveNewsMediaSrc
} from '../lib/newsMediaUrl';

export const AdminNewsManager: React.FC = () => {
  const { isAdmin, setActiveTab } = useApp();

  const [posts, setPosts] = useState<NewsPost[]>([]);
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Composer State
  const [editingPost, setEditingPost] = useState<NewsPost | null>(null);
  const [title, setTitle] = useState('');
  const [authorName, setAuthorName] = useState('PiFlix+ Official');
  const [contentHtml, setContentHtml] = useState('');
  const [images, setImages] = useState<NewsMediaItem[]>([]);
  const [videos, setVideos] = useState<NewsMediaItem[]>([]);
  const [savingAction, setSavingAction] = useState<'draft' | 'publish' | null>(null);

  // Rich Text Editor Ref & Inline Link Input
  const editorRef = useRef<HTMLDivElement | null>(null);
  const [showLinkInput, setShowLinkInput] = useState(false);
  const [linkUrl, setLinkUrl] = useState('https://');
  const [linkLabel, setLinkLabel] = useState('');

  // Upload states
  const [uploadingImages, setUploadingImages] = useState(false);
  const [imageProgress, setImageProgress] = useState(0);
  const [replacingImageId, setReplacingImageId] = useState<string | null>(null);

  // Image URL states
  const [imageUrlInput, setImageUrlInput] = useState('');
  const [validatingImageUrl, setValidatingImageUrl] = useState(false);
  const [imageUrlError, setImageUrlError] = useState<string | null>(null);
  const [replaceImageUrlTargetId, setReplaceImageUrlTargetId] = useState<string | null>(null);
  const [brokenPreviewImageIds, setBrokenPreviewImageIds] = useState<Record<string, boolean>>({});

  const [uploadingVideo, setUploadingVideo] = useState(false);
  const [videoProgress, setVideoProgress] = useState(0);
  const [replacingVideoId, setReplacingVideoId] = useState<string | null>(null);

  // Video URL states
  const [videoUrlInput, setVideoUrlInput] = useState('');
  const [validatingVideoUrl, setValidatingVideoUrl] = useState(false);
  const [videoUrlError, setVideoUrlError] = useState<string | null>(null);
  const [replaceVideoUrlTargetId, setReplaceVideoUrlTargetId] = useState<string | null>(null);
  const [brokenPreviewVideoIds, setBrokenPreviewVideoIds] = useState<Record<string, boolean>>({});

  // Modals
  const [showPreviewModal, setShowPreviewModal] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<NewsPost | null>(null);
  const [deleting, setDeleting] = useState(false);

  const loadPosts = async () => {
    if (!isAdmin) return;
    setLoading(true);
    try {
      const list = await fetchAdminNewsPosts();
      setPosts(list);
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to load news posts.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPosts();
  }, [isAdmin]);

  const resetComposer = () => {
    setEditingPost(null);
    setTitle('');
    setAuthorName('PiFlix+ Official');
    setContentHtml('');
    setImages([]);
    setVideos([]);
    if (editorRef.current) {
      editorRef.current.innerHTML = '';
    }
    setShowLinkInput(false);
    setLinkUrl('https://');
    setLinkLabel('');
    setImageUrlInput('');
    setImageUrlError(null);
    setReplaceImageUrlTargetId(null);
    setBrokenPreviewImageIds({});
    setVideoUrlInput('');
    setVideoUrlError(null);
    setReplaceVideoUrlTargetId(null);
    setBrokenPreviewVideoIds({});
  };

  const handleEditPost = (post: NewsPost) => {
    setEditingPost(post);
    setTitle(post.title);
    setAuthorName(post.authorName || 'PiFlix+ Official');
    setContentHtml(post.contentHtml || '');
    setImages(Array.isArray(post.images) ? post.images : []);
    setVideos(Array.isArray(post.videos) ? post.videos : []);
    setImageUrlInput('');
    setImageUrlError(null);
    setReplaceImageUrlTargetId(null);
    setBrokenPreviewImageIds({});
    setVideoUrlInput('');
    setVideoUrlError(null);
    setReplaceVideoUrlTargetId(null);
    setBrokenPreviewVideoIds({});
    setFeedback(null);
    setTimeout(() => {
      if (editorRef.current) {
        editorRef.current.innerHTML = post.contentHtml || '';
      }
      editorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 30);
  };

  const syncEditorHtml = () => {
    if (editorRef.current) {
      setContentHtml(editorRef.current.innerHTML);
    }
  };

  const execEditorCmd = (cmd: string, value?: string) => {
    if (!editorRef.current) return;
    editorRef.current.focus();
    try {
      document.execCommand(cmd, false, value);
    } catch {
      // ignore unsupported command
    }
    syncEditorHtml();
  };

  const handleInsertLink = () => {
    const cleanUrl = linkUrl.trim();
    if (!cleanUrl || !/^(https?:\/\/|mailto:|www\.)/i.test(cleanUrl)) {
      setFeedback({ type: 'error', text: 'Please enter a valid link starting with https:// or http://.' });
      return;
    }
    const normalized = /^www\./i.test(cleanUrl) ? `https://${cleanUrl}` : cleanUrl;
    if (!editorRef.current) return;
    editorRef.current.focus();

    const selection = window.getSelection();
    const hasSelection = selection && selection.toString().trim().length > 0;

    if (hasSelection) {
      execEditorCmd('createLink', normalized);
    } else {
      const label = (linkLabel.trim() || normalized).replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const safeHref = normalized.replace(/"/g, '&quot;');
      execEditorCmd('insertHTML', `<a href="${safeHref}" target="_blank" rel="noopener noreferrer">${label}</a> `);
    }

    setShowLinkInput(false);
    setLinkUrl('https://');
    setLinkLabel('');
  };

  const handleImageFilesSelected = async (e: React.ChangeEvent<HTMLInputElement>, replaceId?: string) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    setUploadingImages(true);
    setImageProgress(0);
    setReplacingImageId(replaceId || null);
    setFeedback(null);

    try {
      const uploadedItems: NewsMediaItem[] = [];
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const item = await uploadNewsImage(f, (pct) => {
          const overall = Math.round(((i + pct / 100) / files.length) * 100);
          setImageProgress(overall);
        });
        uploadedItems.push(item);
      }

      if (replaceId && uploadedItems[0]) {
        setImages((prev) => prev.map((img) => (img.id === replaceId ? uploadedItems[0] : img)));
      } else {
        setImages((prev) => [...prev, ...uploadedItems]);
      }

      setFeedback({
        type: 'success',
        text: `${uploadedItems.length} image${uploadedItems.length > 1 ? 's' : ''} uploaded to cloud storage successfully.`
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Image upload failed. Please check the file format/size and try again.'
      });
    } finally {
      setUploadingImages(false);
      setImageProgress(0);
      setReplacingImageId(null);
    }
  };

  const handleVideoFileSelected = async (e: React.ChangeEvent<HTMLInputElement>, replaceId?: string) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setUploadingVideo(true);
    setVideoProgress(0);
    setReplacingVideoId(replaceId || null);
    setFeedback(null);

    try {
      const uploaded = await uploadNewsVideo(file, (pct) => {
        setVideoProgress(pct);
      });

      if (replaceId) {
        setVideos((prev) => prev.map((v) => (v.id === replaceId ? uploaded : v)));
      } else {
        setVideos((prev) => [...prev, uploaded]);
      }

      setFeedback({
        type: 'success',
        text: `Short video "${file.name}" uploaded and ready for publishing.`
      });
    } catch (err: any) {
      setFeedback({
        type: 'error',
        text: err?.message || 'Short video upload failed. Please upload an MP4/WebM/MOV file under 50MB.'
      });
    } finally {
      setUploadingVideo(false);
      setVideoProgress(0);
      setReplacingVideoId(null);
    }
  };

  const verifyExternalImageRenderableInBrowser = (url: string): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (typeof Image === 'undefined') {
        resolve();
        return;
      }
      const probeImg = new Image();
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timed out while loading image preview from this external URL.'));
        }
      }, 7500);

      probeImg.onload = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (probeImg.naturalWidth > 0 && probeImg.naturalHeight > 0) {
            resolve();
          } else {
            reject(new Error('This URL did not render a valid image.'));
          }
        }
      };
      probeImg.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new Error(
              'The external server blocks embedding or hotlinking this image. Please try another direct image URL or upload the image from your device.'
            )
          );
        }
      };
      probeImg.src = url;
    });
  };

  const handleAddOrReplaceImageUrl = async () => {
    const raw = imageUrlInput.trim();
    if (!raw) {
      setImageUrlError('Please paste an Image URL before clicking Add Image.');
      return;
    }

    setValidatingImageUrl(true);
    setImageUrlError(null);
    setFeedback(null);

    try {
      const validated = await validateNewsMediaUrl(raw, 'image');
      await verifyExternalImageRenderableInBrowser(validated.url);

      const taggedItem: NewsMediaItem = {
        ...validated,
        sourceType: 'external_url',
        provider: 'external_image',
        storageType: 'external_url'
      };

      if (replaceImageUrlTargetId) {
        setImages((prev) => prev.map((img) => (img.id === replaceImageUrlTargetId ? taggedItem : img)));
        setFeedback({ type: 'success', text: 'Replaced image using external Image URL (order preserved).' });
      } else {
        setImages((prev) => [...prev, taggedItem]);
        setFeedback({ type: 'success', text: 'External Image URL validated and added to post.' });
      }
      setImageUrlInput('');
      setReplaceImageUrlTargetId(null);
    } catch (err: any) {
      setImageUrlError(
        err?.message || 'Could not validate this Image URL. Please check that it is a public JPG, PNG, WebP, or GIF link.'
      );
    } finally {
      setValidatingImageUrl(false);
    }
  };

  const handleAddOrReplaceVideoUrl = async () => {
    const raw = videoUrlInput.trim();
    if (!raw) {
      setVideoUrlError('Please paste a Video URL before clicking Add Video.');
      return;
    }

    setValidatingVideoUrl(true);
    setVideoUrlError(null);
    setFeedback(null);

    try {
      const validated = await validateNewsMediaUrl(raw, 'video');
      const taggedItem: NewsMediaItem = {
        ...validated,
        sourceType: 'external_url',
        storageType: 'external_url'
      };

      if (replaceVideoUrlTargetId) {
        setVideos((prev) => prev.map((v) => (v.id === replaceVideoUrlTargetId ? taggedItem : v)));
        setFeedback({
          type: 'success',
          text: `Replaced video with external ${
            taggedItem.provider === 'youtube_shorts'
              ? 'YouTube Shorts'
              : taggedItem.provider === 'youtube'
              ? 'YouTube'
              : taggedItem.provider === 'vimeo'
              ? 'Vimeo'
              : 'Video URL'
          } (order preserved).`
        });
      } else {
        setVideos((prev) => [...prev, taggedItem]);
        setFeedback({
          type: 'success',
          text: `Validated and added ${
            taggedItem.provider === 'youtube_shorts'
              ? 'YouTube Shorts'
              : taggedItem.provider === 'youtube'
              ? 'YouTube'
              : taggedItem.provider === 'vimeo'
              ? 'Vimeo'
              : 'external Video URL'
          } to post.`
        });
      }
      setVideoUrlInput('');
      setReplaceVideoUrlTargetId(null);
    } catch (err: any) {
      setVideoUrlError(
        err?.message ||
          'Could not validate this Video URL. Please use a valid YouTube, YouTube Shorts, Vimeo, or direct MP4/WebM/MOV URL.'
      );
    } finally {
      setValidatingVideoUrl(false);
    }
  };

  const handleSaveOrPublish = async (targetStatus: 'draft' | 'published') => {
    const rawHtml = editorRef.current ? editorRef.current.innerHTML : contentHtml;
    const cleanHtml = sanitizeNewsHtml(rawHtml);

    if (!title.trim()) {
      setFeedback({ type: 'error', text: 'Please enter a News headline/title.' });
      return;
    }

    const strippedText = cleanHtml.replace(/<[^>]+>/g, '').trim();
    if (!strippedText && images.length === 0 && videos.length === 0) {
      setFeedback({ type: 'error', text: 'Please add article text, an image, or a short video before saving.' });
      return;
    }

    setSavingAction(targetStatus === 'published' ? 'publish' : 'draft');
    setFeedback(null);

    try {
      if (editingPost) {
        const updated = await updateAdminNewsPost(editingPost.id, {
          title: title.trim(),
          contentHtml: cleanHtml,
          images,
          videos,
          status: targetStatus,
          authorName: authorName.trim() || 'PiFlix+ Official'
        });
        setPosts((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
        setFeedback({
          type: 'success',
          text:
            targetStatus === 'published'
              ? 'News post updated and published live to Pioneers!'
              : 'News post saved as draft (hidden from public News Feed).'
        });
        resetComposer();
      } else {
        const created = await createAdminNewsPost({
          title: title.trim(),
          contentHtml: cleanHtml,
          images,
          videos,
          status: targetStatus,
          authorName: authorName.trim() || 'PiFlix+ Official'
        });
        setPosts((prev) => [created, ...prev]);
        setFeedback({
          type: 'success',
          text:
            targetStatus === 'published'
              ? 'News post published live to PiFlix+ News Feed!'
              : 'Draft saved! Drafts stay private until you click Publish.'
        });
        resetComposer();
      }
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to save news post.' });
    } finally {
      setSavingAction(null);
    }
  };

  const handleTogglePublishStatus = async (post: NewsPost) => {
    const nextStatus = post.status === 'published' ? 'draft' : 'published';
    setFeedback(null);
    try {
      const updated = await updateAdminNewsPost(post.id, { status: nextStatus });
      setPosts((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setFeedback({
        type: 'success',
        text:
          nextStatus === 'published'
            ? `"${updated.title}" is now published on the public News Feed.`
            : `"${updated.title}" was unpublished and moved to Drafts.`
      });
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to update status.' });
    }
  };

  const confirmDeletePost = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteAdminNewsPost(deleteTarget.id);
      setPosts((prev) => prev.filter((p) => p.id !== deleteTarget.id));
      if (editingPost?.id === deleteTarget.id) {
        resetComposer();
      }
      setFeedback({ type: 'success', text: `Deleted "${deleteTarget.title}" permanently.` });
      setDeleteTarget(null);
    } catch (err: any) {
      setFeedback({ type: 'error', text: err?.message || 'Failed to delete news post.' });
    } finally {
      setDeleting(false);
    }
  };

  if (!isAdmin) {
    return (
      <div className="p-8 rounded-2xl bg-zinc-900 border border-zinc-800 text-center space-y-2">
        <Lock className="w-8 h-8 text-amber-400 mx-auto" />
        <h3 className="text-sm font-bold text-white">Administrator Access Required</h3>
        <p className="text-xs text-zinc-400">Only signed-in PiFlix+ administrators can create or manage News posts.</p>
      </div>
    );
  }

  const publishedCount = posts.filter((p) => p.status === 'published').length;
  const draftCount = posts.filter((p) => p.status === 'draft').length;

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-zinc-900/70 border border-zinc-800 rounded-2xl p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="p-2.5 rounded-xl bg-purple-600/20 border border-purple-500/30 text-purple-400 shrink-0">
            <Newspaper className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base sm:text-lg font-extrabold text-white flex items-center gap-2">
              <span>News Feed & Pioneer Updates</span>
              <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                {publishedCount} Published
              </span>
              {draftCount > 0 && (
                <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-300 border border-amber-500/30">
                  {draftCount} Draft{draftCount > 1 ? 's' : ''}
                </span>
              )}
            </h2>
            <p className="text-xs text-zinc-400 mt-0.5">
              Publish rich formatted announcements, multi-photo galleries, and short videos directly to Pioneers.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setActiveTab('news')}
            className="flex items-center gap-1.5 px-3 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-zinc-200 border border-zinc-700 transition"
          >
            <ExternalLink className="w-3.5 h-3.5 text-purple-400" />
            <span>Open Public News Feed</span>
          </button>
          <button
            type="button"
            onClick={loadPosts}
            className="p-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-300 border border-zinc-700 transition"
            title="Refresh News Posts"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`flex items-start gap-2.5 p-3.5 rounded-xl border text-xs ${
            feedback.type === 'success'
              ? 'bg-emerald-950/50 border-emerald-700/60 text-emerald-200'
              : 'bg-rose-950/60 border-rose-700/60 text-rose-200'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
          ) : (
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          )}
          <span className="flex-1 leading-relaxed">{feedback.text}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Composer Card */}
      <div className="bg-zinc-900/70 border border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-5">
        <div className="flex items-center justify-between gap-3 border-b border-zinc-800 pb-3">
          <div className="flex items-center gap-2">
            {editingPost ? (
              <Edit2 className="w-4 h-4 text-amber-400" />
            ) : (
              <Plus className="w-4 h-4 text-purple-400" />
            )}
            <h3 className="text-sm sm:text-base font-bold text-white">
              {editingPost ? `Editing: ${editingPost.title}` : 'Create News Article / Update'}
            </h3>
          </div>
          {editingPost && (
            <button
              type="button"
              onClick={resetComposer}
              className="text-xs px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-300 font-semibold"
            >
              Cancel Edit
            </button>
          )}
        </div>

        {/* Title & Author Label */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="md:col-span-2 space-y-1.5">
            <label className="text-xs font-semibold text-zinc-300">Post Headline / Title *</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g., PiFlix+ 4K Streaming Update & Upcoming Originals"
              maxLength={300}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-purple-500"
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-zinc-300">Publisher Label</label>
            <input
              type="text"
              value={authorName}
              onChange={(e) => setAuthorName(e.target.value)}
              placeholder="PiFlix+ Official"
              maxLength={80}
              className="w-full px-3.5 py-2.5 rounded-xl bg-zinc-950 border border-zinc-800 text-sm text-white placeholder:text-zinc-500 focus:outline-none focus:border-purple-500"
            />
          </div>
        </div>

        {/* Rich Text Editor */}
        <div className="space-y-1.5">
          <label className="text-xs font-semibold text-zinc-300">Formatted Article Body</label>
          <div className="rounded-2xl border border-zinc-800 bg-zinc-950 overflow-hidden">
            {/* Formatting Toolbar */}
            <div className="flex flex-wrap items-center gap-1 p-2 border-b border-zinc-800 bg-zinc-900/90">
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('formatBlock', 'p'); }}
                title="Paragraph"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Pilcrow className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('formatBlock', 'h2'); }}
                title="Heading"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Heading2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('formatBlock', 'h3'); }}
                title="Subheading"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Heading3 className="w-3.5 h-3.5" />
              </button>

              <span className="w-px h-5 bg-zinc-800 mx-1" />

              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('bold'); }}
                title="Bold"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Bold className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('italic'); }}
                title="Italic"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Italic className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('underline'); }}
                title="Underline"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <Underline className="w-3.5 h-3.5" />
              </button>

              <span className="w-px h-5 bg-zinc-800 mx-1" />

              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('insertUnorderedList'); }}
                title="Bullet List"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <List className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('insertOrderedList'); }}
                title="Numbered List"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <ListOrdered className="w-3.5 h-3.5" />
              </button>

              <span className="w-px h-5 bg-zinc-800 mx-1" />

              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('justifyLeft'); }}
                title="Align Left"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <AlignLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('justifyCenter'); }}
                title="Align Center"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <AlignCenter className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('justifyRight'); }}
                title="Align Right"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <AlignRight className="w-3.5 h-3.5" />
              </button>

              <span className="w-px h-5 bg-zinc-800 mx-1" />

              <button
                type="button"
                onClick={() => setShowLinkInput((prev) => !prev)}
                title="Insert Hyperlink"
                className={`p-2 rounded-lg transition ${
                  showLinkInput ? 'bg-purple-600 text-white' : 'text-zinc-300 hover:text-white hover:bg-zinc-800'
                }`}
              >
                <Link2 className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onMouseDown={(e) => { e.preventDefault(); execEditorCmd('removeFormat'); }}
                title="Clear Formatting"
                className="p-2 rounded-lg text-zinc-300 hover:text-white hover:bg-zinc-800 transition"
              >
                <RemoveFormatting className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Inline Hyperlink Inserter */}
            {showLinkInput && (
              <div className="p-2.5 bg-zinc-900 border-b border-zinc-800 flex flex-wrap items-center gap-2">
                <input
                  type="url"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  placeholder="https://example.com"
                  className="flex-1 min-w-44 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700 text-xs text-white focus:outline-none focus:border-purple-500"
                />
                <input
                  type="text"
                  value={linkLabel}
                  onChange={(e) => setLinkLabel(e.target.value)}
                  placeholder="Link text (optional if selected)"
                  className="flex-1 min-w-36 px-3 py-1.5 rounded-lg bg-zinc-950 border border-zinc-700 text-xs text-white focus:outline-none focus:border-purple-500"
                />
                <button
                  type="button"
                  onClick={handleInsertLink}
                  className="px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-bold"
                >
                  Insert Link
                </button>
                <button
                  type="button"
                  onClick={() => setShowLinkInput(false)}
                  className="px-2 py-1.5 rounded-lg bg-zinc-800 text-zinc-300 text-xs"
                >
                  Cancel
                </button>
              </div>
            )}

            {/* Editable Surface */}
            <div
              ref={editorRef}
              contentEditable
              suppressContentEditableWarning
              onInput={syncEditorHtml}
              onBlur={syncEditorHtml}
              data-placeholder="Write your news article here with headings, bold highlights, lists, and links..."
              className="min-h-48 max-h-[420px] overflow-y-auto p-4 text-sm text-zinc-100 leading-relaxed focus:outline-none empty:before:content-[attr(data-placeholder)] empty:before:text-zinc-500 empty:before:pointer-events-none [&_h2]:text-lg [&_h2]:font-extrabold [&_h2]:text-white [&_h2]:mt-3 [&_h2]:mb-1.5 [&_h3]:text-base [&_h3]:font-bold [&_h3]:text-purple-300 [&_h3]:mt-2.5 [&_h3]:mb-1 [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:my-2 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:my-2 [&_a]:text-purple-400 [&_a]:underline [&_p]:mb-2"
            />
          </div>
        </div>

        {/* Media Uploads: Images & Short Videos */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {/* Images Section */}
          <div className="rounded-2xl border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ImageIcon className="w-4 h-4 text-sky-400" />
                <span className="text-xs font-bold text-white">Images ({images.length})</span>
              </div>
              <label className="cursor-pointer inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold transition">
                <Upload className="w-3.5 h-3.5" />
                <span>{uploadingImages ? 'Uploading...' : 'Upload Image(s)'}</span>
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/gif"
                  multiple
                  disabled={uploadingImages}
                  onChange={(e) => handleImageFilesSelected(e)}
                  className="hidden"
                />
              </label>
            </div>

            {/* Option B: Add Image by URL */}
            <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="news-image-url-input" className="text-[11px] font-bold text-zinc-300 flex items-center gap-1.5">
                  <Link2 className="w-3.5 h-3.5 text-sky-400" />
                  <span>{replaceImageUrlTargetId ? 'Replace Selected Image via Image URL' : 'Image URL'}</span>
                </label>
                {replaceImageUrlTargetId && (
                  <button
                    type="button"
                    onClick={() => {
                      setReplaceImageUrlTargetId(null);
                      setImageUrlInput('');
                      setImageUrlError(null);
                    }}
                    className="text-[10px] font-semibold text-zinc-400 hover:text-white underline"
                  >
                    Cancel Replace
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <input
                  id="news-image-url-input"
                  type="url"
                  value={imageUrlInput}
                  disabled={validatingImageUrl}
                  onChange={(e) => {
                    setImageUrlInput(e.target.value);
                    if (imageUrlError) setImageUrlError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddOrReplaceImageUrl();
                    }
                  }}
                  placeholder="https://example.com/poster.jpg"
                  className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-sky-500"
                />
                <button
                  type="button"
                  disabled={validatingImageUrl || uploadingImages}
                  onClick={handleAddOrReplaceImageUrl}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-600/20 hover:bg-sky-600/35 text-sky-300 border border-sky-500/40 text-xs font-bold transition shrink-0 disabled:opacity-50"
                >
                  {validatingImageUrl ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  <span>{validatingImageUrl ? 'Checking...' : replaceImageUrlTargetId ? 'Replace Image' : 'Add Image'}</span>
                </button>
              </div>
              {imageUrlError && (
                <div className="flex items-start gap-1.5 text-[11px] text-rose-300 bg-rose-950/50 border border-rose-700/50 rounded-lg px-2.5 py-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                  <span>{imageUrlError}</span>
                </div>
              )}
            </div>

            {uploadingImages && (
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-sky-300">
                  <span>{replacingImageId ? 'Replacing image...' : 'Uploading images to cloud...'}</span>
                  <span>{imageProgress}%</span>
                </div>
                <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                  <div className="h-full bg-sky-500 transition-all" style={{ width: `${imageProgress}%` }} />
                </div>
              </div>
            )}

            {images.length === 0 ? (
              <p className="text-[11px] text-zinc-500 py-4 text-center border border-dashed border-zinc-800 rounded-xl">
                Upload JPG, PNG, WebP, or GIF images from your device or paste an Image URL above.
              </p>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                {images.map((img) => {
                  const badge = getNewsMediaSourceBadge(img);
                  const src = resolveNewsMediaSrc(img.url);
                  const isBroken = Boolean(brokenPreviewImageIds[img.id]);
                  return (
                    <div key={img.id} className="relative group rounded-xl overflow-hidden border border-zinc-800 bg-zinc-900 aspect-video">
                      {isBroken ? (
                        <div className="w-full h-full flex flex-col items-center justify-center p-2 text-center bg-zinc-950 text-rose-300">
                          <AlertTriangle className="w-4 h-4 mb-1 text-rose-400" />
                          <span className="text-[10px] font-semibold leading-tight">Preview unavailable</span>
                        </div>
                      ) : (
                        <img
                          src={src}
                          alt={img.originalName || 'News image'}
                          onError={() => setBrokenPreviewImageIds((p) => ({ ...p, [img.id]: true }))}
                          className="w-full h-full object-cover"
                        />
                      )}
                      <span
                        className={`absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded-md text-[9px] font-bold backdrop-blur-sm border ${
                          badge.isExternal
                            ? 'bg-sky-950/85 text-sky-300 border-sky-500/40'
                            : 'bg-zinc-950/85 text-zinc-200 border-zinc-700/80'
                        }`}
                      >
                        {badge.label}
                      </span>
                      <div className="absolute inset-0 bg-black/70 opacity-0 group-hover:opacity-100 transition flex flex-wrap items-center justify-center gap-1 p-1.5">
                        <label className="cursor-pointer px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[10px] font-bold text-white">
                          File
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            onChange={(e) => handleImageFilesSelected(e, img.id)}
                            className="hidden"
                          />
                        </label>
                        <button
                          type="button"
                          onClick={() => {
                            setReplaceImageUrlTargetId(img.id);
                            setImageUrlInput(badge.isExternal ? img.url : '');
                            setImageUrlError(null);
                          }}
                          className="px-2 py-1 rounded-lg bg-sky-700 hover:bg-sky-600 text-[10px] font-bold text-white"
                          title="Replace with Image URL"
                        >
                          URL
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setImages((prev) => prev.filter((x) => x.id !== img.id));
                            if (replaceImageUrlTargetId === img.id) setReplaceImageUrlTargetId(null);
                          }}
                          className="p-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white"
                          title="Remove image"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Short Video Section */}
          <div className="rounded-2xl border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileVideo className="w-4 h-4 text-pink-400" />
                <span className="text-xs font-bold text-white">Short Video ({videos.length})</span>
              </div>
              <label className="cursor-pointer inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-pink-600 hover:bg-pink-500 text-white text-xs font-bold transition">
                <Upload className="w-3.5 h-3.5" />
                <span>{uploadingVideo ? 'Uploading...' : 'Upload Short Video'}</span>
                <input
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime,video/x-m4v,.mp4,.webm,.mov,.m4v"
                  disabled={uploadingVideo}
                  onChange={(e) => handleVideoFileSelected(e)}
                  className="hidden"
                />
              </label>
            </div>

            {/* Option B: Add Video by URL */}
            <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="news-video-url-input" className="text-[11px] font-bold text-zinc-300 flex items-center gap-1.5">
                  <Link2 className="w-3.5 h-3.5 text-pink-400" />
                  <span>{replaceVideoUrlTargetId ? 'Replace Selected Video via Video URL' : 'Video URL'}</span>
                </label>
                {replaceVideoUrlTargetId && (
                  <button
                    type="button"
                    onClick={() => {
                      setReplaceVideoUrlTargetId(null);
                      setVideoUrlInput('');
                      setVideoUrlError(null);
                    }}
                    className="text-[10px] font-semibold text-zinc-400 hover:text-white underline"
                  >
                    Cancel Replace
                  </button>
                )}
              </div>
              <div className="flex items-center gap-2">
                <input
                  id="news-video-url-input"
                  type="url"
                  value={videoUrlInput}
                  disabled={validatingVideoUrl}
                  onChange={(e) => {
                    setVideoUrlInput(e.target.value);
                    if (videoUrlError) setVideoUrlError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddOrReplaceVideoUrl();
                    }
                  }}
                  placeholder="YouTube, YouTube Shorts, Vimeo, or direct .mp4/.webm/.mov URL"
                  className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-zinc-950 border border-zinc-800 text-xs text-white placeholder:text-zinc-500 focus:outline-none focus:border-pink-500"
                />
                <button
                  type="button"
                  disabled={validatingVideoUrl || uploadingVideo}
                  onClick={handleAddOrReplaceVideoUrl}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-pink-600/20 hover:bg-pink-600/35 text-pink-300 border border-pink-500/40 text-xs font-bold transition shrink-0 disabled:opacity-50"
                >
                  {validatingVideoUrl ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  <span>{validatingVideoUrl ? 'Checking...' : replaceVideoUrlTargetId ? 'Replace Video' : 'Add Video'}</span>
                </button>
              </div>
              <p className="text-[10px] text-zinc-500">
                Supports YouTube, YouTube Shorts, Vimeo, or direct playable MP4 / WebM / MOV video links.
              </p>
              {videoUrlError && (
                <div className="flex items-start gap-1.5 text-[11px] text-rose-300 bg-rose-950/50 border border-rose-700/50 rounded-lg px-2.5 py-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                  <span>{videoUrlError}</span>
                </div>
              )}
            </div>

            {uploadingVideo && (
              <div className="space-y-1">
                <div className="flex justify-between text-[11px] text-pink-300">
                  <span>{replacingVideoId ? 'Replacing video...' : 'Uploading short video chunks to cloud...'}</span>
                  <span>{videoProgress}%</span>
                </div>
                <div className="h-1.5 bg-zinc-800 rounded-full overflow-hidden">
                  <div className="h-full bg-pink-500 transition-all" style={{ width: `${videoProgress}%` }} />
                </div>
              </div>
            )}

            {videos.length === 0 ? (
              <p className="text-[11px] text-zinc-500 py-4 text-center border border-dashed border-zinc-800 rounded-xl">
                Upload an MP4, WebM, or MOV short video clip from your device or paste a Video URL above.
              </p>
            ) : (
              <div className="space-y-2.5">
                {videos.map((vid) => {
                  const badge = getNewsMediaSourceBadge(vid);
                  const playback = getNewsVideoPlaybackConfig(vid);
                  const isBroken = Boolean(brokenPreviewVideoIds[vid.id]);
                  return (
                    <div key={vid.id} className="rounded-xl overflow-hidden border border-zinc-800 bg-black space-y-2 p-2.5">
                      {playback.kind === 'iframe' ? (
                        <div className={playback.isShort ? 'w-full max-w-[200px] mx-auto aspect-[9/16] rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800' : 'w-full aspect-video rounded-lg overflow-hidden bg-zinc-950 border border-zinc-800'}>
                          <iframe
                            src={playback.embedUrl}
                            title={vid.originalName || playback.sourceLabel}
                            className="w-full h-full"
                            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                            allowFullScreen
                            referrerPolicy="strict-origin-when-cross-origin"
                          />
                        </div>
                      ) : isBroken ? (
                        <div className="py-6 px-3 rounded-lg bg-zinc-950 border border-zinc-800 text-center space-y-1">
                          <AlertTriangle className="w-5 h-5 text-rose-400 mx-auto" />
                          <p className="text-[11px] text-rose-300">
                            Video preview failed to load in browser. Check the URL or replace this video.
                          </p>
                        </div>
                      ) : (
                        <video
                          src={playback.videoSrc}
                          controls
                          playsInline
                          preload="metadata"
                          onError={() => setBrokenPreviewVideoIds((p) => ({ ...p, [vid.id]: true }))}
                          className="w-full max-h-48 rounded-lg bg-black"
                        />
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2 px-1 text-[11px] text-zinc-400">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={`px-1.5 py-0.5 rounded text-[9px] font-bold border shrink-0 ${
                              badge.isExternal
                                ? 'bg-pink-950/70 text-pink-300 border-pink-500/40'
                                : 'bg-zinc-900 text-zinc-200 border-zinc-700'
                            }`}
                          >
                            {badge.label}
                          </span>
                          <span className="truncate">{vid.originalName || vid.filename || vid.url}</span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <label className="cursor-pointer px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 font-semibold">
                            Replace File
                            <input
                              type="file"
                              accept="video/mp4,video/webm,video/quicktime,video/x-m4v,.mp4,.webm,.mov,.m4v"
                              onChange={(e) => handleVideoFileSelected(e, vid.id)}
                              className="hidden"
                            />
                          </label>
                          <button
                            type="button"
                            onClick={() => {
                              setReplaceVideoUrlTargetId(vid.id);
                              setVideoUrlInput(badge.isExternal ? vid.url : '');
                              setVideoUrlError(null);
                            }}
                            className="px-2 py-1 rounded-lg bg-pink-700/80 hover:bg-pink-600 text-white font-semibold"
                          >
                            Replace URL
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setVideos((prev) => prev.filter((x) => x.id !== vid.id));
                              if (replaceVideoUrlTargetId === vid.id) setReplaceVideoUrlTargetId(null);
                            }}
                            className="px-2 py-1 rounded-lg bg-rose-600/90 hover:bg-rose-500 text-white font-semibold"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons: Save Draft, Preview, Publish */}
        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-zinc-800">
          <button
            type="button"
            onClick={() => {
              syncEditorHtml();
              setShowPreviewModal(true);
            }}
            className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-bold border border-zinc-700 transition"
          >
            <Eye className="w-4 h-4 text-sky-400" />
            <span>Preview Post</span>
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              disabled={savingAction !== null || uploadingImages || uploadingVideo}
              onClick={() => handleSaveOrPublish('draft')}
              className="flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-amber-300 border border-amber-500/40 text-xs font-bold transition disabled:opacity-50"
            >
              {savingAction === 'draft' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              <span>{editingPost?.status === 'published' ? 'Unpublish to Draft' : 'Save Draft'}</span>
            </button>

            <button
              type="button"
              disabled={savingAction !== null || uploadingImages || uploadingVideo}
              onClick={() => handleSaveOrPublish('published')}
              className="flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-500 hover:to-pink-500 text-white text-xs font-extrabold shadow-lg transition disabled:opacity-50"
            >
              {savingAction === 'publish' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
              <span>{editingPost?.status === 'published' ? 'Update Published Post' : 'Publish News Post'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Existing News Posts List */}
      <div className="bg-zinc-900/70 border border-zinc-800 rounded-2xl p-4 sm:p-6 space-y-4">
        <h3 className="text-sm font-bold text-white">All News Posts ({posts.length})</h3>

        {loading ? (
          <div className="py-10 text-center text-xs text-zinc-400 flex items-center justify-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin text-purple-400" />
            <span>Loading news articles...</span>
          </div>
        ) : posts.length === 0 ? (
          <div className="py-10 text-center space-y-2 border border-dashed border-zinc-800 rounded-xl">
            <Newspaper className="w-8 h-8 text-zinc-600 mx-auto" />
            <p className="text-xs font-semibold text-zinc-400">No News posts created yet.</p>
            <p className="text-[11px] text-zinc-500">Use the editor above to save a draft or publish your first PiFlix+ update.</p>
          </div>
        ) : (
          <div className="space-y-3">
            {posts.map((post) => (
              <div
                key={post.id}
                className="flex flex-col md:flex-row md:items-center justify-between gap-4 p-4 rounded-xl bg-zinc-950/80 border border-zinc-800 hover:border-zinc-700 transition"
              >
                <div className="flex items-start gap-3.5 min-w-0 flex-1">
                  {post.images?.[0] ? (
                    <img
                      src={resolveNewsMediaSrc(post.images[0].url)}
                      alt={post.title}
                      className="w-20 h-14 object-cover rounded-lg border border-zinc-800 shrink-0"
                    />
                  ) : (
                    <div className="w-20 h-14 rounded-lg bg-zinc-900 border border-zinc-800 flex items-center justify-center shrink-0">
                      <Newspaper className="w-5 h-5 text-purple-400/60" />
                    </div>
                  )}

                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                          post.status === 'published'
                            ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                            : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                        }`}
                      >
                        {post.status === 'published' ? 'Published' : 'Draft'}
                      </span>
                      <h4 className="text-sm font-bold text-white truncate">{post.title}</h4>
                    </div>

                    <p className="text-xs text-zinc-400 line-clamp-1">
                      {post.plainText || 'Formatted media update'}
                    </p>

                    <div className="flex flex-wrap items-center gap-3 text-[11px] text-zinc-500">
                      <span>{post.authorName}</span>
                      <span>•</span>
                      <span>{new Date(post.publishedAt || post.updatedAt || post.createdAt).toLocaleString()}</span>
                      <span>•</span>
                      <span className="inline-flex items-center gap-1 text-pink-400">
                        <Heart className="w-3 h-3" /> {post.likesCount || 0}
                      </span>
                      <span className="inline-flex items-center gap-1 text-sky-400">
                        <MessageCircle className="w-3 h-3" /> {post.commentsCount || 0}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => handleEditPost(post)}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-xs font-semibold text-white transition"
                  >
                    <Edit2 className="w-3.5 h-3.5 text-sky-400" />
                    <span>Edit</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleTogglePublishStatus(post)}
                    className={`flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold border transition ${
                      post.status === 'published'
                        ? 'bg-amber-950/40 hover:bg-amber-900/50 text-amber-300 border-amber-700/50'
                        : 'bg-emerald-950/40 hover:bg-emerald-900/50 text-emerald-300 border-emerald-700/50'
                    }`}
                  >
                    <Globe className="w-3.5 h-3.5" />
                    <span>{post.status === 'published' ? 'Unpublish' : 'Publish'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setDeleteTarget(post)}
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-950/50 hover:bg-rose-900/70 text-rose-300 border border-rose-800/60 text-xs font-semibold transition"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Delete</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Preview Modal */}
      {showPreviewModal && (
        <div className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-2xl max-h-[85vh] overflow-y-auto bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 pb-3">
              <span className="text-xs font-bold uppercase tracking-wider text-purple-400">
                News Feed Reader Preview
              </span>
              <button
                type="button"
                onClick={() => setShowPreviewModal(false)}
                className="p-1.5 rounded-lg bg-zinc-800 text-zinc-300 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3">
              <div className="flex items-center gap-2 text-xs text-zinc-400">
                <span className="px-2 py-0.5 rounded-full bg-purple-600/20 text-purple-300 border border-purple-500/30 font-bold">
                  {authorName || 'PiFlix+ Official'}
                </span>
                <span>• Preview Mode</span>
              </div>
              <h2 className="text-xl font-extrabold text-white">{title || 'Untitled Post'}</h2>

              <div
                className="text-sm text-zinc-200 leading-relaxed space-y-2 [&_h2]:text-lg [&_h2]:font-extrabold [&_h2]:text-white [&_h2]:mt-3 [&_h3]:text-base [&_h3]:font-bold [&_h3]:text-purple-300 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_a]:text-purple-400 [&_a]:underline [&_p]:mb-2"
                dangerouslySetInnerHTML={{ __html: sanitizeNewsHtml(editorRef.current?.innerHTML || contentHtml) }}
              />

              {images.length > 0 && (
                <div className={`grid gap-2.5 ${images.length === 1 ? 'grid-cols-1' : 'grid-cols-2'}`}>
                  {images.map((img) => (
                    <img
                      key={img.id}
                      src={resolveNewsMediaSrc(img.url)}
                      alt={img.originalName || 'Preview'}
                      className="w-full max-h-72 object-cover rounded-xl border border-zinc-800"
                    />
                  ))}
                </div>
              )}

              {videos.map((vid) => {
                const playback = getNewsVideoPlaybackConfig(vid);
                return playback.kind === 'iframe' ? (
                  <div
                    key={vid.id}
                    className={
                      playback.isShort
                        ? 'w-full max-w-xs mx-auto aspect-[9/16] rounded-xl overflow-hidden bg-black border border-zinc-800'
                        : 'w-full aspect-video rounded-xl overflow-hidden bg-black border border-zinc-800'
                    }
                  >
                    <iframe
                      src={playback.embedUrl}
                      title={vid.originalName || playback.sourceLabel}
                      className="w-full h-full"
                      allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                      allowFullScreen
                      referrerPolicy="strict-origin-when-cross-origin"
                    />
                  </div>
                ) : (
                  <video
                    key={vid.id}
                    src={playback.videoSrc}
                    controls
                    playsInline
                    className="w-full max-h-80 rounded-xl bg-black border border-zinc-800"
                  />
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteTarget && (
        <div className="fixed inset-0 z-[80] bg-black/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md bg-zinc-950 border border-zinc-800 rounded-2xl p-6 space-y-4 shadow-2xl">
            <div className="flex items-start gap-3">
              <div className="p-2.5 rounded-xl bg-rose-500/15 border border-rose-500/30 text-rose-400 shrink-0">
                <Trash2 className="w-5 h-5" />
              </div>
              <div className="space-y-1">
                <h3 className="text-base font-bold text-white">Delete News Post?</h3>
                <p className="text-xs text-zinc-400 leading-relaxed">
                  Are you sure you want to permanently delete <strong className="text-white">"{deleteTarget.title}"</strong> along with all of its comments, replies, and likes?
                </p>
              </div>
            </div>
            <div className="flex justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={deleting}
                onClick={() => setDeleteTarget(null)}
                className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-xs font-bold text-zinc-200"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={deleting}
                onClick={confirmDeletePost}
                className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-xs font-bold text-white"
              >
                {deleting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>Delete Permanently</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
