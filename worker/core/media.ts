import type { Env } from '../types.ts';
import {
  INPUT_FILE_RE,
  INPUT_URL_TTL_SEC,
  MAX_BUFFERED_VIDEO_BYTES,
  MAX_INPUT_IMAGE_BYTES,
  STRICT_UUID_RE,
  getApiBaseUrl,
  getInputSigningSecret,
  getMaxVideoBytes,
} from './config.ts';
import { authenticatedUserId } from './db.ts';
import { jsonResponse, validHmacHex } from './http.ts';

declare const FixedLengthStream:
  | (new (length: number) => { readable: ReadableStream<Uint8Array>; writable: WritableStream<Uint8Array> })
  | undefined;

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

export async function handleUploadInputFrame(req: Request, env: Env): Promise<Response> {
  const uid = await authenticatedUserId(req, env);
  if (!uid) return jsonResponse(env, { error: 'login' }, 401);

  const declaredLen = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_INPUT_IMAGE_BYTES + 65_536) {
    return jsonResponse(env, { error: 'image_too_large' }, 413);
  }

  let rawBuffer: ArrayBuffer;
  const ct = (req.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') {
      return jsonResponse(env, { error: 'missing_file' }, 400);
    }
    if (file.size > MAX_INPUT_IMAGE_BYTES) {
      return jsonResponse(env, { error: 'image_too_large' }, 413);
    }
    rawBuffer = await file.arrayBuffer();
  } else {
    rawBuffer = await req.arrayBuffer();
  }

  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_INPUT_IMAGE_BYTES) {
    return jsonResponse(
      env,
      { error: rawBuffer.byteLength === 0 ? 'empty_file' : 'image_too_large' },
      rawBuffer.byteLength === 0 ? 400 : 413,
    );
  }

  const bytes = new Uint8Array(rawBuffer);
  const fmt = detectImageFormat(bytes);
  if (!fmt) return jsonResponse(env, { error: 'unsupported_image_type' }, 400);

  const key = `inputs/${uid}/${crypto.randomUUID()}.${fmt.ext}`;
  await env.VIDEOS.put(key, bytes, { httpMetadata: { contentType: fmt.mime } });
  const url = await buildSignedInputUrl(env, key, Date.now());
  return jsonResponse(env, { key, url, mime: fmt.mime, size: bytes.byteLength });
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
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const head = await env.VIDEOS.head(key);
  if (!head) return jsonResponse(env, { error: 'not_found' }, 404);

  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Content-Length': String(head.size),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.method === 'HEAD') return new Response(null, { status: 200, headers });

  const obj = await env.VIDEOS.get(key);
  if (!obj) return jsonResponse(env, { error: 'not_found' }, 404);
  return new Response(obj.body, { status: 200, headers });
}

export async function streamVideoToR2(env: Env, key: string, videoResponse: Response): Promise<void> {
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
        env.VIDEOS.put(key, readable, { httpMetadata: { contentType: 'video/mp4' } }),
      ]);
      return;
    }
    await env.VIDEOS.put(key, videoResponse.body, { httpMetadata: { contentType: 'video/mp4' } });
    return;
  }

  const reader = videoResponse.body?.getReader();
  if (!reader) throw new Error('empty_video_body');

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BUFFERED_VIDEO_BYTES) {
      await reader.cancel().catch(() => {});
      chunks.length = 0;
      throw new Error(`media_too_large_unbounded:${total}`);
    }
    chunks.push(value);
  }
  if (total === 0) throw new Error('empty_video_body');

  await env.VIDEOS.put(key, new Blob(chunks as BlobPart[], { type: 'video/mp4' }), {
    httpMetadata: { contentType: 'video/mp4' },
  });
}
