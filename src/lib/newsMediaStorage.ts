import { ref, uploadBytesResumable, getDownloadURL } from 'firebase/storage';
import { doc, setDoc } from 'firebase/firestore';
import { auth, db, storage } from './firebase';
import { resolveApiUrl } from './apiConfig';
import { isStorageReachable, detectBrowserVideoDuration } from './firebaseStorage';
import { NewsMediaItem } from '../types';

const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'image/gif'
]);

const ALLOWED_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-m4v'
]);

const MAX_IMAGE_BYTES = 15 * 1024 * 1024; // 15MB source image
const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50MB short news video

async function getAdminAuthToken(): Promise<string> {
  try {
    if (auth.currentUser) {
      const fresh = await auth.currentUser.getIdToken();
      if (fresh) return fresh;
    }
  } catch {
    // fallback to localStorage
  }
  return localStorage.getItem('piflix_admin_token') || '';
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      resolve(res.replace(/^data:[^;]+;base64,/, ''));
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read image file'));
    reader.readAsDataURL(file);
  });
}

/**
 * Compresses non-GIF raster images cleanly so their base64 representation stays safely
 * under Firestore's 1 MiB document limit (<= 680KB raw) when Firebase Cloud Storage is unavailable.
 */
async function compressImageIfNeeded(file: File): Promise<File> {
  const TARGET_MAX_RAW_BYTES = 680 * 1024;
  if (file.type === 'image/gif' || file.size <= TARGET_MAX_RAW_BYTES) {
    return file;
  }

  return new Promise((resolve) => {
    try {
      const img = new Image();
      const objUrl = URL.createObjectURL(file);
      img.onload = async () => {
        try {
          const baseName = file.name.replace(/\.[^.]+$/, '') || 'news_image';
          const dimensionSteps = [1600, 1280, 1024];
          const qualitySteps = [0.84, 0.72, 0.58, 0.45];

          let bestBlob: Blob | null = null;

          for (const maxDim of dimensionSteps) {
            let width = img.naturalWidth || 1280;
            let height = img.naturalHeight || 720;
            if (width > maxDim || height > maxDim) {
              const ratio = Math.min(maxDim / width, maxDim / height);
              width = Math.max(1, Math.round(width * ratio));
              height = Math.max(1, Math.round(height * ratio));
            }

            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            const ctx = canvas.getContext('2d');
            if (!ctx) break;
            ctx.drawImage(img, 0, 0, width, height);

            for (const q of qualitySteps) {
              const blob = await new Promise<Blob | null>((resBlob) =>
                canvas.toBlob((b) => resBlob(b), 'image/jpeg', q)
              );
              if (!blob) continue;
              bestBlob = blob;
              if (blob.size <= TARGET_MAX_RAW_BYTES) {
                URL.revokeObjectURL(objUrl);
                return resolve(new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
              }
            }
          }

          URL.revokeObjectURL(objUrl);
          if (bestBlob) {
            return resolve(new File([bestBlob], `${baseName}.jpg`, { type: 'image/jpeg' }));
          }
          resolve(file);
        } catch {
          URL.revokeObjectURL(objUrl);
          resolve(file);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        resolve(file);
      };
      img.src = objUrl;
    } catch {
      resolve(file);
    }
  });
}

export async function uploadNewsImage(
  file: File,
  onProgress?: (percent: number) => void
): Promise<NewsMediaItem> {
  if (!file) {
    throw new Error('No image file selected.');
  }

  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (!ALLOWED_IMAGE_TYPES.has(file.type) && !['jpg', 'jpeg', 'png', 'webp', 'gif'].includes(ext)) {
    throw new Error(`Unsupported image format (${file.type || ext}). Please upload JPG, PNG, WebP, or GIF.`);
  }

  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error('Image exceeds the 15MB upload limit. Please select a smaller image.');
  }

  if (onProgress) onProgress(5);

  // 1. Attempt direct upload to Firebase Cloud Storage when provisioned
  const reachable = await isStorageReachable();
  if (reachable) {
    try {
      const cleanBase = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${cleanBase}`;
      const storageRef = ref(storage, `news/images/${uniqueName}`);

      const downloadUrl = await new Promise<string>((resolve, reject) => {
        const task = uploadBytesResumable(storageRef, file, {
          contentType: file.type || 'image/jpeg'
        });
        task.on(
          'state_changed',
          (snap) => {
            if (snap.totalBytes > 0 && onProgress) {
              onProgress(Math.round((snap.bytesTransferred / snap.totalBytes) * 100));
            }
          },
          (err) => reject(err),
          async () => {
            try {
              resolve(await getDownloadURL(task.snapshot.ref));
            } catch (e) {
              reject(e);
            }
          }
        );
      });

      if (onProgress) onProgress(100);
      return {
        id: `nimg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        type: 'image',
        url: downloadUrl,
        originalName: file.name,
        mimeType: file.type || 'image/jpeg',
        size: file.size,
        storageType: 'firebase_storage'
      };
    } catch (storageErr) {
      console.warn('[News Image Upload] Firebase Storage upload fell back to cloud API:', storageErr);
    }
  }

  // 2. Cloud Firestore + server persistence pipeline
  const preparedFile = await compressImageIfNeeded(file);
  if (onProgress) onProgress(30);

  const token = await getAdminAuthToken();
  const formData = new FormData();
  formData.append('image', preparedFile);

  const res = await fetch(resolveApiUrl('/api/admin/news/upload-image'), {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'x-admin-request': 'true'
    },
    body: formData
  });

  if (onProgress) onProgress(85);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.url) {
    throw new Error(data?.error || `Image upload failed (HTTP ${res.status}).`);
  }

  const assetId = data.assetId || `nimg_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  let isPersistent = Boolean(data.persistent);

  // If server-side Firestore REST backup did not confirm persistence, write directly via authenticated Firebase SDK
  if (!isPersistent && auth.currentUser && preparedFile.size <= 720 * 1024) {
    try {
      const base64Str = await fileToBase64(preparedFile);
      if (base64Str.length <= 960000) {
        await setDoc(
          doc(db, 'media_assets', assetId),
          {
            assetId,
            filename: data.filename || `${assetId}.jpg`,
            mimeType: data.mimeType || preparedFile.type || 'image/jpeg',
            data: base64Str,
            kind: 'news_image',
            createdAt: new Date().toISOString()
          },
          { merge: true }
        );
        isPersistent = true;
      }
    } catch (directErr) {
      console.warn('[News Image Direct Firestore Persistence Fallback Notice]:', directErr);
    }
  }

  if (!isPersistent) {
    throw new Error(
      data?.firestoreError
        ? `Image could not be saved to permanent cloud storage (${data.firestoreError}). Please try a smaller image or re-sign in as Admin.`
        : 'Image could not be saved to permanent cloud storage. Please try again.'
    );
  }

  if (onProgress) onProgress(100);
  return {
    id: assetId,
    type: 'image',
    url: data.assetUrl || data.url,
    assetUrl: data.assetUrl || data.url,
    filename: data.filename,
    originalName: file.name,
    mimeType: data.mimeType || preparedFile.type,
    size: data.size || preparedFile.size,
    storageType: 'firestore_cloud'
  };
}

export async function uploadNewsVideo(
  file: File,
  onProgress?: (percent: number) => void
): Promise<NewsMediaItem> {
  if (!file) {
    throw new Error('No video file selected.');
  }

  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  if (!ALLOWED_VIDEO_TYPES.has(file.type) && !['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
    throw new Error(`Unsupported video format (${file.type || ext}). Please upload MP4, WebM, or MOV.`);
  }

  if (file.size > MAX_VIDEO_BYTES) {
    throw new Error('Short video exceeds the 50MB News upload limit.');
  }

  if (onProgress) onProgress(3);

  let durationSeconds: number | undefined;
  try {
    const dur = await detectBrowserVideoDuration(file);
    if (dur?.durationSeconds) {
      durationSeconds = dur.durationSeconds;
    }
  } catch {
    // ignore duration detection failure
  }

  // 1. Attempt direct upload to Firebase Cloud Storage when provisioned
  const reachable = await isStorageReachable();
  if (reachable) {
    try {
      const cleanBase = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const uniqueName = `${Date.now()}_${Math.random().toString(36).substring(2, 8)}_${cleanBase}`;
      const storageRef = ref(storage, `news/videos/${uniqueName}`);

      const downloadUrl = await new Promise<string>((resolve, reject) => {
        const task = uploadBytesResumable(storageRef, file, {
          contentType: file.type || 'video/mp4'
        });
        task.on(
          'state_changed',
          (snap) => {
            if (snap.totalBytes > 0 && onProgress) {
              onProgress(Math.round((snap.bytesTransferred / snap.totalBytes) * 100));
            }
          },
          (err) => reject(err),
          async () => {
            try {
              resolve(await getDownloadURL(task.snapshot.ref));
            } catch (e) {
              reject(e);
            }
          }
        );
      });

      if (onProgress) onProgress(100);
      return {
        id: `nvid_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        type: 'video',
        url: downloadUrl,
        originalName: file.name,
        mimeType: file.type || 'video/mp4',
        size: file.size,
        durationSeconds,
        storageType: 'firebase_storage'
      };
    } catch (storageErr) {
      console.warn('[News Video Upload] Firebase Storage upload fell back to chunked cloud upload:', storageErr);
    }
  }

  // 2. Chunked upload (512KB chunks so Firestore cloud backup & mobile connections remain stable)
  const token = await getAdminAuthToken();
  const chunkSize = 512 * 1024; // 512KB per chunk
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const uploadId = `nvid_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const chunkEndpoint = resolveApiUrl('/api/admin/news/upload-video-chunk');

  let finalData: any = null;

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex++) {
    const start = chunkIndex * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const chunkBlob = file.slice(start, end);

    let lastErr: any = null;
    let ok = false;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(chunkEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            'x-admin-request': 'true',
            'x-upload-id': uploadId,
            'x-chunk-index': String(chunkIndex),
            'x-total-chunks': String(totalChunks),
            'x-original-name': encodeURIComponent(file.name),
            'x-mime-type': file.type || 'video/mp4',
            'x-duration-seconds': String(durationSeconds || 0)
          },
          body: chunkBlob
        });

        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `Chunk ${chunkIndex + 1}/${totalChunks} failed (HTTP ${res.status})`);
        }

        ok = true;
        if (onProgress) {
          onProgress(Math.min(98, Math.round(((chunkIndex + 1) / totalChunks) * 100)));
        }
        if (json.completed) {
          finalData = json;
        }
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }

    if (!ok) {
      throw lastErr || new Error('News video upload failed.');
    }
  }

  if (!finalData?.url) {
    throw new Error('News video assembly did not return a playable URL.');
  }

  if (onProgress) onProgress(100);
  return {
    id: finalData.fileId || uploadId,
    type: 'video',
    url: finalData.url,
    filename: finalData.filename,
    originalName: file.name,
    mimeType: finalData.mimeType || file.type || 'video/mp4',
    size: finalData.size || file.size,
    durationSeconds: finalData.durationSeconds || durationSeconds,
    storageType: finalData.persistent ? 'firestore_cloud' : 'persistent_storage'
  };
}
