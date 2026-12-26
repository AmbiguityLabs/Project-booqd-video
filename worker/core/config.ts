import type { Env } from '../types.ts';

export const MIN_TOPUP_BDT_DEFAULT = 50;
export const MAX_TOPUP_BDT = 50_000;
export const API_KEY_PREFIX = 'vk_live_';
export const API_KEY_RE = /^vk_live_[A-Za-z0-9]{32,64}$/;
export const MAX_ACTIVE_API_KEYS_PER_USER = 10;
export const MAX_VIDEO_BYTES = 500 * 1024 * 1024;          // 500 MB max streamed video size (configurable via MAX_VIDEO_MB)
export const MAX_BUFFERED_VIDEO_BYTES = 64 * 1024 * 1024;  // 64 MB fallback only if multipart upload API is unavailable
export const R2_MULTIPART_PART_BYTES = 8 * 1024 * 1024;    // 8 MiB R2 multipart chunk (>= 5 MiB R2 min, safe for 128 MB RAM)
export const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_INPUT_VIDEO_BYTES = 25 * 1024 * 1024;
export const MAX_INPUT_AUDIO_BYTES = 15 * 1024 * 1024;
export const MAX_UPLOADS_PER_MINUTE = 20;
export const MAX_UPLOADS_PER_HOUR = 100;
export const MAX_UPLOAD_BYTES_PER_HOUR = 250 * 1024 * 1024; // 250 MB/hr per account
export const MIN_CREDITS_PER_USD = 120_000;
export const MAX_CREDITS_PER_USD = 500_000;
export const INPUT_URL_TTL_SEC = 24 * 3600;
export const MAX_WEBHOOK_AGE_SEC = 300;
export const MAX_POLL_SUBREQUESTS = 38;

export const LEGACY_SAFE_MODELS = new Set(['kling-v4.5-preview']);

export function getMinTopupBdt(env: Env): number {
  const raw = env.MIN_TOPUP_BDT?.trim() || '';
  if (!raw || !/^\d+$/.test(raw)) return MIN_TOPUP_BDT_DEFAULT;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < MIN_TOPUP_BDT_DEFAULT || n > MAX_TOPUP_BDT) {
    return MIN_TOPUP_BDT_DEFAULT;
  }
  return n;
}

export function isMultiModelRpcEnabled(env: Env): boolean {
  return env.ENABLE_MULTI_MODEL_RPC === 'true';
}

export function isUsageReconciliationEnabled(env: Env): boolean {
  return env.ENABLE_USAGE_RECONCILIATION === 'true';
}

export function isDynamicGenerationsEnabled(env: Env): boolean {
  return env.ENABLE_DYNAMIC_GENERATIONS === 'true';
}

export function isNewGenerationsPaused(env: Env): boolean {
  return env.PAUSE_NEW_GENERATIONS === 'true';
}

export function isApiKeysEnabled(env: Env): boolean {
  return env.ENABLE_API_KEYS === 'true';
}

export function isModelEnabled(env: Env, modelId: string): boolean {
  if (env.ALLOW_ALL_MODELS === 'true' && isMultiModelRpcEnabled(env)) return true;
  return LEGACY_SAFE_MODELS.has(modelId);
}

export function getMaxVideoBytes(env: Env): number {
  const rawMb = Number(env.MAX_VIDEO_MB);
  if (Number.isFinite(rawMb) && rawMb >= 10 && rawMb <= 1000) {
    return Math.floor(rawMb * 1024 * 1024);
  }
  return MAX_VIDEO_BYTES;
}

export function computeCreditCost(estimatedUsd: number, env: Env): number | null {
  const rawRate = env.CREDITS_PER_USD?.trim() || '';
  const rate = Number(rawRate);
  if (!rawRate || !Number.isFinite(rate) || rate < MIN_CREDITS_PER_USD || rate > MAX_CREDITS_PER_USD) return null;
  if (!Number.isFinite(estimatedUsd) || estimatedUsd <= 0) return null;
  const cost = Math.ceil(Number((estimatedUsd * rate).toPrecision(12)));
  return Number.isSafeInteger(cost) && cost > 0 ? cost : null;
}

export const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const INPUT_MEDIA_EXTS = 'jpg|png|webp|mp4|mov|webm|mp3|wav|ogg|m4a';
export const INPUT_FILE_RE = new RegExp(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(${INPUT_MEDIA_EXTS})$`, 'i');
export const INPUT_KEY_RE = new RegExp(
  `^inputs\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(${INPUT_MEDIA_EXTS}))$`,
  'i',
);
export const INPUT_IMAGE_KEY_RE =
  /^inputs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp))$/i;
export const INPUT_VIDEO_KEY_RE =
  /^inputs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp4|mov|webm))$/i;
export const INPUT_AUDIO_KEY_RE =
  /^inputs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(mp3|wav|ogg|m4a))$/i;
export const BEARER_RE = /^Bearer\s+[A-Za-z0-9._-]+$/;
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const BEATAPI_TASK_ID_RE = /^task_[0-9A-Za-z]{32}$/;

export const ALLOWED_MFS = new Set(['BKASH', 'NAGAD', 'ROCKET']);

export const TERMINAL_FAIL_STATUSES = new Set([
  'failed',
  'cancelled',
  'canceled',
  'error',
  'expired',
  'timeout',
  'moderated',
  'nsfw',
]);

export const DEFAULT_VIDEO_HOST_SUFFIXES = [
  '.piapi.ai',
  '.theapi.app',
  '.beatapi.io',
  '.klingai.com',
  '.cloudfront.net',
  '.amazonaws.com',
  '.r2.cloudflarestorage.com',
  '.storage.googleapis.com',
];

export function getApiBaseUrl(env: Env): string {
  const candidate = env.API_BASE_URL?.trim() || 'https://video.boooqd.com';
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'https:') throw new Error('API_BASE_URL must be HTTPS');
  return parsed.origin;
}

/**
 * Supports BeatAPI global endpoint (https://api.beatapi.io/v1) and
 * Asia-optimized route (https://api-asia.beatapi.io/v1) via env.BEATAPI_BASE_URL.
 */
export function getBeatApiBaseUrl(env: Env): string {
  const raw = env.BEATAPI_BASE_URL?.trim() || 'https://api.beatapi.io/v1';
  const parsed = new URL(raw);
  if (parsed.protocol !== 'https:') throw new Error('BEATAPI_BASE_URL must be HTTPS');
  if (parsed.hostname !== 'api.beatapi.io' && parsed.hostname !== 'api-asia.beatapi.io') {
    throw new Error('BEATAPI_BASE_URL must point to api.beatapi.io or api-asia.beatapi.io');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export const MAX_BEATAPI_FILE_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_BEATAPI_FILE_OTHER_BYTES = 50 * 1024 * 1024;

export const FREE_TEXT_MODELS = new Set([
  'glm-5.3-flash-free',
  'deepseek-v4.1-flash-free',
  'hy4.1-flash-free',
  'kimi-k3.2-flash-free',
]);

export function isBeatApiExtrasEnabled(env: Env): boolean {
  return env.ENABLE_BEATAPI_EXTRAS === 'true';
}

export function getInputSigningSecret(env: Env): string {
  return env.INPUT_SIGNING_SECRET || env.VT_WEBHOOK_SECRET || '';
}

export function getDraftFinalUsdPerSec(model: string, resolution: string): number {
  if (model === 'kling-v4.5-preview') return 0.1576;
  if (model === 'seedance-2.5') {
    return resolution === '4K' ? 6.612759 / 8 : 3.869168 / 8;
  }
  return 0;
}

