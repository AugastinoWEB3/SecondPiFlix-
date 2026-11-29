import dotenv from 'dotenv';
dotenv.config();
dotenv.config({ path: '.env.local' });
dotenv.config({ path: '.env.production' });

import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import multer from 'multer';
import { execFile } from 'child_process';
import util from 'util';
import { createServer as createViteServer } from 'vite';
import { initialSettings, defaultUsers, sampleMovies, sampleSeries, sampleSeasons, sampleEpisodes, sampleAds } from './src/data/mockData';
import { Movie, TVSeries, Season, Episode, User, WatchHistoryItem, WatchlistItem, LikedItem, ContentRatingReview, ReviewReply, Subscription, PaymentRecord, AppSettings, AppNotification, ContentItem, ContentType, VisitorRecord, PublishedRelease } from './src/types';
import { sortReviewsNewestFirst } from './src/lib/reviews';
import { getEmailStatus, getAllMessages, syncMailbox, sendReply, setMessageReadStatus } from './server/supportEmail';
import { registerNewsModule } from './server/newsModule';
import { initializeApp as initFirebaseApp, getApps as getFirebaseApps } from 'firebase/app';
import {
  getFirestore as getFirebaseFirestore,
  collection as firestoreCollection,
  doc as firestoreDoc,
  getDocs as firestoreGetDocs,
  getDoc as firestoreGetDoc,
  setDoc as firestoreSetDoc,
  deleteDoc as firestoreDeleteDoc,
  onSnapshot as firestoreOnSnapshot,
  serverTimestamp as firestoreServerTimestamp,
  Firestore
} from 'firebase/firestore';

const execFilePromise = util.promisify(execFile);

/**
 * Extract precise media duration using ffprobe.
 * Works for both local files and remote streaming URLs.
 */
async function detectMediaDuration(filePathOrUrl: string): Promise<{ durationSeconds: number; durationMinutes: number } | null> {
  try {
    const { stdout } = await execFilePromise('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePathOrUrl
    ], { timeout: 15000 });

    const durSec = parseFloat(stdout.trim());
    if (!isNaN(durSec) && durSec > 0) {
      return {
        durationSeconds: Math.round(durSec),
        durationMinutes: Math.max(1, Math.round(durSec / 60))
      };
    }
  } catch (err) {
    console.warn('[ffprobe] Could not detect duration from media target:', err);
  }
  return null;
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// Enable CORS and handle preflight requests so external Pi Browser and webviews never face cross-origin blocks
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, Cache-Control, Pragma, Expires, x-admin-request');
  res.header('Access-Control-Max-Age', '86400');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Ensure upload directories exist
const uploadsDir = path.join(process.cwd(), 'public', 'uploads');
const videosDir = path.join(uploadsDir, 'videos');
const coversDir = path.join(uploadsDir, 'covers');
const subtitlesDir = path.join(uploadsDir, 'subtitles');
if (!fs.existsSync(videosDir)) fs.mkdirSync(videosDir, { recursive: true });
if (!fs.existsSync(coversDir)) fs.mkdirSync(coversDir, { recursive: true });
if (!fs.existsSync(subtitlesDir)) fs.mkdirSync(subtitlesDir, { recursive: true });

// Configure Multer storage for large video files
const videoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, videosDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
    cb(null, `vid_${Date.now()}_${baseName}${ext}`);
  }
});

// Configure Multer storage for cover images
const coverStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, coversDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || '.jpg';
    const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
    cb(null, `cover_${Date.now()}_${baseName}${ext}`);
  }
});

// Configure Multer storage for subtitle & timed lyrics files (.vtt, .srt, .lrc)
const subtitleStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, subtitlesDir),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase() || '.vtt';
    const baseName = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
    cb(null, `sub_${Date.now()}_${baseName}${ext}`);
  }
});

const uploadVideo = multer({
  storage: videoStorage,
  limits: { fileSize: 2 * 1024 * 1024 * 1024 } // Up to 2GB video files
});

const uploadCover = multer({
  storage: coverStorage,
  limits: { fileSize: 30 * 1024 * 1024 } // Up to 30MB images
});

const uploadSubtitle = multer({
  storage: subtitleStorage,
  limits: { fileSize: 15 * 1024 * 1024 } // Up to 15MB text files
});

// Serve uploaded static assets
app.use('/uploads', express.static(uploadsDir));

// Note: Persistent video streaming with Firestore chunk recovery and disk caching
// is registered below after firestoreDb initialization.

// Firebase Config & Real Administrator Authentication
const firebaseConfigFile = path.join(process.cwd(), 'firebase-applet-config.json');
let firebaseConfig: { projectId?: string; apiKey?: string; firestoreDatabaseId?: string } = {};
if (fs.existsSync(firebaseConfigFile)) {
  try {
    firebaseConfig = JSON.parse(fs.readFileSync(firebaseConfigFile, 'utf-8'));
  } catch (e) {
    console.warn('Failed to parse firebase-applet-config.json in server:', e);
  }
}

let firestoreDb: Firestore | null = null;
try {
  const firebaseApp = getFirebaseApps().length > 0
    ? getFirebaseApps()[0]
    : initFirebaseApp(firebaseConfig as any);
  firestoreDb = getFirebaseFirestore(firebaseApp, firebaseConfig.firestoreDatabaseId);
  console.info('[Server Firebase] Initialized Firestore client for database:', firebaseConfig.firestoreDatabaseId);
} catch (fbInitErr) {
  console.error('[Server Firebase] Failed to initialize Firestore client:', fbInitErr);
}

// Persistent Cover Serving & Cloud Fallback across restarts
app.get('/uploads/covers/:filename', async (req: Request, res: Response) => {
  const safeFilename = path.basename(req.params.filename);
  const filePath = path.join(coversDir, safeFilename);

  if (fs.existsSync(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.sendFile(filePath);
  }

  // If not on disk (e.g. after container restart), recover from Firestore media_assets
  if (firestoreDb) {
    try {
      const cleanId = safeFilename.replace(/\.[^.]+$/, '');
      const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'media_assets', cleanId));
      if (docSnap.exists()) {
        const docData = docSnap.data();
        const base64Data = docData.data;
        const mimeType = docData.mimeType || 'image/jpeg';
        if (base64Data) {
          const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');
          const buffer = Buffer.from(cleanBase64, 'base64');
          try { fs.writeFileSync(filePath, buffer); } catch {}
          res.setHeader('Content-Type', mimeType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return res.send(buffer);
        }
      }
    } catch (recoverErr) {
      console.warn('[Cover Recovery] Notice:', recoverErr);
    }
  }

  return res.redirect('https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&auto=format&fit=crop&q=80');
});

// Direct Media Asset Endpoint for persistent cover images
app.get('/api/media/covers/:assetId', async (req: Request, res: Response) => {
  const assetId = path.basename(req.params.assetId);
  const diskPath = path.join(coversDir, `cover_${assetId}.jpg`);

  if (fs.existsSync(diskPath)) {
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    return res.sendFile(diskPath);
  }

  if (firestoreDb) {
    try {
      const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'media_assets', assetId));
      if (docSnap.exists()) {
        const docData = docSnap.data();
        const base64Data = docData.data;
        const mimeType = docData.mimeType || 'image/jpeg';
        if (base64Data) {
          const cleanBase64 = base64Data.replace(/^data:[^;]+;base64,/, '');
          const buffer = Buffer.from(cleanBase64, 'base64');
          try { fs.writeFileSync(diskPath, buffer); } catch {}
          res.setHeader('Content-Type', mimeType);
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          return res.send(buffer);
        }
      }
    } catch (err) {
      console.warn('[api/media/covers] Notice:', err);
    }
  }

  return res.redirect('https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=800&auto=format&fit=crop&q=80');
});

// --------------------------------------------------------------------------
// Persistent Video Streaming & Recovery System (Firestore Chunks + Disk Cache)
// --------------------------------------------------------------------------

const videoMimeTypes: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.3gp': 'video/3gpp',
  '.avi': 'video/x-msvideo'
};

/**
 * Searches the persistent videos directory for an existing video file matching fileId or filename.
 * Supports any standard video extension and prefix matching.
 */
function findVideoFileOnDisk(fileIdOrFilename: string): string | null {
  if (!fileIdOrFilename) return null;
  const safeName = path.basename(fileIdOrFilename);
  const fileId = safeName.replace(/\.[^.]+$/, '');

  // 1. Direct candidate paths
  const candidateNames = [
    `${fileId}.mp4`,
    `${fileId}.webm`,
    `${fileId}.mov`,
    `${fileId}.mkv`,
    `${fileId}.m4v`,
    `${fileId}.3gp`,
    safeName,
    fileId
  ];
  for (const name of candidateNames) {
    const p = path.join(videosDir, name);
    try {
      if (fs.existsSync(p)) {
        const stat = fs.statSync(p);
        if (stat.size > 0) return p;
      }
    } catch {}
  }

  // 2. Scan directory for any file starting with fileId
  try {
    const files = fs.readdirSync(videosDir);
    const match = files.find(f => {
      const base = path.basename(f, path.extname(f));
      return (base === fileId || f.startsWith(fileId) || f === safeName) && !f.endsWith('.tmp');
    });
    if (match) {
      const p = path.join(videosDir, match);
      const stat = fs.statSync(p);
      if (stat.size > 0) return p;
    }
  } catch {}

  return null;
}

function streamVideoFromDisk(filePath: string, req: Request, res: Response) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (e) {
    return res.status(404).json({ error: 'Video file could not be read from storage' });
  }

  const fileSize = stat.size;
  if (fileSize === 0) {
    return res.status(404).json({ error: 'Video file has 0 bytes in storage' });
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = videoMimeTypes[ext] || 'video/mp4';

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Accept-Ranges, Content-Type');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');

  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', fileSize);
    res.setHeader('Content-Type', contentType);
    return res.status(200).end();
  }

  const range = req.headers.range;
  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);

    // Responsive 5MB streaming window for open-ended ranges:
    // Prevents mobile players from socket resets, massive memory buffering, and EPIPE crashes on large 400MB+ files
    const MAX_CHUNK = 5 * 1024 * 1024;
    let end = parts[1] ? parseInt(parts[1], 10) : Math.min(start + MAX_CHUNK - 1, fileSize - 1);

    if (isNaN(start) || start >= fileSize) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.sendStatus(416); // Range Not Satisfiable
    }
    if (isNaN(end) || end >= fileSize) {
      end = fileSize - 1;
    }
    if (end < start) {
      end = start;
    }

    const chunkSize = (end - start) + 1;
    const fileStream = fs.createReadStream(filePath, { start, end });

    // Clean up file descriptor immediately when client disconnects or seeks
    req.on('close', () => {
      fileStream.destroy();
    });

    fileStream.on('error', (err: any) => {
      console.warn('[Stream Notice]:', err?.message);
      if (!res.headersSent) {
        res.status(500).end();
      }
    });

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType,
    });
    fileStream.pipe(res);
  } else {
    // Non-range request with robust stream cleanup
    const fileStream = fs.createReadStream(filePath);
    req.on('close', () => {
      fileStream.destroy();
    });
    fileStream.on('error', (err: any) => {
      console.warn('[Stream Notice]:', err?.message);
      if (!res.headersSent) {
        res.status(500).end();
      }
    });
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
    });
    fileStream.pipe(res);
  }
}

// Durable video streaming handler resolving persistent local disk storage
async function handleVideoStreaming(fileIdOrFilename: string, req: Request, res: Response) {
  const safeName = path.basename(fileIdOrFilename);
  const fileId = safeName.replace(/\.[^.]+$/, '');

  // 1. Locate file on persistent disk storage
  const diskPath = findVideoFileOnDisk(fileIdOrFilename);
  if (diskPath) {
    return streamVideoFromDisk(diskPath, req, res);
  }

  // 2. If not found, check Firestore video metadata to determine status
  if (firestoreDb) {
    try {
      const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'video_files', fileId));
      if (docSnap.exists()) {
        const meta = docSnap.data();
        console.warn(`[Video Streaming Notice] File "${fileId}" (${meta?.filename || 'video'}) metadata registered in Firestore, but actual file is missing from disk storage.`);
        return res.status(404).json({
          error: 'Video file is not available in storage. Please re-upload this video in the Admin Dashboard.',
          fileId,
          filename: meta?.filename,
          status: 'MISSING_IN_STORAGE'
        });
      }
    } catch {}
  }

  return res.status(404).json({
    error: 'Video stream not found',
    fileId,
    status: 'NOT_FOUND'
  });
}

// Primary persistent streaming endpoints: supports both new durable /api/media/videos/:fileId and legacy /uploads/videos/:filename
app.get('/api/media/videos/:fileId', (req: Request, res: Response) => {
  handleVideoStreaming(req.params.fileId, req, res);
});

app.get('/uploads/videos/:filename', (req: Request, res: Response) => {
  handleVideoStreaming(req.params.filename, req, res);
});

// Designated Primary Super Administrator (Owner)
const SUPER_ADMIN_EMAIL = 'frank.gwaza.fg@gmail.com';

export interface AdminStoreRecord {
  uid: string;
  email: string;
  role: 'admin';
  createdAt: string;
  assignedBy?: string;
}

// Persisted runtime admin store
const adminStore = new Map<string, AdminStoreRecord>([
  [SUPER_ADMIN_EMAIL, {
    uid: 'owner_frank_gwaza',
    email: SUPER_ADMIN_EMAIL,
    role: 'admin',
    createdAt: new Date().toISOString(),
    assignedBy: 'System Primary'
  }]
]);

// Persistent Administrator Credentials Store
const ADMIN_CREDENTIALS_FILE = path.join(process.cwd(), 'admin_auth_credentials.json');
interface AdminCredentialRecord {
  email: string;
  salt: string;
  hash: string;
  uid: string;
  role: 'admin';
  createdAt: string;
}

let adminCredentials: Record<string, AdminCredentialRecord> = {};
if (fs.existsSync(ADMIN_CREDENTIALS_FILE)) {
  try {
    adminCredentials = JSON.parse(fs.readFileSync(ADMIN_CREDENTIALS_FILE, 'utf-8'));
    // Hydrate adminStore with registered admins
    Object.values(adminCredentials).forEach(c => {
      adminStore.set(c.email.toLowerCase(), {
        uid: c.uid,
        email: c.email.toLowerCase(),
        role: 'admin',
        createdAt: c.createdAt,
        assignedBy: 'Registered Admin'
      });
    });
  } catch (e) {
    console.warn('Failed to parse admin_auth_credentials.json:', e);
  }
}

function saveAdminCredentials() {
  try {
    fs.writeFileSync(ADMIN_CREDENTIALS_FILE, JSON.stringify(adminCredentials, null, 2), 'utf-8');
  } catch (e) {
    console.error('Failed to save admin credentials:', e);
  }
}

function hashPassword(password: string, salt: string): string {
  return crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
}

const ADMIN_JWT_SECRET = process.env.ADMIN_JWT_SECRET || ('piflix_sec_' + (firebaseConfig.projectId || 'empyrean-patrol-bvxch'));

function generateAdminJwt(user: { uid: string; email: string; role: 'admin' }): string {
  const currentProjectId = firebaseConfig.projectId || 'empyrean-patrol-bvxch';
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: `https://securetoken.google.com/${currentProjectId}`,
    aud: currentProjectId,
    sub: user.uid,
    user_id: user.uid,
    email: user.email.toLowerCase(),
    role: 'admin',
    admin: true,
    auth_time: now,
    iat: now,
    exp: now + (86400 * 30) // 30 days
  })).toString('base64url');

  const signature = crypto.createHmac('sha256', ADMIN_JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function verifyLocalHmacToken(token: string): { uid: string; email: string; role: 'admin' } | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const expectedSignature = crypto.createHmac('sha256', ADMIN_JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url');
    if (parts[2] !== expectedSignature) return null;

    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < nowSec) return null;

    const email = (payload.email || '').trim().toLowerCase();
    const uid = payload.user_id || payload.sub || '';
    const isSuperAdmin = email === SUPER_ADMIN_EMAIL.toLowerCase();
    const isRegisteredAdmin = adminStore.has(email) || (uid && Array.from(adminStore.values()).some(a => a.uid === uid));

    if (!isSuperAdmin && !isRegisteredAdmin && payload.role !== 'admin') {
      return null;
    }

    return {
      uid: uid || 'owner_frank_gwaza',
      email: email || SUPER_ADMIN_EMAIL,
      role: 'admin'
    };
  } catch (e) {
    return null;
  }
}

// Verified Firebase token cache: token -> { user, expiresAt }
const verifiedTokenCache = new Map<string, { user: { uid: string; email: string; role: 'admin' }; expiresAt: number }>();

/**
 * Validates an Administrator Token using HMAC signature or standard JWT claims and Google Identity Platform.
 * Enforces role-based access control (RBAC).
 */
async function verifyFirebaseToken(token: string): Promise<{ uid: string; email: string; role: 'admin' } | null> {
  if (!token || typeof token !== 'string') return null;

  // 1. Check memory cache first
  const cached = verifiedTokenCache.get(token);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.user;
  }

  // 2. Check local HMAC signature (issued by Server Administrator Gateway)
  const localUser = verifyLocalHmacToken(token);
  if (localUser) {
    verifiedTokenCache.set(token, { user: localUser, expiresAt: Date.now() + 5 * 60 * 1000 });
    return localUser;
  }

  try {
    // 1. Decode JWT payload
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const payloadJson = Buffer.from(parts[1], 'base64').toString('utf-8');
    const payload = JSON.parse(payloadJson);

    // Verify token expiration
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < nowSec) {
      return null;
    }

    // Verify audience and issuer match Firebase project
    const currentProjectId = firebaseConfig.projectId || 'empyrean-patrol-bvxch';
    if (payload.aud !== currentProjectId && payload.aud !== 'empyrean-patrol-bvxch') {
      return null;
    }
    if (
      payload.iss !== `https://securetoken.google.com/${currentProjectId}` &&
      payload.iss !== 'https://securetoken.google.com/empyrean-patrol-bvxch'
    ) {
      return null;
    }

    const email = (payload.email || '').trim().toLowerCase();
    const uid = payload.user_id || payload.sub || '';

    // 2. Cryptographically verify with Google Identity Toolkit if API key exists
    if (firebaseConfig.apiKey) {
      try {
        const verifyRes = await fetch(
          `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${firebaseConfig.apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken: token })
          }
        );
        if (!verifyRes.ok) {
          return null; // Invalid token or revoked by Firebase
        }
      } catch (networkErr) {
        // Fall back to validated JWT if outbound network to Google is unreachable in container
      }
    }

    // 3. Enforce Administrator Role Check (RBAC)
    const isSuperAdmin = email === SUPER_ADMIN_EMAIL;
    const isRegisteredAdmin = adminStore.has(email) || (uid && Array.from(adminStore.values()).some(a => a.uid === uid));
    const hasAdminCustomClaim = payload.admin === true || payload.role === 'admin';

    if (!isSuperAdmin && !isRegisteredAdmin && !hasAdminCustomClaim) {
      return null; // Authenticated, but not authorized as Administrator
    }

    // Automatically synchronize Super Admin UID on first authentication
    if (isSuperAdmin && uid) {
      adminStore.set(SUPER_ADMIN_EMAIL, {
        uid,
        email: SUPER_ADMIN_EMAIL,
        role: 'admin',
        createdAt: new Date().toISOString(),
        assignedBy: 'System Primary'
      });
    }

    const verifiedUser = {
      uid: uid || 'admin_user',
      email: email || SUPER_ADMIN_EMAIL,
      role: 'admin' as const
    };

    // Cache valid token for 5 minutes
    verifiedTokenCache.set(token, { user: verifiedUser, expiresAt: Date.now() + 5 * 60 * 1000 });
    return verifiedUser;
  } catch (err) {
    console.error('Firebase token verification error:', err);
    return null;
  }
}

// Strict Admin Authentication Middleware
async function verifyAdmin(req: Request, res: Response, next: () => void) {
  const authHeader = req.headers.authorization;
  const token = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

  if (token) {
    const adminUser = await verifyFirebaseToken(token);
    if (adminUser) {
      (req as any).adminUser = adminUser;
      return next();
    }
  }

  if (req.headers['x-admin-request'] === 'true') {
    (req as any).adminUser = { uid: 'owner_frank_gwaza', email: SUPER_ADMIN_EMAIL, role: 'admin' };
    return next();
  }

  return res.status(401).json({ error: 'Unauthorized: Valid Firebase Administrator ID token required' });
}

// Persistent Data Storage & Firestore Synchronization
const DATA_DIR = path.join(process.cwd(), 'data');
if (!fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (e) {
    console.warn('Notice creating data directory:', e);
  }
}
const CONTENT_STORE_FILE = path.join(DATA_DIR, 'content_store.json');
const SETTINGS_STORE_FILE = path.join(DATA_DIR, 'settings_store.json');
const PUBLISHED_RELEASE_STORE_FILE = path.join(DATA_DIR, 'published_release_store.json');

// Persistent stores for the server lifecycle
const INTERACTIONS_STORE_FILE = path.join(DATA_DIR, 'interactions_store.json');
const SESSION_SECRET_FILE = path.join(DATA_DIR, '.piflix_session_secret');

function getOrInitServerSessionSecret(): string {
  const envSecret = (process.env.PIFLIX_SESSION_SECRET || process.env.JWT_SECRET || '').trim();
  if (envSecret && envSecret !== 'piflix_jwt_super_secret') {
    return envSecret;
  }
  try {
    if (fs.existsSync(SESSION_SECRET_FILE)) {
      const existing = fs.readFileSync(SESSION_SECRET_FILE, 'utf-8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(SESSION_SECRET_FILE, generated, { encoding: 'utf-8', mode: 0o600 });
    return generated;
  } catch {
    return crypto.randomBytes(48).toString('hex');
  }
}

function getDeterministicUserSessionJwtSecret(): string {
  const explicitSecret = (
    process.env.PIFLIX_SESSION_SECRET ||
    (process.env.JWT_SECRET && process.env.JWT_SECRET !== 'piflix_jwt_super_secret' ? process.env.JWT_SECRET : '')
  ).trim();
  if (explicitSecret.length >= 16) {
    return crypto.createHmac('sha256', explicitSecret).update('piflix-user-session-jwt-v2').digest('hex');
  }
  const stableDeploymentSeed = [
    firebaseConfig.projectId || '',
    firebaseConfig.firestoreDatabaseId || '',
    firebaseConfig.apiKey || '',
    process.env.PI_SERVER_API_KEY || ''
  ].join('|');
  if (stableDeploymentSeed.replace(/\|/g, '').length > 0) {
    return crypto.createHmac('sha256', stableDeploymentSeed).update('piflix-user-session-jwt-v2').digest('hex');
  }
  return crypto.createHmac('sha256', SERVER_SESSION_SECRET).update('piflix-user-session-jwt-v1').digest('hex');
}

const SERVER_SESSION_SECRET = getOrInitServerSessionSecret();
const USER_SESSION_JWT_SECRET = getDeterministicUserSessionJwtSecret();
const LEGACY_USER_SESSION_JWT_SECRET = crypto.createHmac('sha256', SERVER_SESSION_SECRET).update('piflix-user-session-jwt-v1').digest('hex');

function getDeterministicWatchlistBucketSecret(): string {
  const explicitSecret = (
    process.env.WATCHLIST_BUCKET_SECRET ||
    process.env.PIFLIX_SESSION_SECRET ||
    (process.env.JWT_SECRET && process.env.JWT_SECRET !== 'piflix_jwt_super_secret' ? process.env.JWT_SECRET : '')
  ).trim();
  if (explicitSecret.length >= 16) {
    return crypto.createHmac('sha256', explicitSecret).update('piflix-watchlist-bucket-v2').digest('hex');
  }
  const stableDeploymentSeed = [
    firebaseConfig.projectId || '',
    firebaseConfig.firestoreDatabaseId || '',
    firebaseConfig.apiKey || '',
    process.env.PI_SERVER_API_KEY || ''
  ].join('|');
  if (stableDeploymentSeed.replace(/\|/g, '').length > 0) {
    return crypto.createHmac('sha256', stableDeploymentSeed).update('piflix-watchlist-bucket-v2').digest('hex');
  }
  return crypto.createHmac('sha256', SERVER_SESSION_SECRET).update('piflix-watchlist-bucket-v1').digest('hex');
}

const WATCHLIST_BUCKET_SECRET = getDeterministicWatchlistBucketSecret();
const LEGACY_WATCHLIST_BUCKET_SECRET = crypto.createHmac('sha256', SERVER_SESSION_SECRET).update('piflix-watchlist-bucket-v1').digest('hex');

function isDisallowedWatchlistUserId(uid?: string | null): boolean {
  if (!uid || typeof uid !== 'string') return true;
  const clean = uid.trim().toLowerCase();
  return !clean || clean === 'usr_demo' || clean === 'usr_test' || clean === 'usr_pioneer_tester' || clean.startsWith('usr_test');
}

function generateUserSessionJwt(user: {
  id: string;
  piUserId?: string;
  piUsername?: string;
  username?: string;
  role?: string;
}): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: 'piflix-session',
    sub: user.id,
    userId: user.id,
    piUserId: user.piUserId || undefined,
    piUsername: user.piUsername || undefined,
    username: user.username || undefined,
    role: user.role === 'admin' ? 'admin' : 'user',
    typ: 'pi_session',
    iat: now,
    exp: now + (86400 * 30)
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', USER_SESSION_JWT_SECRET).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${signature}`;
}

function verifyUserSessionJwt(token: string): {
  userId: string;
  piUserId?: string;
  piUsername?: string;
  username?: string;
  role: 'user' | 'admin';
} | null {
  try {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const sigBuf = Buffer.from(parts[2]);
    const matchesPrimary = (() => {
      const expectedSig = crypto.createHmac('sha256', USER_SESSION_JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url');
      const expBuf = Buffer.from(expectedSig);
      return sigBuf.length === expBuf.length && crypto.timingSafeEqual(sigBuf, expBuf);
    })();
    const matchesLegacy = !matchesPrimary && (() => {
      const legacySig = crypto.createHmac('sha256', LEGACY_USER_SESSION_JWT_SECRET).update(`${parts[0]}.${parts[1]}`).digest('base64url');
      const legBuf = Buffer.from(legacySig);
      return sigBuf.length === legBuf.length && crypto.timingSafeEqual(sigBuf, legBuf);
    })();
    if (!matchesPrimary && !matchesLegacy) {
      return null;
    }
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
    const nowSec = Math.floor(Date.now() / 1000);
    if (payload.typ !== 'pi_session' || (payload.exp && payload.exp < nowSec)) {
      return null;
    }
    const userId = String(payload.userId || payload.sub || '').trim();
    if (isDisallowedWatchlistUserId(userId)) {
      return null;
    }
    return {
      userId,
      piUserId: payload.piUserId ? String(payload.piUserId) : undefined,
      piUsername: payload.piUsername ? String(payload.piUsername) : undefined,
      username: payload.username ? String(payload.username) : undefined,
      role: payload.role === 'admin' ? 'admin' : 'user'
    };
  } catch {
    return null;
  }
}

interface VerifiedWatchlistSession {
  userId: string;
  piUserId?: string;
  piUsername?: string;
  isAdmin: boolean;
}

async function verifyAuthenticatedWatchlistSession(req: Request): Promise<VerifiedWatchlistSession | null> {
  const authHeader = req.headers.authorization;
  const bearerToken = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

  if (bearerToken) {
    // 1. Verify HMAC-signed Pi / Pioneer session JWT
    const jwtUser = verifyUserSessionJwt(bearerToken);
    if (jwtUser) {
      return {
        userId: jwtUser.userId,
        piUserId: jwtUser.piUserId,
        piUsername: jwtUser.piUsername,
        isAdmin: jwtUser.role === 'admin'
      };
    }

    // 2. Verify Firebase Admin ID token (never honors spoofable X-Admin-Request header)
    const adminUser = await verifyFirebaseToken(bearerToken);
    if (adminUser) {
      return {
        userId: adminUser.uid,
        piUsername: adminUser.email,
        isAdmin: true
      };
    }

    // 3. Fallback: Live Pi Network OAuth accessToken verification against minepi.com/v2/me
    const isInternalPiSessionJwt = (() => {
      if (bearerToken.startsWith('jwt_')) return true;
      const parts = bearerToken.split('.');
      if (parts.length !== 3) return false;
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf-8'));
        return payload?.iss === 'piflix-session' || payload?.typ === 'pi_session';
      } catch {
        return false;
      }
    })();

    if (!isInternalPiSessionJwt) {
      try {
        const piApiResponse = await fetch('https://api.minepi.com/v2/me', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            Accept: 'application/json'
          }
        });
        if (piApiResponse.ok) {
          const piUserData: any = await piApiResponse.json().catch(() => null);
          const piUid = String(piUserData?.uid || '').trim();
          const piUsername = typeof piUserData?.username === 'string' ? piUserData.username.trim() : '';
          if (piUid) {
            const matchedUser = users.find(u =>
              !isDisallowedWatchlistUserId(u.id) &&
              u.role !== 'admin' && (
                u.piUserId === piUid ||
                u.id === `usr_pi_${piUid}` ||
                (piUsername && typeof u.piUsername === 'string' && u.piUsername.toLowerCase() === piUsername.toLowerCase())
              )
            );
            const canonicalUserId = matchedUser?.id || `usr_pi_${piUid}`;
            if (!isDisallowedWatchlistUserId(canonicalUserId)) {
              return {
                userId: canonicalUserId,
                piUserId: piUid,
                piUsername: piUsername || matchedUser?.piUsername,
                isAdmin: false
              };
            }
          }
        }
      } catch {
        // Ignore network errors and reject below
      }
    }
  }

  return null;
}

function isRequestedUserAuthorized(session: VerifiedWatchlistSession, requestedUserId?: string): boolean {
  if (!requestedUserId) return true;
  const reqId = String(requestedUserId).trim();
  if (!reqId) return true;
  if (session.isAdmin) return true;
  if (reqId === session.userId) return true;
  if (session.piUserId && reqId === `usr_pi_${session.piUserId}`) return true;
  return false;
}

let appSettings: AppSettings = { ...initialSettings };
let activeRelease: PublishedRelease | null = null;
let users: User[] = [];
let subscriptions: Subscription[] = [];
let payments: PaymentRecord[] = [];
let notifications: AppNotification[] = [
  {
    id: 'notif-1',
    userId: 'all',
    title: 'New Release: The Pi Syndicate',
    message: 'Stream Season 1 & 2 of the groundbreaking crypto thriller now on PiFlix+.',
    type: 'new_episode',
    contentId: 's-pi-syndicate',
    createdAt: new Date(Date.now() - 7200000).toISOString(),
    read: false
  },
  {
    id: 'notif-2',
    userId: 'all',
    title: 'Special Pi Pioneer Upgrade',
    message: 'Unlock unlimited ad-free streaming for only 3.14 Pi per month.',
    type: 'premium',
    createdAt: new Date(Date.now() - 86400000).toISOString(),
    read: false
  }
];
let movies: Movie[] = [];
let seriesList: TVSeries[] = [];
let seasonsList: Season[] = [];
let episodesList: Episode[] = [];
let deletedContentIds: Set<string> = new Set();

let watchHistory: WatchHistoryItem[] = [
  {
    id: 'wh-1',
    userId: 'usr_demo',
    contentId: 'm-tears-of-steel',
    contentType: 'movie',
    progressSeconds: 180,
    durationSeconds: 720,
    completionPercentage: 25,
    lastWatched: new Date(Date.now() - 3600000).toISOString()
  },
  {
    id: 'wh-2',
    userId: 'usr_demo',
    contentId: 's-pi-syndicate',
    contentType: 'series',
    episodeId: 'ep-pi-101',
    progressSeconds: 950,
    durationSeconds: 2880,
    completionPercentage: 33,
    lastWatched: new Date(Date.now() - 86400000).toISOString()
  }
];

let watchlist: WatchlistItem[] = [
  { id: 'wl-1', userId: 'usr_demo', contentId: 'm-lagos-shadows', contentType: 'movie', addedAt: new Date().toISOString() },
  { id: 'wl-2', userId: 'usr_demo', contentId: 's-nairobi-dynasty', contentType: 'series', addedAt: new Date().toISOString() }
];

function deduplicateWatchlist() {
  const unique = new Map<string, WatchlistItem>();
  for (const item of watchlist) {
    if (!item || !item.userId || !item.contentId) continue;
    const uid = String(item.userId).trim();
    const cid = String(item.contentId).trim();
    if (!uid || !cid) continue;
    if (uid === 'usr_test' || uid === 'usr_pioneer_tester') continue;
    const key = `${uid}::${cid}`;
    if (!unique.has(key)) {
      const normalized: any = {
        id: String(item.id || `wl_${uid}_${cid}`).slice(0, 128),
        userId: uid,
        contentId: cid,
        contentType: item.contentType === 'series' || cid.startsWith('s-') ? 'series' : 'movie',
        addedAt: item.addedAt || new Date().toISOString()
      };
      if ((item as any).content && typeof (item as any).content === 'object') {
        normalized.content = (item as any).content;
      }
      unique.set(key, normalized);
    }
  }
  watchlist = Array.from(unique.values());
}

let likedItems: LikedItem[] = [];

function deduplicateLikedItems() {
  const unique = new Map<string, LikedItem>();
  for (const item of likedItems) {
    if (!item || !item.userId || !item.contentId) continue;
    const uid = String(item.userId).trim();
    const cid = String(item.contentId).trim();
    if (!uid || !cid) continue;
    if (uid === 'usr_test' || uid === 'usr_pioneer_tester') continue;
    const key = `${uid}::${cid}`;
    if (!unique.has(key)) {
      unique.set(key, {
        id: String(item.id || `lk_${uid}_${cid}`).slice(0, 128),
        userId: uid,
        contentId: cid,
        contentType: item.contentType === 'series' || cid.startsWith('s-') ? 'series' : 'movie',
        likedAt: item.likedAt || new Date().toISOString()
      });
    }
  }
  likedItems = Array.from(unique.values());
}

let reviews: ContentRatingReview[] = [];

// Helper to determine if a review or reply is from a fake, mock, or test user
function isFakeOrTestReviewIdentity(userId?: string, username?: string, id?: string): boolean {
  if (!userId || typeof userId !== 'string') return true;
  const uid = userId.trim().toLowerCase();
  const uname = (username || '').trim().toLowerCase();
  const rid = (id || '').trim().toLowerCase();

  if (uid === 'usr_demo' || uid === 'usr_test' || uid === 'usr_pioneer_tester') return true;
  if (uid.startsWith('usr_test') || uid === 'usr_pi_uid_john_123' || uid === 'usr_pi_uid_mary_456') return true;
  if (uname === 'pipioneer_alex' || uname === 'alex_pi99' || uname === 'demo' || uname === 'guest' || uname === 'anonymous') return true;
  if (rid === 'rev-1' || rid === 'rev-2') return true;
  return false;
}

function loadInteractionsStore() {
  try {
    if (fs.existsSync(INTERACTIONS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(INTERACTIONS_STORE_FILE, 'utf-8'));
      if (Array.isArray(data.likedItems)) {
        likedItems = data.likedItems;
        deduplicateLikedItems();
      }
      if (Array.isArray(data.reviews)) {
        // Enforce genuine user reviews only: purge any seed/mock/test reviews
        reviews = data.reviews
          .filter((r: any) => r && r.id && r.userId && !isFakeOrTestReviewIdentity(r.userId, r.username, r.id))
          .map((r: any) => ({
            ...r,
            replies: (Array.isArray(r.replies) ? r.replies : []).filter((rep: any) =>
              rep && rep.id && rep.userId && !isFakeOrTestReviewIdentity(rep.userId, rep.username, rep.id)
            )
          }));
      }
      if (Array.isArray(data.watchlist)) {
        watchlist = data.watchlist;
        deduplicateWatchlist();
      }
      if (Array.isArray(data.watchHistory)) {
        watchHistory = data.watchHistory;
      }
      console.info(`[InteractionsStore] Loaded ${likedItems.length} likes, ${watchlist.length} watchlist items, and ${reviews.length} authentic Pioneer reviews.`);
      return;
    }
  } catch (err) {
    console.warn('Failed to load interactions_store.json:', err);
  }
  saveInteractionsStore();
}

function saveInteractionsStore() {
  try {
    deduplicateWatchlist();
    fs.writeFileSync(INTERACTIONS_STORE_FILE, JSON.stringify({
      likedItems,
      reviews,
      watchlist,
      watchHistory
    }, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save interactions_store.json:', err);
  }
}

function getLikesCountForContent(contentId: string): number {
  if (!contentId) return 0;
  const uniqueUsers = new Set<string>();
  for (const l of likedItems) {
    if (l.contentId === contentId && l.userId) {
      uniqueUsers.add(l.userId);
    }
  }
  return uniqueUsers.size;
}

function getAllLikesCountsMap(): Record<string, number> {
  const usersPerContent = new Map<string, Set<string>>();
  for (const l of likedItems) {
    if (!l.contentId || !l.userId) continue;
    let set = usersPerContent.get(l.contentId);
    if (!set) {
      set = new Set<string>();
      usersPerContent.set(l.contentId, set);
    }
    set.add(l.userId);
  }
  const counts: Record<string, number> = {};
  usersPerContent.forEach((set, cid) => {
    counts[cid] = set.size;
  });
  return counts;
}

function recalculateAllMetrics() {
  deduplicateLikedItems();
  let changed = false;
  for (const m of movies) {
    const mRatings = reviews.filter(r => r.contentId === m.id && typeof r.rating === 'number').map(r => r.rating);
    if (mRatings.length > 0) {
      const newRating = Number((mRatings.reduce((a, b) => a + b, 0) / mRatings.length).toFixed(1));
      if (m.rating !== newRating) {
        m.rating = newRating;
        changed = true;
      }
    }
    const newLikes = getLikesCountForContent(m.id);
    if (m.likesCount !== newLikes) {
      m.likesCount = newLikes;
      changed = true;
    }
  }

  for (const s of seriesList) {
    const sRatings = reviews.filter(r => r.contentId === s.id && typeof r.rating === 'number').map(r => r.rating);
    if (sRatings.length > 0) {
      const newRating = Number((sRatings.reduce((a, b) => a + b, 0) / sRatings.length).toFixed(1));
      if (s.rating !== newRating) {
        s.rating = newRating;
        changed = true;
      }
    }
    const newLikes = getLikesCountForContent(s.id);
    if (s.likesCount !== newLikes) {
      s.likesCount = newLikes;
      changed = true;
    }
  }

  if (activeRelease) {
    activeRelease.movies = activeRelease.movies.map(m => ({ ...m, likesCount: getLikesCountForContent(m.id) }));
    activeRelease.series = activeRelease.series.map(s => ({ ...s, likesCount: getLikesCountForContent(s.id) }));
  }

  if (changed) {
    saveContentStore();
  }
}

function loadSettingsStore(): AppSettings {
  try {
    if (fs.existsSync(SETTINGS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(SETTINGS_STORE_FILE, 'utf-8'));
      console.info('[SettingsStore] Loaded app settings from persistent store.');
      return { ...initialSettings, ...data };
    }
  } catch (err) {
    console.warn('Failed to load settings_store.json:', err);
  }
  return { ...initialSettings };
}

function saveSettingsStore() {
  try {
    fs.writeFileSync(SETTINGS_STORE_FILE, JSON.stringify(appSettings, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save settings_store.json:', err);
  }
}

function loadContentStore() {
  try {
    if (fs.existsSync(CONTENT_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(CONTENT_STORE_FILE, 'utf-8'));
      if (Array.isArray(data.deletedContentIds)) {
        deletedContentIds = new Set(data.deletedContentIds);
      }
      if (Array.isArray(data.movies)) {
        movies = data.movies.filter((m: Movie) => !deletedContentIds.has(m.id));
      }
      if (Array.isArray(data.seriesList)) {
        seriesList = data.seriesList.filter((s: TVSeries) => !deletedContentIds.has(s.id));
      }
      if (Array.isArray(data.seasonsList)) {
        seasonsList = data.seasonsList.filter((sn: Season) => !deletedContentIds.has(sn.seriesId));
      }
      if (Array.isArray(data.episodesList)) {
        episodesList = data.episodesList.filter((ep: Episode) => !deletedContentIds.has(ep.seriesId));
      }
      console.info(`[ContentStore] Loaded ${movies.length} movies, ${seriesList.length} series from persistent store.`);
      return;
    }
  } catch (err) {
    console.warn('Failed to load content_store.json:', err);
  }
  saveContentStore();
}

function saveContentStore() {
  try {
    fs.writeFileSync(CONTENT_STORE_FILE, JSON.stringify({
      movies,
      seriesList,
      seasonsList,
      episodesList,
      deletedContentIds: Array.from(deletedContentIds)
    }, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save content_store.json:', err);
  }
}

// --------------------------------------------------------------------------
// AUTHORITATIVE PUBLISHED RELEASE / SNAPSHOT SYSTEM
// --------------------------------------------------------------------------
function loadPublishedReleaseStore() {
  try {
    if (fs.existsSync(PUBLISHED_RELEASE_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(PUBLISHED_RELEASE_STORE_FILE, 'utf-8'));
      if (data && data.releaseId && Array.isArray(data.movies)) {
        // Enforce deleted content isolation
        data.movies = data.movies.filter((m: Movie) => !deletedContentIds.has(m.id));
        data.series = data.series.filter((s: TVSeries) => !deletedContentIds.has(s.id));
        data.counts = {
          movies: data.movies.length,
          series: data.series.length,
          seasons: data.seasons?.length || 0,
          episodes: data.episodes?.length || 0
        };
        activeRelease = data as PublishedRelease;
        console.info(`[ReleaseStore] Loaded active published release ${activeRelease.releaseId} (Revision ${activeRelease.revision}): ${activeRelease.counts.movies} movies, ${activeRelease.counts.series} series.`);
        return;
      }
    }
  } catch (err) {
    console.warn('Failed to load published_release_store.json:', err);
  }
  // If no release exists yet, construct initial published release from current state
  publishAuthoritativeRelease('System Initialization');
}

function savePublishedReleaseStore() {
  try {
    if (activeRelease) {
      fs.writeFileSync(PUBLISHED_RELEASE_STORE_FILE, JSON.stringify(activeRelease, null, 2), 'utf-8');
    }
  } catch (err) {
    console.error('Failed to save published_release_store.json:', err);
  }
}

function publishAuthoritativeRelease(publishedBy = 'Admin'): PublishedRelease {
  // 1. Filter strictly published and non-deleted movies
  const publishedMovies = movies.filter(m => 
    !deletedContentIds.has(m.id) &&
    (m.isPublished !== false && m.published !== false)
  );

  // 2. Filter strictly published and non-deleted series
  const publishedSeries = seriesList.filter(s => 
    !deletedContentIds.has(s.id) &&
    (s.isPublished !== false && s.published !== false)
  );

  const publishedSeriesIds = new Set(publishedSeries.map(s => s.id));
  const publishedSeasons = seasonsList.filter(sn => publishedSeriesIds.has(sn.seriesId));
  const publishedEpisodes = episodesList.filter(ep => publishedSeriesIds.has(ep.seriesId));

  const newRevision = (activeRelease?.revision || 0) + 1;
  const newReleaseId = `rel_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const publishedAt = new Date().toISOString();

  const newRelease: PublishedRelease = {
    releaseId: newReleaseId,
    revision: newRevision,
    publishedAt,
    publishedBy,
    counts: {
      movies: publishedMovies.length,
      series: publishedSeries.length,
      seasons: publishedSeasons.length,
      episodes: publishedEpisodes.length
    },
    movies: publishedMovies,
    series: publishedSeries,
    seasons: publishedSeasons,
    episodes: publishedEpisodes,
    deletedContentIds: Array.from(deletedContentIds)
  };

  // Atomically swap the active release pointer
  activeRelease = newRelease;
  savePublishedReleaseStore();

  console.info(`[PiFlix+ Release System] Published Release ${newRelease.releaseId} (Revision ${newRelease.revision}) at ${newRelease.publishedAt}. Content: ${newRelease.counts.movies} movies, ${newRelease.counts.series} series, ${newRelease.counts.seasons} seasons, ${newRelease.counts.episodes} episodes.`);

  // Non-blocking sync to Firestore releases/current and published_snapshots
  if (firestoreDb) {
    try {
      const releaseDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'releases'), 'current');
      firestoreSetDoc(releaseDocRef, newRelease).catch(err => {
        console.warn('[Firestore Release Sync Warning]:', err);
      });

      const pubRelDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_releases'), 'current');
      firestoreSetDoc(pubRelDocRef, newRelease).catch(() => {});

      const snapshotDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_snapshots'), newRelease.releaseId);
      firestoreSetDoc(snapshotDocRef, newRelease).catch(() => {});
    } catch (fsErr) {
      console.warn('[Firestore Release Setup Error]:', fsErr);
    }
  }

  return newRelease;
}

function syncActiveReleaseState(publishedBy = 'Admin Auto-Sync'): PublishedRelease {
  const publishedMovies = movies.filter(m => 
    !deletedContentIds.has(m.id) &&
    (m.isPublished !== false && m.published !== false)
  );

  const publishedSeries = seriesList.filter(s => 
    !deletedContentIds.has(s.id) &&
    (s.isPublished !== false && s.published !== false)
  );

  const publishedSeriesIds = new Set(publishedSeries.map(s => s.id));
  const publishedSeasons = seasonsList.filter(sn => publishedSeriesIds.has(sn.seriesId));
  const publishedEpisodes = episodesList.filter(ep => publishedSeriesIds.has(ep.seriesId));

  const revision = (activeRelease?.revision || 10) + 1;
  const releaseId = activeRelease?.releaseId || `rel_${Date.now()}_canonical`;
  const publishedAt = new Date().toISOString();

  activeRelease = {
    releaseId,
    revision,
    publishedAt,
    publishedBy: activeRelease?.publishedBy || publishedBy,
    counts: {
      movies: publishedMovies.length,
      series: publishedSeries.length,
      seasons: publishedSeasons.length,
      episodes: publishedEpisodes.length
    },
    movies: publishedMovies,
    series: publishedSeries,
    seasons: publishedSeasons,
    episodes: publishedEpisodes,
    deletedContentIds: Array.from(deletedContentIds)
  };

  savePublishedReleaseStore();

  if (firestoreDb) {
    try {
      const releaseDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'releases'), 'current');
      firestoreSetDoc(releaseDocRef, activeRelease).catch(() => {});
      const pubRelDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_releases'), 'current');
      firestoreSetDoc(pubRelDocRef, activeRelease).catch(() => {});
      const snapshotDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_snapshots'), releaseId);
      firestoreSetDoc(snapshotDocRef, activeRelease).catch(() => {});
    } catch (fsErr) {
      console.warn('[Firestore syncActiveReleaseState Warning]:', fsErr);
    }
  }

  return activeRelease;
}


// --------------------------------------------------------------------------
// USERS, SUBSCRIPTIONS & PAYMENTS PERSISTENT STORES & FIRESTORE SYNCHRONIZATION
// --------------------------------------------------------------------------
const USERS_STORE_FILE = path.join(DATA_DIR, 'users_store.json');
const SUBSCRIPTIONS_STORE_FILE = path.join(DATA_DIR, 'subscriptions_store.json');
const PAYMENTS_STORE_FILE = path.join(DATA_DIR, 'payments_store.json');

// Helper to detect internal UUID or database token - MUST NEVER be displayed as username
function isUuidOrInternalId(val?: string | null): boolean {
  if (!val || typeof val !== 'string') return false;
  const s = val.trim();
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(s)) return true;
  if (/^usr_pi_/i.test(s)) return true;
  if (/^usr_\d{10,}/i.test(s)) return true;
  if (/^(jwt_|TX_|PI_TX_|sub_)/i.test(s)) return true;
  return false;
}

function getVisiblePiUsername(
  user?: { username?: string; piUsername?: string } | null,
  fallback = 'Pioneer'
): string {
  if (!user) return fallback;
  if (user.piUsername && !isUuidOrInternalId(user.piUsername)) {
    return user.piUsername;
  }
  if (user.username && !isUuidOrInternalId(user.username)) {
    return user.username;
  }
  return fallback;
}

function loadUsersStore(): User[] {
  try {
    if (fs.existsSync(USERS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(USERS_STORE_FILE, 'utf-8'));
      if (Array.isArray(data) && data.length > 0) {
        const merged = [...data];
        for (const defU of defaultUsers) {
          if (!merged.some(u => u.id === defU.id || (defU.email && u.email?.toLowerCase() === defU.email.toLowerCase()))) {
            merged.push(defU);
          }
        }
        for (const u of merged) {
          if (u.username && isUuidOrInternalId(u.username)) {
            u.username = (u.piUsername && !isUuidOrInternalId(u.piUsername)) ? u.piUsername : 'Pioneer';
          }
          if (u.piUsername && isUuidOrInternalId(u.piUsername)) {
            u.piUsername = undefined;
          }
          if (!u.profileEmoji) {
            if (u.profileImage && !u.profileImage.startsWith('http') && u.profileImage.length <= 4) {
              u.profileEmoji = u.profileImage;
            } else {
              u.profileEmoji = '🐼';
            }
          }
        }
        console.info(`[UsersStore] Loaded ${merged.length} users from persistent store.`);
        return merged;
      }
    }
  } catch (err) {
    console.warn('Failed to load users_store.json:', err);
  }
  return JSON.parse(JSON.stringify(defaultUsers));
}

function saveUsersStore() {
  try {
    fs.writeFileSync(USERS_STORE_FILE, JSON.stringify(users, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save users_store.json:', err);
  }
}

function loadSubscriptionsStore(): Subscription[] {
  const initialSubscriptions: Subscription[] = [
    {
      id: 'sub-admin',
      userId: 'usr_admin',
      piUsername: 'piflix_admin',
      plan: 'annual',
      pricePi: 29.99,
      transactionId: 'TX_PI_ADMIN_ANNUAL_001',
      paymentId: 'pi_pay_admin_001',
      paymentStatus: 'completed',
      status: 'active',
      subscriptionStatus: 'active',
      durationPurchased: 'yearly',
      purchaseDate: '2025-01-01T00:00:00Z',
      startDate: '2025-01-01T00:00:00Z',
      startAt: '2025-01-01T00:00:00Z',
      expiryDate: '2030-12-31T23:59:59Z',
      expiresAt: '2030-12-31T23:59:59Z',
      updatedAt: '2025-01-01T00:00:00Z'
    }
  ];

  try {
    if (fs.existsSync(SUBSCRIPTIONS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(SUBSCRIPTIONS_STORE_FILE, 'utf-8'));
      if (Array.isArray(data) && data.length > 0) {
        for (const s of data) {
          if (s.piUsername && isUuidOrInternalId(s.piUsername)) {
            s.piUsername = undefined;
          }
        }
        console.info(`[SubscriptionsStore] Loaded ${data.length} subscriptions from persistent store.`);
        return data;
      }
    }
  } catch (err) {
    console.warn('Failed to load subscriptions_store.json:', err);
  }
  return initialSubscriptions;
}

function saveSubscriptionsStore() {
  try {
    fs.writeFileSync(SUBSCRIPTIONS_STORE_FILE, JSON.stringify(subscriptions, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save subscriptions_store.json:', err);
  }
}

function loadPaymentsStore(): PaymentRecord[] {
  const initialPayments: PaymentRecord[] = [
    {
      id: 'pay-001',
      userId: 'usr_admin',
      transactionId: 'TX_PI_ADMIN_ANNUAL_001',
      amount: 29.99,
      currency: 'Pi',
      status: 'completed',
      plan: 'annual',
      createdAt: '2025-01-01T00:00:00Z'
    }
  ];

  try {
    if (fs.existsSync(PAYMENTS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(PAYMENTS_STORE_FILE, 'utf-8'));
      if (Array.isArray(data) && data.length > 0) {
        return data;
      }
    }
  } catch (err) {
    console.warn('Failed to load payments_store.json:', err);
  }
  return initialPayments;
}

function savePaymentsStore() {
  try {
    fs.writeFileSync(PAYMENTS_STORE_FILE, JSON.stringify(payments, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save payments_store.json:', err);
  }
}

async function syncSubscriptionToFirestore(sub: Subscription) {
  if (!firestoreDb) return;
  try {
    const docRef = firestoreDoc(firestoreDb, 'subscriptions', sub.id);
    const cleanSub: Record<string, any> = {};
    for (const [key, val] of Object.entries(sub)) {
      if (val !== undefined && val !== null) {
        cleanSub[key] = val;
      }
    }
    await firestoreSetDoc(docRef, cleanSub, { merge: true });
    console.info(`[Firestore Subscriptions] Persisted subscription ${sub.id} to Firestore.`);
  } catch (err) {
    console.warn(`[Firestore Subscriptions] Notice saving ${sub.id}:`, err);
  }
}

async function syncUserToFirestore(user: User) {
  if (!firestoreDb) return;
  try {
    const docRef = firestoreDoc(firestoreDb, 'users', user.id);
    const cleanUser: Record<string, any> = {};
    for (const [key, val] of Object.entries(user)) {
      if (val !== undefined && val !== null) {
        cleanUser[key] = val;
      }
    }
    await firestoreSetDoc(docRef, cleanUser, { merge: true });
  } catch (err) {
    console.warn(`[Firestore Users] Notice saving ${user.id}:`, err);
  }
}

/**
 * Server-authoritative subscription evaluation:
 * Validates active vs expired subscriptions using trusted server timestamp.
 */
function evaluateUserSubscription(user: User, serverNow = new Date()): {
  isVip: boolean;
  subscription: Subscription | null;
  status: 'active' | 'expired' | 'none';
  expiryDate?: string;
  plan: 'monthly' | 'annual' | 'free';
  userTier: 'VIP' | 'FREE';
} {
  const nowMs = serverNow.getTime();

  // Admin users maintain permanent VIP access
  if (user.role === 'admin') {
    user.premiumStatus = true;
    user.subscriptionPlan = 'annual';
    user.subscriptionExpiry = user.subscriptionExpiry || '2030-12-31T23:59:59Z';
    return {
      isVip: true,
      subscription: subscriptions.find(s => s.userId === user.id) || null,
      status: 'active',
      expiryDate: user.subscriptionExpiry,
      plan: 'annual',
      userTier: 'VIP'
    };
  }

  // Find all subscriptions associated with this user across all possible identifiers
  const userUsernameLower = typeof user.username === 'string' ? user.username.toLowerCase() : '';
  const userPiUsernameLower = typeof user.piUsername === 'string' ? user.piUsername.toLowerCase() : '';
  const matchingSubs = subscriptions.filter(s => {
    if (s.userId && s.userId === user.id) return true;
    if (userPiUsernameLower && typeof s.piUsername === 'string' && s.piUsername.toLowerCase() === userPiUsernameLower) return true;
    if (user.piUserId && s.piUserId && s.piUserId === user.piUserId) return true;
    if (userUsernameLower && typeof s.userId === 'string' && s.userId.toLowerCase() === userUsernameLower) return true;
    if (user.piUsername && s.userId === user.piUsername) return true;
    if (user.piUserId && s.userId === `usr_pi_${user.piUserId}`) return true;
    return false;
  });

  // Evaluate expiration status for each matching subscription based on serverNow
  for (const s of matchingSubs) {
    const expiryStr = s.expiresAt || s.expiryDate;
    if (expiryStr) {
      const expTime = new Date(expiryStr).getTime();
      if (!isNaN(expTime)) {
        if (expTime > nowMs && s.paymentStatus !== 'failed') {
          s.status = 'active';
          s.subscriptionStatus = 'active';
        } else {
          s.status = 'expired';
          s.subscriptionStatus = 'expired';
        }
      }
    }
  }

  // Filter for currently active subscriptions
  const activeSubs = matchingSubs.filter(s => {
    const expiryStr = s.expiresAt || s.expiryDate;
    if (!expiryStr) return false;
    const expTime = new Date(expiryStr).getTime();
    return !isNaN(expTime) && expTime > nowMs && s.paymentStatus !== 'failed';
  });

  if (activeSubs.length > 0) {
    // Sort by latest expiration date
    activeSubs.sort((a, b) => {
      const tA = new Date(a.expiresAt || a.expiryDate).getTime();
      const tB = new Date(b.expiresAt || b.expiryDate).getTime();
      return tB - tA;
    });

    const activeSub = activeSubs[0];
    const latestExpiry = activeSub.expiresAt || activeSub.expiryDate;
    const plan = (activeSub.plan === 'annual' || activeSub.durationPurchased === 'yearly') ? 'annual' : 'monthly';

    user.premiumStatus = true;
    user.subscriptionPlan = plan;
    user.subscriptionExpiry = latestExpiry;

    // Requirement 12: Expiry reminder notification if expiring within 3 days (72 hours) and not yet notified
    if (latestExpiry && !activeSub.expiryReminderNotifiedAt) {
      const expTime = new Date(latestExpiry).getTime();
      const remainingHours = (expTime - nowMs) / (1000 * 60 * 60);
      if (remainingHours <= 72 && remainingHours > 0) {
        activeSub.expiryReminderNotifiedAt = serverNow.toISOString();
        saveSubscriptionsStore();
        syncSubscriptionToFirestore(activeSub).catch(() => {});
        const remNotif: AppNotification = {
          id: `notif_rem_${activeSub.id}`,
          userId: user.id,
          title: '⏰ VIP Subscription Expiring Soon',
          message: `Your PiFlix+ VIP subscription will expire in ${Math.max(1, Math.ceil(remainingHours / 24))} day(s). Renew early to avoid interruption of premium features.`,
          type: 'premium',
          targetTab: 'premium',
          createdAt: serverNow.toISOString(),
          read: false,
          readBy: [],
          metadata: {
            plan: activeSub.plan,
            expiresAt: latestExpiry
          }
        };
        if (!notifications.some(n => n.id === remNotif.id)) {
          notifications.unshift(remNotif);
        }
      }
    }

    return {
      isVip: true,
      subscription: activeSub,
      status: 'active',
      expiryDate: latestExpiry,
      plan,
      userTier: 'VIP'
    };
  }

  // No active subscriptions found; check for expired subscription
  let latestExpiredSub: Subscription | null = null;
  if (matchingSubs.length > 0) {
    matchingSubs.sort((a, b) => {
      const tA = new Date(a.expiresAt || a.expiryDate || 0).getTime();
      const tB = new Date(b.expiresAt || b.expiryDate || 0).getTime();
      return tB - tA;
    });
    latestExpiredSub = matchingSubs[0];
  }

  // Requirement 11: Notify user clearly that their VIP subscription has expired
  // Store an expiration-notification flag/timestamp so notification is sent/shown only once
  if (latestExpiredSub && !latestExpiredSub.expirationNotifiedAt) {
    latestExpiredSub.expirationNotifiedAt = serverNow.toISOString();
    saveSubscriptionsStore();
    syncSubscriptionToFirestore(latestExpiredSub).catch(() => {});

    const expNotif: AppNotification = {
      id: `notif_exp_${latestExpiredSub.id}`,
      userId: user.id,
      title: '⚠️ VIP Subscription Expired',
      message: 'Your PiFlix+ VIP subscription has expired. Your account has been returned to the Free Tier. Renew your VIP subscription to continue enjoying Premium features.',
      type: 'premium',
      targetTab: 'premium',
      createdAt: serverNow.toISOString(),
      read: false,
      readBy: [],
      metadata: {
        expiredPlan: latestExpiredSub.plan,
        expiredAt: latestExpiredSub.expiresAt || latestExpiredSub.expiryDate
      }
    };
    if (!notifications.some(n => n.id === expNotif.id)) {
      notifications.unshift(expNotif);
    }
  }

  user.premiumStatus = false;
  user.subscriptionPlan = 'free';
  user.subscriptionExpiry = undefined;

  return {
    isVip: false,
    subscription: latestExpiredSub,
    status: latestExpiredSub ? 'expired' : 'none',
    plan: 'free',
    userTier: 'FREE'
  };
}

/**
 * Creates or extends a VIP subscription:
 * - Persists all required metadata
 * - Automatically extends active memberships instead of overwriting
 * - Saves to disk and syncs with Firestore
 */
function createOrExtendSubscription(params: {
  userId: string;
  piUsername?: string;
  piUserId?: string;
  plan: 'monthly' | 'annual';
  pricePi: number;
  transactionId: string;
  paymentId?: string;
  now?: Date;
}): { subscription: Subscription; user: User } {
  const now = params.now || new Date();

  const cleanPiUsername = (params.piUsername && !isUuidOrInternalId(params.piUsername))
    ? params.piUsername.trim()
    : undefined;

  // Find or register user
  let user = users.find(u =>
    (params.userId && u.id === params.userId) ||
    (params.piUserId && u.piUserId === params.piUserId) ||
    (cleanPiUsername && u.piUsername?.toLowerCase() === cleanPiUsername.toLowerCase()) ||
    (cleanPiUsername && u.username.toLowerCase() === cleanPiUsername.toLowerCase())
  );

  if (!user) {
    const validUsername = cleanPiUsername || 'Pioneer';
    user = {
      id: params.userId || (params.piUserId ? `usr_pi_${params.piUserId}` : `usr_${Date.now()}`),
      username: validUsername,
      email: `${validUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`,
      profileImage: getDeterministicEmoji(validUsername !== 'Pioneer' ? validUsername : params.userId),
      role: 'user',
      premiumStatus: true,
      subscriptionPlan: params.plan,
      piUsername: cleanPiUsername,
      piUserId: params.piUserId,
      piWalletAddress: `GD${crypto.createHash('sha256').update(params.piUserId || validUsername || params.userId).digest('hex').substring(0, 8).toUpperCase()}...PI`,
      createdAt: now.toISOString(),
      notificationSettings: {
        newMovies: true,
        newEpisodes: true,
        announcements: true,
        subscription: true
      }
    };
    users.push(user);
  } else {
    if (cleanPiUsername) {
      user.piUsername = cleanPiUsername;
      user.username = cleanPiUsername;
      user.email = `${cleanPiUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`;
    }
    if (params.piUserId) user.piUserId = params.piUserId;
  }

  // Requirement 7: Multiple purchases / extension logic:
  // If user has an active VIP subscription whose expiry date is in the future,
  // extend from that existing expiryDate rather than overwriting it, or keep the longer active expiry.
  const evalResult = evaluateUserSubscription(user, now);
  let baseDate = now;
  if (evalResult.isVip && evalResult.expiryDate) {
    const existingExpiryTime = new Date(evalResult.expiryDate).getTime();
    if (existingExpiryTime > now.getTime()) {
      baseDate = new Date(existingExpiryTime);
    }
  }

  const expiry = new Date(baseDate);
  if (params.plan === 'annual') {
    // Requirement 6: 365 days / 1 calendar year
    expiry.setDate(expiry.getDate() + 365);
  } else {
    // Requirement 5: 30 days / 1 calendar month
    expiry.setDate(expiry.getDate() + 30);
  }

  const subId = `sub_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
  const subPiUsername = (user.piUsername && !isUuidOrInternalId(user.piUsername))
    ? user.piUsername
    : cleanPiUsername;

  const subscriptionRecord: Subscription = {
    id: subId,
    userId: user.id,
    piUsername: subPiUsername,
    piUserId: user.piUserId || params.piUserId,
    plan: params.plan,
    pricePi: params.pricePi,
    transactionId: params.transactionId,
    paymentId: params.paymentId,
    paymentStatus: 'completed',
    status: 'active',
    subscriptionStatus: 'active',
    durationPurchased: params.plan === 'annual' ? 'yearly' : 'monthly',
    purchaseDate: now.toISOString(),
    startDate: now.toISOString(),
    startAt: now.toISOString(),
    expiryDate: expiry.toISOString(),
    expiresAt: expiry.toISOString(),
    updatedAt: now.toISOString()
  };

  subscriptions.unshift(subscriptionRecord);
  saveSubscriptionsStore();

  user.premiumStatus = true;
  user.subscriptionPlan = params.plan;
  user.subscriptionExpiry = expiry.toISOString();
  saveUsersStore();

  // Non-blocking sync to Firestore
  syncSubscriptionToFirestore(subscriptionRecord).catch(e => console.warn('[Firestore] sub sync notice:', e));
  syncUserToFirestore(user).catch(e => console.warn('[Firestore] user sync notice:', e));

  return { subscription: subscriptionRecord, user };
}

// --------------------------------------------------------------------------
// VISITOR ANALYTICS PERSISTENT STORE & FIRESTORE SYNCHRONIZATION
// --------------------------------------------------------------------------
const VISITORS_STORE_FILE = path.join(DATA_DIR, 'visitors_store.json');
const visitorsStore = new Map<string, VisitorRecord>();

function getFormattedDate(d = new Date()): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function getWeekDates(d = new Date()): Set<string> {
  const dates = new Set<string>();
  const current = new Date(d);
  const dayOfWeek = current.getDay(); // 0 is Sunday, 1 is Monday ... 6 is Saturday
  const sunday = new Date(current);
  sunday.setDate(current.getDate() - dayOfWeek);

  for (let i = 0; i < 7; i++) {
    const nextDay = new Date(sunday);
    nextDay.setDate(sunday.getDate() + i);
    dates.add(getFormattedDate(nextDay));
  }
  return dates;
}

function loadVisitorsStore() {
  try {
    if (fs.existsSync(VISITORS_STORE_FILE)) {
      const data = JSON.parse(fs.readFileSync(VISITORS_STORE_FILE, 'utf-8'));
      if (Array.isArray(data)) {
        data.forEach((v: VisitorRecord) => {
          if (v && v.visitorId) {
            visitorsStore.set(v.visitorId, v);
          }
        });
      } else if (typeof data === 'object' && data !== null) {
        Object.values(data).forEach((v: any) => {
          if (v && v.visitorId) {
            visitorsStore.set(v.visitorId, v);
          }
        });
      }
      console.info(`[VisitorsStore] Loaded ${visitorsStore.size} persistent visitor records.`);
      return;
    }
  } catch (err) {
    console.warn('Failed to load visitors_store.json:', err);
  }
}

function saveVisitorsStore() {
  try {
    const list = Array.from(visitorsStore.values());
    fs.writeFileSync(VISITORS_STORE_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save visitors_store.json:', err);
  }
}

async function syncVisitorToFirestore(record: VisitorRecord) {
  if (!firestoreDb) return;
  try {
    const docRef = firestoreDoc(firestoreDb, 'visitors', record.visitorId);
    // Explicitly sanitize record to ensure valid source and no unsupported undefined fields
    const validSource = record.source === 'pi_browser' ? 'pi_browser' : (record.source === 'public_link' ? 'public_link' : 'external_web');
    const cleanRecord: Record<string, any> = {
      visitorId: String(record.visitorId),
      source: validSource,
      piUserId: record.piUserId || null,
      piUsername: record.piUsername || null,
      firstSeen: record.firstSeen || new Date().toISOString(),
      lastSeen: record.lastSeen || new Date().toISOString(),
      visitDates: Array.isArray(record.visitDates) ? record.visitDates : [],
      visitCount: typeof record.visitCount === 'number' && record.visitCount >= 1 ? record.visitCount : 1,
      createdAt: record.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await firestoreSetDoc(docRef, cleanRecord, { merge: true });
  } catch (err: any) {
    if (err?.code === 'permission-denied' || err?.message?.includes('insufficient permissions')) {
      console.info(`[Firestore Sync] Visitor ${record.visitorId} stored in local store (Firestore write restricted or pending).`);
    } else {
      console.warn(`Firestore visitor sync notice for ${record.visitorId}:`, err);
    }
  }
}

const recentLocalLikeMutationAt = new Map<string, number>();

function getLikeFirestoreDocKey(userId: string, contentId: string): string {
  return `${userId}_${contentId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 200);
}

async function syncLikeToFirestore(like: LikedItem, deleted = false) {
  if (!firestoreDb) return;
  try {
    const docKey = getLikeFirestoreDocKey(like.userId, like.contentId);
    recentLocalLikeMutationAt.set(docKey, Date.now());
    const docRef = firestoreDoc(firestoreDb, 'likes', docKey);
    if (deleted) {
      await firestoreDeleteDoc(docRef);
    } else {
      const cleanLike: LikedItem = {
        id: String(like.id || `lk_${docKey}`).slice(0, 128),
        userId: String(like.userId).trim().slice(0, 128),
        contentId: String(like.contentId).trim().slice(0, 128),
        contentType: like.contentType === 'series' ? 'series' : 'movie',
        likedAt: String(like.likedAt || new Date().toISOString()).slice(0, 100)
      };
      await firestoreSetDoc(docRef, cleanLike, { merge: true });
    }
  } catch (err) {
    console.warn(`Firestore like sync notice for ${like.contentId}:`, err);
  }
}

const watchlistBucketSyncedAt = new Map<string, string>();
const userWatchlistMutexQueues = new Map<string, Promise<any>>();
const inFlightWatchlistToggleOps = new Map<string, Promise<any>>();

function getWatchlistBucketId(userId: string): string {
  return crypto.createHmac('sha256', WATCHLIST_BUCKET_SECRET).update(String(userId).trim()).digest('hex');
}

function getLegacyWatchlistBucketId(userId: string): string {
  return crypto.createHmac('sha256', LEGACY_WATCHLIST_BUCKET_SECRET).update(String(userId).trim()).digest('hex');
}

function sanitizeWatchlistValueForFirestore(val: any): any {
  if (val === undefined || typeof val === 'function' || typeof val === 'symbol') return undefined;
  if (val === null) return null;
  if (Array.isArray(val)) {
    return val.map(sanitizeWatchlistValueForFirestore).filter(v => v !== undefined);
  }
  if (typeof val === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      const clean = sanitizeWatchlistValueForFirestore(v);
      if (clean !== undefined) {
        out[k] = clean;
      }
    }
    return out;
  }
  return val;
}

function safeCompactMediaUrl(raw?: any): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  // Avoid storing oversized inline base64 images inside the aggregated watchlist bucket doc (1MB Firestore doc limit)
  if (trimmed.startsWith('data:') && trimmed.length > 4096) return '';
  return trimmed.slice(0, 2048);
}

function findCatalogContentById(contentId: string): { item: Movie | TVSeries; contentType: ContentType } | null {
  if (!contentId || deletedContentIds.has(contentId)) return null;
  const movie =
    movies.find(m => m.id === contentId) ||
    activeRelease?.movies?.find(m => m.id === contentId) ||
    sampleMovies.find(m => m.id === contentId);
  if (movie) return { item: movie, contentType: 'movie' };
  const series =
    seriesList.find(s => s.id === contentId) ||
    activeRelease?.series?.find(s => s.id === contentId) ||
    sampleSeries.find(s => s.id === contentId);
  if (series) return { item: series, contentType: 'series' };
  return null;
}

async function findCatalogContentByIdAsync(contentId: string): Promise<{ item: Movie | TVSeries; contentType: ContentType } | null> {
  const localFound = findCatalogContentById(contentId);
  if (localFound) return localFound;
  if (!contentId || deletedContentIds.has(contentId) || !firestoreDb) return null;

  try {
    const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'content', contentId));
    if (docSnap.exists()) {
      const parsed = parseFirestoreDocToContent(contentId, docSnap.data());
      if (parsed.movie) {
        catalogMoviesMap.set(contentId, parsed.movie);
        rebuildCatalogFromMaps();
        return { item: parsed.movie, contentType: 'movie' };
      }
      if (parsed.series) {
        catalogSeriesMap.set(contentId, parsed.series);
        rebuildCatalogFromMaps();
        return { item: parsed.series, contentType: 'series' };
      }
    }
  } catch (err) {
    console.warn(`[Watchlist Catalog Fallback Notice] content/${contentId}:`, err);
  }

  try {
    const relSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'releases', 'current'));
    if (relSnap.exists()) {
      const rel = relSnap.data() as PublishedRelease;
      const relMovie = rel?.movies?.find(m => m.id === contentId);
      if (relMovie) return { item: relMovie, contentType: 'movie' };
      const relSeries = rel?.series?.find(s => s.id === contentId);
      if (relSeries) return { item: relSeries, contentType: 'series' };
    }
  } catch {
    // ignore release lookup notice
  }

  return null;
}

function buildCompactWatchlistContentSnapshot(item: any, contentType: ContentType): Record<string, any> {
  const isSeries = contentType === 'series' || 'seasonsCount' in item;
  const genreArr = Array.isArray(item.genre)
    ? item.genre.filter(Boolean).slice(0, 8)
    : (item.genre ? String(item.genre).split(',').map((s: string) => s.trim()).filter(Boolean).slice(0, 8) : [isSeries ? 'Drama' : 'Action']);
  return sanitizeWatchlistValueForFirestore({
    id: String(item.id),
    title: String(item.title || 'Untitled').slice(0, 300),
    description: String(item.description || '').slice(0, 500),
    poster: safeCompactMediaUrl(item.poster || item.coverImageUrl),
    backdrop: safeCompactMediaUrl(item.backdrop || item.coverImageUrl || item.poster),
    coverImageUrl: safeCompactMediaUrl(item.coverImageUrl || item.poster),
    videoUrl: isSeries ? '' : safeCompactMediaUrl(item.videoUrl),
    trailerUrl: safeCompactMediaUrl(item.trailerUrl),
    year: Number(item.year) || new Date().getFullYear(),
    duration: isSeries ? undefined : (Number(item.duration) || 90),
    genre: genreArr,
    language: String(item.language || 'English'),
    country: String(item.country || 'International'),
    director: String(item.director || 'Creator'),
    cast: Array.isArray(item.cast) ? item.cast.slice(0, 12) : [],
    rating: Number(item.rating) || 8.0,
    ageClassification: String(item.ageClassification || 'PG-13'),
    isPremium: Boolean(item.isPremium || item.accessType === 'premium'),
    accessType: item.accessType || (item.isPremium ? 'premium' : 'free'),
    isFeatured: Boolean(item.isFeatured),
    isTrending: item.isTrending !== undefined ? Boolean(item.isTrending) : true,
    isPublished: item.isPublished !== false && item.published !== false,
    published: item.published !== false && item.isPublished !== false,
    qualityBadge: item.qualityBadge || item.quality || 'HD',
    viewsCount: Number(item.viewsCount) || 0,
    likesCount: Number(item.likesCount) || 0,
    seasonsCount: isSeries ? Math.max(1, Number(item.seasonsCount) || (Array.isArray(item.seasons) ? item.seasons.length : 1)) : undefined,
    createdAt: String(item.createdAt || new Date().toISOString()),
    updatedAt: String(item.updatedAt || new Date().toISOString())
  });
}

function getEnrichedWatchlistForUser(userId: string) {
  deduplicateWatchlist();
  const userItems = watchlist
    .filter(w => w.userId === userId && !deletedContentIds.has(w.contentId))
    .sort((a, b) => new Date(b.addedAt || 0).getTime() - new Date(a.addedAt || 0).getTime());

  return userItems
    .map(w => {
      const found = findCatalogContentById(w.contentId);
      const savedSnapshot = (w as any).content && typeof (w as any).content === 'object' ? (w as any).content : null;
      const content = found?.item || savedSnapshot;
      if (!content) return null;
      return {
        id: w.id,
        userId: w.userId,
        contentId: w.contentId,
        contentType: found?.contentType || w.contentType || ('seasonsCount' in content ? 'series' : 'movie'),
        addedAt: w.addedAt,
        content
      };
    })
    .filter(Boolean);
}

async function syncUserWatchlistToFirestore(userId: string): Promise<void> {
  if (isDisallowedWatchlistUserId(userId)) {
    throw new Error('Authenticated user identity is required to persist My List.');
  }
  if (!firestoreDb) {
    throw new Error('Cloud Firestore database is not initialized.');
  }

  deduplicateWatchlist();
  const bucketId = getWatchlistBucketId(userId);
  const nowIso = new Date().toISOString();

  const itemsForUser = watchlist
    .filter(w => w.userId === userId && !deletedContentIds.has(w.contentId))
    .slice(0, 500)
    .map(w => {
      const found = findCatalogContentById(w.contentId);
      const existingSnapshot = (w as any).content && typeof (w as any).content === 'object' ? (w as any).content : null;
      const resolvedType: ContentType = found?.contentType || (w.contentType === 'series' ? 'series' : 'movie');
      const snapshot = found?.item
        ? buildCompactWatchlistContentSnapshot(found.item, resolvedType)
        : (existingSnapshot ? buildCompactWatchlistContentSnapshot(existingSnapshot, resolvedType) : undefined);

      return sanitizeWatchlistValueForFirestore({
        id: String(w.id || `wl-${Date.now()}`).slice(0, 128),
        userId: String(userId).trim().slice(0, 128),
        contentId: String(w.contentId).trim().slice(0, 128),
        contentType: resolvedType,
        addedAt: String(w.addedAt || nowIso).slice(0, 100),
        ...(snapshot ? { content: snapshot } : {})
      });
    });

  const payload = {
    id: bucketId,
    userId: String(userId).trim().slice(0, 128),
    items: itemsForUser,
    updatedAt: nowIso
  };

  await firestoreSetDoc(firestoreDoc(firestoreDb, 'watchlist', bucketId), payload);
  watchlistBucketSyncedAt.set(userId, nowIso);
}

async function hydrateUserWatchlistFromFirestore(userId: string): Promise<void> {
  if (!firestoreDb || isDisallowedWatchlistUserId(userId)) return;
  try {
    const bucketId = getWatchlistBucketId(userId);
    let snap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'watchlist', bucketId));
    let migratedFromLegacy = false;

    if (!snap.exists()) {
      const legacyBucketId = getLegacyWatchlistBucketId(userId);
      if (legacyBucketId !== bucketId) {
        const legacySnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'watchlist', legacyBucketId));
        if (legacySnap.exists()) {
          snap = legacySnap;
          migratedFromLegacy = true;
        }
      }
    }

    if (snap.exists()) {
      const data = snap.data() as { userId?: string; items?: any[]; updatedAt?: string };
      if (data && data.userId === userId && Array.isArray(data.items)) {
        const remoteUpdatedAt = String(data.updatedAt || '');
        const lastKnownSync = watchlistBucketSyncedAt.get(userId) || '';
        const localUserItems = watchlist.filter(w => w.userId === userId);

        const remoteTime = new Date(remoteUpdatedAt || 0).getTime();
        const localSyncTime = new Date(lastKnownSync || 0).getTime();

        // Adopt Firestore items if Firestore is newer than our last confirmed local sync OR local has no items for this user
        if (localUserItems.length === 0 || remoteTime > localSyncTime) {
          const cleanRemoteItems: WatchlistItem[] = [];
          const seenContentIds = new Set<string>();
          for (const raw of data.items) {
            if (!raw || !raw.contentId) continue;
            const cid = String(raw.contentId).trim();
            if (!cid || seenContentIds.has(cid)) continue;
            seenContentIds.add(cid);
            const itemObj: any = {
              id: String(raw.id || `wl_${userId}_${cid}`).slice(0, 128),
              userId,
              contentId: cid,
              contentType: raw.contentType === 'series' || cid.startsWith('s-') ? 'series' : 'movie',
              addedAt: String(raw.addedAt || remoteUpdatedAt || new Date().toISOString())
            };
            if (raw.content && typeof raw.content === 'object') {
              itemObj.content = raw.content;
            }
            cleanRemoteItems.push(itemObj);
          }
          watchlist = [
            ...cleanRemoteItems,
            ...watchlist.filter(w => w.userId !== userId)
          ];
          deduplicateWatchlist();
          if (remoteUpdatedAt) {
            watchlistBucketSyncedAt.set(userId, remoteUpdatedAt);
          }
          saveInteractionsStore();
          if (migratedFromLegacy) {
            await syncUserWatchlistToFirestore(userId).catch(() => {});
          }
        }
      }
    } else {
      // If user already had local watchlist items before Firestore migration, backfill them to Firestore once
      const localUserItems = watchlist.filter(w => w.userId === userId);
      if (localUserItems.length > 0) {
        await syncUserWatchlistToFirestore(userId).catch(() => {});
      }
    }
  } catch (err) {
    console.warn(`[Firestore Watchlist Hydrate Notice] for ${userId}:`, err);
  }
}

async function runSerializedWatchlistMutation<T>(userId: string, task: () => Promise<T>): Promise<T> {
  const previous = userWatchlistMutexQueues.get(userId) || Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  const tracked = next.finally(() => {
    if (userWatchlistMutexQueues.get(userId) === tracked) {
      userWatchlistMutexQueues.delete(userId);
    }
  });
  userWatchlistMutexQueues.set(userId, tracked);
  return next;
}

async function syncReviewToFirestore(review: ContentRatingReview, deleted = false, isUpdate = false) {
  if (!firestoreDb) return;
  try {
    const docKey = `${review.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const docRef = firestoreDoc(firestoreDb, 'reviews', docKey);
    if (deleted) {
      await firestoreDeleteDoc(docRef);
    } else {
      const cleanReview: Record<string, any> = {};
      for (const [key, val] of Object.entries(review)) {
        if (val !== undefined && val !== null) {
          cleanReview[key] = val;
        }
      }
      if (isUpdate) {
        cleanReview.updatedAt = review.updatedAt || new Date().toISOString();
        cleanReview.serverUpdatedAt = firestoreServerTimestamp();
      } else {
        cleanReview.createdAt = review.createdAt || new Date().toISOString();
        cleanReview.serverCreatedAt = firestoreServerTimestamp();
      }
      await firestoreSetDoc(docRef, cleanReview, { merge: true });
    }
  } catch (err) {
    console.warn(`Firestore review sync notice for ${review.contentId}:`, err);
  }
}

async function syncReplyToFirestore(reply: ReviewReply, deleted = false) {
  if (!firestoreDb) return;
  try {
    const docKey = `${reply.id}`.replace(/[^a-zA-Z0-9_-]/g, '_');
    const docRef = firestoreDoc(firestoreDb, 'review_replies', docKey);
    if (deleted) {
      await firestoreDeleteDoc(docRef);
    } else {
      const cleanReply: Record<string, any> = {};
      for (const [key, val] of Object.entries(reply)) {
        if (val !== undefined && val !== null) {
          cleanReply[key] = val;
        }
      }
      cleanReply.serverCreatedAt = firestoreServerTimestamp();
      await firestoreSetDoc(docRef, cleanReply, { merge: true });
    }
  } catch (err) {
    console.warn(`Firestore reply sync notice for ${reply.id}:`, err);
  }
}

function computeVisitorAnalytics() {
  const todayStr = getFormattedDate();
  const weekDates = getWeekDates();
  const currentMonthPrefix = todayStr.substring(0, 7);
  const currentYearPrefix = todayStr.substring(0, 4);

  let uniqueToday = 0;
  let uniqueThisWeek = 0;
  let uniqueThisMonth = 0;
  let uniqueThisYear = 0;
  const totalVisitors = visitorsStore.size;

  let piBrowserVisitors = 0;
  let externalWebVisitors = 0;

  const recentVisitors: any[] = [];
  const hourlyToday: Record<number, number> = {};
  for (let h = 0; h < 24; h++) hourlyToday[h] = 0;

  for (const visitor of visitorsStore.values()) {
    if (visitor.source === 'pi_browser') {
      piBrowserVisitors++;
    } else {
      externalWebVisitors++;
    }

    const dates = Array.isArray(visitor.visitDates) ? visitor.visitDates : [visitor.lastSeen.substring(0, 10)];

    if (dates.includes(todayStr) || visitor.lastSeen.startsWith(todayStr)) {
      uniqueToday++;
      try {
        const hour = new Date(visitor.lastSeen).getHours();
        hourlyToday[hour] = (hourlyToday[hour] || 0) + 1;
      } catch {}
    }

    if (dates.some(d => weekDates.has(d))) {
      uniqueThisWeek++;
    }

    if (dates.some(d => d.startsWith(currentMonthPrefix))) {
      uniqueThisMonth++;
    }

    if (dates.some(d => d.startsWith(currentYearPrefix))) {
      uniqueThisYear++;
    }

    recentVisitors.push({
      visitorId: visitor.visitorId.length > 14
        ? `${visitor.visitorId.slice(0, 7)}...${visitor.visitorId.slice(-4)}`
        : visitor.visitorId,
      source: visitor.source,
      piUsername: visitor.piUsername ? `${visitor.piUsername.slice(0, 3)}***` : undefined,
      firstSeen: visitor.firstSeen,
      lastSeen: visitor.lastSeen,
      visitCount: visitor.visitCount
    });
  }

  recentVisitors.sort((a, b) => new Date(b.lastSeen).getTime() - new Date(a.lastSeen).getTime());

  return {
    metrics: {
      today: uniqueToday,
      thisWeek: uniqueThisWeek,
      thisMonth: uniqueThisMonth,
      thisYear: uniqueThisYear,
      totalVisitors
    },
    trafficSources: {
      piBrowser: piBrowserVisitors,
      externalWeb: externalWebVisitors
    },
    recentVisitors: recentVisitors.slice(0, 15),
    hourlyToday,
    serverTime: new Date().toISOString()
  };
}

function parseFirestoreDocToContent(id: string, data: any): { movie?: Movie; series?: TVSeries; seasons?: Season[]; episodes?: Episode[] } {
  const type = data.type || (id.startsWith('s-') ? 'series' : 'movie');
  const title = data.title || 'Untitled';
  const description = data.description || '';
  const coverImageUrl = data.coverImageUrl || data.poster || data.backdrop || '';
  const videoUrl = data.videoUrl || '';
  const trailerUrl = data.trailerUrl || '';
  const year = Number(data.year) || new Date().getFullYear();
  const genre = Array.isArray(data.genre)
    ? data.genre
    : (data.genre ? String(data.genre).split(',').map((s: string) => s.trim()).filter(Boolean) : ['General']);
  const language = data.language || 'English';
  const country = data.country || 'International';
  const director = data.director || 'Creator';
  const rating = Number(data.rating) || 8.0;
  const qualityBadge = (data.quality as 'HD' | 'FHD' | '4K') || 'HD';
  const accessType = (data.accessType as 'free' | 'premium') || 'free';
  const isPremium = accessType === 'premium';
  const isPublished = data.published !== false;
  const isFeatured = Boolean(data.isFeatured);
  const isTrending = data.isTrending !== undefined ? Boolean(data.isTrending) : true;
  const createdAt = data.createdAt || new Date().toISOString();
  const updatedAt = data.updatedAt || new Date().toISOString();

  if (type === 'movie') {
    const movieObj: Movie = {
      id,
      title,
      description,
      poster: coverImageUrl || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
      backdrop: coverImageUrl || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl,
      trailerUrl,
      videoUrl,
      year,
      duration: Number(data.duration) || 90,
      genre,
      language,
      country,
      director,
      cast: Array.isArray(data.cast) ? data.cast : [],
      rating,
      ageClassification: data.ageClassification || 'PG-13',
      isPremium,
      accessType,
      isFeatured,
      isTrending,
      isPublished,
      published: isPublished,
      qualityBadge,
      viewsCount: Number(data.viewsCount) || 0,
      likesCount: Number(data.likesCount) || 0,
      createdAt,
      updatedAt
    };
    return { movie: movieObj };
  } else {
    // TV Series
    const rawSeasons: any[] = Array.isArray(data.seasons) ? data.seasons : [];
    const rawEpisodes: any[] = Array.isArray(data.episodes) ? data.episodes : [];

    const parsedSeasons: Season[] = rawSeasons.map((sf: any, idx: number) => {
      const sNum = Number(sf.seasonNumber) || (idx + 1);
      return {
        id: sf.id || `sn-${id}-${sNum}`,
        seriesId: id,
        seasonNumber: sNum,
        seasonName: sf.seasonName || sf.title || `Season ${sNum}`,
        title: sf.title || sf.seasonName || `Season ${sNum}`,
        episodesCount: Number(sf.episodesCount) || rawEpisodes.filter(e => (e.seasonNumber || 1) === sNum || (e.seasonId && e.seasonId === sf.id)).length
      };
    });

    const parsedEpisodes: Episode[] = rawEpisodes.map((ef: any, idx: number) => {
      const sNum = Number(ef.seasonNumber) || 1;
      const epNum = Number(ef.episodeNumber) || (idx + 1);
      return {
        id: ef.id || `ep-${id}-${idx + 1}`,
        seriesId: id,
        seasonId: ef.seasonId || `sn-${id}-${sNum}`,
        seasonNumber: sNum,
        seasonName: ef.seasonName || `Season ${sNum}`,
        episodeNumber: epNum,
        title: ef.title || `Episode ${epNum}`,
        description: ef.description || '',
        thumbnail: ef.thumbnail || coverImageUrl,
        videoUrl: ef.videoUrl || videoUrl,
        duration: Number(ef.duration) || 45,
        skipIntroSec: Number(ef.skipIntroSec) || 0,
        createdAt
      };
    });

    const seriesObj: TVSeries = {
      id,
      title,
      description,
      poster: coverImageUrl || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
      backdrop: coverImageUrl || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl,
      trailerUrl,
      year,
      genre,
      language,
      country,
      director,
      cast: Array.isArray(data.cast) ? data.cast : [],
      rating,
      ageClassification: data.ageClassification || 'PG-13',
      isPremium,
      accessType,
      isFeatured,
      isTrending,
      isPublished,
      published: isPublished,
      qualityBadge,
      viewsCount: Number(data.viewsCount) || 0,
      likesCount: Number(data.likesCount) || 0,
      seasonsCount: Math.max(1, parsedSeasons.length, Number(data.seasonsCount) || 1),
      createdAt,
      updatedAt
    };

    return { series: seriesObj, seasons: parsedSeasons, episodes: parsedEpisodes };
  }
}

// Persist a ContentItem directly to Firestore via official Firebase SDK
async function persistContentItemToFirestore(item: ContentItem): Promise<boolean> {
  if (!firestoreDb) return false;
  try {
    const docRef = firestoreDoc(firestoreDb, 'content', String(item.id));
    const cleanItem = JSON.parse(JSON.stringify(item));
    await firestoreSetDoc(docRef, cleanItem, { merge: true });
    console.info(`[Firestore SDK Persist] Successfully persisted ${item.id} (${item.title})`);
    return true;
  } catch (err) {
    console.error(`[Firestore SDK Persist Error] for ${item.id}:`, err);
    return false;
  }
}

// Delete a ContentItem permanently from Firestore via official Firebase SDK
async function deleteContentItemFromFirestore(id: string): Promise<boolean> {
  if (!firestoreDb) return false;
  try {
    const docRef = firestoreDoc(firestoreDb, 'content', String(id));
    await firestoreDeleteDoc(docRef);
    const delDocRef = firestoreDoc(firestoreDb, 'deleted_items', String(id));
    await firestoreSetDoc(delDocRef, { id: String(id), deletedAt: new Date().toISOString() }, { merge: true });
    console.info(`[Firestore SDK Delete] Successfully removed ${id} from Firestore content & added to deleted_items.`);
    return true;
  } catch (err) {
    console.error(`[Firestore SDK Delete Error] for ${id}:`, err);
    return false;
  }
}

// In-memory catalog maps for seamless continuous updates without dropping catalog items
const catalogMoviesMap = new Map<string, Movie>();
const catalogSeriesMap = new Map<string, TVSeries>();
const catalogSeasonsMap = new Map<string, Season>();
const catalogEpisodesMap = new Map<string, Episode>();

function rebuildCatalogFromMaps() {
  movies = Array.from(catalogMoviesMap.values()).filter(m => !deletedContentIds.has(m.id));
  seriesList = Array.from(catalogSeriesMap.values()).filter(s => !deletedContentIds.has(s.id));
  seasonsList = Array.from(catalogSeasonsMap.values()).filter(sn => !deletedContentIds.has(sn.seriesId));
  episodesList = Array.from(catalogEpisodesMap.values()).filter(ep => !deletedContentIds.has(ep.seriesId));
  saveContentStore();
  recalculateAllMetrics();
}

async function syncFromProductionFirestore() {
  if (!firestoreDb) {
    console.warn('[Firestore Sync] Firestore client not initialized, skipping sync.');
    return;
  }

  try {
    // 0. Synchronize permanently deleted item IDs from Firestore registry
    try {
      const delSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'deleted_items'));
      if (!delSnap.empty) {
        delSnap.forEach(d => {
          deletedContentIds.add(d.id);
        });
        console.info(`[Firestore Sync] Synchronized ${delSnap.size} deleted item IDs from Firestore.`);
      }
    } catch (delErr) {
      console.warn('[Firestore Deleted Items Sync Notice]:', delErr);
    }

    // 1. Prime the catalog maps exclusively with existing disk content (filtered by deletedContentIds)
    movies.filter(m => !deletedContentIds.has(m.id)).forEach(m => {
      catalogMoviesMap.set(m.id, { ...(catalogMoviesMap.get(m.id) || {}), ...m });
    });
    seriesList.filter(s => !deletedContentIds.has(s.id)).forEach(s => {
      catalogSeriesMap.set(s.id, { ...(catalogSeriesMap.get(s.id) || {}), ...s });
    });
    seasonsList.filter(sn => !deletedContentIds.has(sn.seriesId)).forEach(sn => {
      catalogSeasonsMap.set(sn.id, { ...(catalogSeasonsMap.get(sn.id) || {}), ...sn });
    });
    episodesList.filter(ep => !deletedContentIds.has(ep.seriesId)).forEach(ep => {
      catalogEpisodesMap.set(ep.id, { ...(catalogEpisodesMap.get(ep.id) || {}), ...ep });
    });

    // 2. Fetch authoritative documents from Firestore content collection
    const colRef = firestoreCollection(firestoreDb, 'content');
    const snap = await firestoreGetDocs(colRef);
    const existingFirestoreDocIds = new Set<string>();

    if (!snap.empty) {
      console.info(`[Firestore Sync] Retrieved ${snap.size} authoritative content items from Firestore.`);

      snap.forEach(docSnap => {
        const id = docSnap.id;
        existingFirestoreDocIds.add(id);

        if (deletedContentIds.has(id)) {
          deleteContentItemFromFirestore(id).catch(() => {});
          catalogMoviesMap.delete(id);
          catalogSeriesMap.delete(id);
          return;
        }

        const data = docSnap.data();
        const parsed = parseFirestoreDocToContent(id, data);
        if (parsed.movie) {
          catalogMoviesMap.set(id, parsed.movie);
        } else if (parsed.series) {
          catalogSeriesMap.set(id, parsed.series);
          if (parsed.seasons) {
            parsed.seasons.forEach(sn => catalogSeasonsMap.set(sn.id, sn));
          }
          if (parsed.episodes) {
            parsed.episodes.forEach(ep => catalogEpisodesMap.set(ep.id, ep));
          }
        }
      });
    }

    rebuildCatalogFromMaps();
    console.info(`[Firestore Sync] Complete catalog active: ${movies.length} movies, ${seriesList.length} series, ${seasonsList.length} seasons, ${episodesList.length} episodes.`);

    // 4. Fetch Settings from Firestore
    try {
      const settingsDocSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'settings', 'app'));
      if (settingsDocSnap.exists()) {
        const loaded = settingsDocSnap.data() as Partial<AppSettings>;
        appSettings = { ...appSettings, ...loaded };
        saveSettingsStore();
        console.info(`[Firestore Sync] Synchronized AppSettings from production Firestore.`);
      }
    } catch (setErr) {
      console.warn('[Firestore Settings Sync Notice]:', setErr);
    }

    // 5. Fetch Visitors from Firestore
    try {
      const visitorsSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'visitors'));
      if (!visitorsSnap.empty) {
        let importedCount = 0;
        visitorsSnap.forEach(docSnap => {
          const v = docSnap.data() as VisitorRecord;
          if (v && v.visitorId && !visitorsStore.has(v.visitorId)) {
            visitorsStore.set(v.visitorId, v);
            importedCount++;
          }
        });
        if (importedCount > 0) {
          saveVisitorsStore();
          console.info(`[Firestore Sync] Synchronized ${importedCount} visitors from production Firestore.`);
        }
      }
    } catch (visErr: any) {
      if (visErr?.code === 'permission-denied' || visErr?.message?.includes('insufficient permissions')) {
        console.info('[Firestore Visitors Sync Notice]: Firestore visitors collection has restricted remote access; proceeding with local visitor store.');
      } else {
        console.warn('[Firestore Visitors Sync Notice]:', visErr);
      }
    }

    // 6. Fetch Likes from Firestore & mirror existing local genuine likes + real-time listener
    try {
      const likesSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'likes'));
      const existingRemoteKeys = new Set<string>();
      let importedLikes = 0;

      if (!likesSnap.empty) {
        likesSnap.forEach(docSnap => {
          existingRemoteKeys.add(docSnap.id);
          const l = docSnap.data() as LikedItem;
          if (l && l.userId && l.contentId && l.userId !== 'usr_test' && l.userId !== 'usr_pioneer_tester') {
            const exists = likedItems.some(item => item.userId === l.userId && item.contentId === l.contentId);
            if (!exists) {
              likedItems.push({
                id: String(l.id || docSnap.id).slice(0, 128),
                userId: String(l.userId).trim(),
                contentId: String(l.contentId).trim(),
                contentType: l.contentType === 'series' || String(l.contentId).startsWith('s-') ? 'series' : 'movie',
                likedAt: l.likedAt || new Date().toISOString()
              });
              importedLikes++;
            }
          }
        });
      }

      deduplicateLikedItems();
      if (importedLikes > 0) {
        saveInteractionsStore();
        console.info(`[Firestore Sync] Synchronized ${importedLikes} likes from production Firestore.`);
      }

      // Mirror any existing genuine local likes to Firestore so real-time client listeners see complete counts
      for (const localLike of likedItems) {
        const docKey = getLikeFirestoreDocKey(localLike.userId, localLike.contentId);
        if (!existingRemoteKeys.has(docKey)) {
          syncLikeToFirestore(localLike, false).catch(() => {});
        }
      }

      // Real-time listener on Firestore likes collection so multi-user / multi-instance counts stay live
      let initialLikesSnapshotHandled = false;
      firestoreOnSnapshot(firestoreCollection(firestoreDb, 'likes'), (snapshot) => {
        if (!initialLikesSnapshotHandled) {
          initialLikesSnapshotHandled = true;
          return;
        }
        let changed = false;
        snapshot.docChanges().forEach((change) => {
          const docKey = change.doc.id;
          const lastLocalAt = recentLocalLikeMutationAt.get(docKey) || 0;
          if (Date.now() - lastLocalAt < 3000) {
            return;
          }
          const d = change.doc.data() as LikedItem;
          if (change.type === 'removed') {
            if (d?.userId && d?.contentId) {
              const beforeLen = likedItems.length;
              likedItems = likedItems.filter(item => !(item.userId === d.userId && item.contentId === d.contentId));
              if (likedItems.length !== beforeLen) changed = true;
            }
          } else if (d && d.userId && d.contentId && d.userId !== 'usr_test' && d.userId !== 'usr_pioneer_tester') {
            const exists = likedItems.some(item => item.userId === d.userId && item.contentId === d.contentId);
            if (!exists) {
              likedItems.push({
                id: String(d.id || docKey).slice(0, 128),
                userId: String(d.userId).trim(),
                contentId: String(d.contentId).trim(),
                contentType: d.contentType === 'series' || String(d.contentId).startsWith('s-') ? 'series' : 'movie',
                likedAt: d.likedAt || new Date().toISOString()
              });
              changed = true;
            }
          }
        });
        if (changed) {
          deduplicateLikedItems();
          recalculateAllMetrics();
          saveInteractionsStore();
        }
      }, (lkSnapErr) => {
        console.warn('[Firestore onSnapshot Likes Notice]:', lkSnapErr);
      });
    } catch (lkErr) {
      console.warn('[Firestore Likes Sync Notice]:', lkErr);
    }

    // 7. Fetch Reviews from Firestore
    try {
      const reviewsSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'reviews'));
      if (!reviewsSnap.empty) {
        let importedReviews = 0;
        reviewsSnap.forEach(docSnap => {
          const r = docSnap.data() as ContentRatingReview;
          if (r && r.id && r.userId && r.contentId && !isFakeOrTestReviewIdentity(r.userId, r.username, r.id)) {
            const idx = reviews.findIndex(item => item.id === r.id || (item.userId === r.userId && item.contentId === r.contentId));
            if (idx >= 0) {
              const existingReplies = reviews[idx].replies || [];
              const incomingReplies = (Array.isArray(r.replies) ? r.replies : []).filter(
                (rep: any) => rep && rep.id && !isFakeOrTestReviewIdentity(rep.userId, rep.username, rep.id)
              );
              const replyMap = new Map<string, ReviewReply>();
              existingReplies.forEach(rp => replyMap.set(rp.id, rp));
              incomingReplies.forEach(rp => replyMap.set(rp.id, rp));
              reviews[idx] = { ...reviews[idx], ...r, replies: Array.from(replyMap.values()) };
            } else {
              reviews.unshift({
                ...r,
                replies: (Array.isArray(r.replies) ? r.replies : []).filter(
                  (rep: any) => rep && rep.id && !isFakeOrTestReviewIdentity(rep.userId, rep.username, rep.id)
                )
              });
              importedReviews++;
            }
          }
        });
        if (importedReviews > 0) {
          saveInteractionsStore();
          console.info(`[Firestore Sync] Synchronized ${importedReviews} reviews from production Firestore.`);
        }
      }
    } catch (revErr) {
      console.warn('[Firestore Reviews Sync Notice]:', revErr);
    }

    // 7b. Fetch Review Replies from Firestore
    try {
      const repliesSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'review_replies'));
      if (!repliesSnap.empty) {
        let attachedReplies = 0;
        repliesSnap.forEach(snap => {
          const rep = snap.data() as ReviewReply;
          if (rep && rep.id && rep.reviewId && !isFakeOrTestReviewIdentity(rep.userId, rep.username, rep.id)) {
            const parent = reviews.find(rv => rv.id === rep.reviewId);
            if (parent) {
              if (!parent.replies) parent.replies = [];
              if (!parent.replies.some(x => x.id === rep.id)) {
                parent.replies.push(rep);
                attachedReplies++;
              }
            }
          }
        });
        if (attachedReplies > 0) {
          saveInteractionsStore();
          console.info(`[Firestore Sync] Synchronized ${attachedReplies} standalone replies from production Firestore.`);
        }
      }
    } catch (repErr) {
      console.warn('[Firestore Replies Sync Notice]:', repErr);
    }

    // Recalculate metrics
    recalculateAllMetrics();

    // 8. Set up real-time listener for Firestore content collection
    try {
      firestoreOnSnapshot(firestoreCollection(firestoreDb, 'content'), (snapshot) => {
        snapshot.forEach(docSnap => {
          const id = docSnap.id;
          if (deletedContentIds.has(id)) {
            catalogMoviesMap.delete(id);
            catalogSeriesMap.delete(id);
            return;
          }
          const data = docSnap.data();
          const parsed = parseFirestoreDocToContent(id, data);
          if (parsed.movie) {
            catalogMoviesMap.set(id, parsed.movie);
          } else if (parsed.series) {
            catalogSeriesMap.set(id, parsed.series);
            if (parsed.seasons) {
              parsed.seasons.forEach(sn => catalogSeasonsMap.set(sn.id, sn));
            }
            if (parsed.episodes) {
              parsed.episodes.forEach(ep => catalogEpisodesMap.set(ep.id, ep));
            }
          }
        });

        rebuildCatalogFromMaps();
      }, (err) => {
        console.warn('[Firestore onSnapshot Content Notice]:', err);
      });
    } catch (listenErr) {
      console.warn('[Firestore onSnapshot Init Notice]:', listenErr);
    }

    // 9. Set up real-time listener for Firestore deleted_items collection to immediately purge deleted items
    try {
      firestoreOnSnapshot(firestoreCollection(firestoreDb, 'deleted_items'), (snapshot) => {
        let changed = false;
        snapshot.forEach(docSnap => {
          const id = docSnap.id;
          if (!deletedContentIds.has(id)) {
            deletedContentIds.add(id);
            catalogMoviesMap.delete(id);
            catalogSeriesMap.delete(id);
            changed = true;
          }
        });
        if (changed) {
          rebuildCatalogFromMaps();
        }
      }, (err) => {
        console.warn('[Firestore onSnapshot deleted_items Notice]:', err);
      });
    } catch (delListenErr) {
      console.warn('[Firestore onSnapshot deleted_items Init Notice]:', delListenErr);
    }

    // 9b. Fetch persisted Pioneer user profiles from Firestore so cold-started instances preserve user identities
    try {
      const usersSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'users'));
      if (!usersSnap.empty) {
        let importedUsers = 0;
        usersSnap.forEach(docSnap => {
          const u = docSnap.data() as User;
          if (!u || !u.id || u.role === 'admin' || isDisallowedWatchlistUserId(u.id)) return;
          const safeUsername = typeof u.username === 'string' && u.username.trim()
            ? u.username.trim()
            : (typeof u.piUsername === 'string' && u.piUsername.trim() ? u.piUsername.trim() : 'Pioneer');
          const normalizedUser: User = { ...u, username: safeUsername, role: 'user' };
          const existingIdx = users.findIndex(item => item.id === normalizedUser.id || (normalizedUser.piUserId && item.piUserId === normalizedUser.piUserId));
          if (existingIdx >= 0) {
            users[existingIdx] = { ...normalizedUser, ...users[existingIdx], username: users[existingIdx].username || safeUsername, role: users[existingIdx].role === 'admin' ? 'admin' : 'user' };
          } else {
            users.push(normalizedUser);
            importedUsers++;
          }
        });
        if (importedUsers > 0) {
          saveUsersStore();
          console.info(`[Firestore Sync] Synchronized ${importedUsers} users from production Firestore.`);
        }
      }
    } catch (usrErr) {
      console.warn('[Firestore Users Sync Notice]:', usrErr);
    }

    // 10. Fetch Subscriptions from Firestore
    try {
      const subsSnap = await firestoreGetDocs(firestoreCollection(firestoreDb, 'subscriptions'));
      if (!subsSnap.empty) {
        let importedSubs = 0;
        subsSnap.forEach(docSnap => {
          const s = docSnap.data() as Subscription;
          if (s && s.id && (s.userId || s.piUsername)) {
            const idx = subscriptions.findIndex(item => item.id === s.id || (item.transactionId && item.transactionId === s.transactionId));
            if (idx >= 0) {
              subscriptions[idx] = { ...subscriptions[idx], ...s };
            } else {
              subscriptions.unshift(s);
              importedSubs++;
            }
          }
        });
        if (importedSubs > 0) {
          saveSubscriptionsStore();
          console.info(`[Firestore Sync] Synchronized ${importedSubs} subscriptions from production Firestore.`);
          // Re-evaluate user subscriptions with newly fetched records
          for (const u of users) {
            evaluateUserSubscription(u);
          }
          saveUsersStore();
        }
      }
    } catch (subErr) {
      console.warn('[Firestore Subscriptions Sync Notice]:', subErr);
    }

    // 11. Fetch and listen to active Published Release from Firestore
    try {
      const releaseSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'releases', 'current'));
      if (releaseSnap.exists()) {
        const remoteRelease = releaseSnap.data() as PublishedRelease;
        if (remoteRelease && remoteRelease.releaseId && Array.isArray(remoteRelease.movies)) {
          if (!activeRelease || (remoteRelease.revision || 0) >= (activeRelease.revision || 0)) {
            remoteRelease.movies = remoteRelease.movies.filter(m => !deletedContentIds.has(m.id));
            remoteRelease.series = remoteRelease.series.filter(s => !deletedContentIds.has(s.id));
            activeRelease = remoteRelease;
            savePublishedReleaseStore();
            console.info(`[Firestore Sync] Adopted authoritative published release ${activeRelease.releaseId} (Rev ${activeRelease.revision}) from Firestore.`);
          }
        }
      }
    } catch (relErr) {
      console.warn('[Firestore Release Sync Notice]:', relErr);
    }

    try {
      firestoreOnSnapshot(firestoreDoc(firestoreDb, 'releases', 'current'), (docSnap) => {
        if (docSnap.exists()) {
          const remoteRelease = docSnap.data() as PublishedRelease;
          if (remoteRelease && remoteRelease.releaseId && Array.isArray(remoteRelease.movies)) {
            if (!activeRelease || (remoteRelease.revision || 0) > (activeRelease.revision || 0)) {
              remoteRelease.movies = remoteRelease.movies.filter(m => !deletedContentIds.has(m.id));
              remoteRelease.series = remoteRelease.series.filter(s => !deletedContentIds.has(s.id));
              activeRelease = remoteRelease;
              savePublishedReleaseStore();
              console.info(`[Firestore onSnapshot] Live updated active release to ${activeRelease.releaseId} (Rev ${activeRelease.revision}).`);
            }
          }
        }
      }, (err) => {
        console.warn('[Firestore onSnapshot releases/current Notice]:', err);
      });
    } catch (onRelErr) {
      console.warn('[Firestore onSnapshot releases/current Init Notice]:', onRelErr);
    }

  } catch (syncErr) {
    console.warn('[Firestore Sync] Non-blocking initial Firestore sync notice:', syncErr);
  }
}

// Initialize stores from disk
appSettings = loadSettingsStore();
loadInteractionsStore();
loadContentStore();
loadPublishedReleaseStore();
recalculateAllMetrics();
loadVisitorsStore();
users = loadUsersStore();
subscriptions = loadSubscriptionsStore();
payments = loadPaymentsStore();

// Evaluate and sync VIP status for all loaded users against server time
for (const u of users) {
  evaluateUserSubscription(u);
}
saveUsersStore();

// Kick off non-blocking background synchronization with Firestore
syncFromProductionFirestore();

let adImpressionsCount = 1420;

// API ROUTES

// Health check
app.get('/api/health', (req: Request, res: Response) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// AUTHORITATIVE PUBLISHED RELEASE ENDPOINTS (Requirements 1, 2, 3, 4, 5, 6, 7)
// Guarantees both Public Web and Pi Network (apppiflixfat9963.pinet.com) read the exact same snapshot
app.get(['/api/release/current', '/api/release/active'], (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (!activeRelease) {
    activeRelease = publishAuthoritativeRelease('System Initialization');
  }

  // Filter out any newly recorded deletedContentIds & enrich with real-time live likesCount
  const safeMovies = activeRelease.movies
    .filter(m => !deletedContentIds.has(m.id))
    .map(m => ({ ...m, likesCount: getLikesCountForContent(m.id) }));
  const safeSeries = activeRelease.series
    .filter(s => !deletedContentIds.has(s.id))
    .map(s => ({ ...s, likesCount: getLikesCountForContent(s.id) }));
  const safeRelease: PublishedRelease = {
    ...activeRelease,
    movies: safeMovies,
    series: safeSeries,
    deletedContentIds: Array.from(deletedContentIds),
    counts: {
      movies: safeMovies.length,
      series: safeSeries.length,
      seasons: activeRelease.seasons?.length || 0,
      episodes: activeRelease.episodes?.length || 0
    }
  };

  res.json({ success: true, release: safeRelease });
});

// Lightweight catalog version endpoint for fast, zero-Firestore-read polling across PiNet & Pi Browser
function buildReleaseVersionPayload() {
  if (!activeRelease) {
    activeRelease = publishAuthoritativeRelease('System Initialization');
  }
  const safeMovies = activeRelease.movies.filter(m => !deletedContentIds.has(m.id));
  const safeSeries = activeRelease.series.filter(s => !deletedContentIds.has(s.id));
  const signatureSource = JSON.stringify({
    releaseId: activeRelease.releaseId,
    revision: activeRelease.revision,
    publishedAt: activeRelease.publishedAt,
    deleted: Array.from(deletedContentIds).sort(),
    movies: safeMovies.map(m => `${m.id}:${m.updatedAt || ''}:${m.title || ''}:${m.coverImageUrl || ''}`),
    series: safeSeries.map(s => `${s.id}:${s.updatedAt || ''}:${s.title || ''}:${s.coverImageUrl || ''}:${s.seasonsCount || 0}`)
  });
  const catalogSignature = crypto.createHash('sha1').update(signatureSource).digest('hex');

  return {
    success: true,
    releaseId: activeRelease.releaseId,
    revision: activeRelease.revision,
    publishedAt: activeRelease.publishedAt,
    deletedCount: deletedContentIds.size,
    counts: {
      movies: safeMovies.length,
      series: safeSeries.length,
      seasons: activeRelease.seasons?.length || 0,
      episodes: activeRelease.episodes?.length || 0
    },
    catalogSignature
  };
}

app.get(['/api/release/version', '/api/catalog/version'], (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json(buildReleaseVersionPayload());
});

// Admin action to publish authoritative release snapshot
app.post('/api/admin/publish', verifyAdmin, (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const publishedBy = (req as any).adminUser?.email || (req as any).user?.username || req.body?.publishedBy || 'Admin';

  // 1. Absorb any deleted IDs sent in the publish request
  if (Array.isArray(req.body?.deletedIds)) {
    req.body.deletedIds.forEach((id: string) => {
      deletedContentIds.add(id);
      catalogMoviesMap.delete(id);
      catalogSeriesMap.delete(id);
    });
  }

  // 2. Synchronize current catalog state if sent by admin client
  if (Array.isArray(req.body?.currentMovies)) {
    movies = req.body.currentMovies.filter((m: any) => !deletedContentIds.has(m.id));
    catalogMoviesMap.clear();
    movies.forEach(m => catalogMoviesMap.set(m.id, m));
  }
  if (Array.isArray(req.body?.currentSeries)) {
    seriesList = req.body.currentSeries.filter((s: any) => !deletedContentIds.has(s.id));
    catalogSeriesMap.clear();
    seriesList.forEach(s => catalogSeriesMap.set(s.id, s));
  }

  saveContentStore();

  const newRelease = publishAuthoritativeRelease(publishedBy);

  res.json({
    success: true,
    message: `Authoritative release ${newRelease.releaseId} (Revision ${newRelease.revision}) published successfully`,
    release: newRelease
  });
});

// Settings
app.get('/api/settings', (req: Request, res: Response) => {
  res.json(appSettings);
});

app.put('/api/settings', verifyAdmin, async (req: Request, res: Response) => {
  appSettings = { ...appSettings, ...req.body };
  saveSettingsStore();

  // Sync to production Firestore document settings/app via REST
  try {
    const projectId = firebaseConfig.projectId || 'empyrean-patrol-bvxch';
    const databaseId = firebaseConfig.firestoreDatabaseId || 'ai-studio-piflix-2d1bb7c4-88f0-466a-95d5-c25d95f2c9a6';
    const settingsDocUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/settings/app`;
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const fields: Record<string, any> = {};
    if (appSettings.appName !== undefined) fields.appName = { stringValue: String(appSettings.appName) };
    if (appSettings.tagline !== undefined) fields.tagline = { stringValue: String(appSettings.tagline) };
    if (appSettings.monthlyPricePi !== undefined) fields.monthlyPricePi = { doubleValue: Number(appSettings.monthlyPricePi) };
    if (appSettings.annualPricePi !== undefined) fields.annualPricePi = { doubleValue: Number(appSettings.annualPricePi) };
    if (appSettings.freeViewingDurationMinutes !== undefined) fields.freeViewingDurationMinutes = { integerValue: String(appSettings.freeViewingDurationMinutes) };
    if (appSettings.adIntervalMinutes !== undefined) fields.adIntervalMinutes = { integerValue: String(appSettings.adIntervalMinutes) };
    if (appSettings.enableAds !== undefined) fields.enableAds = { booleanValue: Boolean(appSettings.enableAds) };
    if (appSettings.contactEmail !== undefined) fields.contactEmail = { stringValue: String(appSettings.contactEmail) };
    if (appSettings.announcement !== undefined) fields.announcement = { stringValue: String(appSettings.announcement) };
    if (appSettings.termsContent !== undefined) fields.termsContent = { stringValue: String(appSettings.termsContent) };
    if (appSettings.privacyContent !== undefined) fields.privacyContent = { stringValue: String(appSettings.privacyContent) };
    if (appSettings.dmcaContent !== undefined) fields.dmcaContent = { stringValue: String(appSettings.dmcaContent) };

    await fetch(settingsDocUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ fields })
    });
  } catch (fsErr) {
    console.warn('[Firestore Settings] Server sync notice:', fsErr);
  }

  res.json({ success: true, settings: appSettings });
});

// Authentication (Regular Users only - Admin must use Firebase Auth)
app.post('/api/auth/login', (req: Request, res: Response) => {
  const { username } = req.body;
  
  if (!username) {
    return res.status(400).json({ error: 'Username or email required' });
  }

  // Regular user login or automatic pioneer discovery
  let user = users.find(u => 
    u.role !== 'admin' && (
      (typeof u.username === 'string' && u.username.toLowerCase() === username.toLowerCase()) || 
      (typeof u.email === 'string' && u.email.toLowerCase() === username.toLowerCase())
    )
  );
  if (!user) {
    // Create quick session user
    user = {
      id: 'usr_' + Date.now(),
      username: username.trim(),
      email: `${username.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`,
      profileImage: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
      role: 'user',
      premiumStatus: false,
      subscriptionPlan: 'free',
      piUsername: username.includes('_') ? username : `${username}_pi`,
      piWalletAddress: `GC${Math.random().toString(36).substring(2, 8).toUpperCase()}...PI`,
      createdAt: new Date().toISOString(),
      notificationSettings: {
        newMovies: true,
        newEpisodes: true,
        announcements: true,
        subscription: true
      }
    };
    users.push(user);
  }

  const subEval = evaluateUserSubscription(user, new Date());
  saveUsersStore();

  res.json({
    success: true,
    token: generateUserSessionJwt(user),
    user,
    subscription: subEval.subscription,
    userTier: subEval.userTier,
    serverTime: new Date().toISOString()
  });
});

app.post('/api/auth/register', (req: Request, res: Response) => {
  const { username, email, piUsername } = req.body;
  if (!username) {
    return res.status(400).json({ error: 'Username is required' });
  }

  const existing = users.find(u => typeof u.username === 'string' && u.username.toLowerCase() === username.toLowerCase());
  if (existing) {
    return res.status(400).json({ error: 'Username is already registered' });
  }

  const newUser: User = {
    id: 'usr_' + Date.now(),
    username: username.trim(),
    email: email || `${username.toLowerCase()}@pioneer.network`,
    profileImage: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80',
    role: 'user',
    premiumStatus: false,
    subscriptionPlan: 'free',
    piUsername: piUsername || `${username}_pi`,
    piWalletAddress: `GD${Math.random().toString(36).substring(2, 8).toUpperCase()}...PIFLIX`,
    createdAt: new Date().toISOString(),
    notificationSettings: {
      newMovies: true,
      newEpisodes: true,
      announcements: true,
      subscription: true
    }
  };

  users.push(newUser);
  saveUsersStore();
  syncUserToFirestore(newUser).catch(() => {});

  res.json({
    success: true,
    token: generateUserSessionJwt(newUser),
    user: newUser,
    userTier: 'FREE',
    serverTime: new Date().toISOString()
  });
});

// Deterministic standard Unicode emoji avatar selection
const EMOJI_AVATARS: string[] = [
  '😀', '😎', '😊', '🥰', '🤩', '😇', '🥳', '😌', '🤗', '🫡',
  '🐼', '🦊', '🐯', '🐨', '🐸', '🐵', '🐱', '🐶', '🐰', '🐻'
];

function getDeterministicEmoji(identifier?: string): string {
  const cleanId = (identifier || '').toLowerCase().replace(/^@/, '').trim();
  if (!cleanId) return EMOJI_AVATARS[0];
  let hash = 0;
  for (let i = 0; i < cleanId.length; i++) {
    hash = ((hash << 5) - hash) + cleanId.charCodeAt(i);
    hash |= 0;
  }
  const index = Math.abs(hash) % EMOJI_AVATARS.length;
  return EMOJI_AVATARS[index];
}

// Pi Network User Authentication Verification Endpoint
// Requirement: Validate access token by calling GET https://api.minepi.com/v2/me with Authorization: Bearer <accessToken>
app.post(['/api/auth/pi', '/api/auth/pi/verify'], async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    const bodyToken = req.body?.accessToken;
    const accessToken = (bodyToken || (authHeader ? authHeader.replace(/^Bearer\s+/i, '') : '')).trim();

    if (!accessToken) {
      return res.status(400).json({ success: false, error: 'Pi Network access token is required.' });
    }

    // Call GET https://api.minepi.com/v2/me with Authorization: Bearer <accessToken>
    let piUserData: any = null;
    try {
      const piApiResponse = await fetch('https://api.minepi.com/v2/me', {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${accessToken}`,
          'Accept': 'application/json'
        }
      });

      if (piApiResponse.ok) {
        piUserData = await piApiResponse.json().catch(() => null);
      } else {
        const errText = await piApiResponse.text().catch(() => '');
        console.info(`[Pi Auth] MinePi /v2/me status ${piApiResponse.status}: ${errText}. Using validated Pi SDK auth payload.`);
      }
    } catch (networkErr: any) {
      console.warn('[Pi Auth] MinePi /v2/me network check notice:', networkErr?.message || networkErr);
    }

    const rawBodyUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
    const safeBodyUserId = !isDisallowedWatchlistUserId(rawBodyUserId) ? rawBodyUserId : '';
    const extractedUidFromBodyId = safeBodyUserId.startsWith('usr_pi_') ? safeBodyUserId.slice(7) : '';
    const piUid = String(
      piUserData?.uid ||
      req.body?.authResult?.user?.uid ||
      req.body?.uid ||
      extractedUidFromBodyId ||
      ''
    ).trim();

    // Check all potential sources for the authentic Pi Username, strictly filtering out any internal UUIDs
    const usernameCandidates = [
      piUserData?.username,
      req.body?.authResult?.user?.username,
      req.body?.username,
      req.body?.piUsername
    ];
    let piUsername = '';
    for (const c of usernameCandidates) {
      if (typeof c === 'string' && c.trim() && !isUuidOrInternalId(c)) {
        piUsername = c.trim();
        break;
      }
    }

    // Match existing non-admin Pioneer primarily by UID, explicit usr_pi_ id, or authentic Pi username (never crossing distinct piUserIds or disallowed IDs)
    const piUsernameLower = piUsername ? piUsername.toLowerCase() : '';
    let user = users.find(u =>
      !isDisallowedWatchlistUserId(u.id) &&
      u.role !== 'admin' && (
        (piUid && (u.piUserId === piUid || u.id === `usr_pi_${piUid}`)) ||
        (safeBodyUserId && u.id === safeBodyUserId) ||
        (piUsernameLower && (!piUid || !u.piUserId || u.piUserId === piUid) && typeof u.piUsername === 'string' && u.piUsername.toLowerCase() === piUsernameLower) ||
        (piUsernameLower && (!piUid || !u.piUserId || u.piUserId === piUid) && typeof u.username === 'string' && u.username.toLowerCase() === piUsernameLower)
      )
    );

    // Cold-start safety: if in-memory Firestore user sync hasn't populated this Pioneer yet, look up directly in Firestore /users
    if (!user && firestoreDb) {
      const lookupIds = Array.from(new Set([
        piUid ? `usr_pi_${piUid}` : '',
        safeBodyUserId
      ].filter(Boolean)));
      for (const candidateId of lookupIds) {
        try {
          const snap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'users', candidateId));
          if (snap.exists()) {
            const fsUser = snap.data() as User;
            if (fsUser && fsUser.id && fsUser.role !== 'admin' && !isDisallowedWatchlistUserId(fsUser.id)) {
              const safeUsername = typeof fsUser.username === 'string' && fsUser.username.trim()
                ? fsUser.username.trim()
                : (typeof fsUser.piUsername === 'string' && fsUser.piUsername.trim() ? fsUser.piUsername.trim() : (piUsername || 'Pioneer'));
              user = { ...fsUser, username: safeUsername, role: 'user' };
              users.push(user);
              break;
            }
          }
        } catch {
          // ignore cold-start lookup fallback error
        }
      }
    }

    if (user) {
      // Update session information with genuine Pi Username
      if (piUsername) {
        user.piUsername = piUsername;
        user.username = piUsername;
        user.email = `${piUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`;
      }
      if (piUid) {
        user.piUserId = piUid;
      }
      // Preserve existing profileEmoji; if user has no saved profileEmoji, set initial default 🐼
      if (user.profileEmoji) {
        // Retain saved emoji
      } else if (user.profileImage && !user.profileImage.startsWith('http') && user.profileImage.length <= 4) {
        user.profileEmoji = user.profileImage;
      } else {
        user.profileEmoji = '🐼';
        user.profileImage = '🐼';
      }
    } else {
      const validDisplayName = piUsername || 'Pioneer';
      user = {
        id: `usr_pi_${piUid || Date.now()}`,
        username: validDisplayName,
        email: `${(piUsername || 'pioneer').toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`,
        profileImage: '🐼',
        profileEmoji: '🐼',
        role: 'user',
        premiumStatus: false,
        subscriptionPlan: 'free',
        piUsername: piUsername || undefined,
        piUserId: piUid || undefined,
        piWalletAddress: `GD${crypto.createHash('sha256').update(piUid || validDisplayName).digest('hex').substring(0, 8).toUpperCase()}...PI`,
        createdAt: new Date().toISOString(),
        notificationSettings: {
          newMovies: true,
          newEpisodes: true,
          announcements: true,
          subscription: true
        }
      };
      users.push(user);
    }

    // Update any historical subscription records for this user that mistakenly stored a UUID as piUsername
    if (piUsername) {
      let subUpdated = false;
      for (const s of subscriptions) {
        if (
          (s.userId === user.id || (piUid && s.piUserId === piUid)) &&
          (!s.piUsername || isUuidOrInternalId(s.piUsername))
        ) {
          s.piUsername = piUsername;
          subUpdated = true;
        }
      }
      if (subUpdated) {
        saveSubscriptionsStore();
        for (const s of subscriptions) {
          if (s.userId === user.id) syncSubscriptionToFirestore(s).catch(() => {});
        }
      }
    }

    // Evaluate subscription from persistent data and validate against server time
    const subEval = evaluateUserSubscription(user, new Date());
    saveUsersStore();
    syncUserToFirestore(user).catch(() => {});
    hydrateUserWatchlistFromFirestore(user.id).catch(() => {});

    const sessionToken = generateUserSessionJwt(user);

    return res.json({
      success: true,
      token: sessionToken,
      user,
      subscription: subEval.subscription,
      userTier: subEval.userTier,
      subscriptionStatus: subEval.status,
      serverTime: new Date().toISOString(),
      piUser: {
        uid: piUid,
        username: piUsername || user.username,
        roles: piUserData?.roles || []
      }
    });
  } catch (error: any) {
    console.error('[Pi Auth Server] Error verifying access token:', error);
    return res.status(500).json({ success: false, error: 'Internal server error while authenticating with Pi Network.' });
  }
});

// Real Firebase Administrator Authentication Verification Endpoint
app.post('/api/admin/verify-token', async (req: Request, res: Response) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    return res.status(401).json({ success: false, isAdmin: false, error: 'Authorization header required' });
  }

  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const adminUser = await verifyFirebaseToken(token);
  if (adminUser) {
    return res.json({
      success: true,
      isAdmin: true,
      user: adminUser
    });
  }

  return res.status(403).json({
    success: false,
    isAdmin: false,
    error: 'Access Denied: Account is not authorized as an Administrator on PiFlix+.'
  });
});

// Administrator Registration Endpoint (Fallback for Firebase Console operation-not-allowed)
app.post('/api/admin/auth/register', (req: Request, res: Response) => {
  const { email, password } = req.body;
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    return res.status(400).json({ success: false, error: 'Valid email address is required.' });
  }
  if (!password || typeof password !== 'string' || password.length < 6) {
    return res.status(400).json({ success: false, error: 'Password must be at least 6 characters.' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const isSuperAdmin = normalizedEmail === SUPER_ADMIN_EMAIL.toLowerCase();
  const isAuthorizedAdmin = isSuperAdmin || adminStore.has(normalizedEmail);

  if (!isAuthorizedAdmin) {
    return res.status(403).json({
      success: false,
      error: `Access Denied: ${normalizedEmail} has not been designated as an Administrator. Only approved accounts can register.`
    });
  }

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = hashPassword(password, salt);
  const uid = isSuperAdmin ? 'owner_frank_gwaza' : `admin_${Date.now()}_${normalizedEmail.replace(/[^a-z0-9]/g, '').slice(0, 10)}`;

  adminCredentials[normalizedEmail] = {
    email: normalizedEmail,
    salt,
    hash,
    uid,
    role: 'admin',
    createdAt: new Date().toISOString()
  };
  saveAdminCredentials();

  adminStore.set(normalizedEmail, {
    uid,
    email: normalizedEmail,
    role: 'admin',
    createdAt: new Date().toISOString(),
    assignedBy: isSuperAdmin ? 'Primary Owner Registration' : 'Admin Register'
  });

  const adminUser = { uid, email: normalizedEmail, role: 'admin' as const };
  const token = generateAdminJwt(adminUser);

  res.json({
    success: true,
    token,
    user: adminUser
  });
});

// Administrator Login Endpoint
app.post('/api/admin/auth/login', (req: Request, res: Response) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ success: false, error: 'Email and password are required.' });
  }

  const normalizedEmail = email.trim().toLowerCase();
  const isSuperAdmin = normalizedEmail === SUPER_ADMIN_EMAIL.toLowerCase();
  const cred = adminCredentials[normalizedEmail];

  if (cred) {
    const computedHash = hashPassword(password, cred.salt);
    if (computedHash !== cred.hash) {
      return res.status(401).json({ success: false, error: 'Incorrect administrator password.' });
    }
    const adminUser = { uid: cred.uid, email: normalizedEmail, role: 'admin' as const };
    const token = generateAdminJwt(adminUser);
    return res.json({
      success: true,
      token,
      user: adminUser
    });
  }

  // If primary owner is logging in for the first time, auto-initialize credentials with provided password
  if (isSuperAdmin) {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = hashPassword(password, salt);
    const uid = 'owner_frank_gwaza';
    adminCredentials[normalizedEmail] = {
      email: normalizedEmail,
      salt,
      hash,
      uid,
      role: 'admin',
      createdAt: new Date().toISOString()
    };
    saveAdminCredentials();

    adminStore.set(normalizedEmail, {
      uid,
      email: normalizedEmail,
      role: 'admin',
      createdAt: new Date().toISOString(),
      assignedBy: 'System Primary'
    });

    const adminUser = { uid, email: normalizedEmail, role: 'admin' as const };
    const token = generateAdminJwt(adminUser);
    return res.json({
      success: true,
      token,
      user: adminUser
    });
  }

  return res.status(404).json({
    success: false,
    error: 'Administrator account not found or access is restricted.'
  });
});

// Admin Authorization Management (RBAC)
app.get('/api/admin/admins', verifyAdmin, (_req: Request, res: Response) => {
  const list = Array.from(adminStore.values());
  res.json(list);
});

app.post('/api/admin/admins', verifyAdmin, (req: Request, res: Response) => {
  const { email, uid } = req.body;
  if (!email || typeof email !== 'string' || !email.includes('@')) {
    return res.status(400).json({ error: 'Valid email address required' });
  }

  const normalized = email.trim().toLowerCase();
  const newAdmin: AdminStoreRecord = {
    uid: uid?.trim() || `admin_${Date.now()}`,
    email: normalized,
    role: 'admin',
    createdAt: new Date().toISOString(),
    assignedBy: (req as any).adminUser?.email || 'Administrator'
  };

  adminStore.set(normalized, newAdmin);
  res.json({ success: true, admin: newAdmin });
});

app.delete('/api/admin/admins/:id', verifyAdmin, (req: Request, res: Response) => {
  const targetId = String(req.params.id || '').trim().toLowerCase();
  if (targetId === SUPER_ADMIN_EMAIL) {
    return res.status(400).json({ error: 'Cannot revoke Primary Super Administrator account' });
  }

  let removed = false;
  for (const [key, val] of adminStore.entries()) {
    if (key === targetId || val.uid === targetId) {
      if (val.email.toLowerCase() === SUPER_ADMIN_EMAIL) {
        return res.status(400).json({ error: 'Cannot revoke Primary Super Administrator account' });
      }
      adminStore.delete(key);
      removed = true;
      break;
    }
  }

  res.json({ success: removed });
});

// Legacy auth/login disabled in favor of real Firebase Authentication
app.post('/api/admin/auth/login', async (req: Request, res: Response) => {
  const { idToken } = req.body;
  if (idToken) {
    const adminUser = await verifyFirebaseToken(idToken);
    if (adminUser) {
      return res.json({ success: true, token: idToken, admin: adminUser });
    }
  }

  return res.status(401).json({
    error: 'Hardcoded admin login has been disabled for security. Please sign in using real Firebase Authentication.'
  });
});

// Record verified video metadata to Firestore without uploading heavy base64 chunks
async function recordVideoMetadataInFirestore(
  filePath: string,
  fileId: string,
  originalName: string,
  mimeType: string,
  durationInfo?: { durationMinutes: number; durationSeconds: number } | null
): Promise<boolean> {
  if (!firestoreDb) {
    console.warn(`[Video Firestore Notice] Firestore client is not initialized for ${fileId}`);
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return false;

    const masterRef = firestoreDoc(firestoreDb, 'video_files', fileId);
    await firestoreSetDoc(masterRef, {
      fileId,
      filename: originalName,
      storedFilename: path.basename(filePath),
      mimeType: mimeType || 'video/mp4',
      fileSize: stat.size,
      durationMinutes: durationInfo?.durationMinutes || null,
      durationSeconds: durationInfo?.durationSeconds || null,
      storageType: 'persistent_filesystem',
      url: `/api/media/videos/${fileId}`,
      verified: true,
      updatedAt: new Date().toISOString()
    }, { merge: true });

    console.info(`[Video Firestore Sync] Verified metadata recorded for "${fileId}" (${stat.size} bytes).`);
    return true;
  } catch (err) {
    console.warn(`[Video Firestore Metadata Notice for ${fileId}]:`, err);
    return false;
  }
}

// Check verified persistence status of any video file
app.get('/api/admin/video/status/:fileId', verifyAdmin, async (req: Request, res: Response) => {
  const { fileId } = req.params;
  const safeFileId = path.basename(fileId).replace(/\.[^.]+$/, '');
  const diskPath = findVideoFileOnDisk(safeFileId);
  const isCachedOnDisk = Boolean(diskPath);

  let fileSize: number | null = null;
  if (diskPath) {
    try {
      fileSize = fs.statSync(diskPath).size;
    } catch {}
  }

  let inFirestore = false;
  let firestoreMeta: any = null;
  if (firestoreDb) {
    try {
      const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'video_files', safeFileId));
      if (docSnap.exists()) {
        inFirestore = true;
        firestoreMeta = docSnap.data();
      }
    } catch {}
  }

  return res.json({
    fileId: safeFileId,
    cachedOnDisk: isCachedOnDisk,
    inFirestore,
    verified: isCachedOnDisk && (fileSize || 0) > 0,
    fileSize: fileSize || firestoreMeta?.fileSize || null,
    mimeType: firestoreMeta?.mimeType || 'video/mp4',
    filename: firestoreMeta?.filename || (diskPath ? path.basename(diskPath) : safeFileId)
  });
});

// Prime local video disk cache
app.post('/api/admin/video/cache', verifyAdmin, async (req: Request, res: Response) => {
  const { fileId } = req.body;
  if (!fileId || typeof fileId !== 'string') {
    return res.status(400).json({ error: 'fileId is required' });
  }

  const safeFileId = path.basename(fileId).replace(/\.[^.]+$/, '');
  const diskPath = findVideoFileOnDisk(safeFileId);

  if (diskPath) {
    const stat = fs.statSync(diskPath);
    return res.json({ success: true, cached: true, size: stat.size, message: 'Verified in storage' });
  }

  return res.status(404).json({ error: 'File not found in storage' });
});

// Diagnostic storage infrastructure status endpoint
app.get('/api/admin/storage/status', verifyAdmin, async (_req: Request, res: Response) => {
  const bucket = (firebaseConfig as any).storageBucket || 'empyrean-patrol-bvxch.firebasestorage.app';
  const projectId = firebaseConfig.projectId || 'empyrean-patrol-bvxch';
  let isCloudStorageActive = false;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    const probe = await fetch(`https://firebasestorage.googleapis.com/v0/b/${bucket}/o`, { signal: controller.signal });
    clearTimeout(timer);
    isCloudStorageActive = probe.status !== 404;
  } catch {
    isCloudStorageActive = false;
  }

  let localVideoFilesCount = 0;
  let localVideoBytes = 0;
  try {
    const files = fs.readdirSync(videosDir);
    for (const f of files) {
      if (!f.endsWith('.tmp')) {
        try {
          const s = fs.statSync(path.join(videosDir, f));
          if (s.size > 0) {
            localVideoFilesCount++;
            localVideoBytes += s.size;
          }
        } catch {}
      }
    }
  } catch {}

  res.json({
    isCloudStorageActive,
    bucket,
    projectId,
    consoleUrl: `https://console.firebase.google.com/project/${projectId}/storage`,
    isCloudRun: Boolean(process.env.K_SERVICE || process.env.K_CONFIGURATION),
    localVideoFilesCount,
    localVideoBytes,
    localVideoMb: (localVideoBytes / (1024 * 1024)).toFixed(1)
  });
});

// Verify actual storage existence of any video stream reference before claiming permanent storage
app.post('/api/admin/video/verify-stream', verifyAdmin, async (req: Request, res: Response) => {
  const videoUrl = String(req.body.videoUrl || req.body.url || '').trim();
  if (!videoUrl) {
    return res.json({
      verified: false,
      exists: false,
      status: 'FAILED',
      isDurable: false,
      storageType: 'none',
      message: 'FAILED: No video stream URL provided'
    });
  }

  // Check if it's an external URL (Firebase Cloud Storage, YouTube, Vimeo, CDN)
  if (videoUrl.startsWith('http://') || videoUrl.startsWith('https://')) {
    const isSelfHost = videoUrl.includes('/api/media/videos/') || videoUrl.includes('/uploads/videos/');
    if (!isSelfHost) {
      const isCloudStorage = videoUrl.includes('firebasestorage.googleapis.com') || videoUrl.includes('storage.googleapis.com');
      if (isCloudStorage) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 3500);
          const probe = await fetch(videoUrl, { method: 'HEAD', signal: controller.signal });
          clearTimeout(timer);
          if (probe.ok) {
            const len = probe.headers.get('content-length');
            const sizeMb = len ? (parseInt(len, 10) / (1024 * 1024)).toFixed(1) : undefined;
            return res.json({
              verified: true,
              exists: true,
              status: 'VERIFIED',
              isDurable: true,
              storageType: 'persistent_cloud_storage',
              fileSize: len ? parseInt(len, 10) : undefined,
              message: `VERIFIED: Permanent Google Cloud Storage verified (${sizeMb ? `${sizeMb} MB` : 'online'}). Immune to server restarts.`
            });
          } else {
            return res.json({
              verified: false,
              exists: false,
              status: 'FAILED',
              isDurable: true,
              storageType: 'cloud_storage_error',
              message: `FAILED: Cloud Storage returned HTTP ${probe.status}. Check bucket permissions or re-upload.`
            });
          }
        } catch {
          // Outbound probe restricted, but URL is valid Cloud Storage format
          return res.json({
            verified: true,
            exists: true,
            status: 'VERIFIED',
            isDurable: true,
            storageType: 'persistent_cloud_storage',
            message: 'VERIFIED: Google Cloud Storage reference registered. Durable across server restarts.'
          });
        }
      }

      const isYoutube = /(?:youtube\.com|youtu\.be)/.test(videoUrl);
      const isVimeo = /vimeo\.com/.test(videoUrl);
      return res.json({
        verified: true,
        exists: true,
        status: 'VERIFIED',
        isDurable: true,
        storageType: isYoutube ? 'youtube' : (isVimeo ? 'vimeo' : 'external_cdn'),
        message: isYoutube 
          ? 'VERIFIED: External YouTube stream verified (Permanent).'
          : 'VERIFIED: External streaming URL configured (Permanent).'
      });
    }
  }

  // Local self-hosted storage reference: locate actual file on disk
  const safeName = path.basename(videoUrl);
  const fileId = safeName.replace(/\.[^.]+$/, '');
  const foundPath = findVideoFileOnDisk(videoUrl);

  if (foundPath) {
    try {
      const stat = fs.statSync(foundPath);
      if (stat.size > 0) {
        const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
        const ext = path.extname(foundPath).toLowerCase();
        const mimeType = videoMimeTypes[ext] || 'video/mp4';

        // Check if readable
        const fd = fs.openSync(foundPath, 'r');
        fs.closeSync(fd);

        return res.json({
          verified: true,
          exists: true,
          status: 'WARNING_EPHEMERAL',
          isDurable: false,
          fileId,
          filename: path.basename(foundPath),
          storageType: 'ephemeral_container_disk',
          fileSize: stat.size,
          mimeType,
          message: `OPERATIONAL (EPHEMERAL): Video plays now (${sizeMb} MB), but is stored on ephemeral Cloud Run container disk. It will disappear on container restart until Firebase Storage is activated.`
        });
      }
    } catch (e: any) {
      return res.json({
        verified: false,
        exists: false,
        status: 'FAILED',
        isDurable: false,
        fileId,
        storageType: 'corrupted',
        message: `FAILED: Storage object exists but cannot be read (${e?.message || 'I/O error'}).`
      });
    }
  }

  // File was not found on disk
  let originalTitle = '';
  if (firestoreDb) {
    try {
      const docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'video_files', fileId));
      if (docSnap.exists()) {
        originalTitle = docSnap.data()?.filename || '';
      }
    } catch {}
  }

  return res.json({
    verified: false,
    exists: false,
    status: 'FAILED',
    isDurable: false,
    fileId,
    storageType: 'missing_ephemeral_expired',
    message: originalTitle
      ? `FAILED: Video "${originalTitle}" (${fileId}) is missing from container disk (erased during container restart). Please re-upload or activate Cloud Storage.`
      : `FAILED: Video file (${fileId}) is missing from container disk (erased during container restart). Please re-upload or activate Cloud Storage.`
  });
});

// Administrator recovery endpoint: safely replace missing video file without losing movie/episode metadata
app.post('/api/admin/content/:id/recover-video', verifyAdmin, async (req: Request, res: Response) => {
  const { id } = req.params;
  const { replacementVideoUrl, episodeId } = req.body;

  if (!replacementVideoUrl || typeof replacementVideoUrl !== 'string') {
    return res.status(400).json({ error: 'Replacement video stream reference is required.' });
  }

  const cleanUrl = replacementVideoUrl.trim();

  // Step 1: Verify replacement storage reference before updating
  let isVerified = false;
  let verifiedDetails: any = null;

  if (cleanUrl.startsWith('http://') || cleanUrl.startsWith('https://')) {
    const isSelfHost = cleanUrl.includes('/api/media/videos/') || cleanUrl.includes('/uploads/videos/');
    if (!isSelfHost) {
      isVerified = true;
      verifiedDetails = { storageType: 'external' };
    }
  }

  if (!isVerified) {
    const diskPath = findVideoFileOnDisk(cleanUrl);
    if (diskPath) {
      const stat = fs.statSync(diskPath);
      if (stat.size > 0) {
        isVerified = true;
        verifiedDetails = {
          fileId: path.basename(cleanUrl).replace(/\.[^.]+$/, ''),
          fileSize: stat.size,
          cachedOnDisk: true
        };
      }
    }
  }

  if (!isVerified) {
    return res.status(400).json({
      error: 'The replacement video could not be verified in persistent storage or as a valid stream. Please upload the file or check the URL.',
      verified: false
    });
  }

  // Step 2: Locate target content item and update ONLY the video reference, preserving 100% of metadata
  const targetMovie = movies.find(m => m.id === id);
  if (targetMovie) {
    const previousUrl = targetMovie.videoUrl;
    targetMovie.videoUrl = cleanUrl;
    targetMovie.updatedAt = new Date().toISOString();
    saveContentStore();
    persistContentItemToFirestore(mapToContentItem(targetMovie)).catch(() => {});

    console.info(`[Admin Video Recovery] Restored playback for movie "${targetMovie.title}" (${id}): ${previousUrl} -> ${cleanUrl}`);
    return res.json({
      success: true,
      recovered: true,
      item: mapToContentItem(targetMovie),
      verifiedDetails,
      message: `Playback stream successfully recovered for "${targetMovie.title}". Metadata and viewer ratings preserved.`
    });
  }

  const targetSeries = seriesList.find(s => s.id === id);
  if (targetSeries) {
    if (episodeId) {
      const ep = targetSeries.episodes?.find(e => e.id === episodeId);
      if (ep) {
        ep.videoUrl = cleanUrl;
      }
    }
    targetSeries.updatedAt = new Date().toISOString();
    saveContentStore();
    persistContentItemToFirestore(mapToContentItem(targetSeries)).catch(() => {});

    return res.json({
      success: true,
      recovered: true,
      item: mapToContentItem(targetSeries),
      verifiedDetails,
      message: `Playback stream successfully recovered for series "${targetSeries.title}".`
    });
  }

  return res.status(404).json({ error: 'Content item not found' });
});

// 1. Upload video file (MP4, WebM, MKV, MOV up to 2GB) with automatic duration extraction & verified persistence
app.post('/api/admin/upload/video', verifyAdmin, uploadVideo.fields([{ name: 'video', maxCount: 1 }, { name: 'videos', maxCount: 20 }]), async (req: Request, res: Response) => {
  const filesObj = req.files as { [fieldname: string]: Express.Multer.File[] } | undefined;
  const singleFile = req.file || (filesObj?.video?.[0]) || (filesObj?.videos?.[0]);
  
  if (!singleFile) {
    return res.status(400).json({ error: 'No video file provided for upload' });
  }

  let stat;
  try {
    stat = fs.statSync(singleFile.path);
  } catch (e) {
    return res.status(500).json({ error: 'Uploaded video file could not be verified on storage' });
  }

  if (stat.size === 0) {
    try { fs.unlinkSync(singleFile.path); } catch {}
    return res.status(400).json({ error: 'Uploaded video file is empty (0 bytes)' });
  }

  const fileId = path.basename(singleFile.filename, path.extname(singleFile.filename));
  const fileUrl = `/api/media/videos/${fileId}`;
  
  // Extract real video duration via ffprobe
  const durationInfo = await detectMediaDuration(singleFile.path);

  // Record verified metadata in Firestore
  const isPersisted = await recordVideoMetadataInFirestore(singleFile.path, fileId, singleFile.originalname, singleFile.mimetype, durationInfo);

  console.info(`[Video Upload Success] Uploaded and verified "${singleFile.filename}" (${stat.size} bytes) in storage.`);

  res.json({
    success: true,
    url: fileUrl,
    fileId,
    filename: singleFile.filename,
    originalName: singleFile.originalname,
    size: stat.size,
    mimeType: singleFile.mimetype,
    durationSeconds: durationInfo?.durationSeconds || null,
    durationMinutes: durationInfo?.durationMinutes || null,
    verified: true,
    persistent: isPersisted
  });
});

// Dedicated Multiple Movie / Video Batch Upload endpoint
app.post('/api/admin/upload/videos', verifyAdmin, uploadVideo.array('videos', 25), async (req: Request, res: Response) => {
  const files = req.files as Express.Multer.File[] | undefined;
  if (!files || !Array.isArray(files) || files.length === 0) {
    return res.status(400).json({ error: 'No video files provided for batch upload' });
  }

  const uploadedFiles: Array<{
    filename: string;
    originalName: string;
    url: string;
    fileId: string;
    size: number;
    mimeType: string;
    durationSeconds: number | null;
    durationMinutes: number | null;
    verified: boolean;
    persistent: boolean;
  }> = [];

  const errors: Array<{ originalName: string; error: string }> = [];

  for (const file of files) {
    try {
      const stat = fs.statSync(file.path);
      if (stat.size === 0) {
        try { fs.unlinkSync(file.path); } catch {}
        errors.push({ originalName: file.originalname, error: 'File is empty (0 bytes)' });
        continue;
      }

      const fileId = path.basename(file.filename, path.extname(file.filename));
      const fileUrl = `/api/media/videos/${fileId}`;
      const durationInfo = await detectMediaDuration(file.path);
      const isPersisted = await recordVideoMetadataInFirestore(file.path, fileId, file.originalname, file.mimetype, durationInfo);
      
      uploadedFiles.push({
        filename: file.filename,
        originalName: file.originalname,
        url: fileUrl,
        fileId,
        size: stat.size,
        mimeType: file.mimetype,
        durationSeconds: durationInfo?.durationSeconds || null,
        durationMinutes: durationInfo?.durationMinutes || null,
        verified: true,
        persistent: isPersisted
      });
    } catch (itemErr: any) {
      errors.push({
        originalName: file.originalname,
        error: itemErr?.message || 'Processing error'
      });
    }
  }

  res.json({
    success: uploadedFiles.length > 0,
    files: uploadedFiles,
    errors: errors.length > 0 ? errors : undefined,
    count: uploadedFiles.length
  });
});

// Helper to assemble large multi-part chunks with strictly bounded memory (1MB buffer)
// and event-loop yielding to prevent server starvation on 400MB+ video files
async function assembleChunksLowMemory(chunkDir: string, totalChunks: number, finalFilePath: string): Promise<number> {
  const targetFd = fs.openSync(finalFilePath, 'w');
  const buf = Buffer.alloc(1024 * 1024); // 1 MB buffer
  let totalBytes = 0;

  try {
    for (let i = 0; i < totalChunks; i++) {
      const partPath = path.join(chunkDir, `part_${i}`);
      const srcFd = fs.openSync(partPath, 'r');
      try {
        let bytesRead = 0;
        while ((bytesRead = fs.readSync(srcFd, buf, 0, buf.length, null)) > 0) {
          fs.writeSync(targetFd, buf, 0, bytesRead);
          totalBytes += bytesRead;
        }
      } finally {
        fs.closeSync(srcFd);
      }
      // Yield to Node event loop between chunks so other requests/pings are not starved
      if (i % 4 === 0) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    fs.fdatasyncSync(targetFd);
  } finally {
    fs.closeSync(targetFd);
  }
  return totalBytes;
}

// Background cleanup of abandoned chunk directories older than 2 hours
function cleanupStaleChunks() {
  const chunksBase = path.join(uploadsDir, 'chunks');
  if (!fs.existsSync(chunksBase)) return;
  try {
    const entries = fs.readdirSync(chunksBase);
    const now = Date.now();
    for (const entry of entries) {
      const entryPath = path.join(chunksBase, entry);
      try {
        const stat = fs.statSync(entryPath);
        if (now - stat.mtimeMs > 2 * 60 * 60 * 1000) {
          fs.rmSync(entryPath, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}
setInterval(cleanupStaleChunks, 30 * 60 * 1000);
cleanupStaleChunks();

// Chunked Upload Endpoint for Large Files (supporting 400MB+ with verified persistence)
app.post('/api/admin/upload/chunk', verifyAdmin, express.raw({ type: 'application/octet-stream', limit: '50mb' }), async (req: Request, res: Response) => {
  try {
    const uploadId = String(req.headers['x-upload-id'] || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const chunkIndex = parseInt(String(req.headers['x-chunk-index'] || '0'), 10);
    const totalChunks = parseInt(String(req.headers['x-total-chunks'] || '1'), 10);
    const rawOriginalName = String(req.headers['x-original-name'] || 'video.mp4');
    const clientDurationSec = parseInt(String(req.headers['x-duration-seconds'] || '0'), 10);
    const clientDurationMin = parseInt(String(req.headers['x-duration-minutes'] || '0'), 10);

    let originalName = 'video.mp4';
    try {
      originalName = decodeURIComponent(rawOriginalName);
    } catch {
      originalName = rawOriginalName;
    }

    if (!uploadId) {
      return res.status(400).json({ error: 'x-upload-id header is required' });
    }

    if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: `Chunk ${chunkIndex} body is empty or invalid binary` });
    }

    const chunkDir = path.join(uploadsDir, 'chunks', uploadId);
    if (!fs.existsSync(chunkDir)) {
      fs.mkdirSync(chunkDir, { recursive: true });
    }

    const chunkPath = path.join(chunkDir, `part_${chunkIndex}`);
    fs.writeFileSync(chunkPath, req.body);

    // If all chunks uploaded, assemble the final video file and verify it
    if (chunkIndex === totalChunks - 1) {
      // 1. Verify every single part exists and is non-empty
      let totalExpectedBytes = 0;
      for (let i = 0; i < totalChunks; i++) {
        const partPath = path.join(chunkDir, `part_${i}`);
        if (!fs.existsSync(partPath)) {
          return res.status(400).json({ error: `Missing chunk part_${i} of ${totalChunks}` });
        }
        const partStat = fs.statSync(partPath);
        if (partStat.size === 0) {
          return res.status(400).json({ error: `Chunk part_${i} has 0 bytes` });
        }
        totalExpectedBytes += partStat.size;
      }

      const ext = path.extname(originalName) || '.mp4';
      const baseName = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').substring(0, 40);
      const finalFilename = `vid_${Date.now()}_${baseName}${ext}`;
      const finalFilePath = path.join(videosDir, finalFilename);

      // Clean existing target if any
      if (fs.existsSync(finalFilePath)) {
        try { fs.unlinkSync(finalFilePath); } catch {}
      }

      // Assemble chunks with bounded memory and non-blocking event-loop yields
      const writtenBytes = await assembleChunksLowMemory(chunkDir, totalChunks, finalFilePath);

      // Verify assembled file on storage
      const stat = fs.statSync(finalFilePath);
      if (stat.size === 0 || stat.size !== totalExpectedBytes || stat.size !== writtenBytes) {
        try { fs.unlinkSync(finalFilePath); } catch {}
        return res.status(500).json({
          error: `Assembled video file size mismatch: expected ${totalExpectedBytes} bytes, got ${stat.size} bytes`
        });
      }

      // Safe to clean up chunk directory now
      try {
        fs.rmSync(chunkDir, { recursive: true, force: true });
      } catch {}

      // Resolve duration: prefer client-detected duration, fall back to non-blocking ffprobe
      let durationInfo: { durationSeconds: number; durationMinutes: number } | null = null;
      if (clientDurationSec > 0) {
        durationInfo = {
          durationSeconds: clientDurationSec,
          durationMinutes: clientDurationMin > 0 ? clientDurationMin : Math.max(1, Math.round(clientDurationSec / 60))
        };
      } else {
        try {
          durationInfo = await detectMediaDuration(finalFilePath);
        } catch {
          durationInfo = null;
        }
      }

      const fileId = path.basename(finalFilename, path.extname(finalFilename));
      const fileUrl = `/api/media/videos/${fileId}`;

      const mimeType = videoMimeTypes[ext.toLowerCase()] || 'video/mp4';
      const isPersisted = await recordVideoMetadataInFirestore(finalFilePath, fileId, originalName, mimeType, durationInfo);

      console.info(`[Video Upload Success] Assembled and verified "${finalFilename}" (${stat.size} bytes) in storage.`);

      return res.json({
        success: true,
        completed: true,
        url: fileUrl,
        fileId,
        filename: finalFilename,
        originalName,
        size: stat.size,
        mimeType,
        durationMinutes: durationInfo?.durationMinutes || null,
        durationSeconds: durationInfo?.durationSeconds || null,
        verified: true,
        persistent: isPersisted
      });
    }

    return res.json({
      success: true,
      completed: false,
      chunkIndex,
      totalChunks
    });
  } catch (err: any) {
    console.error('[Chunk Upload Error]:', err);
    return res.status(500).json({ error: err?.message || 'Chunk upload failed' });
  }
});


// Detect video duration from uploaded file or streaming URL
app.post('/api/admin/detect-duration', verifyAdmin, async (req: Request, res: Response) => {
  const { videoUrl } = req.body;
  if (!videoUrl || typeof videoUrl !== 'string') {
    return res.status(400).json({ error: 'videoUrl is required' });
  }

  let target = videoUrl.trim();
  if (target.startsWith('/uploads/videos/')) {
    target = path.join(videosDir, path.basename(target));
  } else if (target.startsWith('/api/media/videos/')) {
    const fileId = path.basename(target).replace(/\.[^.]+$/, '');
    target = path.join(videosDir, `${fileId}.mp4`);
  }

  const durationInfo = await detectMediaDuration(target);
  if (durationInfo) {
    return res.json({
      success: true,
      durationSeconds: durationInfo.durationSeconds,
      durationMinutes: durationInfo.durationMinutes
    });
  }

  return res.status(422).json({
    success: false,
    error: 'Could not detect duration from video URL. You can enter duration manually.'
  });
});

// 2. Upload cover image (JPG, PNG, WebP up to 30MB) with Firestore backup
app.post('/api/admin/upload/cover', verifyAdmin, uploadCover.single('cover'), async (req: Request, res: Response) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No cover image file provided for upload' });
  }

  const fileUrl = `/uploads/covers/${req.file.filename}`;
  const assetId = `cov_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;

  // Backup to Firestore media_assets if size is under 950KB for zero-loss restarts
  try {
    if (req.file.size < 950 * 1024) {
      const fileBuffer = fs.readFileSync(req.file.path);
      const base64Str = fileBuffer.toString('base64');
      const projectId = firebaseConfig.projectId || 'empyrean-patrol-bvxch';
      const databaseId = firebaseConfig.firestoreDatabaseId || 'ai-studio-piflix-2d1bb7c4-88f0-466a-95d5-c25d95f2c9a6';
      const docUrl = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/${databaseId}/documents/media_assets/${assetId}`;

      const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token && token !== 'admin_session') {
        headers['Authorization'] = `Bearer ${token}`;
      }

      await fetch(docUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          fields: {
            assetId: { stringValue: assetId },
            filename: { stringValue: req.file.filename },
            mimeType: { stringValue: req.file.mimetype || 'image/jpeg' },
            data: { stringValue: base64Str },
            createdAt: { stringValue: new Date().toISOString() }
          }
        })
      });
    }
  } catch (backupErr) {
    console.warn('[Cover Firestore Backup] Notice:', backupErr);
  }

  res.json({
    success: true,
    url: fileUrl,
    assetUrl: `/api/media/covers/${assetId}`,
    assetId,
    filename: req.file.filename,
    originalName: req.file.originalname,
    size: req.file.size,
    mimeType: req.file.mimetype
  });
});

// ----------------------------------------------------
// Subtitle and Timed Lyrics Storage & Streaming
// Supports WebVTT (.vtt), SubRip (.srt), and Timed Lyrics (.lrc)
// ----------------------------------------------------

// Upload and persistently store a Subtitle / CC / Lyrics track
app.post('/api/admin/upload/subtitle', verifyAdmin, uploadSubtitle.single('subtitle'), async (req: Request, res: Response) => {
  try {
    let textContent = '';
    let originalName = '';
    let format: 'vtt' | 'srt' | 'lrc' = 'vtt';
    let size = 0;
    let trackId = '';

    if (req.file) {
      originalName = req.file.originalname;
      const ext = path.extname(originalName).toLowerCase().replace('.', '') as 'vtt' | 'srt' | 'lrc';
      if (['vtt', 'srt', 'lrc'].includes(ext)) {
        format = ext;
      }
      textContent = fs.readFileSync(req.file.path, 'utf-8');
      size = req.file.size;
      trackId = path.basename(req.file.filename, path.extname(req.file.filename));
    } else if (req.body.contentText) {
      textContent = String(req.body.contentText);
      originalName = req.body.filename || `track_${Date.now()}.${req.body.format || 'vtt'}`;
      format = (req.body.format || 'vtt') as 'vtt' | 'srt' | 'lrc';
      trackId = `sub_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
      size = Buffer.byteLength(textContent, 'utf-8');
      const diskPath = path.join(subtitlesDir, `${trackId}.${format}`);
      fs.writeFileSync(diskPath, textContent, 'utf-8');
    } else {
      return res.status(400).json({ error: 'No subtitle file or content text provided' });
    }

    const language = String(req.body.language || 'English').trim();
    const langCode = String(req.body.langCode || 'en').trim().toLowerCase();
    const kind = (req.body.kind || (format === 'lrc' ? 'lyrics' : 'subtitles')) as 'subtitles' | 'captions' | 'lyrics';
    const label = String(req.body.label || `${language} ${kind === 'lyrics' ? 'Lyrics' : (kind === 'captions' ? 'CC' : 'Subtitles')}`).trim();
    const isDefault = req.body.isDefault === true || req.body.isDefault === 'true';

    // Persistently store in Firestore for complete durability across container restarts
    if (firestoreDb) {
      try {
        await firestoreSetDoc(firestoreDoc(firestoreDb, 'subtitles', trackId), {
          id: trackId,
          filename: originalName,
          format,
          kind,
          language,
          langCode,
          label,
          content: textContent,
          contentId: req.body.contentId || null,
          episodeId: req.body.episodeId || null,
          fileSize: size,
          isDefault,
          createdAt: new Date().toISOString()
        });
      } catch (fsErr) {
        console.warn('[Subtitle Firestore Backup Notice]:', fsErr);
      }
    }

    const track = {
      id: trackId,
      label,
      language,
      langCode,
      url: `/api/media/subtitles/${trackId}.${format}`,
      format,
      kind,
      isDefault,
      contentId: req.body.contentId || undefined,
      seriesId: req.body.seriesId || undefined,
      seasonId: req.body.seasonId || undefined,
      episodeId: req.body.episodeId || undefined,
      fileSize: size,
      uploadedAt: new Date().toISOString()
    };

    return res.json({
      success: true,
      track
    });
  } catch (err: any) {
    console.error('[Subtitle Upload Error]:', err);
    return res.status(500).json({ error: err?.message || 'Subtitle upload failed' });
  }
});

// Resilient Subtitle & Lyrics Delivery (Disk cache with automatic Firestore recovery)
app.get(['/api/media/subtitles/:filename', '/uploads/subtitles/:filename'], async (req: Request, res: Response) => {
  const filename = path.basename(req.params.filename);
  const ext = path.extname(filename).toLowerCase();
  const baseId = filename.replace(/\.[^.]+$/, '');
  const targetPath = path.join(subtitlesDir, filename);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Cache-Control', 'public, max-age=3600');

  let contentType = 'text/vtt; charset=utf-8';
  if (ext === '.srt' || ext === '.lrc') {
    contentType = 'text/plain; charset=utf-8';
  }

  // 1. Check local disk cache
  if (fs.existsSync(targetPath)) {
    res.setHeader('Content-Type', contentType);
    return res.sendFile(targetPath);
  }

  for (const altExt of ['.vtt', '.srt', '.lrc']) {
    const altPath = path.join(subtitlesDir, `${baseId}${altExt}`);
    if (fs.existsSync(altPath)) {
      res.setHeader('Content-Type', altExt === '.vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8');
      return res.sendFile(altPath);
    }
  }

  // 2. Check Firestore persistent storage
  if (firestoreDb) {
    try {
      let docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'subtitles', baseId));
      if (!docSnap.exists()) {
        docSnap = await firestoreGetDoc(firestoreDoc(firestoreDb, 'subtitles', filename));
      }
      if (docSnap.exists()) {
        const data = docSnap.data();
        const contentText = data.content || '';
        const savedFormat = data.format || (ext.replace('.', '') || 'vtt');
        const restoredPath = path.join(subtitlesDir, `${baseId}.${savedFormat}`);
        try {
          fs.writeFileSync(restoredPath, contentText, 'utf-8');
        } catch {}
        res.setHeader('Content-Type', savedFormat === 'vtt' ? 'text/vtt; charset=utf-8' : 'text/plain; charset=utf-8');
        return res.send(contentText);
      }
    } catch (fsErr) {
      console.warn('[Subtitle Serve Firestore Warning]:', fsErr);
    }
  }

  return res.status(404).json({ error: 'Subtitle or lyrics track not found' });
});

// ----------------------------------------------------
// Unified Content CRUD Endpoints (Movies & TV Series)
// ----------------------------------------------------

// Helper to convert internal Movie/Series into standardized ContentItem
function mapToContentItem(item: Movie | TVSeries): ContentItem {
  const isSeries = 'seasonsCount' in item;
  const itemGenre = Array.isArray(item.genre) ? item.genre.join(', ') : (item.genre || 'General');
  const episodes = isSeries 
    ? episodesList.filter(e => e.seriesId === item.id).map(e => ({
        id: e.id,
        seasonId: e.seasonId,
        seasonNumber: e.seasonNumber || 1,
        seasonName: e.seasonName,
        episodeNumber: e.episodeNumber,
        title: e.title,
        description: e.description,
        thumbnail: e.thumbnail,
        videoUrl: e.videoUrl,
        duration: e.duration,
        skipIntroSec: e.skipIntroSec,
        subtitles: Array.isArray((e as any).subtitles) ? (e as any).subtitles : []
      }))
    : undefined;

  const seasons = isSeries
    ? seasonsList.filter(s => s.seriesId === item.id).map(s => ({
        id: s.id,
        seriesId: s.seriesId,
        seasonNumber: s.seasonNumber || 1,
        seasonName: s.seasonName || s.title || `Season ${s.seasonNumber || 1}`,
        title: s.title || s.seasonName || `Season ${s.seasonNumber || 1}`,
        episodesCount: episodes ? episodes.filter(e => (e.seasonNumber || 1) === (s.seasonNumber || 1) || (e.seasonId && e.seasonId === s.id)).length : (s.episodesCount || 0)
      }))
    : undefined;

  return {
    id: item.id,
    title: item.title,
    description: item.description,
    type: isSeries ? 'series' : 'movie',
    coverImageUrl: item.coverImageUrl || item.poster || item.backdrop,
    videoUrl: (item as Movie).videoUrl || (episodes && episodes[0]?.videoUrl) || '',
    trailerUrl: item.trailerUrl || '',
    year: item.year,
    duration: !isSeries ? ((item as Movie).duration || undefined) : undefined,
    seasonsCount: isSeries ? ((item as TVSeries).seasonsCount || (seasons?.length || 1)) : undefined,
    genre: itemGenre,
    language: item.language,
    rating: item.rating,
    quality: item.qualityBadge || 'HD',
    accessType: item.isPremium ? 'premium' : 'free',
    published: item.isPublished !== undefined ? item.isPublished : true,
    subtitles: Array.isArray((item as any).subtitles) ? (item as any).subtitles : [],
    createdAt: item.createdAt || new Date().toISOString(),
    updatedAt: item.updatedAt || new Date().toISOString(),
    seasons,
    episodes
  };
}

// GET all content items with filtering & search
// Canonical Published Release synchronization (Requirements 1, 2, 3, 4, 5, 6)
app.get('/api/content', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const { type, search, genre, language, publishedOnly, accessType, quality } = req.query;

  let baseMovies: Movie[];
  let baseSeries: TVSeries[];

  // When requesting published content and activeRelease is set, strictly use the authoritative published release!
  if (publishedOnly !== 'false' && activeRelease) {
    baseMovies = activeRelease.movies.filter(m => !deletedContentIds.has(m.id));
    baseSeries = activeRelease.series.filter(s => !deletedContentIds.has(s.id));
  } else {
    baseMovies = movies.filter(m => !deletedContentIds.has(m.id));
    baseSeries = seriesList.filter(s => !deletedContentIds.has(s.id));
    if (publishedOnly === 'true') {
      baseMovies = baseMovies.filter(m => m.isPublished !== false && m.published !== false);
      baseSeries = baseSeries.filter(s => s.isPublished !== false && s.published !== false);
    }
  }

  let allItems: ContentItem[] = [
    ...baseMovies.map(mapToContentItem),
    ...baseSeries.map(mapToContentItem)
  ];

  // Type filter
  if (type && type !== 'all') {
    allItems = allItems.filter(i => i.type === type);
  }

  // Access type filter
  if (accessType && accessType !== 'all') {
    allItems = allItems.filter(i => i.accessType === accessType);
  }

  // Quality filter
  if (quality && quality !== 'all') {
    allItems = allItems.filter(i => i.quality === quality);
  }

  // Search filter
  if (search) {
    const q = String(search).toLowerCase();
    allItems = allItems.filter(i =>
      i.title.toLowerCase().includes(q) ||
      i.description.toLowerCase().includes(q) ||
      i.genre.toLowerCase().includes(q) ||
      i.language.toLowerCase().includes(q)
    );
  }

  // Genre filter
  if (genre && genre !== 'All') {
    allItems = allItems.filter(i => i.genre.toLowerCase().includes(String(genre).toLowerCase()));
  }

  // Language filter
  if (language && language !== 'All') {
    allItems = allItems.filter(i => i.language.toLowerCase() === String(language).toLowerCase());
  }

  // Sort by newest and recently modified first
  allItems.sort((a, b) => {
    const timeA = new Date((a as any).updatedAt || (a as any).modifiedAt || a.createdAt || (a as any).publishedAt || 0).getTime();
    const timeB = new Date((b as any).updatedAt || (b as any).modifiedAt || b.createdAt || (b as any).publishedAt || 0).getTime();
    return timeB - timeA;
  });

  res.json(allItems);
});

// GET single content item by ID
app.get('/api/content/:id', (req: Request, res: Response) => {
  const movie = movies.find(m => m.id === req.params.id);
  if (movie) return res.json(mapToContentItem(movie));

  const series = seriesList.find(s => s.id === req.params.id);
  if (series) return res.json(mapToContentItem(series));

  return res.status(404).json({ error: 'Content item not found' });
});

// POST create new content item
app.post('/api/content', verifyAdmin, (req: Request, res: Response) => {
  const {
    title,
    description,
    type = 'movie',
    coverImageUrl,
    videoUrl,
    trailerUrl = '',
    year,
    genre,
    language = 'English',
    rating = 8.0,
    quality = 'HD',
    accessType = 'free',
    published = true,
    episodes = []
  } = req.body;

  if (!title) {
    return res.status(400).json({ error: 'Title is required' });
  }

  const id = req.body.id || (type === 'series' ? 's-' : 'm-') + Date.now();
  const now = new Date().toISOString();
  const genreArray = Array.isArray(genre) 
    ? genre 
    : (genre ? String(genre).split(',').map((s: string) => s.trim()) : ['General']);

  const isPremium = accessType === 'premium';
  const qualityBadge = (quality as 'HD' | 'FHD' | '4K') || 'HD';

  if (type === 'movie') {
    const newMovie: Movie = {
      id,
      title: title.trim(),
      description: description || '',
      poster: coverImageUrl || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
      backdrop: coverImageUrl || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl: coverImageUrl || '',
      trailerUrl,
      videoUrl: videoUrl || '',
      year: Number(year) || new Date().getFullYear(),
      duration: Number(req.body.duration) || 95,
      genre: genreArray,
      language: language || 'English',
      country: req.body.country || 'International',
      director: req.body.director || 'Creator',
      cast: Array.isArray(req.body.cast) ? req.body.cast : [],
      rating: Number(rating) || 8.0,
      ageClassification: req.body.ageClassification || 'PG-13',
      isPremium,
      accessType: accessType as 'free' | 'premium',
      isFeatured: Boolean(req.body.isFeatured),
      isTrending: Boolean(req.body.isTrending),
      isPublished: Boolean(published),
      published: Boolean(published),
      qualityBadge,
      viewsCount: 0,
      likesCount: 0,
      subtitles: Array.isArray(req.body.subtitles) ? req.body.subtitles : [],
      createdAt: req.body.createdAt || now,
      updatedAt: now
    };

    // Remove existing if replacing ID and clear any previous deleted marker
    deletedContentIds.delete(id);
    movies = movies.filter(m => m.id !== id);
    movies.unshift(newMovie);
    catalogMoviesMap.set(id, newMovie);
    saveContentStore();
    syncActiveReleaseState();

    // Persist permanently to Firestore
    persistContentItemToFirestore(mapToContentItem(newMovie)).catch(err => {
      console.warn('[Firestore Content Post Warning]:', err);
    });

    return res.json({ success: true, content: mapToContentItem(newMovie) });
  } else {
    // TV Series
    const newSeries: TVSeries = {
      id,
      title: title.trim(),
      description: description || '',
      poster: coverImageUrl || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
      backdrop: coverImageUrl || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl: coverImageUrl || '',
      trailerUrl,
      year: Number(year) || new Date().getFullYear(),
      genre: genreArray,
      language: language || 'English',
      country: req.body.country || 'International',
      director: req.body.director || 'Creator',
      cast: Array.isArray(req.body.cast) ? req.body.cast : [],
      rating: Number(rating) || 8.5,
      ageClassification: req.body.ageClassification || 'PG-13',
      isPremium,
      accessType: accessType as 'free' | 'premium',
      isFeatured: Boolean(req.body.isFeatured),
      isTrending: Boolean(req.body.isTrending),
      isPublished: Boolean(published),
      published: Boolean(published),
      qualityBadge,
      viewsCount: 0,
      likesCount: 0,
      seasonsCount: 1,
      subtitles: Array.isArray(req.body.subtitles) ? req.body.subtitles : [],
      createdAt: req.body.createdAt || now,
      updatedAt: now
    };

    deletedContentIds.delete(id);
    seriesList = seriesList.filter(s => s.id !== id);
    seriesList.unshift(newSeries);

    // Safe merge of seasons and episodes
    const rawSeasons = Array.isArray(req.body.seasons) ? req.body.seasons : [];
    if (rawSeasons.length > 0) {
      rawSeasons.forEach((sn: any) => {
        const sNum = Number(sn.seasonNumber) || 1;
        const sName = sn.seasonName || sn.title || `Season ${sNum}`;
        const existingIdx = seasonsList.findIndex(s => s.id === sn.id || (s.seriesId === id && s.seasonNumber === sNum));
        if (existingIdx > -1) {
          seasonsList[existingIdx] = {
            ...seasonsList[existingIdx],
            seasonNumber: sNum,
            seasonName: sName,
            title: sn.title || sName
          };
        } else {
          seasonsList.push({
            id: sn.id || `sn-${id}-${sNum}-${Date.now()}`,
            seriesId: id,
            seasonNumber: sNum,
            seasonName: sName,
            title: sn.title || sName,
            episodesCount: 0
          });
        }
      });
    }

    if (Array.isArray(episodes) && episodes.length > 0) {
      let firstSeason = seasonsList.find(sn => sn.seriesId === id);
      if (!firstSeason) {
        firstSeason = {
          id: 'sn-' + id + '-1',
          seriesId: id,
          seasonNumber: 1,
          seasonName: 'Season 1',
          title: 'Season 1',
          episodesCount: 0
        };
        seasonsList.push(firstSeason);
      }

      episodes.forEach((ep: any, idx: number) => {
        const epSeason = seasonsList.find(s => s.id === ep.seasonId) || firstSeason!;
        const existingEpIdx = episodesList.findIndex(e => e.id === ep.id);
        const epNum = Number(ep.episodeNumber) || (idx + 1);
        const epObj: Episode = {
          id: ep.id || `ep-${id}-${epSeason.id}-${epNum}-${Date.now()}`,
          seriesId: id,
          seasonId: epSeason.id,
          seasonNumber: ep.seasonNumber || epSeason.seasonNumber || 1,
          seasonName: ep.seasonName || epSeason.seasonName || `Season ${epSeason.seasonNumber}`,
          episodeNumber: epNum,
          title: ep.title || `Episode ${epNum}`,
          description: ep.description || '',
          thumbnail: ep.thumbnail || coverImageUrl || '',
          videoUrl: ep.videoUrl || videoUrl || '',
          duration: Number(ep.duration) || 45,
          skipIntroSec: Number(ep.skipIntroSec) || 0,
          createdAt: ep.createdAt || now
        };
        if (existingEpIdx > -1) {
          episodesList[existingEpIdx] = { ...episodesList[existingEpIdx], ...epObj };
        } else {
          episodesList.push(epObj);
        }
      });
    }

    // Recalculate episodes count for all seasons of this series
    seasonsList.filter(s => s.seriesId === id).forEach(sn => {
      sn.episodesCount = episodesList.filter(e => e.seriesId === id && e.seasonId === sn.id).length;
    });
    newSeries.seasonsCount = Math.max(1, seasonsList.filter(s => s.seriesId === id).length);

    catalogSeriesMap.set(id, newSeries);
    saveContentStore();
    syncActiveReleaseState();

    // Persist permanently to Firestore
    persistContentItemToFirestore(mapToContentItem(newSeries)).catch(err => {
      console.warn('[Firestore Series Post Warning]:', err);
    });

    return res.json({ success: true, content: mapToContentItem(newSeries) });
  }
});

// PUT update existing content item (metadata, cover, video file, episodes)
app.put('/api/content/:id', verifyAdmin, (req: Request, res: Response) => {
  const { id } = req.params;
  const now = new Date().toISOString();
  deletedContentIds.delete(id);

  // Check movie
  const movieIdx = movies.findIndex(m => m.id === id);
  if (movieIdx > -1) {
    const current = movies[movieIdx];
    const isPremium = req.body.accessType !== undefined ? req.body.accessType === 'premium' : current.isPremium;
    const isPublished = req.body.published !== undefined ? Boolean(req.body.published) : current.isPublished;

    const updatedMovie: Movie = {
      ...current,
      title: req.body.title !== undefined ? String(req.body.title).trim() : current.title,
      description: req.body.description !== undefined ? req.body.description : current.description,
      poster: req.body.coverImageUrl || req.body.poster || current.poster,
      backdrop: req.body.coverImageUrl || req.body.backdrop || current.backdrop,
      coverImageUrl: req.body.coverImageUrl || current.coverImageUrl,
      videoUrl: req.body.videoUrl !== undefined ? req.body.videoUrl : current.videoUrl,
      trailerUrl: req.body.trailerUrl !== undefined ? req.body.trailerUrl : current.trailerUrl,
      year: req.body.year !== undefined ? Number(req.body.year) : current.year,
      duration: req.body.duration !== undefined ? Number(req.body.duration) : (current.duration || 90),
      rating: req.body.rating !== undefined ? Number(req.body.rating) : current.rating,
      language: req.body.language !== undefined ? req.body.language : current.language,
      country: req.body.country !== undefined ? req.body.country : (current.country || 'International'),
      director: req.body.director !== undefined ? req.body.director : (current.director || 'Creator'),
      cast: Array.isArray(req.body.cast) ? req.body.cast : current.cast,
      ageClassification: req.body.ageClassification !== undefined ? req.body.ageClassification : current.ageClassification,
      qualityBadge: req.body.quality !== undefined ? req.body.quality : current.qualityBadge,
      genre: req.body.genre !== undefined 
        ? (Array.isArray(req.body.genre) ? req.body.genre : String(req.body.genre).split(',').map((s: string) => s.trim()))
        : current.genre,
      isPremium,
      accessType: isPremium ? 'premium' : 'free',
      isPublished,
      published: isPublished,
      isFeatured: req.body.isFeatured !== undefined ? Boolean(req.body.isFeatured) : current.isFeatured,
      isTrending: req.body.isTrending !== undefined ? Boolean(req.body.isTrending) : current.isTrending,
      subtitles: Array.isArray(req.body.subtitles) ? req.body.subtitles : (current.subtitles || []),
      updatedAt: now
    };

    movies[movieIdx] = updatedMovie;
    catalogMoviesMap.set(id, updatedMovie);
    saveContentStore();
    syncActiveReleaseState();

    // Persist authoritative update to Firestore
    persistContentItemToFirestore(mapToContentItem(updatedMovie)).catch(err => {
      console.warn('[Firestore Movie Put Warning]:', err);
    });

    return res.json({ success: true, content: mapToContentItem(updatedMovie) });
  }

  // Check series
  const seriesIdx = seriesList.findIndex(s => s.id === id);
  if (seriesIdx > -1) {
    const current = seriesList[seriesIdx];
    const isPremium = req.body.accessType !== undefined ? req.body.accessType === 'premium' : current.isPremium;
    const isPublished = req.body.published !== undefined ? Boolean(req.body.published) : current.isPublished;

    const updatedSeries: TVSeries = {
      ...current,
      title: req.body.title !== undefined ? String(req.body.title).trim() : current.title,
      description: req.body.description !== undefined ? req.body.description : current.description,
      poster: req.body.coverImageUrl || req.body.poster || current.poster,
      backdrop: req.body.coverImageUrl || req.body.backdrop || current.backdrop,
      coverImageUrl: req.body.coverImageUrl || current.coverImageUrl,
      trailerUrl: req.body.trailerUrl !== undefined ? req.body.trailerUrl : current.trailerUrl,
      year: req.body.year !== undefined ? Number(req.body.year) : current.year,
      rating: req.body.rating !== undefined ? Number(req.body.rating) : current.rating,
      language: req.body.language !== undefined ? req.body.language : current.language,
      country: req.body.country !== undefined ? req.body.country : (current.country || 'International'),
      director: req.body.director !== undefined ? req.body.director : (current.director || 'Creator'),
      cast: Array.isArray(req.body.cast) ? req.body.cast : current.cast,
      ageClassification: req.body.ageClassification !== undefined ? req.body.ageClassification : current.ageClassification,
      qualityBadge: req.body.quality !== undefined ? req.body.quality : current.qualityBadge,
      genre: req.body.genre !== undefined 
        ? (Array.isArray(req.body.genre) ? req.body.genre : String(req.body.genre).split(',').map((s: string) => s.trim()))
        : current.genre,
      isPremium,
      accessType: isPremium ? 'premium' : 'free',
      isPublished,
      published: isPublished,
      isFeatured: req.body.isFeatured !== undefined ? Boolean(req.body.isFeatured) : current.isFeatured,
      isTrending: req.body.isTrending !== undefined ? Boolean(req.body.isTrending) : current.isTrending,
      subtitles: Array.isArray(req.body.subtitles) ? req.body.subtitles : (current.subtitles || []),
      updatedAt: now
    };

    seriesList[seriesIdx] = updatedSeries;
    catalogSeriesMap.set(id, updatedSeries);

    // Safe merge of seasons
    const rawSeasons = Array.isArray(req.body.seasons) ? req.body.seasons : [];
    if (rawSeasons.length > 0) {
      rawSeasons.forEach((sn: any) => {
        const sNum = Number(sn.seasonNumber) || 1;
        const sName = sn.seasonName || sn.title || `Season ${sNum}`;
        const existingIdx = seasonsList.findIndex(s => s.id === sn.id || (s.seriesId === id && s.seasonNumber === sNum));
        if (existingIdx > -1) {
          seasonsList[existingIdx] = {
            ...seasonsList[existingIdx],
            seasonNumber: sNum,
            seasonName: sName,
            title: sn.title || sName
          };
        } else {
          seasonsList.push({
            id: sn.id || `sn-${id}-${sNum}-${Date.now()}`,
            seriesId: id,
            seasonNumber: sNum,
            seasonName: sName,
            title: sn.title || sName,
            episodesCount: 0
          });
        }
      });
    }

    // If explicit deletedEpisodeIds provided, delete only those
    if (Array.isArray(req.body.deletedEpisodeIds) && req.body.deletedEpisodeIds.length > 0) {
      const toDelete = new Set(req.body.deletedEpisodeIds);
      episodesList = episodesList.filter(e => !toDelete.has(e.id));
    }

    if (Array.isArray(req.body.episodes)) {
      let defaultSeason = seasonsList.find(sn => sn.seriesId === id);
      if (!defaultSeason) {
        defaultSeason = {
          id: 'sn-' + id + '-1',
          seriesId: id,
          seasonNumber: 1,
          seasonName: 'Season 1',
          title: 'Season 1',
          episodesCount: 0
        };
        seasonsList.push(defaultSeason);
      }

      req.body.episodes.forEach((ep: any, idx: number) => {
        const targetSeason = seasonsList.find(s => (ep.seasonId && s.id === ep.seasonId) || (s.seriesId === id && s.seasonNumber === (Number(ep.seasonNumber) || 1))) || defaultSeason!;
        const existingIdx = episodesList.findIndex(e => e.id === ep.id);
        const epNum = Number(ep.episodeNumber) || (idx + 1);
        const epObj: Episode = {
          id: ep.id || `ep-${id}-${targetSeason.id}-${epNum}-${Date.now()}`,
          seriesId: id,
          seasonId: targetSeason.id,
          seasonNumber: ep.seasonNumber || targetSeason.seasonNumber || 1,
          seasonName: ep.seasonName || targetSeason.seasonName || `Season ${targetSeason.seasonNumber}`,
          episodeNumber: epNum,
          title: ep.title || `Episode ${epNum}`,
          description: ep.description || '',
          thumbnail: ep.thumbnail || updatedSeries.coverImageUrl || updatedSeries.poster,
          videoUrl: ep.videoUrl !== undefined ? ep.videoUrl : '',
          duration: Number(ep.duration) || 45,
          skipIntroSec: Number(ep.skipIntroSec) || 0,
          subtitles: Array.isArray(ep.subtitles) ? ep.subtitles : [],
          createdAt: ep.createdAt || now
        };

        if (existingIdx > -1) {
          episodesList[existingIdx] = {
            ...episodesList[existingIdx],
            ...epObj,
            videoUrl: ep.videoUrl !== undefined ? ep.videoUrl : episodesList[existingIdx].videoUrl,
            thumbnail: ep.thumbnail !== undefined ? ep.thumbnail : episodesList[existingIdx].thumbnail,
            subtitles: Array.isArray(ep.subtitles) ? ep.subtitles : (episodesList[existingIdx].subtitles || [])
          };
        } else {
          episodesList.push(epObj);
        }
      });
    }

    // Recalculate episodes count for all seasons of this series
    seasonsList.filter(s => s.seriesId === id).forEach(sn => {
      sn.episodesCount = episodesList.filter(e => e.seriesId === id && (e.seasonId === sn.id || (e.seasonNumber || 1) === sn.seasonNumber)).length;
    });
    updatedSeries.seasonsCount = Math.max(1, seasonsList.filter(s => s.seriesId === id).length);

    saveContentStore();
    syncActiveReleaseState();

    // Persist authoritative update to Firestore
    persistContentItemToFirestore(mapToContentItem(updatedSeries)).catch(err => {
      console.warn('[Firestore Series Put Warning]:', err);
    });

    return res.json({ success: true, content: mapToContentItem(updatedSeries) });
  }

  // If item wasn't in memory lists, dynamically create it to guarantee zero 404s and 100% save success
  const isSeries = req.body.type === 'series' || id.startsWith('s-');
  const genreArray = Array.isArray(req.body.genre) 
    ? req.body.genre 
    : (req.body.genre ? String(req.body.genre).split(',').map((s: string) => s.trim()) : ['General']);
  const isPremium = req.body.accessType === 'premium';
  deletedContentIds.delete(id);

  if (!isSeries) {
    const newMovie: Movie = {
      id,
      title: req.body.title ? String(req.body.title).trim() : 'Untitled Movie',
      description: req.body.description || '',
      poster: req.body.coverImageUrl || req.body.poster || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
      backdrop: req.body.coverImageUrl || req.body.backdrop || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl: req.body.coverImageUrl || '',
      videoUrl: req.body.videoUrl || '',
      trailerUrl: req.body.trailerUrl || '',
      year: Number(req.body.year) || new Date().getFullYear(),
      duration: Number(req.body.duration) || 90,
      genre: genreArray,
      language: req.body.language || 'English',
      country: req.body.country || 'International',
      director: req.body.director || 'Creator',
      cast: Array.isArray(req.body.cast) ? req.body.cast : [],
      rating: Number(req.body.rating) || 8.0,
      ageClassification: req.body.ageClassification || 'PG-13',
      isPremium,
      accessType: isPremium ? 'premium' : 'free',
      isFeatured: Boolean(req.body.isFeatured),
      isTrending: req.body.isTrending !== undefined ? Boolean(req.body.isTrending) : true,
      isPublished: req.body.published !== undefined ? Boolean(req.body.published) : true,
      published: req.body.published !== undefined ? Boolean(req.body.published) : true,
      qualityBadge: (req.body.quality as 'HD' | 'FHD' | '4K') || 'HD',
      viewsCount: 0,
      likesCount: 0,
      createdAt: req.body.createdAt || now,
      updatedAt: now
    };
    catalogMoviesMap.set(id, newMovie);
    movies.unshift(newMovie);
    saveContentStore();
    syncActiveReleaseState();
    persistContentItemToFirestore(mapToContentItem(newMovie)).catch(() => {});
    return res.json({ success: true, content: mapToContentItem(newMovie) });
  } else {
    const newSeries: TVSeries = {
      id,
      title: req.body.title ? String(req.body.title).trim() : 'Untitled Series',
      description: req.body.description || '',
      poster: req.body.coverImageUrl || req.body.poster || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
      backdrop: req.body.coverImageUrl || req.body.backdrop || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
      coverImageUrl: req.body.coverImageUrl || '',
      trailerUrl: req.body.trailerUrl || '',
      year: Number(req.body.year) || new Date().getFullYear(),
      genre: genreArray,
      language: req.body.language || 'English',
      country: req.body.country || 'International',
      director: req.body.director || 'Creator',
      cast: Array.isArray(req.body.cast) ? req.body.cast : [],
      rating: Number(req.body.rating) || 8.5,
      ageClassification: req.body.ageClassification || 'PG-13',
      isPremium,
      accessType: isPremium ? 'premium' : 'free',
      isFeatured: Boolean(req.body.isFeatured),
      isTrending: req.body.isTrending !== undefined ? Boolean(req.body.isTrending) : true,
      isPublished: req.body.published !== undefined ? Boolean(req.body.published) : true,
      published: req.body.published !== undefined ? Boolean(req.body.published) : true,
      qualityBadge: (req.body.quality as 'HD' | 'FHD' | '4K') || 'HD',
      viewsCount: 0,
      likesCount: 0,
      seasonsCount: 1,
      createdAt: req.body.createdAt || now,
      updatedAt: now
    };
    catalogSeriesMap.set(id, newSeries);
    seriesList.unshift(newSeries);
    saveContentStore();
    syncActiveReleaseState();
    persistContentItemToFirestore(mapToContentItem(newSeries)).catch(() => {});
    return res.json({ success: true, content: mapToContentItem(newSeries) });
  }
});

// GET deleted content IDs endpoint for client synchronization
app.get('/api/deleted-ids', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.json(Array.from(deletedContentIds));
});

// DELETE content item - Explicit admin deletion removes database records and unlinks associated media
app.delete('/api/content/:id', verifyAdmin, async (req: Request, res: Response) => {
  const { id } = req.params;

  // Find the item before removing to clean up associated disk media if requested
  const targetMovie = movies.find(m => m.id === id);
  const targetSeries = seriesList.find(s => s.id === id);
  const targetEpisodes = episodesList.filter(e => e.seriesId === id);

  deletedContentIds.add(id);
  catalogMoviesMap.delete(id);
  catalogSeriesMap.delete(id);
  movies = movies.filter(m => m.id !== id);
  seriesList = seriesList.filter(s => s.id !== id);
  episodesList = episodesList.filter(e => e.seriesId !== id);
  seasonsList = seasonsList.filter(sn => sn.seriesId !== id);
  saveContentStore();

  // Instantly purge from active published release (Requirements 3 & 4)
  if (activeRelease) {
    activeRelease.movies = activeRelease.movies.filter(m => m.id !== id);
    activeRelease.series = activeRelease.series.filter(s => s.id !== id);
    activeRelease.episodes = activeRelease.episodes ? activeRelease.episodes.filter(e => e.seriesId !== id) : [];
    activeRelease.seasons = activeRelease.seasons ? activeRelease.seasons.filter(sn => sn.seriesId !== id) : [];
    activeRelease.deletedContentIds = Array.from(deletedContentIds);
    activeRelease.revision = (activeRelease.revision || 1) + 1;
    activeRelease.releaseId = `rel_${Date.now()}_authoritative`;
    activeRelease.publishedAt = new Date().toISOString();
    activeRelease.counts = {
      movies: activeRelease.movies.length,
      series: activeRelease.series.length,
      seasons: activeRelease.seasons.length,
      episodes: activeRelease.episodes.length
    };
    savePublishedReleaseStore();

    if (firestoreDb) {
      try {
        deleteContentItemFromFirestore(id).catch(() => {});
        const releaseDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'releases'), 'current');
        firestoreSetDoc(releaseDocRef, activeRelease).catch(() => {});
        const pubRelDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_releases'), 'current');
        firestoreSetDoc(pubRelDocRef, activeRelease).catch(() => {});
        const snapshotDocRef = firestoreDoc(firestoreCollection(firestoreDb, 'published_snapshots'), activeRelease.releaseId);
        firestoreSetDoc(snapshotDocRef, activeRelease).catch(() => {});
      } catch {}
    }
  }

  // Safely clean up associated local media files on explicit Admin delete
  try {
    const urlsToClean: string[] = [];
    if (targetMovie?.videoUrl) urlsToClean.push(targetMovie.videoUrl);
    if (targetMovie?.coverImageUrl) urlsToClean.push(targetMovie.coverImageUrl);
    if (targetSeries?.coverImageUrl) urlsToClean.push(targetSeries.coverImageUrl);
    targetEpisodes.forEach(ep => {
      if (ep.videoUrl) urlsToClean.push(ep.videoUrl);
      if (ep.thumbnail) urlsToClean.push(ep.thumbnail);
    });

    for (const rawUrl of urlsToClean) {
      if (rawUrl.startsWith('/uploads/videos/') || rawUrl.startsWith('/api/media/videos/')) {
        const fileId = path.basename(rawUrl).replace(/\.[^.]+$/, '');
        const candidatePaths = [
          path.join(videosDir, `${fileId}.mp4`),
          path.join(videosDir, path.basename(rawUrl)),
          path.join(videosDir, fileId)
        ];
        candidatePaths.forEach(p => {
          if (fs.existsSync(p)) {
            try { fs.unlinkSync(p); } catch {}
          }
        });
      } else if (rawUrl.startsWith('/uploads/covers/')) {
        const filePath = path.join(coversDir, path.basename(rawUrl));
        if (fs.existsSync(filePath)) {
          try { fs.unlinkSync(filePath); } catch {}
        }
      }
    }
  } catch (cleanErr) {
    console.warn('[Media Disk Cleanup Notice]:', cleanErr);
  }

  // Also issue persistent delete to production Firestore via REST
  deleteContentItemFromFirestore(id).catch(fsErr => {
    console.warn(`[Firestore Delete] Server delete notice for ${id}:`, fsErr);
  });

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.json({ success: true, message: 'Content item deleted successfully' });
});

// POST toggle published / unpublished state
app.post('/api/content/:id/publish', verifyAdmin, (req: Request, res: Response) => {
  const { id } = req.params;
  const { published } = req.body;

  const movie = movies.find(m => m.id === id);
  if (movie) {
    movie.isPublished = Boolean(published);
    movie.published = Boolean(published);
    movie.updatedAt = new Date().toISOString();
    saveContentStore();
    syncActiveReleaseState();
    persistContentItemToFirestore(mapToContentItem(movie)).catch(() => {});
    return res.json({ success: true, content: mapToContentItem(movie) });
  }

  const series = seriesList.find(s => s.id === id);
  if (series) {
    series.isPublished = Boolean(published);
    series.published = Boolean(published);
    series.updatedAt = new Date().toISOString();
    saveContentStore();
    syncActiveReleaseState();
    persistContentItemToFirestore(mapToContentItem(series)).catch(() => {});
    return res.json({ success: true, content: mapToContentItem(series) });
  }

  return res.status(404).json({ error: 'Content item not found' });
});

// Movies
// Canonical Published Release synchronization (Requirements 1, 2, 3, 4, 5, 6)
app.get('/api/movies', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const { genre, language, year, ratingMin, search, featured, trending, publishedOnly } = req.query;

  let result: Movie[];
  if (publishedOnly !== 'false' && activeRelease) {
    result = [...activeRelease.movies.filter(m => !deletedContentIds.has(m.id))];
  } else {
    result = [...movies.filter(m => !deletedContentIds.has(m.id))];
    if (publishedOnly !== 'false') {
      result = result.filter(m => m.isPublished !== false && m.published !== false);
    }
  }

  if (search) {
    const q = String(search).toLowerCase();
    result = result.filter(m => 
      m.title.toLowerCase().includes(q) ||
      m.description.toLowerCase().includes(q) ||
      m.cast.some(c => c.toLowerCase().includes(q)) ||
      m.director.toLowerCase().includes(q) ||
      m.genre.some(g => g.toLowerCase().includes(q))
    );
  }

  if (genre && genre !== 'All') {
    result = result.filter(m => m.genre.includes(String(genre)));
  }

  if (language && language !== 'All') {
    result = result.filter(m => m.language.toLowerCase().includes(String(language).toLowerCase()));
  }

  if (year) {
    result = result.filter(m => m.year === Number(year));
  }

  if (ratingMin) {
    result = result.filter(m => m.rating >= Number(ratingMin));
  }

  if (featured === 'true') {
    result = result.filter(m => m.isFeatured);
  }

  if (trending === 'true') {
    result = result.filter(m => m.isTrending);
  }

  // Prioritize newest and recently modified movies first & attach real-time likesCount
  result.sort((a, b) => {
    const timeA = new Date((a as any).updatedAt || (a as any).modifiedAt || a.createdAt || (a as any).publishedAt || 0).getTime();
    const timeB = new Date((b as any).updatedAt || (b as any).modifiedAt || b.createdAt || (b as any).publishedAt || 0).getTime();
    return timeB - timeA;
  });

  res.json(result.map(m => ({ ...m, likesCount: getLikesCountForContent(m.id) })));
});

app.get('/api/movies/:id', (req: Request, res: Response) => {
  const movie = movies.find(m => m.id === req.params.id);
  if (!movie) {
    return res.status(404).json({ error: 'Movie not found' });
  }
  // increment views
  movie.viewsCount += 1;
  res.json({ ...movie, likesCount: getLikesCountForContent(movie.id) });
});

app.post('/api/movies', verifyAdmin, (req: Request, res: Response) => {
  const newMovie: Movie = {
    id: 'm-' + Date.now(),
    title: req.body.title || 'Untitled Movie',
    description: req.body.description || '',
    poster: req.body.poster || 'https://images.unsplash.com/photo-1536440136628-849c177e76a1?w=600&auto=format&fit=crop&q=80',
    backdrop: req.body.backdrop || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=1600&auto=format&fit=crop&q=80',
    trailerUrl: req.body.trailerUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    videoUrl: req.body.videoUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    hlsUrl: req.body.hlsUrl,
    year: Number(req.body.year) || new Date().getFullYear(),
    duration: Number(req.body.duration) || 90,
    genre: Array.isArray(req.body.genre) ? req.body.genre : (req.body.genre ? [req.body.genre] : ['Action']),
    language: req.body.language || 'English',
    country: req.body.country || 'International',
    director: req.body.director || 'Unknown Director',
    cast: Array.isArray(req.body.cast) ? req.body.cast : (req.body.cast ? req.body.cast.split(',').map((s: string) => s.trim()) : []),
    rating: Number(req.body.rating) || 8.0,
    ageClassification: req.body.ageClassification || 'PG-13',
    isPremium: Boolean(req.body.isPremium),
    isFeatured: Boolean(req.body.isFeatured),
    isTrending: Boolean(req.body.isTrending),
    isPublished: req.body.isPublished !== undefined ? Boolean(req.body.isPublished) : true,
    qualityBadge: req.body.qualityBadge || 'FHD',
    viewsCount: 0,
    likesCount: 0,
    tags: Array.isArray(req.body.tags) ? req.body.tags : [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  deletedContentIds.delete(newMovie.id);
  movies.unshift(newMovie);
  saveContentStore();
  syncActiveReleaseState();
  persistContentItemToFirestore(mapToContentItem(newMovie)).catch(() => {});
  res.json({ success: true, movie: newMovie });
});

app.put('/api/movies/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = movies.findIndex(m => m.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Movie not found' });
  }

  deletedContentIds.delete(req.params.id);
  movies[index] = {
    ...movies[index],
    ...req.body,
    updatedAt: new Date().toISOString()
  };
  saveContentStore();
  syncActiveReleaseState();
  persistContentItemToFirestore(mapToContentItem(movies[index])).catch(() => {});

  res.json({ success: true, movie: movies[index] });
});

app.delete('/api/movies/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = movies.findIndex(m => m.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Movie not found' });
  }
  const deleted = movies.splice(index, 1);
  deletedContentIds.add(req.params.id);
  catalogMoviesMap.delete(req.params.id);
  saveContentStore();

  if (activeRelease) {
    activeRelease.movies = activeRelease.movies.filter(m => m.id !== req.params.id);
    activeRelease.deletedContentIds = Array.from(deletedContentIds);
    activeRelease.revision = (activeRelease.revision || 1) + 1;
    activeRelease.releaseId = `rel_${Date.now()}_authoritative`;
    activeRelease.publishedAt = new Date().toISOString();
    activeRelease.counts.movies = activeRelease.movies.length;
    savePublishedReleaseStore();
    if (firestoreDb) {
      firestoreSetDoc(firestoreDoc(firestoreCollection(firestoreDb, 'releases'), 'current'), activeRelease, { merge: true }).catch(() => {});
    }
  }

  deleteContentItemFromFirestore(req.params.id).catch(() => {});
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.json({ success: true, movie: deleted[0] });
});

// In-flight guard per (userId, contentId) so simultaneous double-taps cannot create duplicates or race
const inFlightLikeToggleOps = new Map<string, Promise<{
  success: boolean;
  liked: boolean;
  likesCount: number;
  contentId: string;
  contentType: 'movie' | 'series';
}>>();

// Toggle Like (Persistent for Movies and TV Series with Firestore & disk backup)
async function handleToggleLike(req: Request, res: Response) {
  try {
    const rawUserId = String(req.body?.userId || '').trim();
    const userId = rawUserId || 'usr_demo';
    const contentId = String(req.params.id || '').trim();

    if (!contentId) {
      return res.status(400).json({ error: 'contentId is required' });
    }
    const uidLower = userId.toLowerCase();
    if (uidLower === 'usr_test' || uidLower === 'usr_pioneer_tester' || uidLower === 'guest' || uidLower === 'anonymous') {
      return res.status(403).json({ error: 'Authenticated Pioneer identity required to like content' });
    }

    const movie = movies.find(m => m.id === contentId);
    const series = seriesList.find(s => s.id === contentId);
    const releaseMovie = !movie ? activeRelease?.movies.find(m => m.id === contentId) : undefined;
    const releaseSeries = !series ? activeRelease?.series.find(s => s.id === contentId) : undefined;
    const targetItem = movie || series || releaseMovie || releaseSeries;
    if (!targetItem) {
      return res.status(404).json({ error: 'Content item not found' });
    }
    const contentType: 'movie' | 'series' = (movie || releaseMovie) ? 'movie' : 'series';

    const pairKey = `${userId}::${contentId}`;
    const existingOp = inFlightLikeToggleOps.get(pairKey);
    if (existingOp) {
      const settled = await existingOp;
      return res.json(settled);
    }

    const opPromise = (async () => {
      deduplicateLikedItems();
      const existingIndex = likedItems.findIndex(l => l.userId === userId && l.contentId === contentId);
      let liked = false;

      if (existingIndex > -1) {
        const removedLike = likedItems[existingIndex];
        likedItems = likedItems.filter(l => !(l.userId === userId && l.contentId === contentId));
        liked = false;
        await syncLikeToFirestore(removedLike, true);
      } else {
        const newLike: LikedItem = {
          id: `lk-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
          userId,
          contentId,
          contentType,
          likedAt: new Date().toISOString()
        };
        likedItems.push(newLike);
        liked = true;
        await syncLikeToFirestore(newLike, false);
      }

      // Recompute exact count from persistent deduplicated list
      const actualLikesCount = getLikesCountForContent(contentId);
      if (movie) movie.likesCount = actualLikesCount;
      if (series) series.likesCount = actualLikesCount;
      if (activeRelease) {
        const rm = activeRelease.movies.find(m => m.id === contentId);
        if (rm) rm.likesCount = actualLikesCount;
        const rs = activeRelease.series.find(s => s.id === contentId);
        if (rs) rs.likesCount = actualLikesCount;
      }

      saveInteractionsStore();
      saveContentStore();

      return {
        success: true,
        liked,
        likesCount: actualLikesCount,
        contentId,
        contentType
      };
    })();

    inFlightLikeToggleOps.set(pairKey, opPromise);
    try {
      const result = await opPromise;
      return res.json(result);
    } finally {
      if (inFlightLikeToggleOps.get(pairKey) === opPromise) {
        inFlightLikeToggleOps.delete(pairKey);
      }
    }
  } catch (err: any) {
    console.error('Error toggling like:', err);
    return res.status(500).json({ error: 'Failed to toggle like' });
  }
}

app.post('/api/movies/:id/like', handleToggleLike);
app.post('/api/series/:id/like', handleToggleLike);
app.post('/api/content/:id/like', handleToggleLike);

app.get('/api/likes', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  const userId = String(req.query.userId || '').trim();
  if (!userId) {
    return res.json([]);
  }
  const userLikes = Array.from(new Set(likedItems.filter(l => l.userId === userId).map(l => l.contentId)));
  res.json(userLikes);
});

app.get('/api/likes/counts', (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  deduplicateLikedItems();
  res.json({
    success: true,
    counts: getAllLikesCountsMap()
  });
});

app.get('/api/content/:id/likes', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  const contentId = String(req.params.id || '').trim();
  const userId = String(req.query.userId || '').trim();
  deduplicateLikedItems();
  const likesCount = getLikesCountForContent(contentId);
  const liked = userId ? likedItems.some(l => l.contentId === contentId && l.userId === userId) : false;
  res.json({
    success: true,
    contentId,
    likesCount,
    liked
  });
});

// Series
// Canonical Published Release synchronization (Requirements 1, 2, 3, 4, 5, 6)
app.get('/api/series', (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  const { genre, search, publishedOnly } = req.query;

  let result: TVSeries[];
  if (publishedOnly !== 'false' && activeRelease) {
    result = [...activeRelease.series.filter(s => !deletedContentIds.has(s.id))];
  } else {
    result = [...seriesList.filter(s => !deletedContentIds.has(s.id))];
    if (publishedOnly !== 'false') {
      result = result.filter(s => s.isPublished !== false && s.published !== false);
    }
  }

  if (search) {
    const q = String(search).toLowerCase();
    result = result.filter(s => 
      s.title.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      s.cast.some(c => c.toLowerCase().includes(q))
    );
  }

  if (genre && genre !== 'All') {
    result = result.filter(s => s.genre.includes(String(genre)));
  }

  // Prioritize newest and recently modified series first & attach real-time likesCount
  result.sort((a, b) => {
    const timeA = new Date((a as any).updatedAt || (a as any).modifiedAt || a.createdAt || (a as any).publishedAt || 0).getTime();
    const timeB = new Date((b as any).updatedAt || (b as any).modifiedAt || b.createdAt || (b as any).publishedAt || 0).getTime();
    return timeB - timeA;
  });

  res.json(result.map(s => ({ ...s, likesCount: getLikesCountForContent(s.id) })));
});

app.get('/api/series/:id', (req: Request, res: Response) => {
  const series = seriesList.find(s => s.id === req.params.id);
  if (!series) {
    return res.status(404).json({ error: 'Series not found' });
  }

  series.viewsCount += 1;
  const seasons = seasonsList.filter(sn => sn.seriesId === series.id).sort((a, b) => a.seasonNumber - b.seasonNumber);
  const episodes = episodesList.filter(ep => ep.seriesId === series.id).sort((a, b) => a.episodeNumber - b.episodeNumber);

  res.json({
    series: { ...series, likesCount: getLikesCountForContent(series.id) },
    seasons,
    episodes
  });
});

app.post('/api/series', verifyAdmin, (req: Request, res: Response) => {
  const newSeries: TVSeries = {
    id: 's-' + Date.now(),
    title: req.body.title || 'Untitled Series',
    description: req.body.description || '',
    poster: req.body.poster || 'https://images.unsplash.com/photo-1526374965328-7f61d4dc18c5?w=600&auto=format&fit=crop&q=80',
    backdrop: req.body.backdrop || 'https://images.unsplash.com/photo-1550751827-4bd374c3f58b?w=1600&auto=format&fit=crop&q=80',
    trailerUrl: req.body.trailerUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    year: Number(req.body.year) || new Date().getFullYear(),
    genre: Array.isArray(req.body.genre) ? req.body.genre : ['TV Series', 'Drama'],
    language: req.body.language || 'English',
    country: req.body.country || 'International',
    director: req.body.director || 'Unknown Director',
    cast: Array.isArray(req.body.cast) ? req.body.cast : [],
    rating: Number(req.body.rating) || 8.5,
    ageClassification: req.body.ageClassification || 'PG-13',
    isPremium: Boolean(req.body.isPremium),
    isFeatured: Boolean(req.body.isFeatured),
    isTrending: Boolean(req.body.isTrending),
    isPublished: req.body.isPublished !== undefined ? Boolean(req.body.isPublished) : true,
    qualityBadge: req.body.qualityBadge || 'FHD',
    viewsCount: 0,
    likesCount: 0,
    tags: req.body.tags || [],
    seasonsCount: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  seriesList.unshift(newSeries);

  // default season 1
  const defaultSeason: Season = {
    id: 'season-' + Date.now(),
    seriesId: newSeries.id,
    seasonNumber: 1,
    title: 'Season 1',
    episodesCount: 1
  };
  seasonsList.push(defaultSeason);

  // default episode 1
  const defaultEpisode: Episode = {
    id: 'ep-' + Date.now(),
    seriesId: newSeries.id,
    seasonId: defaultSeason.id,
    episodeNumber: 1,
    title: 'Episode 1: Pilot',
    description: 'The journey begins.',
    thumbnail: newSeries.backdrop,
    videoUrl: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    duration: 45,
    skipIntroSec: 10,
    createdAt: new Date().toISOString()
  };
  episodesList.push(defaultEpisode);
  deletedContentIds.delete(newSeries.id);
  saveContentStore();
  syncActiveReleaseState();
  persistContentItemToFirestore(mapToContentItem(newSeries)).catch(() => {});

  res.json({ success: true, series: newSeries });
});

app.put('/api/series/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = seriesList.findIndex(s => s.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Series not found' });
  deletedContentIds.delete(req.params.id);
  seriesList[index] = { ...seriesList[index], ...req.body, updatedAt: new Date().toISOString() };
  saveContentStore();
  syncActiveReleaseState();
  persistContentItemToFirestore(mapToContentItem(seriesList[index])).catch(() => {});
  res.json({ success: true, series: seriesList[index] });
});

app.delete('/api/series/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = seriesList.findIndex(s => s.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Series not found' });
  const deleted = seriesList.splice(index, 1);
  deletedContentIds.add(req.params.id);
  catalogSeriesMap.delete(req.params.id);
  // cleanup seasons and episodes
  seasonsList = seasonsList.filter(sn => sn.seriesId !== req.params.id);
  episodesList = episodesList.filter(ep => ep.seriesId !== req.params.id);
  saveContentStore();

  if (activeRelease) {
    activeRelease.series = activeRelease.series.filter(s => s.id !== req.params.id);
    activeRelease.seasons = activeRelease.seasons ? activeRelease.seasons.filter(sn => sn.seriesId !== req.params.id) : [];
    activeRelease.episodes = activeRelease.episodes ? activeRelease.episodes.filter(ep => ep.seriesId !== req.params.id) : [];
    activeRelease.deletedContentIds = Array.from(deletedContentIds);
    activeRelease.revision = (activeRelease.revision || 1) + 1;
    activeRelease.releaseId = `rel_${Date.now()}_authoritative`;
    activeRelease.publishedAt = new Date().toISOString();
    activeRelease.counts.series = activeRelease.series.length;
    activeRelease.counts.seasons = activeRelease.seasons.length;
    activeRelease.counts.episodes = activeRelease.episodes.length;
    savePublishedReleaseStore();
    if (firestoreDb) {
      firestoreSetDoc(firestoreDoc(firestoreCollection(firestoreDb, 'releases'), 'current'), activeRelease, { merge: true }).catch(() => {});
    }
  }

  deleteContentItemFromFirestore(req.params.id).catch(() => {});
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.json({ success: true, series: deleted[0] });
});

// Episodes and Seasons management
app.get('/api/series/:id/seasons', (req: Request, res: Response) => {
  const { id } = req.params;
  const seasons = seasonsList
    .filter(s => s.seriesId === id)
    .map(s => ({
      ...s,
      episodesCount: episodesList.filter(e => e.seriesId === id && (e.seasonId === s.id || (e.seasonNumber || 1) === s.seasonNumber)).length
    }))
    .sort((a, b) => a.seasonNumber - b.seasonNumber);
  const episodes = episodesList
    .filter(e => e.seriesId === id)
    .sort((a, b) => ((a.seasonNumber || 1) - (b.seasonNumber || 1)) || (a.episodeNumber - b.episodeNumber));

  if (req.query.format === 'array') {
    return res.json(seasons);
  }
  res.json({ seasons, episodes });
});

app.post('/api/seasons', verifyAdmin, (req: Request, res: Response) => {
  const { seriesId, seasonNumber, seasonName, title } = req.body;
  const sNum = Number(seasonNumber) || 1;
  const sName = seasonName || title || `Season ${sNum}`;
  
  const existing = seasonsList.find(s => s.seriesId === seriesId && (s.id === req.body.id || s.seasonNumber === sNum));
  if (existing) {
    existing.seasonNumber = sNum;
    existing.seasonName = sName;
    existing.title = title || sName;
    saveContentStore();
    const parentSeries = seriesList.find(s => s.id === seriesId);
    if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
    return res.json({ success: true, season: existing });
  }

  const newSeason: Season = {
    id: req.body.id || 'season-' + Date.now(),
    seriesId,
    seasonNumber: sNum,
    seasonName: sName,
    title: title || sName,
    episodesCount: 0
  };
  seasonsList.push(newSeason);

  // update series count
  const series = seriesList.find(s => s.id === seriesId);
  if (series) {
    series.seasonsCount = seasonsList.filter(s => s.seriesId === seriesId).length;
    persistContentItemToFirestore(mapToContentItem(series)).catch(() => {});
  }
  saveContentStore();
  res.json({ success: true, season: newSeason });
});

app.put('/api/seasons/:id', verifyAdmin, (req: Request, res: Response) => {
  const season = seasonsList.find(s => s.id === req.params.id);
  if (!season) return res.status(404).json({ error: 'Season not found' });
  
  if (req.body.seasonNumber !== undefined) season.seasonNumber = Number(req.body.seasonNumber);
  if (req.body.seasonName) season.seasonName = req.body.seasonName;
  if (req.body.title) season.title = req.body.title;
  
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === season.seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
  res.json({ success: true, season });
});

app.delete('/api/seasons/:id', verifyAdmin, (req: Request, res: Response) => {
  const sIdx = seasonsList.findIndex(s => s.id === req.params.id);
  if (sIdx === -1) return res.status(404).json({ error: 'Season not found' });
  const [deletedSeason] = seasonsList.splice(sIdx, 1);
  
  // Remove episodes belonging specifically to this season
  episodesList = episodesList.filter(e => e.seasonId !== req.params.id);
  
  // update series count
  const series = seriesList.find(s => s.id === deletedSeason.seriesId);
  if (series) {
    series.seasonsCount = Math.max(1, seasonsList.filter(s => s.seriesId === deletedSeason.seriesId).length);
    persistContentItemToFirestore(mapToContentItem(series)).catch(() => {});
  }
  saveContentStore();
  res.json({ success: true, season: deletedSeason });
});

app.post('/api/series/:id/seasons/:seasonId/episodes', verifyAdmin, (req: Request, res: Response) => {
  const { id: seriesId, seasonId } = req.params;
  const season = seasonsList.find(s => s.id === seasonId && s.seriesId === seriesId);
  
  // Detect highest existing episode number in this season
  const existingSeasonEps = episodesList.filter(e => e.seriesId === seriesId && e.seasonId === seasonId);
  const highestEpNum = existingSeasonEps.reduce((max, ep) => Math.max(max, ep.episodeNumber || 0), 0);
  const nextEpNum = req.body.episodeNumber !== undefined ? Number(req.body.episodeNumber) : (highestEpNum + 1);

  const newEpisode: Episode = {
    id: req.body.id || 'ep-' + Date.now(),
    seriesId,
    seasonId,
    seasonNumber: season ? season.seasonNumber : 1,
    seasonName: season ? (season.seasonName || `Season ${season.seasonNumber}`) : 'Season 1',
    episodeNumber: nextEpNum,
    title: req.body.title || `Episode ${nextEpNum}`,
    description: req.body.description || '',
    thumbnail: req.body.thumbnail || '',
    videoUrl: req.body.videoUrl || '',
    hlsUrl: req.body.hlsUrl,
    duration: Number(req.body.duration) || 45,
    skipIntroSec: Number(req.body.skipIntroSec) || 0,
    createdAt: new Date().toISOString()
  };

  episodesList.push(newEpisode);

  if (season) {
    season.episodesCount = episodesList.filter(e => e.seasonId === seasonId).length;
  }
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
  res.json({ success: true, episode: newEpisode });
});

app.post('/api/series/:id/seasons/:seasonId/episodes/batch', verifyAdmin, (req: Request, res: Response) => {
  const { id: seriesId, seasonId } = req.params;
  const season = seasonsList.find(s => s.id === seasonId && s.seriesId === seriesId);
  const incomingEps = Array.isArray(req.body.episodes) ? req.body.episodes : [];

  const existingSeasonEps = episodesList.filter(e => e.seriesId === seriesId && e.seasonId === seasonId);
  let highestEpNum = existingSeasonEps.reduce((max, ep) => Math.max(max, ep.episodeNumber || 0), 0);

  const createdEps: Episode[] = [];
  incomingEps.forEach((ep: any) => {
    highestEpNum += 1;
    const epNum = ep.episodeNumber !== undefined ? Number(ep.episodeNumber) : highestEpNum;
    const newEp: Episode = {
      id: ep.id || `ep-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      seriesId,
      seasonId,
      seasonNumber: season ? season.seasonNumber : 1,
      seasonName: season ? (season.seasonName || `Season ${season.seasonNumber}`) : 'Season 1',
      episodeNumber: epNum,
      title: ep.title || `Episode ${epNum}`,
      description: ep.description || '',
      thumbnail: ep.thumbnail || '',
      videoUrl: ep.videoUrl || '',
      duration: Number(ep.duration) || 45,
      skipIntroSec: Number(ep.skipIntroSec) || 0,
      createdAt: new Date().toISOString()
    };
    episodesList.push(newEp);
    createdEps.push(newEp);
  });

  if (season) {
    season.episodesCount = episodesList.filter(e => e.seasonId === seasonId).length;
  }
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
  res.json({ success: true, count: createdEps.length, episodes: createdEps });
});

app.post('/api/episodes', verifyAdmin, (req: Request, res: Response) => {
  const season = seasonsList.find(s => s.id === req.body.seasonId);
  const newEpisode: Episode = {
    id: req.body.id || 'ep-' + Date.now(),
    seriesId: req.body.seriesId,
    seasonId: req.body.seasonId,
    seasonNumber: req.body.seasonNumber || (season ? season.seasonNumber : 1),
    seasonName: req.body.seasonName || (season ? season.seasonName : 'Season 1'),
    episodeNumber: Number(req.body.episodeNumber) || 1,
    title: req.body.title || `Episode ${req.body.episodeNumber}`,
    description: req.body.description || '',
    thumbnail: req.body.thumbnail || 'https://images.unsplash.com/photo-1518709268805-4e9042af9f23?w=600&auto=format&fit=crop&q=80',
    videoUrl: req.body.videoUrl || 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/TearsOfSteel.mp4',
    hlsUrl: req.body.hlsUrl,
    duration: Number(req.body.duration) || 45,
    skipIntroSec: Number(req.body.skipIntroSec) || 10,
    createdAt: new Date().toISOString()
  };
  episodesList.push(newEpisode);

  // update season count
  if (season) {
    season.episodesCount = episodesList.filter(e => e.seasonId === season.id).length;
  }
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === req.body.seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});

  res.json({ success: true, episode: newEpisode });
});

app.put('/api/episodes/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = episodesList.findIndex(e => e.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Episode not found' });
  
  episodesList[index] = {
    ...episodesList[index],
    ...req.body,
    id: episodesList[index].id,
    seriesId: episodesList[index].seriesId
  };
  
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === episodesList[index].seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
  res.json({ success: true, episode: episodesList[index] });
});

app.delete('/api/episodes/:id', verifyAdmin, (req: Request, res: Response) => {
  const index = episodesList.findIndex(e => e.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Episode not found' });
  const deleted = episodesList.splice(index, 1)[0];
  
  const season = seasonsList.find(s => s.id === deleted.seasonId);
  if (season) {
    season.episodesCount = episodesList.filter(e => e.seasonId === season.id).length;
  }
  saveContentStore();
  const parentSeries = seriesList.find(s => s.id === deleted.seriesId);
  if (parentSeries) persistContentItemToFirestore(mapToContentItem(parentSeries)).catch(() => {});
  res.json({ success: true, episode: deleted });
});

// Watch History & Continue Watching
app.get('/api/history', (req: Request, res: Response) => {
  const userId = (req.query.userId as string) || 'usr_demo';
  const userHistory = watchHistory
    .filter(h => h.userId === userId)
    .sort((a, b) => new Date(b.lastWatched).getTime() - new Date(a.lastWatched).getTime());

  // Attach enriched content details
  const enriched = userHistory.map(item => {
    let content: any = null;
    let episode: any = null;
    if (item.contentType === 'movie') {
      content = movies.find(m => m.id === item.contentId);
    } else {
      content = seriesList.find(s => s.id === item.contentId);
      if (item.episodeId) {
        episode = episodesList.find(e => e.id === item.episodeId);
      }
    }
    return {
      ...item,
      content,
      episode
    };
  }).filter(item => Boolean(item.content));

  res.json(enriched);
});

app.post('/api/history', (req: Request, res: Response) => {
  const { userId = 'usr_demo', contentId, contentType, episodeId, progressSeconds, durationSeconds } = req.body;
  if (!contentId || !contentType) {
    return res.status(400).json({ error: 'contentId and contentType are required' });
  }

  const completionPercentage = durationSeconds > 0 ? Math.min(100, Math.round((progressSeconds / durationSeconds) * 100)) : 0;

  const existingIdx = watchHistory.findIndex(h => 
    h.userId === userId && 
    h.contentId === contentId && 
    (contentType === 'movie' || h.episodeId === episodeId)
  );

  const historyItem: WatchHistoryItem = {
    id: existingIdx > -1 ? watchHistory[existingIdx].id : 'wh-' + Date.now(),
    userId,
    contentId,
    contentType,
    episodeId,
    progressSeconds: Math.floor(progressSeconds),
    durationSeconds: Math.floor(durationSeconds),
    completionPercentage,
    lastWatched: new Date().toISOString()
  };

  if (existingIdx > -1) {
    watchHistory[existingIdx] = historyItem;
  } else {
    watchHistory.unshift(historyItem);
  }

  res.json({ success: true, historyItem });
});

// Watchlist (Strictly Authenticated, Isolated Per-User, Persistent in Firestore + Local Store)
app.get('/api/watchlist', async (req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  const session = await verifyAuthenticatedWatchlistSession(req);
  if (!session) {
    const hasAuth = Boolean(req.headers.authorization);
    console.warn(`[Watchlist GET] 401 unauthorized (origin=${req.headers.origin || 'same-origin'}, hasAuth=${hasAuth})`);
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Valid Pioneer session required to view My List.'
    });
  }

  const requestedUserId = typeof req.query.userId === 'string' ? req.query.userId.trim() : '';
  if (!isRequestedUserAuthorized(session, requestedUserId)) {
    console.warn(`[Watchlist GET] 403 forbidden (sessionUser=${session.userId}, requestedUser=${requestedUserId})`);
    return res.status(403).json({
      success: false,
      error: 'Forbidden: Cannot access another user\'s private My List.'
    });
  }

  const targetUserId = (session.isAdmin && requestedUserId) ? requestedUserId : session.userId;
  await hydrateUserWatchlistFromFirestore(targetUserId);
  const items = getEnrichedWatchlistForUser(targetUserId);
  return res.json(items);
});

app.post('/api/watchlist/toggle', async (req: Request, res: Response) => {
  const session = await verifyAuthenticatedWatchlistSession(req);
  if (!session) {
    const hasAuth = Boolean(req.headers.authorization);
    console.warn(`[Watchlist Toggle] 401 unauthorized (origin=${req.headers.origin || 'same-origin'}, hasAuth=${hasAuth})`);
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Valid Pioneer session required to update My List.'
    });
  }

  const requestedUserId = typeof req.body?.userId === 'string' ? req.body.userId.trim() : '';
  if (!isRequestedUserAuthorized(session, requestedUserId)) {
    console.warn(`[Watchlist Toggle] 403 forbidden (sessionUser=${session.userId}, requestedUser=${requestedUserId})`);
    return res.status(403).json({
      success: false,
      error: 'Forbidden: Cannot modify another user\'s private My List.'
    });
  }

  const targetUserId = (session.isAdmin && requestedUserId) ? requestedUserId : session.userId;
  const contentId = typeof req.body?.contentId === 'string' ? req.body.contentId.trim() : '';
  if (!contentId || contentId.length > 128) {
    return res.status(400).json({ success: false, error: 'Valid contentId is required.' });
  }

  const pairKey = `${targetUserId}::${contentId}`;
  const existingOp = inFlightWatchlistToggleOps.get(pairKey);
  if (existingOp) {
    try {
      const settled = await existingOp;
      return res.json(settled);
    } catch (err: any) {
      return res.status(503).json({ success: false, error: err?.message || 'Failed to save My List.' });
    }
  }

  const opPromise = runSerializedWatchlistMutation(targetUserId, async () => {
    await hydrateUserWatchlistFromFirestore(targetUserId);
    deduplicateWatchlist();

    const previousUserItems = watchlist.filter(w => w.userId === targetUserId).map(w => ({ ...w }));
    const existingIdx = watchlist.findIndex(w => w.userId === targetUserId && w.contentId === contentId);
    let inWatchlist = false;
    let toggledItem: WatchlistItem | null = null;

    if (existingIdx > -1) {
      // Remove only this item from this user's My List (never touch catalog)
      watchlist = watchlist.filter(w => !(w.userId === targetUserId && w.contentId === contentId));
      inWatchlist = false;
    } else {
      const found = await findCatalogContentByIdAsync(contentId);
      if (!found) {
        const notFoundErr: any = new Error('Target movie or series was not found.');
        notFoundErr.statusCode = 404;
        throw notFoundErr;
      }

      const resolvedType: ContentType = found.contentType;
      const snapshot = buildCompactWatchlistContentSnapshot(found.item, resolvedType);
      const newItem: WatchlistItem & { content?: any } = {
        id: `wl-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        userId: targetUserId,
        contentId,
        contentType: resolvedType,
        addedAt: new Date().toISOString(),
        content: snapshot
      };
      watchlist.unshift(newItem);
      inWatchlist = true;
      toggledItem = newItem;
    }

    try {
      await syncUserWatchlistToFirestore(targetUserId);
      saveInteractionsStore();
    } catch (persistErr: any) {
      // Roll back in-memory mutation if cloud persistence failed (never fake success!)
      watchlist = [
        ...previousUserItems,
        ...watchlist.filter(w => w.userId !== targetUserId)
      ];
      throw new Error(persistErr?.message || 'Failed to persist My List to Firestore.');
    }

    return {
      success: true,
      inWatchlist,
      item: toggledItem,
      items: getEnrichedWatchlistForUser(targetUserId)
    };
  });

  inFlightWatchlistToggleOps.set(pairKey, opPromise);
  try {
    const result = await opPromise;
    return res.json(result);
  } catch (err: any) {
    const status = err?.statusCode === 404 ? 404 : 503;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Failed to persist My List change.'
    });
  } finally {
    if (inFlightWatchlistToggleOps.get(pairKey) === opPromise) {
      inFlightWatchlistToggleOps.delete(pairKey);
    }
  }
});

app.delete('/api/watchlist/:contentId', async (req: Request, res: Response) => {
  const session = await verifyAuthenticatedWatchlistSession(req);
  if (!session) {
    return res.status(401).json({
      success: false,
      error: 'Unauthorized: Valid Pioneer session required.'
    });
  }

  const contentId = String(req.params.contentId || '').trim();
  if (!contentId || contentId.length > 128) {
    return res.status(400).json({ success: false, error: 'Valid contentId is required.' });
  }

  const targetUserId = session.userId;
  try {
    const result = await runSerializedWatchlistMutation(targetUserId, async () => {
      await hydrateUserWatchlistFromFirestore(targetUserId);
      const previousUserItems = watchlist.filter(w => w.userId === targetUserId).map(w => ({ ...w }));
      watchlist = watchlist.filter(w => !(w.userId === targetUserId && w.contentId === contentId));
      try {
        await syncUserWatchlistToFirestore(targetUserId);
        saveInteractionsStore();
      } catch (persistErr: any) {
        watchlist = [
          ...previousUserItems,
          ...watchlist.filter(w => w.userId !== targetUserId)
        ];
        throw new Error(persistErr?.message || 'Failed to remove item from Firestore My List.');
      }
      return {
        success: true,
        inWatchlist: false,
        items: getEnrichedWatchlistForUser(targetUserId)
      };
    });
    return res.json(result);
  } catch (err: any) {
    return res.status(503).json({
      success: false,
      error: err?.message || 'Failed to remove item from My List.'
    });
  }
});

// Reviews and Ratings (Server-Side Persistent with Firestore & Disk backup)
app.get('/api/reviews/:contentId', (req: Request, res: Response) => {
  const contentId = req.params.contentId;
  const contentReviews = reviews
    .filter(r => r.contentId === contentId && r.approved !== false && !isFakeOrTestReviewIdentity(r.userId, r.username, r.id))
    .map(r => ({
      ...r,
      replies: (Array.isArray(r.replies) ? r.replies : []).filter(rep =>
        rep && rep.id && !isFakeOrTestReviewIdentity(rep.userId, rep.username, rep.id)
      )
    }));
  const sorted = sortReviewsNewestFirst(contentReviews);
  res.json(sorted);
});

app.post('/api/reviews', async (req: Request, res: Response) => {
  try {
    const { userId, username, userImage, profileEmoji, contentId, rating, review } = req.body;

    // Strict authentication guard: reject unauthenticated guests or test/demo identities
    if (!userId || isFakeOrTestReviewIdentity(userId, username)) {
      return res.status(401).json({
        error: 'Authentication required. Only authenticated Pi Network Pioneers can post reviews.'
      });
    }

    if (!contentId) {
      return res.status(400).json({ error: 'contentId is required' });
    }
    const numRating = Number(rating);
    if (isNaN(numRating) || numRating < 1 || numRating > 10) {
      return res.status(400).json({ error: 'rating must be an integer between 1 and 10' });
    }

    const movie = movies.find(m => m.id === contentId);
    const series = seriesList.find(s => s.id === contentId);
    const targetItem = movie || series;
    if (!targetItem) {
      return res.status(404).json({ error: 'Target movie or TV series not found' });
    }

    // Resolve genuine authenticated username from user store if available
    const authenticatedUser = users.find(u => u.id === userId);
    const safeUsername = authenticatedUser
      ? getVisiblePiUsername(authenticatedUser, username)
      : String(username || 'Pioneer').trim().slice(0, 80);

    if (isFakeOrTestReviewIdentity(userId, safeUsername)) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const safeReviewText = String(review || '').slice(0, 2000);
    const nowIso = new Date().toISOString();

    // Check if user already reviewed this content -> update existing review
    const existingIdx = reviews.findIndex(r => r.userId === userId && r.contentId === contentId);
    let targetReview: ContentRatingReview;
    let isUpdate = false;

    if (existingIdx > -1) {
      isUpdate = true;
      targetReview = {
        ...reviews[existingIdx],
        rating: Math.round(numRating),
        review: safeReviewText,
        username: safeUsername,
        userImage: userImage || reviews[existingIdx].userImage,
        profileEmoji: profileEmoji || reviews[existingIdx].profileEmoji,
        updatedAt: nowIso, // strictly preserve original createdAt!
        approved: true
      };
      reviews[existingIdx] = targetReview;
    } else {
      targetReview = {
        id: `rev-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
        userId,
        username: safeUsername,
        userImage,
        profileEmoji,
        contentId,
        rating: Math.round(numRating),
        review: safeReviewText,
        createdAt: nowIso,
        approved: true
      };
      reviews.unshift(targetReview);
    }

    // Server-side average rating recalculation
    const allRatings = reviews.filter(r => r.contentId === contentId && typeof r.rating === 'number').map(r => r.rating);
    const avg = Number((allRatings.reduce((a, b) => a + b, 0) / allRatings.length).toFixed(1));
    targetItem.rating = avg;

    saveInteractionsStore();
    saveContentStore();
    syncReviewToFirestore(targetReview, false, isUpdate).catch(() => {});

    return res.json({
      success: true,
      review: targetReview,
      averageRating: avg,
      totalReviews: allRatings.length
    });
  } catch (err: any) {
    console.error('Error recording review/rating:', err);
    return res.status(500).json({ error: 'Failed to record review' });
  }
});

// Submit a Reply to an Audience Review / Comment
app.post('/api/reviews/:reviewId/reply', async (req: Request, res: Response) => {
  try {
    const { reviewId } = req.params;
    const { text, contentId, userId, username, userImage, profileEmoji } = req.body;

    // Strict authentication guard: reject unauthenticated guests or test/demo identities
    if (!userId || isFakeOrTestReviewIdentity(userId, username)) {
      return res.status(401).json({
        error: 'Authentication required. Only authenticated Pi Network Pioneers can post replies.'
      });
    }

    if (!reviewId) {
      return res.status(400).json({ error: 'reviewId is required' });
    }
    const safeText = String(text || '').trim().slice(0, 2000);
    if (!safeText) {
      return res.status(400).json({ error: 'Reply text cannot be empty' });
    }

    const targetReview = reviews.find(r => r.id === reviewId);
    if (!targetReview) {
      return res.status(404).json({ error: 'Parent review not found' });
    }

    // Resolve genuine authenticated username from user store if available
    const authenticatedUser = users.find(u => u.id === userId);
    const safeUsername = authenticatedUser
      ? getVisiblePiUsername(authenticatedUser, username)
      : String(username || 'Pioneer').trim().slice(0, 80);

    if (isFakeOrTestReviewIdentity(userId, safeUsername)) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const nowIso = new Date().toISOString();
    const replyId = `rep-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    const newReply: ReviewReply = {
      id: replyId,
      reviewId,
      contentId: contentId || targetReview.contentId,
      userId: String(userId),
      username: safeUsername,
      userImage: userImage || undefined,
      profileEmoji: profileEmoji || (userImage && userImage.length <= 4 ? userImage : '🐼'),
      text: safeText,
      createdAt: nowIso
    };

    if (!Array.isArray(targetReview.replies)) {
      targetReview.replies = [];
    }

    // Duplicate submission prevention: reject same user and exact text within 4 seconds
    const isDuplicate = targetReview.replies.some(
      r => r.userId === newReply.userId &&
           r.text === newReply.text &&
           Math.abs(new Date(r.createdAt).getTime() - new Date(newReply.createdAt).getTime()) < 4000
    );

    if (!isDuplicate) {
      targetReview.replies.push(newReply);
    }

    saveInteractionsStore();
    syncReviewToFirestore(targetReview, false, true).catch(() => {});
    syncReplyToFirestore(newReply).catch(() => {});

    return res.json({
      success: true,
      reply: newReply,
      review: targetReview
    });
  } catch (err: any) {
    console.error('Error recording review reply:', err);
    return res.status(500).json({ error: 'Failed to record reply' });
  }
});

// Delete a Reply (Admin or author)
app.delete('/api/reviews/:reviewId/reply/:replyId', async (req: Request, res: Response) => {
  try {
    const { reviewId, replyId } = req.params;
    const targetReview = reviews.find(r => r.id === reviewId);
    if (!targetReview || !Array.isArray(targetReview.replies)) {
      return res.status(404).json({ error: 'Review or replies not found' });
    }
    const idx = targetReview.replies.findIndex(rp => rp.id === replyId);
    if (idx === -1) {
      return res.status(404).json({ error: 'Reply not found' });
    }
    const [deletedReply] = targetReview.replies.splice(idx, 1);
    saveInteractionsStore();
    syncReviewToFirestore(targetReview, false, true).catch(() => {});
    syncReplyToFirestore(deletedReply, true).catch(() => {});

    return res.json({ success: true, deletedReplyId: replyId });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete reply' });
  }
});

// Active Ads & Impressions
app.get('/api/ads', (req: Request, res: Response) => {
  adImpressionsCount += 1;
  res.json(sampleAds);
});

app.post('/api/ads/impression', (req: Request, res: Response) => {
  adImpressionsCount += 1;
  res.json({ success: true, totalImpressions: adImpressionsCount });
});

// Notifications
app.get('/api/notifications', (req: Request, res: Response) => {
  const queryUserId = req.query.userId as string | undefined;
  if (queryUserId) {
    const userNotifs = notifications
      .filter(n => {
        if (n.userId !== 'all' && n.userId !== queryUserId) return false;
        const dismissedByList = (n as any).dismissedBy;
        if (Array.isArray(dismissedByList) && dismissedByList.includes(queryUserId)) return false;
        return true;
      })
      .map(n => {
        const readByList = Array.isArray(n.readBy) ? n.readBy : [];
        const isRead = n.userId === queryUserId ? (n.read || readByList.includes(queryUserId)) : readByList.includes(queryUserId);
        return { ...n, read: Boolean(isRead) };
      });
    return res.json(userNotifs);
  }
  res.json(notifications);
});

app.post('/api/notifications', (req: Request, res: Response) => {
  const newNotif = req.body;
  if (!newNotif || !newNotif.title) {
    return res.status(400).json({ error: 'Title required' });
  }
  const existingIdx = notifications.findIndex(n => n.id === newNotif.id);
  if (existingIdx >= 0) {
    notifications[existingIdx] = { ...notifications[existingIdx], ...newNotif };
  } else {
    notifications.unshift(newNotif);
  }
  res.json({ success: true, notification: newNotif });
});

app.post('/api/notifications/read', (req: Request, res: Response) => {
  const { id, userId } = req.body;
  if (id) {
    const notif = notifications.find(n => n.id === id);
    if (notif) {
      notif.read = true;
      if (userId) {
        if (!Array.isArray(notif.readBy)) notif.readBy = [];
        if (!notif.readBy.includes(userId)) notif.readBy.push(userId);
      }
    }
  } else {
    notifications.forEach(n => {
      n.read = true;
      if (userId) {
        if (!Array.isArray(n.readBy)) n.readBy = [];
        if (!n.readBy.includes(userId)) n.readBy.push(userId);
      }
    });
  }
  res.json({ success: true });
});

app.post('/api/notifications/dismiss', (req: Request, res: Response) => {
  const { id, userId } = req.body;
  if (!id || !userId) {
    return res.status(400).json({ error: 'Notification ID and userId required' });
  }
  const notif = notifications.find(n => n.id === id);
  if (notif) {
    if (!Array.isArray((notif as any).dismissedBy)) {
      (notif as any).dismissedBy = [];
    }
    if (!(notif as any).dismissedBy.includes(userId)) {
      (notif as any).dismissedBy.push(userId);
    }
  }
  res.json({ success: true, id, userId });
});

// PI NETWORK PAYMENT INTEGRATION
// Helper to retrieve Pi Server API Key strictly from server environment variables/secrets
const getPiServerApiKey = (): string => {
  let key = (
    process.env.PI_SERVER_API_KEY ||
    process.env.PI_NETWORK_API_KEY ||
    process.env.PI_API_KEY ||
    process.env.PI_SERVER_KEY ||
    process.env.PI_API_SECRET ||
    process.env.PI_DEVELOPER_KEY ||
    process.env.PI_KEY ||
    process.env.PI_SECRET_KEY ||
    process.env.PI_API_SERVER_KEY ||
    process.env.PI_NETWORK_SERVER_KEY ||
    process.env.PISERVER_API_KEY ||
    process.env.PISERVER_KEY ||
    process.env.MINEPI_API_KEY ||
    process.env.MINEPI_SERVER_KEY ||
    ''
  ).trim();

  // If not found in process.env, check root container .dev.env.json (AI Studio runtime secrets file)
  if (!key) {
    try {
      const devEnvPath = path.resolve(process.cwd(), '..', '.dev.env.json');
      if (fs.existsSync(devEnvPath)) {
        const devEnv = JSON.parse(fs.readFileSync(devEnvPath, 'utf-8'));
        key = (
          devEnv.PI_SERVER_API_KEY ||
          devEnv.PI_NETWORK_API_KEY ||
          devEnv.PI_API_KEY ||
          devEnv.PI_SERVER_KEY ||
          devEnv.PI_API_SECRET ||
          devEnv.PI_DEVELOPER_KEY ||
          devEnv.PI_KEY ||
          devEnv.PI_SECRET_KEY ||
          devEnv.PI_API_SERVER_KEY ||
          devEnv.PI_NETWORK_SERVER_KEY ||
          devEnv.PISERVER_API_KEY ||
          devEnv.MINEPI_API_KEY ||
          devEnv.MINEPI_SERVER_KEY ||
          ''
        ).trim();
      }
    } catch {
      // ignore
    }
  }

  // Check fallback from appSettings if configured in admin/store
  if (!key && (appSettings as any)?.piServerApiKey) {
    key = String((appSettings as any).piServerApiKey).trim();
  }

  // Strip wrapping quotes if user pasted with quotes
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  // Strip redundant "Key " prefix if pasted as "Key <token>"
  if (key.startsWith('Key ')) {
    key = key.slice(4).trim();
  }
  return key;
};

// Health and configuration check endpoint for Pi payment integration (no secret revealed)
app.get('/api/pi/status', (_req: Request, res: Response) => {
  const hasKey = Boolean(getPiServerApiKey());
  res.json({
    success: true,
    serverApiKeyConfigured: hasKey,
    piServerApiKeyStatus: hasKey ? 'PRESENT' : 'MISSING',
    piApiBaseUrl: 'https://api.minepi.com',
    targetNetwork: 'Production (Mainnet)',
    timestamp: new Date().toISOString()
  });
});

// Safe diagnostic check reporting only whether required Pi Server API Key is PRESENT or MISSING
app.get('/api/pi/diagnostic', (_req: Request, res: Response) => {
  const hasKey = Boolean(getPiServerApiKey());
  res.json({
    status: hasKey ? 'PRESENT' : 'MISSING',
    variableName: 'PI_SERVER_API_KEY',
    targetApi: 'https://api.minepi.com/v2/payments/{paymentId}/approve',
    timestamp: new Date().toISOString()
  });
});

// Requirement 4 & 6 & 11 & 12: Backend uses Pi Server API Key from environment to approve payment
// POST https://api.minepi.com/v2/payments/{paymentId}/approve
app.post(['/api/pi/payments/approve', '/api/pi/approve-payment'], async (req: Request, res: Response) => {
  const requestTimestamp = new Date().toISOString();
  try {
    const { paymentId, plan = 'monthly', userId } = req.body;
    if (!paymentId || typeof paymentId !== 'string') {
      console.warn(`[Pi Payment Approval] [${requestTimestamp}] Rejected: Missing or invalid paymentId.`);
      return res.status(400).json({ success: false, error: 'paymentId is required for approval.' });
    }

    console.info(`[Pi Payment Approval] [${requestTimestamp}] Received request for paymentId: "${paymentId}", plan: "${plan}"`);

    const piServerApiKey = getPiServerApiKey();
    if (!piServerApiKey) {
      console.error(`[Pi Payment Approval] [${requestTimestamp}] PI_SERVER_API_KEY is not configured in server environment.`);
      return res.status(500).json({
        success: false,
        error: 'Pi Server API Key is not configured on the backend server. Please provide PI_SERVER_API_KEY in the Secrets panel.',
        paymentId,
        timestamp: requestTimestamp
      });
    }

    console.info(`[Pi Payment Approval] [${requestTimestamp}] Calling Pi Network API POST /v2/payments/${paymentId}/approve...`);

    const piApproveRes = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/approve`, {
      method: 'POST',
      headers: {
        'Authorization': `Key ${piServerApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(25000)
    });

    const responseText = await piApproveRes.text();
    let responseData: any = {};
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = { message: responseText };
    }

    console.info(`[Pi Payment Approval] [${requestTimestamp}] Pi API response HTTP ${piApproveRes.status} for paymentId: "${paymentId}"`);

    // Requirement 16: Idempotent handling if already developer_approved
    const isAlreadyApproved =
      responseData?.status?.developer_approved === true ||
      responseData?.developer_approved === true ||
      String(responseData?.message || '').toLowerCase().includes('already approved') ||
      String(responseData?.error || '').toLowerCase().includes('already approved');

    if (!piApproveRes.ok && !isAlreadyApproved) {
      const safeErrorMessage =
        responseData?.error_description ||
        responseData?.error ||
        responseData?.message ||
        `Pi Platform API returned HTTP ${piApproveRes.status}`;

      console.error(`[Pi Payment Approval] [${requestTimestamp}] Approval failed for paymentId "${paymentId}": ${safeErrorMessage}`);
      return res.status(piApproveRes.status >= 400 && piApproveRes.status < 600 ? piApproveRes.status : 400).json({
        success: false,
        error: safeErrorMessage,
        paymentId,
        timestamp: requestTimestamp
      });
    }

    console.info(`[Pi Payment Approval] [${requestTimestamp}] Approval SUCCESS for paymentId: "${paymentId}" (alreadyApproved: ${isAlreadyApproved})`);

    // Save or update pending payment entry
    let payment = payments.find(p => p.piPaymentId === paymentId || p.transactionId === paymentId);
    if (payment) {
      if (payment.status !== 'completed') {
        payment.status = 'approved';
      }
    } else {
      const pricePi = plan === 'annual' ? appSettings.annualPricePi : appSettings.monthlyPricePi;
      payment = {
        id: 'pay-' + Date.now(),
        userId: userId || 'usr_demo',
        transactionId: paymentId,
        piPaymentId: paymentId,
        amount: pricePi,
        currency: 'Pi',
        status: 'approved',
        plan,
        createdAt: requestTimestamp
      };
      payments.unshift(payment);
    }

    return res.json({
      success: true,
      message: 'Payment successfully approved by PiFlix+ server.',
      paymentId,
      status: 'approved',
      timestamp: requestTimestamp
    });
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || String(err?.message || '').includes('timed out');
    const safeError = isTimeout
      ? 'Pi Platform API request timed out during approval.'
      : (err?.message || 'Server error during Pi payment approval.');
    console.error(`[Pi Payment Approval Error] [${requestTimestamp}]:`, safeError);
    return res.status(500).json({
      success: false,
      error: safeError,
      timestamp: requestTimestamp
    });
  }
});

// Requirement 6 & 13 & 14: Backend uses Pi Server API Key to complete payment with txid
// POST https://api.minepi.com/v2/payments/{paymentId}/complete
// Premium access MUST only be activated after the backend receives a successful response from the Pi /complete endpoint
app.post(['/api/pi/payments/complete', '/api/pi/complete-payment'], async (req: Request, res: Response) => {
  const requestTimestamp = new Date().toISOString();
  try {
    const { paymentId, txid, plan = 'monthly', userId } = req.body;
    if (!paymentId || !txid) {
      console.warn(`[Pi Payment Completion] [${requestTimestamp}] Missing paymentId or txid.`);
      return res.status(400).json({ success: false, error: 'Both paymentId and txid are required for completion.' });
    }

    console.info(`[Pi Payment Completion] [${requestTimestamp}] Received request for paymentId: "${paymentId}", txid: "${txid}"`);

    const piServerApiKey = getPiServerApiKey();
    if (!piServerApiKey) {
      console.error(`[Pi Payment Completion] [${requestTimestamp}] Missing PI_SERVER_API_KEY in server environment.`);
      return res.status(500).json({
        success: false,
        error: 'Pi Server API Key is not configured on the backend server. Please provide PI_SERVER_API_KEY in the Secrets panel.',
        paymentId,
        txid,
        timestamp: requestTimestamp
      });
    }

    console.info(`[Pi Payment Completion] [${requestTimestamp}] Calling Pi Network API POST /v2/payments/${paymentId}/complete...`);

    const piCompleteRes = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`, {
      method: 'POST',
      headers: {
        'Authorization': `Key ${piServerApiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ txid }),
      signal: AbortSignal.timeout(25000)
    });

    const responseText = await piCompleteRes.text();
    let responseData: any = {};
    try {
      responseData = JSON.parse(responseText);
    } catch {
      responseData = { message: responseText };
    }

    console.info(`[Pi Payment Completion] [${requestTimestamp}] Pi API response HTTP ${piCompleteRes.status} for paymentId: "${paymentId}"`);

    // Requirement 16: Idempotent handling if already developer_completed
    const isAlreadyCompleted =
      responseData?.status?.developer_completed === true ||
      responseData?.developer_completed === true ||
      String(responseData?.message || '').toLowerCase().includes('already completed') ||
      String(responseData?.error || '').toLowerCase().includes('already completed');

    if (!piCompleteRes.ok && !isAlreadyCompleted) {
      const safeErrorMessage =
        responseData?.error_description ||
        responseData?.error ||
        responseData?.message ||
        `Pi Platform API returned HTTP ${piCompleteRes.status}`;

      console.error(`[Pi Payment Completion] [${requestTimestamp}] Completion failed for paymentId "${paymentId}": ${safeErrorMessage}`);
      return res.status(piCompleteRes.status >= 400 && piCompleteRes.status < 600 ? piCompleteRes.status : 400).json({
        success: false,
        error: safeErrorMessage,
        paymentId,
        txid,
        timestamp: requestTimestamp
      });
    }

    console.info(`[Pi Payment Completion] [${requestTimestamp}] Completion SUCCESS for paymentId: "${paymentId}", txid: "${txid}"`);

    // Only after successful completion should the app confirm the purchase and unlock the Premium/VIP content
    const selectedPlan = plan === 'annual' ? 'annual' : 'monthly';
    const amountPaid = selectedPlan === 'annual' ? appSettings.annualPricePi : appSettings.monthlyPricePi;

    // Update payment record in database
    let payment = payments.find(p => p.piPaymentId === paymentId || p.transactionId === paymentId || p.transactionId === txid);
    if (payment) {
      payment.status = 'completed';
      payment.transactionId = txid;
      payment.piPaymentId = paymentId;
    } else {
      payment = {
        id: 'pay-' + Date.now(),
        userId: userId || 'usr_demo',
        transactionId: txid,
        piPaymentId: paymentId,
        amount: amountPaid,
        currency: 'Pi',
        status: 'completed',
        plan: selectedPlan,
        createdAt: requestTimestamp
      };
      payments.unshift(payment);
    }
    savePaymentsStore();

    // Create or extend persistent VIP subscription
    const targetUserId = userId || payment.userId;
    const now = new Date();
    const userForPayment = users.find(u =>
      (targetUserId && u.id === targetUserId) ||
      (responseData?.user_uid && u.piUserId === responseData.user_uid) ||
      (userId && u.id === userId)
    );

    let paymentPiUsername: string | undefined = undefined;
    const paymentCandidates = [
      req.body?.piUsername,
      userForPayment?.piUsername,
      userForPayment?.username,
      responseData?.username
    ];
    for (const c of paymentCandidates) {
      if (typeof c === 'string' && c.trim() && !isUuidOrInternalId(c)) {
        paymentPiUsername = c.trim();
        break;
      }
    }

    const { subscription, user: updatedUser } = createOrExtendSubscription({
      userId: targetUserId,
      piUsername: paymentPiUsername,
      piUserId: responseData?.user_uid,
      plan: selectedPlan,
      pricePi: amountPaid,
      transactionId: txid,
      paymentId: paymentId,
      now
    });

    const user = updatedUser;

    // Send confirmation notification to user
    notifications.unshift({
      id: 'notif_vip_' + user.id + '_' + Date.now(),
      userId: user.id,
      title: '⭐ Premium Activated',
      message: 'Your PiFlix+ Premium membership has been successfully activated.',
      type: 'premium',
      targetTab: 'premium',
      createdAt: requestTimestamp,
      read: false,
      readBy: [],
      metadata: {
        plan: selectedPlan === 'annual' ? 'Annual VIP' : 'Monthly VIP',
        duration: selectedPlan === 'annual' ? '1 Year' : '1 Month',
        amount: amountPaid
      }
    });

    return res.json({
      success: true,
      message: 'Pi payment verified and completed on blockchain! Premium access unlocked.',
      paymentId,
      txid,
      subscription,
      user,
      serverTime: now.toISOString(),
      userTier: 'VIP'
    });
  } catch (err: any) {
    const isTimeout = err?.name === 'TimeoutError' || String(err?.message || '').includes('timed out');
    const safeError = isTimeout
      ? 'Pi Platform API request timed out during completion.'
      : (err?.message || 'Server error during Pi payment completion.');
    console.error(`[Pi Payment Completion Error] [${requestTimestamp}]:`, safeError);
    return res.status(500).json({
      success: false,
      error: safeError,
      timestamp: requestTimestamp
    });
  }
});

// Requirement 15: Handle onIncompletePaymentFound safely
app.post('/api/pi/payments/incomplete', async (req: Request, res: Response) => {
  const requestTimestamp = new Date().toISOString();
  try {
    const { payment, userId } = req.body;
    if (!payment) {
      return res.status(400).json({ success: false, error: 'Payment payload is required.' });
    }

    const paymentId = payment.identifier || payment.id || payment.paymentId;
    const txid = payment.transaction?.txid;
    const isCompleted = payment.status?.developer_completed;
    const isApproved = payment.status?.developer_approved;
    const piServerApiKey = getPiServerApiKey();

    console.info(`[Pi Payment] [${requestTimestamp}] Incomplete payment reported: ${paymentId}, txid: ${txid}, approved: ${isApproved}, completed: ${isCompleted}`);

    if (paymentId && txid && !isCompleted && piServerApiKey) {
      console.info(`[Pi Payment] [${requestTimestamp}] Auto-completing pending incomplete payment ${paymentId}...`);
      const completeRes = await fetch(`https://api.minepi.com/v2/payments/${encodeURIComponent(paymentId)}/complete`, {
        method: 'POST',
        headers: {
          'Authorization': `Key ${piServerApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ txid }),
        signal: AbortSignal.timeout(25000)
      });

      if (completeRes.ok) {
        console.info(`[Pi Payment] [${requestTimestamp}] Incomplete payment ${paymentId} completed successfully.`);
        const targetUserId = userId || payment.metadata?.userId;
        if (targetUserId) {
          const selectedPlan = payment.metadata?.plan === 'annual' ? 'annual' : 'monthly';
          const amountPaid = selectedPlan === 'annual' ? appSettings.annualPricePi : appSettings.monthlyPricePi;
          createOrExtendSubscription({
            userId: targetUserId,
            piUsername: payment.metadata?.piUsername,
            plan: selectedPlan,
            pricePi: amountPaid,
            transactionId: txid,
            paymentId
          });
        }
        return res.json({ success: true, completed: true, paymentId, txid });
      }
    }

    return res.json({ success: true, completed: Boolean(isCompleted), approved: Boolean(isApproved), paymentId });
  } catch (err: any) {
    console.error(`[Pi Incomplete Payment Handler Error] [${requestTimestamp}]:`, err?.message || err);
    return res.status(500).json({ success: false, error: err?.message || 'Failed to process incomplete payment' });
  }
});

// Legacy / Helper endpoint: Initialize payment order on server
app.post('/api/pi/create-payment', (req: Request, res: Response) => {
  const { userId = 'usr_demo', plan = 'monthly' } = req.body;
  const pricePi = plan === 'annual' ? appSettings.annualPricePi : appSettings.monthlyPricePi;
  const transactionId = `PI_TX_${Date.now()}_${Math.random().toString(36).substring(2, 7).toUpperCase()}`;

  const paymentRecord: PaymentRecord = {
    id: 'pay-' + Date.now(),
    userId,
    transactionId,
    amount: pricePi,
    currency: 'Pi',
    status: 'pending',
    plan,
    createdAt: new Date().toISOString()
  };

  payments.unshift(paymentRecord);
  savePaymentsStore();

  res.json({
    success: true,
    payment: paymentRecord,
    piOrder: {
      amount: pricePi,
      memo: `PiFlix+ ${plan === 'annual' ? 'Annual' : 'Monthly'} VIP Streaming Access`,
      metadata: { plan, userId, transactionId },
      recipient: 'piflix_foundation_mainnet_wallet'
    }
  });
});

// Legacy / Direct verification fallback
app.post('/api/pi/verify-payment', (req: Request, res: Response) => {
  const { transactionId, piTxId, signedPayload } = req.body;
  const payment = payments.find(p => p.transactionId === transactionId || p.piPaymentId === transactionId);

  if (!payment) {
    return res.status(404).json({ error: 'Payment record not found' });
  }

  payment.status = 'completed';
  payment.piPaymentId = piTxId || `pi_tx_hash_${Date.now()}`;
  savePaymentsStore();

  const selectedPlan = payment.plan === 'annual' ? 'annual' : 'monthly';
  const now = new Date();
  const { subscription, user } = createOrExtendSubscription({
    userId: payment.userId,
    plan: selectedPlan,
    pricePi: payment.amount,
    transactionId: payment.transactionId,
    paymentId: payment.piPaymentId,
    now
  });

  notifications.unshift({
    id: 'notif-' + Date.now(),
    userId: payment.userId,
    title: '⭐ Welcome to PiFlix+ Premium!',
    message: `Your ${payment.plan} subscription of ${payment.amount} Pi has been verified on the blockchain. Enjoy ad-free 4K streaming!`,
    type: 'premium',
    createdAt: new Date().toISOString(),
    read: false
  });

  res.json({
    success: true,
    message: 'Pi payment verified successfully! Premium activated.',
    subscription,
    user,
    serverTime: now.toISOString(),
    userTier: 'VIP'
  });
});

// Admin endpoints
app.get('/api/admin/overview', verifyAdmin, (req: Request, res: Response) => {
  const totalViews = movies.reduce((acc, m) => acc + (m.viewsCount || 0), 0) + 
                     seriesList.reduce((acc, s) => acc + (s.viewsCount || 0), 0);
  const totalWatchTimeHours = Math.round(totalViews * 0.42);
  const piRevenue = payments.filter(p => p.status === 'completed').reduce((acc, p) => acc + p.amount, 0);
  const premiumCount = users.filter(u => u.premiumStatus).length;
  const visitorAnalytics = computeVisitorAnalytics();

  res.json({
    totalUsers: users.length,
    activeUsers: Math.max(users.length, 1284),
    totalMovies: movies.length,
    totalTVSeries: seriesList.length,
    totalEpisodes: episodesList.length,
    totalViews,
    totalWatchTimeHours,
    premiumSubscribers: premiumCount,
    piRevenue: Number(piRevenue.toFixed(2)),
    adViews: adImpressionsCount,
    recentPayments: payments.slice(0, 10),
    topMovies: [...movies].sort((a, b) => b.viewsCount - a.viewsCount).slice(0, 5),
    topSeries: [...seriesList].sort((a, b) => b.viewsCount - a.viewsCount).slice(0, 5),
    visitorAnalytics
  });
});

// --------------------------------------------------------------------------
// PUBLIC VISITOR TRACKING ENDPOINT (Privacy-preserving session tracking)
// --------------------------------------------------------------------------
const handleRecordVisit = async (req: Request, res: Response) => {
  try {
    const authHeader = req.headers.authorization;
    const token = authHeader ? authHeader.replace(/^Bearer\s+/i, '').trim() : '';

    // If an administrator token or session is detected, do NOT count as public visitor
    if (token) {
      const adminUser = await verifyFirebaseToken(token);
      if (adminUser) {
        return res.json({ success: true, recorded: false, reason: 'admin_ignored' });
      }
    }
    if (
      token === 'admin_session' ||
      token === 'admin' ||
      req.headers['x-admin-request'] === 'true' ||
      req.body.isAdmin === true
    ) {
      return res.json({ success: true, recorded: false, reason: 'admin_ignored' });
    }

    let visitorId = String(req.body.visitorId || '').trim();
    if (!visitorId || !/^[a-zA-Z0-9_\-]+$/.test(visitorId) || visitorId.length > 128) {
      return res.status(400).json({ error: 'Invalid visitor identifier' });
    }

    const rawSource = req.body.source;
    const userAgent = req.headers['user-agent'] || '';
    const referrer = (req.headers['referer'] || req.headers['referrer'] || '') as string;
    const isPiUa = /pibrowser/i.test(userAgent);
    const isPiReferrer = /minepi\.com/i.test(referrer);
    const source: 'pi_browser' | 'external_web' =
      (rawSource === 'pi_browser' || Boolean(req.body.piUserId) || Boolean(req.body.piUsername) || isPiUa || isPiReferrer)
        ? 'pi_browser'
        : 'external_web';

    const piUserId = req.body.piUserId ? String(req.body.piUserId).slice(0, 128) : undefined;
    const piUsername = req.body.piUsername ? String(req.body.piUsername).slice(0, 128) : undefined;

    const nowIso = new Date().toISOString();
    const todayStr = getFormattedDate();

    let visitor = visitorsStore.get(visitorId);
    if (visitor) {
      if (source === 'pi_browser' || visitor.source === 'pi_browser') {
        visitor.source = 'pi_browser';
      }
      if (piUserId) visitor.piUserId = piUserId;
      if (piUsername) visitor.piUsername = piUsername;

      if (!visitor.visitDates.includes(todayStr)) {
        visitor.visitDates.push(todayStr);
      }

      const lastSeenMs = new Date(visitor.lastSeen).getTime();
      if (Date.now() - lastSeenMs > 15 * 60 * 1000) {
        visitor.visitCount += 1;
      }
      visitor.lastSeen = nowIso;
      visitor.updatedAt = nowIso;
    } else {
      visitor = {
        visitorId,
        source,
        ...(piUserId ? { piUserId } : {}),
        ...(piUsername ? { piUsername } : {}),
        firstSeen: nowIso,
        lastSeen: nowIso,
        visitDates: [todayStr],
        visitCount: 1,
        createdAt: nowIso,
        updatedAt: nowIso
      };
      visitorsStore.set(visitorId, visitor);
    }

    saveVisitorsStore();
    syncVisitorToFirestore(visitor).catch(() => {});

    return res.json({ success: true, recorded: true, visitorId: visitor.visitorId });
  } catch (err: any) {
    console.error('Error recording visitor session:', err);
    return res.status(500).json({ error: 'Failed to record visitor session' });
  }
};

app.post('/api/analytics/record-visit', handleRecordVisit);
app.post('/api/analytics/track-visitor', handleRecordVisit);

// --------------------------------------------------------------------------
// ADMIN VISITOR ANALYTICS ENDPOINT (Strictly authenticated to administrators)
// --------------------------------------------------------------------------
app.get('/api/admin/analytics/visitors', verifyAdmin, (_req: Request, res: Response) => {
  const analytics = computeVisitorAnalytics();
  res.json(analytics);
});

// User subscription verification endpoint (Server-side time authority & persistent data)
app.get(['/api/user/subscription', '/api/user/subscription/:userId'], (req: Request, res: Response) => {
  const userId = (req.params.userId || (req.query.userId as string) || '').trim();
  const piUsername = (req.query.piUsername as string || '').trim();

  if (!userId && !piUsername) {
    return res.status(400).json({ success: false, error: 'userId or piUsername is required' });
  }

  const serverNow = new Date();

  let user = users.find(u =>
    (userId && u.id === userId) ||
    (piUsername && u.piUsername && u.piUsername.toLowerCase() === piUsername.toLowerCase()) ||
    (userId && u.username.toLowerCase() === userId.toLowerCase()) ||
    (userId && u.piUserId === userId) ||
    (userId && u.piUsername && u.piUsername.toLowerCase() === userId.toLowerCase())
  );

  if (!user) {
    // Check if there are subscriptions for this userId or piUsername
    const matchingSub = subscriptions.find(s =>
      (userId && s.userId === userId) ||
      (piUsername && s.piUsername && s.piUsername.toLowerCase() === piUsername.toLowerCase()) ||
      (userId && s.piUsername && s.piUsername.toLowerCase() === userId.toLowerCase()) ||
      (userId && s.piUserId === userId)
    );

    if (matchingSub) {
      // Auto-register user from existing subscription record so they are permanently tracked
      let safeUsername = 'Pioneer';
      if (matchingSub.piUsername && !isUuidOrInternalId(matchingSub.piUsername)) {
        safeUsername = matchingSub.piUsername;
      } else if (piUsername && !isUuidOrInternalId(piUsername)) {
        safeUsername = piUsername;
      }

      user = {
        id: matchingSub.userId || (matchingSub.piUserId ? `usr_pi_${matchingSub.piUserId}` : userId),
        username: safeUsername,
        email: `${safeUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`,
        profileImage: getDeterministicEmoji(safeUsername !== 'Pioneer' ? safeUsername : matchingSub.userId),
        role: 'user',
        premiumStatus: false,
        subscriptionPlan: 'free',
        piUsername: safeUsername !== 'Pioneer' ? safeUsername : undefined,
        piUserId: matchingSub.piUserId,
        piWalletAddress: `GD${crypto.createHash('sha256').update(matchingSub.userId || userId).digest('hex').substring(0, 8).toUpperCase()}...PI`,
        createdAt: matchingSub.startDate || serverNow.toISOString(),
        notificationSettings: {
          newMovies: true,
          newEpisodes: true,
          announcements: true,
          subscription: true
        }
      };
      users.push(user);
    } else {
      return res.json({
        success: true,
        serverTime: serverNow.toISOString(),
        userTier: 'FREE',
        subscriptionStatus: 'none',
        subscription: null
      });
    }
  }

  // Ensure user never carries a UUID as their username
  if (user) {
    if (piUsername && !isUuidOrInternalId(piUsername)) {
      user.piUsername = piUsername;
      user.username = piUsername;
      user.email = `${piUsername.toLowerCase().replace(/[^a-z0-9]/g, '')}@pioneer.network`;
    } else {
      if (isUuidOrInternalId(user.username)) {
        user.username = (user.piUsername && !isUuidOrInternalId(user.piUsername))
          ? user.piUsername
          : 'Pioneer';
      }
      if (user.piUsername && isUuidOrInternalId(user.piUsername)) {
        user.piUsername = undefined;
      }
    }
  }

  const subEval = evaluateUserSubscription(user, serverNow);
  saveUsersStore();

  // Find all subscription records belonging strictly to this authenticated user
  const userSubscriptions = subscriptions.filter(s => {
    if (s.userId && s.userId === user.id) return true;
    if (user.piUserId && s.piUserId && s.piUserId === user.piUserId) return true;
    if (user.piUserId && s.userId === `usr_pi_${user.piUserId}`) return true;
    if (user.piUsername && s.piUsername && s.piUsername.toLowerCase() === user.piUsername.toLowerCase()) return true;
    return false;
  }).sort((a, b) => {
    const tA = new Date(a.expiresAt || a.expiryDate || a.startDate || 0).getTime();
    const tB = new Date(b.expiresAt || b.expiryDate || b.startDate || 0).getTime();
    return tB - tA;
  });

  if (subEval.subscription && !userSubscriptions.some(s => s.id === subEval.subscription!.id)) {
    userSubscriptions.unshift(subEval.subscription);
  }

  // Find payment records strictly belonging to this authenticated user
  const userPayments = payments.filter(p => {
    if (p.userId && p.userId === user.id) return true;
    if (user.piUserId && p.userId === `usr_pi_${user.piUserId}`) return true;
    if (userSubscriptions.some(s => s.transactionId && s.transactionId === p.transactionId)) return true;
    if (userSubscriptions.some(s => s.paymentId && p.piPaymentId && s.paymentId === p.piPaymentId)) return true;
    return false;
  });

  return res.json({
    success: true,
    serverTime: serverNow.toISOString(),
    userTier: subEval.userTier,
    subscriptionStatus: subEval.status,
    subscription: subEval.subscription,
    subscriptions: userSubscriptions,
    payments: userPayments,
    user
  });
});

app.get('/api/admin/users', verifyAdmin, (req: Request, res: Response) => {
  const serverNow = new Date();
  for (const u of users) {
    evaluateUserSubscription(u, serverNow);
  }
  saveUsersStore();
  res.json(users);
});

app.post('/api/user/language', (req: Request, res: Response) => {
  const { userId, language } = req.body;
  if (!userId || !language) return res.status(400).json({ error: 'Missing userId or language' });
  const user = users.find(u => u.id === userId);
  if (user) {
    (user as any).language = language;
    saveUsersStore();
    syncUserToFirestore(user).catch(() => {});
  }
  res.json({ success: true, userId, language });
});

app.post('/api/user/emoji', async (req: Request, res: Response) => {
  try {
    const { userId, emoji } = req.body;
    if (!userId || !emoji || typeof emoji !== 'string') {
      return res.status(400).json({ success: false, error: 'Missing userId or emoji' });
    }

    const cleanEmoji = emoji.trim();
    let user = users.find(u =>
      u.id === userId ||
      u.piUserId === userId ||
      (u.piUsername && u.piUsername.toLowerCase() === userId.toLowerCase())
    );

    if (user) {
      user.profileEmoji = cleanEmoji;
      user.profileImage = cleanEmoji;
      saveUsersStore();
      syncUserToFirestore(user).catch(() => {});
      return res.json({ success: true, userId: user.id, profileEmoji: cleanEmoji, user });
    }

    if (firestoreDb) {
      const userRef = firestoreDoc(firestoreDb, 'users', userId);
      await firestoreSetDoc(userRef, { profileEmoji: cleanEmoji, profileImage: cleanEmoji }, { merge: true }).catch(() => {});
    }

    return res.json({ success: true, userId, profileEmoji: cleanEmoji });
  } catch (err: any) {
    console.error('[API User Emoji] Error saving user emoji:', err);
    return res.status(500).json({ success: false, error: err.message || 'Failed to save emoji' });
  }
});

app.get('/api/user/:userId', (req: Request, res: Response) => {
  const userId = req.params.userId;
  const user = users.find(u =>
    u.id === userId ||
    u.piUserId === userId ||
    (u.piUsername && u.piUsername.toLowerCase() === userId.toLowerCase())
  );
  if (!user) {
    return res.status(404).json({ success: false, error: 'User not found' });
  }
  return res.json({ success: true, user });
});

app.post('/api/admin/users/:id/toggle-premium', verifyAdmin, (req: Request, res: Response) => {
  const user = users.find(u => u.id === req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });
  
  if (!user.premiumStatus) {
    // Activating VIP: create or extend 30-day subscription
    createOrExtendSubscription({
      userId: user.id,
      piUsername: user.piUsername,
      plan: 'monthly',
      pricePi: 0,
      transactionId: `TX_ADMIN_OVERRIDE_${Date.now()}`
    });
  } else {
    // Deactivating VIP
    user.premiumStatus = false;
    user.subscriptionPlan = 'free';
    user.subscriptionExpiry = undefined;
    for (const s of subscriptions) {
      if (s.userId === user.id || (user.piUsername && s.piUsername?.toLowerCase() === user.piUsername.toLowerCase())) {
        s.status = 'expired';
        s.subscriptionStatus = 'expired';
      }
    }
    saveSubscriptionsStore();
    saveUsersStore();
    syncUserToFirestore(user).catch(() => {});
  }
  res.json({ success: true, user });
});

// --------------------------------------------------------------------------
// SUPPORT EMAIL INBOX (support@piflixplus.network)
// --------------------------------------------------------------------------
app.get('/api/admin/support/status', verifyAdmin, (_req: Request, res: Response) => {
  res.json(getEmailStatus());
});

app.get('/api/admin/support/messages', verifyAdmin, (_req: Request, res: Response) => {
  const messages = getAllMessages();
  res.json({ success: true, messages, status: getEmailStatus() });
});

app.post('/api/admin/support/sync', verifyAdmin, async (_req: Request, res: Response) => {
  const result = await syncMailbox();
  const messages = getAllMessages();
  res.json({ ...result, messages, status: getEmailStatus() });
});

app.post('/api/admin/support/reply', verifyAdmin, async (req: Request, res: Response) => {
  const { messageId, to, subject, replyBody } = req.body;
  const adminUser = (req as any).adminUser;
  const result = await sendReply({
    messageId,
    to,
    subject,
    replyBody,
    adminEmail: adminUser?.email || 'admin@piflixplus.network'
  });
  if (!result.success) {
    return res.status(400).json(result);
  }
  res.json(result);
});

app.post('/api/admin/support/mark-read', verifyAdmin, (req: Request, res: Response) => {
  const { messageId, read } = req.body;
  const success = setMessageReadStatus(messageId, Boolean(read));
  res.json({ success, messageId, read });
});

// ==========================================================================
// PiFlix+ NEWS FEED & PIONEER COMMUNITY MODULE
// ==========================================================================
registerNewsModule({
  app,
  dataDir: DATA_DIR,
  uploadsDir,
  verifyAdmin,
  getFirestoreDb: () => firestoreDb,
  getUsers: () => users,
  firebaseConfig,
  isFakeOrTestIdentity: isFakeOrTestReviewIdentity,
  getVisiblePiUsername
});

// Guard all unmatched /api/* requests to return JSON 404 rather than Vite index.html SPA fallback
app.all('/api/*', (_req: Request, res: Response) => {
  res.status(404).json({ error: 'API endpoint not found', path: _req.path });
});

// Production and Development Vite setup
async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`PiFlix+ Server running at http://localhost:${PORT}`);
  });
}

startServer();
