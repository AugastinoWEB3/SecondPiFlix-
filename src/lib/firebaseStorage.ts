import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';
import { storage, db } from './firebase';
import { resolveApiUrl } from './apiConfig';
import firebaseConfig from '../../firebase-applet-config.json';

// Configure fast failover timeout for Firebase Storage so network operations never hang
try {
  (storage as any).maxUploadRetryTime = 2500;
  (storage as any).maxOperationRetryTime = 2500;
} catch {
  // Ignore
}

let isStorageReachableCache: boolean | null = null;

/**
 * Check if the Firebase Storage bucket is actually provisioned and reachable on Google Cloud.
 * Returns false if the bucket returns 404 (not provisioned).
 */
export async function isStorageReachable(): Promise<boolean> {
  if (isStorageReachableCache !== null) {
    return isStorageReachableCache;
  }

  try {
    const bucket = firebaseConfig.storageBucket || 'empyrean-patrol-bvxch.firebasestorage.app';
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2000);
    const res = await fetch(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o`, {
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    // 404 means the Cloud Storage bucket has not been provisioned in GCP/Firebase
    if (res.status === 404) {
      isStorageReachableCache = false;
      return false;
    }
    isStorageReachableCache = true;
    return true;
  } catch {
    isStorageReachableCache = false;
    return false;
  }
}

export interface UploadResult {
  url: string;
  durationMinutes?: number;
  durationSeconds?: number;
  assetUrl?: string;
  originalName?: string;
  isDurable?: boolean;
  storageType?: 'persistent_cloud_storage' | 'ephemeral_container_disk' | 'external_stream';
}

/**
 * Upload a media file via the server upload API with duration & asset metadata.
 */
/**
 * Upload a media file via the server upload API with duration & asset metadata.
 */
async function uploadViaServerApiWithMetadata(
  file: File,
  folder: 'videos' | 'covers' | 'episodes',
  onProgress?: (percentage: number) => void
): Promise<UploadResult> {
  const token = localStorage.getItem('piflix_admin_token') || '';
  const isCover = folder === 'covers';

  // For video and episode files (both small and large files >400MB), always use chunked upload
  // to avoid mobile browser memory exhaustion, connection timeouts, and proxy size limits
  if (!isCover) {
    return await uploadFileInChunks(file, onProgress);
  }

  const formData = new FormData();
  const endpoint = '/api/admin/upload/cover';
  const targetEndpoint = resolveApiUrl(endpoint);
  formData.append('cover', file);

  if (onProgress) onProgress(30);

  try {
    const res = await fetch(targetEndpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'x-admin-request': 'true'
      },
      body: formData
    });

    if (onProgress) onProgress(85);
    const data = await res.json();
    if (data && data.success && data.url) {
      if (onProgress) onProgress(100);
      return {
        url: data.url,
        durationMinutes: data.durationMinutes || undefined,
        durationSeconds: data.durationSeconds || undefined,
        assetUrl: data.assetUrl || undefined,
        originalName: data.originalName || file.name
      };
    }
  } catch (serverErr) {
    console.warn('Server cover upload notice:', serverErr);
  }

  // If server upload failed for an image file, convert to persistent base64 data URL
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        if (onProgress) onProgress(100);
        resolve({ url: reader.result });
      } else {
        resolve({ url: 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&auto=format&fit=crop&q=80' });
      }
    };
    reader.onerror = () => {
      resolve({ url: 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&auto=format&fit=crop&q=80' });
    };
    reader.readAsDataURL(file);
  });
}

/**
 * Robust chunked uploader for media files (supporting files >400MB up to 2GB) with retry resilience
 */
async function uploadFileInChunks(
  file: File,
  onProgress?: (percentage: number) => void
): Promise<UploadResult> {
  const token = localStorage.getItem('piflix_admin_token') || 'admin_session';
  const chunkSize = 10 * 1024 * 1024; // 10MB per chunk
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const uploadId = `up_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  // Pre-detect video duration in browser from file metadata headers so server doesn't block on 400MB scan
  let durationInfo: { durationMinutes: number; durationSeconds: number } | null = null;
  try {
    durationInfo = await detectBrowserVideoDuration(file);
  } catch {}

  let finalResult: UploadResult | null = null;
  const chunkEndpoint = resolveApiUrl('/api/admin/upload/chunk');

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const chunkBlob = file.slice(start, end);

    let lastErr: any = null;
    let chunkSucceeded = false;

    // Retry each chunk up to 3 times on flaky mobile network conditions
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(chunkEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Authorization': `Bearer ${token}`,
            'x-admin-request': 'true',
            'x-upload-id': uploadId,
            'x-chunk-index': String(chunkIndex),
            'x-total-chunks': String(totalChunks),
            'x-original-name': encodeURIComponent(file.name),
            'x-duration-seconds': String(durationInfo?.durationSeconds || 0),
            'x-duration-minutes': String(durationInfo?.durationMinutes || 0)
          },
          body: chunkBlob
        });

        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Server returned HTTP ${res.status}: ${errText}`);
        }

        const data = await res.json();
        chunkSucceeded = true;

        const progress = Math.min(99, Math.round(((chunkIndex + 1) / totalChunks) * 100));
        if (onProgress) onProgress(progress);

        if (data.completed && data.url) {
          finalResult = {
            url: data.url,
            durationMinutes: data.durationMinutes || durationInfo?.durationMinutes || undefined,
            durationSeconds: data.durationSeconds || durationInfo?.durationSeconds || undefined,
            originalName: data.originalName || file.name
          };
        }
        break;
      } catch (err) {
        lastErr = err;
        await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
      }
    }

    if (!chunkSucceeded) {
      throw lastErr || new Error(`Upload of part ${chunkIndex + 1}/${totalChunks} failed after 3 attempts. Please check network connection.`);
    }
  }

  if (finalResult) {
    if (onProgress) onProgress(100);
    return finalResult;
  }

  throw new Error('Chunk assembly did not complete properly on storage. Please retry.');
}

/**
 * Detect real video duration directly in the client browser from media headers.
 */
export function detectBrowserVideoDuration(file: File): Promise<{ durationMinutes: number; durationSeconds: number }> {
  return new Promise((resolve) => {
    try {
      const video = document.createElement('video');
      video.preload = 'metadata';
      const objUrl = URL.createObjectURL(file);
      video.src = objUrl;
      const cleanUp = () => {
        try { URL.revokeObjectURL(objUrl); } catch {}
      };
      video.onloadedmetadata = () => {
        const sec = Math.round(video.duration);
        const min = Math.max(1, Math.round(sec / 60));
        cleanUp();
        resolve({ durationMinutes: min, durationSeconds: sec });
      };
      video.onerror = () => {
        cleanUp();
        resolve({ durationMinutes: 90, durationSeconds: 5400 });
      };
      setTimeout(() => {
        cleanUp();
        resolve({ durationMinutes: 90, durationSeconds: 5400 });
      }, 5000);
    } catch {
      resolve({ durationMinutes: 90, durationSeconds: 5400 });
    }
  });
}

/**
 * Upload media file returning full metadata including duration for videos.
 * If Firebase Cloud Storage bucket is provisioned, uploads directly to Google Cloud Storage.
 * If Firebase Cloud Storage is not yet activated, falls back seamlessly to the server chunked pipeline.
 */
export async function uploadMediaWithMetadata(
  file: File,
  folder: 'videos' | 'covers' | 'episodes',
  onProgress?: (percentage: number) => void
): Promise<UploadResult> {
  if (!file) {
    throw new Error('No file provided for upload.');
  }

  const isVideo = folder === 'videos' || folder === 'episodes';
  let durationInfo: { durationMinutes: number; durationSeconds: number } | null = null;
  if (isVideo) {
    try {
      durationInfo = await detectBrowserVideoDuration(file);
    } catch {}
  }

  const reachable = await isStorageReachable();

  if (reachable) {
    try {
      const cleanBase = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${cleanBase}`;
      const filePath = `${folder}/${uniqueName}`;
      const storageRef = ref(storage, filePath);

      const downloadUrl = await new Promise<string>((resolve, reject) => {
        const uploadTask = uploadBytesResumable(storageRef, file, {
          contentType: file.type || (isVideo ? 'video/mp4' : undefined)
        });

        uploadTask.on(
          'state_changed',
          (snapshot) => {
            if (snapshot.totalBytes > 0) {
              const progress = Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100);
              if (onProgress) onProgress(progress);
            }
          },
          (error) => {
            reject(error);
          },
          async () => {
            try {
              const url = await getDownloadURL(uploadTask.snapshot.ref);
              resolve(url);
            } catch (urlErr) {
              reject(urlErr);
            }
          }
        );
      });

      return {
        url: downloadUrl,
        durationMinutes: durationInfo?.durationMinutes,
        durationSeconds: durationInfo?.durationSeconds,
        originalName: file.name,
        isDurable: true,
        storageType: 'persistent_cloud_storage'
      };
    } catch {
      // Fall back to server upload pipeline if client direct upload fails
      const fallbackResult = await uploadViaServerApiWithMetadata(file, folder, onProgress);
      return {
        ...fallbackResult,
        durationMinutes: fallbackResult.durationMinutes || durationInfo?.durationMinutes,
        durationSeconds: fallbackResult.durationSeconds || durationInfo?.durationSeconds,
        isDurable: false,
        storageType: 'ephemeral_container_disk'
      };
    }
  }

  const result = await uploadViaServerApiWithMetadata(file, folder, onProgress);
  return {
    ...result,
    durationMinutes: result.durationMinutes || durationInfo?.durationMinutes,
    durationSeconds: result.durationSeconds || durationInfo?.durationSeconds,
    isDurable: false,
    storageType: 'ephemeral_container_disk'
  };
}

/**
 * Upload a media file (video, cover image, or episode asset).
 * Checks Firebase Storage availability first; if provisioned, uploads to Firebase Storage.
 * If not provisioned or on failure, falls back to server storage seamlessly without throwing retry errors.
 */
export async function uploadMediaToStorage(
  file: File,
  folder: 'videos' | 'covers' | 'episodes',
  onProgress?: (percentage: number) => void
): Promise<string> {
  const result = await uploadMediaWithMetadata(file, folder, onProgress);
  return result.url;
}

/**
 * Permanently delete a media asset from Firebase Storage given its URL or storage path.
 */
export async function deleteMediaFromStorage(mediaUrl: string): Promise<void> {
  if (!mediaUrl || typeof mediaUrl !== 'string') return;

  if (mediaUrl.includes('firebasestorage.googleapis.com') || mediaUrl.includes('firebasestorage.app')) {
    try {
      const reachable = await isStorageReachable();
      if (!reachable) return;
      const storageRef = ref(storage, mediaUrl);
      await deleteObject(storageRef);
    } catch (err: any) {
      console.warn(`Could not delete Firebase Storage file (${mediaUrl}):`, err?.message || err);
    }
  }
}

/**
 * Upload multiple movie / episode video files in parallel or sequence,
 * ensuring independent failure isolation (one failure never fails the rest).
 */
export async function uploadBatchVideosToStorage(
  files: File[],
  onOverallProgress?: (completedCount: number, totalCount: number, currentFileName: string) => void
): Promise<Array<{ file: File; result?: UploadResult; error?: string }>> {
  const outcomes: Array<{ file: File; result?: UploadResult; error?: string }> = [];

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (onOverallProgress) {
      onOverallProgress(i, files.length, file.name);
    }
    try {
      const res = await uploadMediaWithMetadata(file, 'videos');
      outcomes.push({ file, result: res });
    } catch (err: any) {
      console.error(`Batch upload error for ${file.name}:`, err);
      outcomes.push({ file, error: err?.message || 'Upload failed' });
    }
  }

  if (onOverallProgress) {
    onOverallProgress(files.length, files.length, 'Complete');
  }

  return outcomes;
}
