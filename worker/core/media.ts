import type { Env } from '../types.ts';
import {
  INPUT_FILE_RE,
  INPUT_URL_TTL_SEC,
  MAX_BUFFERED_VIDEO_BYTES,
  MAX_INPUT_AUDIO_BYTES,
  MAX_INPUT_IMAGE_BYTES,
  MAX_INPUT_VIDEO_BYTES,
  MAX_UPLOAD_BYTES_PER_HOUR,
  MAX_UPLOADS_PER_HOUR,
  MAX_UPLOADS_PER_MINUTE,
  R2_MULTIPART_PART_BYTES,
  STRICT_UUID_RE,
  getApiBaseUrl,
  getInputSigningSecret,
  getMaxVideoBytes,
} from './config.ts';
import { requireAuth, rpc } from './db.ts';
import { jsonResponse, parseSingleByteRange, validHmacHex } from './http.ts';

declare const FixedLengthStream:
  | (new (length: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> })
  | undefined;

export type MediaKind = 'image' | 'video' | 'audio';

export interface DetectedMedia {
  kind: MediaKind;
  ext: string;
  mime: string;
}

const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  m4a: 'audio/mp4',
};

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  let out = '';
  for (let i = start; i < end && i < bytes.byteLength; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

export function detectImageFormat(bytes: Uint8Array): { ext: string; mime: string } | null {
  if (bytes.byteLength < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

export function detectMediaFormat(bytes: Uint8Array): DetectedMedia | null {
  const img = detectImageFormat(bytes);
  if (img) return { kind: 'image', ...img };
  if (bytes.byteLength < 12) return null;

  // ISO Base Media File Format (MP4, MOV, M4A)
  if (asciiSlice(bytes, 4, 8) === 'ftyp') {
    const brand = asciiSlice(bytes, 8, 12).toLowerCase();
    if (brand === 'qt  ') {
      return { kind: 'video', ext: 'mov', mime: 'video/quicktime' };
    }
    if (brand.startsWith('m4a') || brand.startsWith('m4b')) {
      return { kind: 'audio', ext: 'm4a', mime: 'audio/mp4' };
    }
    return { kind: 'video', ext: 'mp4', mime: 'video/mp4' };
  }

  // WebM / EBML
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return { kind: 'video', ext: 'webm', mime: 'video/webm' };
  }

  // WAV (RIFF....WAVE)
  if (asciiSlice(bytes, 0, 4) === 'RIFF' && asciiSlice(bytes, 8, 12) === 'WAVE') {
    return { kind: 'audio', ext: 'wav', mime: 'audio/wav' };
  }

  // OGG
  if (asciiSlice(bytes, 0, 4) === 'OggS') {
    return { kind: 'audio', ext: 'ogg', mime: 'audio/ogg' };
  }

  // MP3 (ID3 tag or MPEG frame sync)
  if (
    asciiSlice(bytes, 0, 3) === 'ID3' ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0)
  ) {
    return { kind: 'audio', ext: 'mp3', mime: 'audio/mpeg' };
  }

  return null;
}

export function getMaxInputBytes(kind: MediaKind): number {
  if (kind === 'video') return MAX_INPUT_VIDEO_BYTES;
  if (kind === 'audio') return MAX_INPUT_AUDIO_BYTES;
  return MAX_INPUT_IMAGE_BYTES;
}

export function getMimeByExt(ext: string | undefined): string {
  return MIME_BY_EXT[(ext || '').toLowerCase()] || 'application/octet-stream';
}

async function signInputFrameToken(env: Env, key: string, expiresAtSec: number): Promise<string> {
  const secret = getInputSigningSecret(env);
  if (!secret) throw new Error('missing_input_signing_secret');
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = new TextEncoder().encode(`frame-url:v1:${key}:${expiresAtSec}`);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, message));
  return Array.from(mac, (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function buildSignedInputUrl(env: Env, key: string, baseTimestampMs: number): Promise<string> {
  const exp = Math.floor(baseTimestampMs / 1000) + INPUT_URL_TTL_SEC;
  const sig = await signInputFrameToken(env, key, exp);
  return `${getApiBaseUrl(env)}/${key}?exp=${exp}&sig=${sig}`;
}

const UPLOAD_LOG = new Map<string, number[]>();

export function checkUploadRateLimit(uid: string, nowMs = Date.now()): boolean {
  const hourAgo = nowMs - 3600_000;
  const minuteAgo = nowMs - 60_000;

  if (UPLOAD_LOG.size > 1000) {
    for (const [k, ts] of UPLOAD_LOG) {
      const kept = ts.filter((t) => t > hourAgo);
      if (kept.length === 0) UPLOAD_LOG.delete(k);
      else UPLOAD_LOG.set(k, kept);
    }
  }

  const recent = (UPLOAD_LOG.get(uid) || []).filter((t) => t > hourAgo);
  const lastMinuteCount = recent.filter((t) => t > minuteAgo).length;
  if (lastMinuteCount >= MAX_UPLOADS_PER_MINUTE || recent.length >= MAX_UPLOADS_PER_HOUR) {
    UPLOAD_LOG.set(uid, recent);
    return false;
  }

  recent.push(nowMs);
  UPLOAD_LOG.set(uid, recent);
  return true;
}

export async function handleUploadInputFrame(req: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(req, env, 'generate');
  if (!auth.ok) return jsonResponse(env, { error: auth.code, message: auth.message }, auth.status);
  const uid = auth.principal.userId;

  if (!checkUploadRateLimit(uid)) {
    return jsonResponse(
      env,
      { error: 'rate_limited', message: `Upload limit exceeded (max ${MAX_UPLOADS_PER_MINUTE}/min, ${MAX_UPLOADS_PER_HOUR}/hr).` },
      429,
    );
  }

  const hardUploadCap = Math.max(MAX_INPUT_IMAGE_BYTES, MAX_INPUT_VIDEO_BYTES, MAX_INPUT_AUDIO_BYTES);
  const declaredLen = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declaredLen) && declaredLen > hardUploadCap + 128_000) {
    return jsonResponse(env, { error: 'media_too_large' }, 413);
  }

  let rawBuffer: ArrayBuffer;
  const ct = (req.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') {
      return jsonResponse(env, { error: 'missing_file' }, 400);
    }
    if (file.size > hardUploadCap) {
      return jsonResponse(env, { error: 'media_too_large' }, 413);
    }
    rawBuffer = await file.arrayBuffer();
  } else {
    rawBuffer = await req.arrayBuffer();
  }

  if (rawBuffer.byteLength === 0) {
    return jsonResponse(env, { error: 'empty_file' }, 400);
  }
  if (rawBuffer.byteLength > hardUploadCap) {
    return jsonResponse(env, { error: 'media_too_large' }, 413);
  }

  const bytes = new Uint8Array(rawBuffer);
  const fmt = detectMediaFormat(bytes);
  if (!fmt) return jsonResponse(env, { error: 'unsupported_media_type' }, 400);

  const maxForKind = getMaxInputBytes(fmt.kind);
  if (bytes.byteLength > maxForKind) {
    return jsonResponse(
      env,
      { error: fmt.kind === 'image' ? 'image_too_large' : 'media_too_large' },
      413,
    );
  }

  const allowedByQuota = await rpc<boolean>(env, 'hit_upload', {
    p_user: uid,
    p_bytes: bytes.byteLength,
    p_max_per_min: MAX_UPLOADS_PER_MINUTE,
    p_max_per_hr: MAX_UPLOADS_PER_HOUR,
    p_max_bytes_hr: MAX_UPLOAD_BYTES_PER_HOUR,
  });
  if (!allowedByQuota) {
    return jsonResponse(
      env,
      {
        error: 'rate_limited',
        message: `Upload quota exceeded (max ${MAX_UPLOADS_PER_MINUTE}/min, ${MAX_UPLOADS_PER_HOUR}/hr, ${Math.round(MAX_UPLOAD_BYTES_PER_HOUR / (1024 * 1024))} MB/hr).`,
      },
      429,
    );
  }

  const key = `inputs/${uid}/${crypto.randomUUID()}.${fmt.ext}`;
  await env.VIDEOS.put(key, bytes, { httpMetadata: { contentType: fmt.mime } });
  const url = await buildSignedInputUrl(env, key, Date.now());
  return jsonResponse(env, { key, url, mime: fmt.mime, kind: fmt.kind, size: bytes.byteLength });
}

export async function handleServeInputFrame(req: Request, env: Env, uid: string, file: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(uid) || !INPUT_FILE_RE.test(file)) {
    return jsonResponse(env, { error: 'not_found' }, 404);
  }
  const parsedUrl = new URL(req.url);
  const expRaw = parsedUrl.searchParams.get('exp') || '';
  const sig = parsedUrl.searchParams.get('sig') || '';
  const exp = Number(expRaw);
  if (!/^\d+$/.test(expRaw) || !Number.isSafeInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
    return jsonResponse(env, { error: 'expired' }, 403);
  }

  const key = `inputs/${uid}/${file}`;
  const msg = new TextEncoder().encode(`frame-url:v1:${key}:${exp}`);
  if (!(await validHmacHex(msg, sig, getInputSigningSecret(env)))) {
    return jsonResponse(env, { error: 'forbidden' }, 403);
  }

  const ext = file.split('.').pop()?.toLowerCase();
  const mime = getMimeByExt(ext);
  const head = await env.VIDEOS.head(key);
  if (!head) return jsonResponse(env, { error: 'not_found' }, 404);

  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(head.size) } });
  }

  const rangeSpec = parseSingleByteRange(req.headers.get('Range'), head.size);
  if (rangeSpec?.invalid) {
    return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${head.size}` } });
  }
  if (rangeSpec) {
    const slice = await env.VIDEOS.get(key, {
      range: { offset: rangeSpec.offset, length: rangeSpec.length },
    });
    if (!slice) return jsonResponse(env, { error: 'not_found' }, 404);
    return new Response(slice.body, {
      status: 206,
      headers: {
        ...headers,
        'Content-Length': String(rangeSpec.length),
        'Content-Range': `bytes ${rangeSpec.start}-${rangeSpec.end}/${head.size}`,
      },
    });
  }

  const obj = await env.VIDEOS.get(key);
  if (!obj) return jsonResponse(env, { error: 'not_found' }, 404);
  return new Response(obj.body, { status: 200, headers: { ...headers, 'Content-Length': String(head.size) } });
}

export async function streamVideoToR2(
  env: Env,
  key: string,
  videoResponse: Response,
  contentType = 'video/mp4',
): Promise<void> {
  const rawLen = videoResponse.headers.get('Content-Length');
  const declaredLen = rawLen !== null ? Number(rawLen) : NaN;

  const maxVideoBytes = getMaxVideoBytes(env);
  if (Number.isInteger(declaredLen) && declaredLen > 0) {
    if (declaredLen > maxVideoBytes) {
      await videoResponse.body?.cancel?.().catch(() => {});
      throw new Error(`media_too_large:${declaredLen}`);
    }
    if (typeof FixedLengthStream === 'function' && videoResponse.body) {
      const { readable, writable } = new FixedLengthStream(declaredLen);
      await Promise.all([
        videoResponse.body.pipeTo(writable),
        env.VIDEOS.put(key, readable, { httpMetadata: { contentType } }),
      ]);
      return;
    }
    await env.VIDEOS.put(key, videoResponse.body, { httpMetadata: { contentType } });
    return;
  }

  const reader = videoResponse.body?.getReader();
  if (!reader) throw new Error('empty_video_body');

  // When Content-Length is absent, stream via R2 Multipart Upload (8 MiB parts) so 4K/long videos
  // up to maxVideoBytes succeed without exhausting the 128 MB Worker memory limit.
  if (typeof env.VIDEOS.createMultipartUpload === 'function') {
    const upload = await env.VIDEOS.createMultipartUpload(key, { httpMetadata: { contentType } });
    const parts: { partNumber: number; etag: string }[] = [];
    let partNumber = 1;
    let total = 0;
    let pending: Uint8Array[] = [];
    let pendingBytes = 0;

    const flushPart = async (): Promise<void> => {
      if (pendingBytes === 0) return;
      const merged = pending.length === 1 ? pending[0] : new Uint8Array(pendingBytes);
      if (pending.length > 1) {
        let offset = 0;
        for (const chunk of pending) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      pending = [];
      pendingBytes = 0;
      const uploaded = await upload.uploadPart(partNumber++, merged);
      parts.push(uploaded);
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        total += value.byteLength;
        if (total > maxVideoBytes) {
          throw new Error(`media_too_large_unbounded:${total}`);
        }
        pending.push(value);
        pendingBytes += value.byteLength;
        if (pendingBytes >= R2_MULTIPART_PART_BYTES) {
          await flushPart();
        }
      }
      if (total === 0) {
        throw new Error('empty_video_body');
      }
      await flushPart();
      await upload.complete(parts);
      return;
    } catch (err) {
      await reader.cancel().catch(() => {});
      await upload.abort().catch(() => {});
      throw err;
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > Math.min(maxVideoBytes, MAX_BUFFERED_VIDEO_BYTES)) {
      await reader.cancel().catch(() => {});
      chunks.length = 0;
      throw new Error(`media_too_large_unbounded:${total}`);
    }
    chunks.push(value);
  }
  if (total === 0) throw new Error('empty_video_body');

  await env.VIDEOS.put(key, new Blob(chunks as BlobPart[], { type: contentType }), {
    httpMetadata: { contentType },
  });
}

export async function saveLastFrameToR2(
  env: Env,
  userId: string,
  jobId: string,
  imageResponse: Response,
): Promise<string | null> {
  const buf = await imageResponse.arrayBuffer();
  if (buf.byteLength === 0 || buf.byteLength > MAX_INPUT_IMAGE_BYTES) return null;
  const bytes = new Uint8Array(buf);
  const fmt = detectImageFormat(bytes);
  if (!fmt) return null;
  const key = `inputs/${userId}/${jobId}.${fmt.ext}`;
  await env.VIDEOS.put(key, bytes, { httpMetadata: { contentType: fmt.mime } });
  return key;
}
