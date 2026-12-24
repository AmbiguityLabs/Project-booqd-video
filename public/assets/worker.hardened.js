// Hardened Cloudflare Worker (based on worker__12__b3f635dc.js)
// API Base URL: https://video.boooqd.com
// Required Secrets: SUPABASE_URL, SERVICE_KEY, VT_SECRET_KEY, VT_WEBHOOK_SECRET, SITE_URL, PIAPI_KEY, BEATAPI_KEY
// Optional Env:
//   API_BASE_URL              — public HTTPS Worker origin for signed input frame URLs (default https://video.boooqd.com)
//   INPUT_SIGNING_SECRET      — dedicated HMAC secret for /inputs/:uid/:file URLs (falls back to VT_WEBHOOK_SECRET)
//   ALLOWED_VIDEO_HOSTS       — comma-separated CDN hostnames/suffixes for provider video downloads
//   REQUIRE_WEBHOOK_TIMESTAMP — set "true" ONLY if VerifyTaka includes & signs X-VerifyTaka-Timestamp
//   USE_FAIL_ORDER_RPC        — set "true" after adding fail_order(p_order, p_reason) RPC in Supabase
// 480p = PiAPI (kling 4.5-preview), 1080p = BeatAPI (kling-v4.5-preview) | R2: VIDEOS | Cron: * * * * *
// আগে harden.sql ও harden-i2v.sql চালাতে হবে | 1 credit = ৳1 = 1000 unit

const MAX_TOPUP_BDT = 50000;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024; // 25 MB streaming limit
const MAX_BUFFERED_VIDEO_BYTES = 15 * 1024 * 1024; // Tighter cap only if Content-Length is missing
const MAX_INPUT_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB per input frame (JPEG/PNG/WebP)
const INPUT_URL_TTL_SEC = 24 * 3600; // 24h signed URL window for provider fetch & retries
const MAX_WEBHOOK_AGE_SEC = 300; // 5 minutes replay window
const MAX_POLL_SUBREQUESTS = 38; // Safe margin below Workers Free 50-subrequest limit

const STRICT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INPUT_FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp)$/i;
const INPUT_KEY_RE = /^inputs\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp))$/i;
const BEARER_RE = /^Bearer\s+[A-Za-z0-9._-]+$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ALLOWED_MFS = new Set(['BKASH', 'NAGAD', 'ROCKET']);
// Verified supported aspect ratios on BOTH BeatAPI kling-v4.5-preview & PiAPI 4.5-preview (no auto/adaptive on BeatAPI)
const ALLOWED_ASPECT_RATIOS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
const TERMINAL_FAIL_STATUSES = new Set([
  'failed',
  'cancelled',
  'canceled',
  'error',
  'expired',
  'timeout',
  'moderated',
  'nsfw',
]);

// Default allowed CDN domains for video downloads; override/extend via env.ALLOWED_VIDEO_HOSTS
const DEFAULT_VIDEO_HOST_SUFFIXES = [
  '.piapi.ai',
  '.beatapi.io',
  '.klingai.com',
  '.cloudfront.net',
  '.amazonaws.com',
  '.r2.cloudflarestorage.com',
  '.storage.googleapis.com',
];

function corsHeaders(env, extraHeaders = {}) {
  return {
    'Access-Control-Allow-Origin': env.SITE_URL,
    'Access-Control-Allow-Methods': 'GET, POST, HEAD, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, Range',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges',
    Vary: 'Origin',
    ...extraHeaders,
  };
}

function json(env, data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(env, extraHeaders),
    },
  });
}

function createSubrequestCounter(limit = MAX_POLL_SUBREQUESTS) {
  let count = 0;
  return {
    get count() {
      return count;
    },
    hasBudget(needed = 1) {
      return count + needed <= limit;
    },
    take(n = 1) {
      count += n;
    },
  };
}

function isPrivateOrBlockedHost(hostname) {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    lower === 'localhost' ||
    lower === '0.0.0.0' ||
    lower === '::' ||
    lower === '::1' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.internal') ||
    lower.endsWith('.local') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  if (/^127\./.test(lower) || /^10\./.test(lower) || /^169\.254\./.test(lower) || /^192\.168\./.test(lower)) {
    return true;
  }
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(lower)) {
    return true;
  }
  if (/^(fc|fd|fe80)/i.test(lower)) {
    return true;
  }
  return false;
}

function isAllowedVideoUrl(rawUrl, env) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (isPrivateOrBlockedHost(parsed.hostname)) return false;

  const host = parsed.hostname.toLowerCase();
  const custom = typeof env.ALLOWED_VIDEO_HOSTS === 'string' && env.ALLOWED_VIDEO_HOSTS.trim()
    ? env.ALLOWED_VIDEO_HOSTS.split(',').map(h => h.trim().toLowerCase()).filter(Boolean)
    : DEFAULT_VIDEO_HOST_SUFFIXES;

  return custom.some(rule => {
    if (rule.startsWith('.')) {
      return host.endsWith(rule) || host === rule.slice(1);
    }
    return host === rule;
  });
}

// Zero-copy streaming into R2 using FixedLengthStream when Content-Length is known.
// Falls back to a stricter bounded buffer ONLY if the upstream omits Content-Length.
async function streamVideoToR2(env, key, videoResponse) {
  const rawLen = videoResponse.headers.get('Content-Length');
  const declaredLen = rawLen !== null ? Number(rawLen) : NaN;

  if (Number.isInteger(declaredLen) && declaredLen > 0) {
    if (declaredLen > MAX_VIDEO_BYTES) {
      await videoResponse.body?.cancel?.().catch(() => {});
      throw new Error(`media_too_large:${declaredLen}`);
    }

    if (typeof FixedLengthStream === 'function' && videoResponse.body) {
      const { readable, writable } = new FixedLengthStream(declaredLen);
      const pipePromise = videoResponse.body.pipeTo(writable);
      const putPromise = env.VIDEOS.put(key, readable, {
        httpMetadata: { contentType: 'video/mp4' },
      });
      await Promise.all([pipePromise, putPromise]);
      return;
    }

    // Fallback if runtime lacks FixedLengthStream
    await env.VIDEOS.put(key, videoResponse.body, {
      httpMetadata: { contentType: 'video/mp4' },
    });
    return;
  }

  // No valid Content-Length: enforce stricter single-pass limit before R2.put()
  const reader = videoResponse.body?.getReader();
  if (!reader) throw new Error('empty_video_body');

  const chunks = [];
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
  const blob = new Blob(chunks, { type: 'video/mp4' });
  chunks.length = 0;
  await env.VIDEOS.put(key, blob, { httpMetadata: { contentType: 'video/mp4' } });
}

async function db(env, path, init = {}, budget = null) {
  if (budget) budget.take(1);
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SERVICE_KEY,
      Authorization: `Bearer ${env.SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  const text = await r.text();
  if (!r.ok) {
    const route = path.split('?')[0];
    throw new Error(`${route}: HTTP ${r.status} ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
}

const rpc = (env, fn, args, budget = null) =>
  db(env, `rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) }, budget);

const patchJobs = (env, filter, body, budget = null) =>
  db(
    env,
    `jobs?${filter}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(body),
    },
    budget,
  );

const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();

async function userId(req, env) {
  const auth = req.headers.get('Authorization')?.trim() || '';
  if (!BEARER_RE.test(auth)) return null;
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SERVICE_KEY, Authorization: auth },
  });
  if (!r.ok) return null;
  const data = await r.json().catch(() => null);
  return typeof data?.id === 'string' && STRICT_UUID_RE.test(data.id) ? data.id : null;
}

async function validSignature(raw, sig, secret) {
  if (!secret || !/^[0-9a-f]{64}$/i.test(sig || '')) return false;
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
  const bytes = Uint8Array.from(sig.match(/../g), h => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', key, bytes, raw);
}

function getApiBaseUrl(env) {
  const candidate = typeof env.API_BASE_URL === 'string' && env.API_BASE_URL.trim()
    ? env.API_BASE_URL.trim()
    : 'https://video.boooqd.com';
  const parsed = new URL(candidate);
  if (parsed.protocol !== 'https:') throw new Error('API_BASE_URL must be HTTPS');
  return parsed.origin;
}

function getInputSigningSecret(env) {
  return env.INPUT_SIGNING_SECRET || env.VT_WEBHOOK_SECRET || '';
}

function detectImageFormat(bytes) {
  if (bytes.byteLength < 12) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }
  return null;
}

async function signInputFrameToken(env, key, expiresAtSec) {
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
  return Array.from(mac, b => b.toString(16).padStart(2, '0')).join('');
}

async function buildSignedInputUrl(env, key, baseTimestampMs) {
  const exp = Math.floor(baseTimestampMs / 1000) + INPUT_URL_TTL_SEC;
  const sig = await signInputFrameToken(env, key, exp);
  const origin = getApiBaseUrl(env);
  return `${origin}/${key}?exp=${exp}&sig=${sig}`;
}

async function uploadInputFrame(req, env) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);

  const declaredLen = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_INPUT_IMAGE_BYTES + 65536) {
    return json(env, { error: 'image_too_large' }, 413);
  }

  let rawBuffer;
  const ct = (req.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file.arrayBuffer !== 'function') {
      return json(env, { error: 'missing_file' }, 400);
    }
    if (file.size > MAX_INPUT_IMAGE_BYTES) {
      return json(env, { error: 'image_too_large' }, 413);
    }
    rawBuffer = await file.arrayBuffer();
  } else {
    rawBuffer = await req.arrayBuffer();
  }

  if (rawBuffer.byteLength === 0 || rawBuffer.byteLength > MAX_INPUT_IMAGE_BYTES) {
    return json(env, { error: rawBuffer.byteLength === 0 ? 'empty_file' : 'image_too_large' }, rawBuffer.byteLength === 0 ? 400 : 413);
  }

  const bytes = new Uint8Array(rawBuffer);
  const fmt = detectImageFormat(bytes);
  if (!fmt) {
    return json(env, { error: 'unsupported_image_type' }, 400);
  }

  const key = `inputs/${uid}/${crypto.randomUUID()}.${fmt.ext}`;
  await env.VIDEOS.put(key, bytes, { httpMetadata: { contentType: fmt.mime } });
  const url = await buildSignedInputUrl(env, key, Date.now());
  return json(env, { key, url, mime: fmt.mime, size: bytes.byteLength });
}

async function serveInputFrame(req, env, uid, file) {
  if (!STRICT_UUID_RE.test(uid) || !INPUT_FILE_RE.test(file)) {
    return json(env, { error: 'not_found' }, 404);
  }
  const parsedUrl = new URL(req.url);
  const expRaw = parsedUrl.searchParams.get('exp') || '';
  const sig = parsedUrl.searchParams.get('sig') || '';
  const exp = Number(expRaw);
  if (!/^\d+$/.test(expRaw) || !Number.isSafeInteger(exp) || exp < Math.floor(Date.now() / 1000)) {
    return json(env, { error: 'expired' }, 403);
  }
  const key = `inputs/${uid}/${file}`;
  const secret = getInputSigningSecret(env);
  const msg = new TextEncoder().encode(`frame-url:v1:${key}:${exp}`);
  if (!await validSignature(msg, sig, secret)) {
    return json(env, { error: 'forbidden' }, 403);
  }

  const ext = file.split('.').pop().toLowerCase();
  const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const head = await env.VIDEOS.head(key);
  if (!head) return json(env, { error: 'not_found' }, 404);

  const headers = {
    'Content-Type': mime,
    'Content-Length': String(head.size),
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  };
  if (req.method === 'HEAD') return new Response(null, { status: 200, headers });
  const obj = await env.VIDEOS.get(key);
  if (!obj) return json(env, { error: 'not_found' }, 404);
  return new Response(obj.body, { status: 200, headers });
}

// Keep order mutations strictly inside RPC layer (no raw table PATCH).
// Only invokes fail_order RPC when env.USE_FAIL_ORDER_RPC === 'true'.
async function markOrderFailedIfEnabled(env, orderId, reason) {
  if (env.USE_FAIL_ORDER_RPC !== 'true') return;
  try {
    await rpc(env, 'fail_order', { p_order: orderId, p_reason: reason });
  } catch (err) {
    console.log('fail_order skipped', orderId, reason, err instanceof Error ? err.message : String(err));
  }
}

async function topup(req, env) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);

  const payload = await req.json().catch(() => null);
  const amount = payload?.amount;
  if (!Number.isInteger(amount) || amount < 50 || amount > MAX_TOPUP_BDT) {
    return json(env, { error: 'amount' }, 400);
  }

  if (!await rpc(env, 'hit_topup', { p_user: uid })) {
    return json(env, { error: 'rate_limited' }, 429);
  }

  const orderId = await rpc(env, 'create_order', { p_user: uid, p_bdt: amount });
  let r;
  try {
    r = await fetch('https://vtapi.byzo.cc/v1/checkout/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': env.VT_SECRET_KEY },
      body: JSON.stringify({
        amount,
        merchant_order_id: orderId,
        success_url: `${env.SITE_URL}/wallet`,
        expires_in_seconds: 3600,
      }),
    });
  } catch (err) {
    console.log('checkout network error', orderId, err instanceof Error ? err.message : String(err));
    await markOrderFailedIfEnabled(env, orderId, 'network_error');
    return json(env, { error: 'checkout' }, 502);
  }

  if (!r.ok) {
    const errText = await r.text().catch(() => '');
    console.log('checkout failed', orderId, r.status, errText.slice(0, 200));
    await markOrderFailedIfEnabled(env, orderId, `http_${r.status}`);
    return json(env, { error: 'checkout' }, 502);
  }

  const session = await r.json().catch(() => null);
  if (!session?.checkout_url || typeof session.checkout_url !== 'string') {
    console.log('no checkout_url; fields:', session && typeof session === 'object' ? Object.keys(session).join(',') : 'none');
    await markOrderFailedIfEnabled(env, orderId, 'missing_checkout_url');
    return json(env, { error: 'checkout' }, 502);
  }

  try {
    const checkoutParsed = new URL(session.checkout_url);
    if (checkoutParsed.protocol !== 'https:') {
      throw new Error('non_https_checkout_url');
    }
  } catch {
    await markOrderFailedIfEnabled(env, orderId, 'invalid_checkout_url');
    return json(env, { error: 'checkout' }, 502);
  }

  return json(env, { url: session.checkout_url });
}

// একই trx + কারণ দুবার জমা হয় না
async function saveReviewSafe(env, e, reason) {
  try {
    const orderId = typeof e?.merchant_order_id === 'string' && STRICT_UUID_RE.test(e.merchant_order_id)
      ? e.merchant_order_id
      : null;
    const trxId = typeof e?.txn_id === 'string' ? e.txn_id.slice(0, 128) : null;
    const amount = Number.isInteger(e?.amount) ? e.amount : null;

    await db(env, 'payment_reviews?on_conflict=trx_id,reason', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ order_id: orderId, trx_id: trxId, amount, reason }),
    });
  } catch (err) {
    console.log('saveReview failed', reason, err instanceof Error ? err.message : String(err));
  }
}

async function webhook(req, env) {
  const raw = await req.arrayBuffer();
  const sig = req.headers.get('X-VerifyTaka-Signature');
  if (!await validSignature(raw, sig, env.VT_WEBHOOK_SECRET)) {
    const hasSig = Boolean(sig);
    const hasAltSig = Boolean(req.headers.get('x-signature'));
    console.log('bad webhook signature', { hasSig, hasAltSig, sigLen: sig ? sig.length : 0 });
    return json(env, { error: 'signature' }, 401);
  }

  // Only make X-VerifyTaka-Timestamp mandatory when VerifyTaka sends & signs it (REQUIRE_WEBHOOK_TIMESTAMP="true").
  // Replay idempotency is strictly enforced by DB settle_order (FOR UPDATE) + add_credit (topups.trx_id).
  const tsHeader = req.headers.get('X-VerifyTaka-Timestamp');
  if (env.REQUIRE_WEBHOOK_TIMESTAMP === 'true' && !tsHeader) {
    console.log('missing required webhook timestamp');
    return json(env, { error: 'missing_timestamp' }, 401);
  }
  if (tsHeader) {
    const tsSec = Number(tsHeader);
    if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > MAX_WEBHOOK_AGE_SEC) {
      console.log('stale webhook timestamp rejected');
      return json(env, { error: 'stale_timestamp' }, 401);
    }
  }

  let e;
  try {
    e = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return json(env, { error: 'invalid_json' }, 400);
  }
  if (!e || typeof e !== 'object' || Array.isArray(e)) {
    return json(env, { error: 'invalid_payload' }, 400);
  }

  console.log('webhook fields:', Object.keys(e).join(','));
  if (e.event === 'payment.underpaid') {
    await saveReviewSafe(env, e, 'underpaid');
    return json(env, { ignored: true });
  }
  if (e.event !== 'payment.verified') return json(env, { ignored: true });

  if (
    typeof e.merchant_order_id !== 'string' ||
    !STRICT_UUID_RE.test(e.merchant_order_id) ||
    typeof e.txn_id !== 'string' ||
    !e.txn_id.trim() ||
    !Number.isInteger(e.amount) ||
    e.amount < 50 ||
    e.amount > MAX_TOPUP_BDT
  ) {
    await saveReviewSafe(env, e, 'invalid_fields');
    return json(env, { error: 'invalid_fields' }, 400);
  }

  if (e.crypto_payment === true) {
    await saveReviewSafe(env, e, 'crypto');
    return json(env, { ignored: true });
  }

  const mfsType = typeof e.mfs_type === 'string' ? e.mfs_type.trim().toUpperCase() : '';
  const badMethod = e.verification_method !== undefined && e.verification_method !== 'trxid';
  if (badMethod || !ALLOWED_MFS.has(mfsType)) {
    await saveReviewSafe(env, e, 'method');
    return json(env, { ignored: true });
  }

  try {
    await rpc(env, 'settle_order', {
      p_order: e.merchant_order_id,
      p_trx: e.txn_id.trim(),
      p_bdt: e.amount,
    });
  } catch (err) {
    console.log('settle_order failed', e.merchant_order_id, err instanceof Error ? err.message : String(err));
    await saveReviewSafe(env, e, 'settle_failed');
    return json(env, { error: 'settle_failed' }, 500);
  }

  return json(env, { ok: true });
}

const piapi = (env, path = '', init = {}, budget = null) => {
  if (budget) budget.take(1);
  return fetch(`https://api.piapi.ai/api/v1/task${path}`, {
    ...init,
    headers: { 'X-API-Key': env.PIAPI_KEY, 'Content-Type': 'application/json' },
  });
};

const beat = (env, path, init = {}, budget = null) => {
  if (budget) budget.take(1);
  return fetch(`https://api.beatapi.io/v1${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${env.BEATAPI_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
};

// IMPORTANT: Never auto-refund on ambiguous 500/502/504 or network timeouts!
// A gateway timeout can happen AFTER the upstream provider accepted & started rendering the video.
// Only auto-refund on definite rejection codes; leave ambiguous outcomes in 'sending' for manual review.
async function sendJob(env, job, retry = false, budget = null) {
  if (!retry && !await rpc(env, 'claim_job', { p_job: job.id }, budget)) return;
  const hd = job.resolution === '1080p';
  const aspectRatio = ALLOWED_ASPECT_RATIOS.has(job.aspect_ratio) ? job.aspect_ratio : '16:9';
  const generateAudio = job.generate_audio !== false;

  // Use job.created_at deterministically so signed frame URLs stay byte-identical on BeatAPI Idempotency-Key retries
  const parsedCreatedMs = typeof job.created_at === 'string' ? Date.parse(job.created_at) : NaN;
  const signBaseMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : Date.now();
  const startUrl = job.start_image_key ? await buildSignedInputUrl(env, job.start_image_key, signBaseMs) : null;
  const endUrl = job.start_image_key && job.end_image_key
    ? await buildSignedInputUrl(env, job.end_image_key, signBaseMs)
    : null;

  let r;
  try {
    if (hd) {
      // Verified BeatAPI contract: https://beatapi.io/docs/api-reference/video-api/kling-v4-5-preview
      // images: [first] or [first, last]. NEVER send task_type, seed, or reference_* fields.
      const images = [startUrl, endUrl].filter(Boolean);
      const beatBody = {
        model: 'kling-v4.5-preview',
        prompt: job.prompt,
        duration: job.seconds,
        aspect_ratio: aspectRatio,
        resolution: '1080p',
        generate_audio: generateAudio,
      };
      if (images.length > 0) beatBody.images = images;

      r = await beat(
        env,
        '/videos/tasks',
        {
          method: 'POST',
          headers: { 'Idempotency-Key': job.id },
          body: JSON.stringify(beatBody),
        },
        budget,
      );
    } else {
      // Verified PiAPI kling 4.5-preview contract:
      // NEVER send negative_prompt or enable_audio on 4.5-preview (error 10003).
      const piInput = {
        version: '4.5-preview',
        prompt: job.prompt,
        duration: job.seconds,
        mode: 'std',
        aspect_ratio: aspectRatio,
      };
      if (startUrl) piInput.image_url = startUrl;
      if (endUrl) piInput.image_tail_url = endUrl;

      r = await piapi(
        env,
        '',
        {
          method: 'POST',
          body: JSON.stringify({
            model: 'kling',
            task_type: startUrl ? 'image_to_video' : 'text_to_video',
            input: piInput,
            config: { service_mode: 'public' },
          }),
        },
        budget,
      );
    }
  } catch (err) {
    console.log('provider send network error', job.id, err instanceof Error ? err.message : String(err));
    await patchJobs(
      env,
      `id=eq.${job.id}&review_reason=is.null`,
      { review_reason: 'send_network_error' },
      budget,
    ).catch(() => {});
    return;
  }

  const d = await r.json().catch(() => null);
  const task = hd ? d?.data?.id : d?.data?.task_id;
  // Definite unaccepted rejections ONLY (409/500/502/504 intentionally excluded to prevent free-video double-spend)
  const rejected = [400, 401, 402, 403, 404, 422, 429, ...(hd ? [410, 503] : [])];

  if (r.ok && typeof task === 'string' && task.length > 0) {
    await rpc(env, 'set_task', { p_job: job.id, p_task: task }, budget);
  } else if (!retry && rejected.includes(r.status)) {
    console.log('rejected', job.id, r.status, JSON.stringify(d)?.slice(0, 300));
    await rpc(env, 'fail_job', { p_job: job.id }, budget);
  } else {
    console.log('ambiguous send result (manual review)', job.id, r.status, JSON.stringify(d)?.slice(0, 300));
    await patchJobs(
      env,
      `id=eq.${job.id}&review_reason=is.null`,
      { review_reason: 'send_unknown' },
      budget,
    ).catch(() => {});
  }
}

async function createJob(req, env) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);

  if (!await rpc(env, 'hit_job_create', { p_user: uid })) {
    return json(env, { error: 'rate_limited' }, 429);
  }

  const b = await req.json().catch(() => null);
  const prompt = typeof b?.prompt === 'string' ? b.prompt.trim() : '';
  const seconds = b?.seconds;
  const resolution = b?.resolution;
  const key = b?.key;
  const aspectRatio = b?.aspect_ratio === undefined ? '16:9' : b.aspect_ratio;
  const generateAudio = b?.generate_audio === undefined ? true : b.generate_audio;
  const startImageKey = typeof b?.start_image_key === 'string' && b.start_image_key.trim()
    ? b.start_image_key.trim()
    : null;
  const endImageKey = typeof b?.end_image_key === 'string' && b.end_image_key.trim()
    ? b.end_image_key.trim()
    : null;

  if (
    !prompt ||
    prompt.length > 2500 ||
    !Number.isInteger(seconds) ||
    !['480p', '1080p'].includes(resolution) ||
    seconds < (resolution === '1080p' ? 4 : 3) ||
    seconds > 45 ||
    typeof key !== 'string' ||
    !IDEMPOTENCY_KEY_RE.test(key) ||
    typeof aspectRatio !== 'string' ||
    !ALLOWED_ASPECT_RATIOS.has(aspectRatio) ||
    typeof generateAudio !== 'boolean'
  ) {
    return json(env, { error: 'input' }, 400);
  }

  if (endImageKey && !startImageKey) {
    return json(env, { error: 'start_image_required' }, 400);
  }

  for (const imgKey of [startImageKey, endImageKey].filter(Boolean)) {
    const m = imgKey.match(INPUT_KEY_RE);
    if (!m || m[1].toLowerCase() !== uid.toLowerCase()) {
      return json(env, { error: 'invalid_image_key' }, 400);
    }
    const exists = await env.VIDEOS.head(imgKey);
    if (!exists) {
      return json(env, { error: 'image_not_found' }, 400);
    }
  }

  const mode = startImageKey ? (endImageKey ? 'first_last' : 'i2v') : 't2v';

  let id;
  try {
    id = await rpc(env, 'create_job', {
      p_user: uid,
      p_key: key,
      p_prompt: prompt,
      p_seconds: seconds,
      p_res: resolution,
      p_mode: mode,
      p_aspect_ratio: aspectRatio,
      p_start_image_key: startImageKey,
      p_end_image_key: endImageKey,
      p_generate_audio: generateAudio,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    const code = ['no_balance', 'key_reused'].find(c => msg.includes(c));
    if (!code) throw err;
    return json(env, { error: code }, 400);
  }

  const [createdRow] = await db(env, `jobs?id=eq.${id}&select=created_at`).catch(() => []);
  await sendJob(env, {
    id,
    prompt,
    seconds,
    resolution,
    mode,
    aspect_ratio: aspectRatio,
    start_image_key: startImageKey,
    end_image_key: endImageKey,
    generate_audio: generateAudio,
    created_at: createdRow?.created_at || new Date().toISOString(),
  }).catch(err => console.log('send', id, err instanceof Error ? err.message : String(err)));

  return json(env, { id });
}

function parseSingleByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || !rangeHeader.startsWith('bytes=')) return null;
  const match = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return null;

  let start;
  let end;
  if (startStr === '') {
    const suffix = Number(endStr);
    if (!Number.isInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    end = endStr ? Math.min(Number(endStr), totalSize - 1) : totalSize - 1;
  }

  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > end || start >= totalSize) {
    return { invalid: true };
  }
  return { offset: start, length: end - start + 1, start, end };
}

async function readJob(req, env, kind, id) {
  if (!STRICT_UUID_RE.test(id)) return json(env, { error: 'invalid_id' }, 400);
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);

  const [job] = await db(
    env,
    `jobs?id=eq.${id}&user_id=eq.${uid}&select=id,status,video_key,cost,review_reason`,
  );
  if (!job) return json(env, { error: 'not_found' }, 404);

  if (kind === 'jobs') {
    const { review_reason, ...rest } = job;
    return json(env, { ...rest, review: Boolean(review_reason) });
  }

  if (job.status !== 'done' || typeof job.video_key !== 'string' || !job.video_key.startsWith(`${uid}/`)) {
    return json(env, { error: 'not_ready' }, 404);
  }

  const head = await env.VIDEOS.head(job.video_key);
  if (!head) return json(env, { error: 'not_ready' }, 404);

  const baseHeaders = corsHeaders(env, {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': 'inline; filename="video.mp4"',
  });

  if (req.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(head.size) },
    });
  }

  const rangeSpec = parseSingleByteRange(req.headers.get('Range'), head.size);
  if (rangeSpec?.invalid) {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${head.size}` },
    });
  }

  if (rangeSpec) {
    const slice = await env.VIDEOS.get(job.video_key, {
      range: { offset: rangeSpec.offset, length: rangeSpec.length },
    });
    if (!slice) return json(env, { error: 'not_ready' }, 404);
    return new Response(slice.body, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(rangeSpec.length),
        'Content-Range': `bytes ${rangeSpec.start}-${rangeSpec.end}/${head.size}`,
      },
    });
  }

  const file = await env.VIDEOS.get(job.video_key);
  if (!file) return json(env, { error: 'not_ready' }, 404);

  return new Response(file.body, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(head.size) },
  });
}

async function flag(env, status, minutes, reason, budget) {
  try {
    const rows = await patchJobs(
      env,
      `status=eq.${status}&status_at=lt.${ago(minutes)}&review_reason=is.null&select=id`,
      { review_reason: reason },
      budget,
    );
    if (rows?.length) console.log('REVIEW', reason, rows.map(j => j.id).join(','));
  } catch (err) {
    console.log('flag failed', reason, err instanceof Error ? err.message : String(err));
  }
}

// Used for stuck 1080p BeatAPI retries (protected by BeatAPI Idempotency-Key: job.id)
// Queued jobs are protected from double-submission by atomic claim_job() RPC.
async function nextBatch(env, filter, limit, budget) {
  if (!budget.hasBudget(2)) return [];
  const jobs = await db(
    env,
    `jobs?${filter}&order=last_checked_at.asc.nullsfirst&limit=${limit}` +
      '&select=id,user_id,prompt,seconds,resolution,provider_task_id,mode,aspect_ratio,start_image_key,end_image_key,generate_audio,created_at',
    {},
    budget,
  );
  if (jobs?.length) {
    await patchJobs(
      env,
      `id=in.(${jobs.map(j => j.id).join(',')})&select=id`,
      { last_checked_at: new Date().toISOString() },
      budget,
    );
  }
  return jobs || [];
}

async function check(env, j, budget) {
  if (!budget.hasBudget(4)) return;
  const hd = j.resolution === '1080p';
  const r = hd
    ? await beat(env, `/tasks/${encodeURIComponent(j.provider_task_id)}`, {}, budget)
    : await piapi(env, `/${encodeURIComponent(j.provider_task_id)}`, {}, budget);
  if (!r.ok) {
    console.log('status check failed', j.id, r.status);
    return;
  }

  const payload = await r.json().catch(() => null);
  const t = payload?.data;
  const status = String(t?.status || '').toLowerCase();

  if (TERMINAL_FAIL_STATUSES.has(status)) {
    console.log('provider terminal failure', j.id, status);
    await rpc(env, 'fail_job', { p_job: j.id }, budget);
    return;
  }

  const url = hd ? (t?.output?.url || t?.output?.media?.[0]?.url) : t?.output?.video;
  if (status !== (hd ? 'succeeded' : 'completed') || typeof url !== 'string' || !url) return;

  if (!isAllowedVideoUrl(url, env)) {
    console.log('blocked disallowed video URL', j.id);
    await patchJobs(
      env,
      `id=eq.${j.id}&review_reason=is.null`,
      { review_reason: 'invalid_provider_url' },
      budget,
    ).catch(() => {});
    return;
  }

  budget.take(1);
  const video = await fetch(url, { redirect: 'manual' });
  if (video.status >= 300 && video.status < 400) {
    console.log('blocked provider video redirect', j.id, video.status);
    await patchJobs(
      env,
      `id=eq.${j.id}&review_reason=is.null`,
      { review_reason: 'provider_redirect' },
      budget,
    ).catch(() => {});
    return;
  }
  if (!video.ok) {
    console.log('download failed', j.id, video.status);
    return;
  }

  const contentType = (video.headers.get('Content-Type') || '').toLowerCase();
  if (!contentType.startsWith('video/') && !contentType.startsWith('application/octet-stream')) {
    console.log('rejected non-video content-type', j.id, contentType);
    await patchJobs(
      env,
      `id=eq.${j.id}&review_reason=is.null`,
      { review_reason: 'invalid_media_type' },
      budget,
    ).catch(() => {});
    return;
  }

  const key = `${j.user_id}/${j.id}.mp4`;
  try {
    await streamVideoToR2(env, key, video);
  } catch (err) {
    console.log('video stream rejected', j.id, err instanceof Error ? err.message : String(err));
    await patchJobs(
      env,
      `id=eq.${j.id}&review_reason=is.null`,
      { review_reason: 'media_too_large' },
      budget,
    ).catch(() => {});
    return;
  }

  await rpc(env, 'finish_job', { p_job: j.id, p_video_key: key }, budget);
}

// Conservative batch sizes + explicit budget guard for Workers Free 50-subrequest limit
async function poll(env) {
  const budget = createSubrequestCounter(MAX_POLL_SUBREQUESTS);

  await flag(env, 'sending', 15, 'send_unknown', budget);
  await flag(env, 'running', 60, 'timeout', budget);

  try {
    const running = await rpc(env, 'claim_running_batch', { p_limit: 4 }, budget);
    for (const j of running || []) {
      if (!budget.hasBudget(4)) break;
      await check(env, j, budget).catch(err =>
        console.log('poll', j.id, err instanceof Error ? err.message : String(err)),
      );
    }
  } catch (err) {
    console.log('running batch failed', err instanceof Error ? err.message : String(err));
  }

  try {
    const stuck = `status=eq.sending&resolution=eq.1080p&status_at=lt.${ago(2)}&created_at=gt.${ago(23 * 60)}`;
    for (const j of await nextBatch(env, stuck, 1, budget)) {
      if (!budget.hasBudget(3)) break;
      await sendJob(env, j, true, budget).catch(err =>
        console.log('resend', j.id, err instanceof Error ? err.message : String(err)),
      );
    }
  } catch (err) {
    console.log('stuck batch failed', err instanceof Error ? err.message : String(err));
  }

  try {
    if (budget.hasBudget(4)) {
      const queued = await db(
        env,
        `jobs?status=eq.queued&created_at=lt.${ago(2)}&select=id,prompt,seconds,resolution,mode,aspect_ratio,start_image_key,end_image_key,generate_audio,created_at&order=created_at&limit=1`,
        {},
        budget,
      );
      for (const j of queued || []) {
        if (!budget.hasBudget(4)) break;
        await sendJob(env, j, false, budget).catch(err =>
          console.log('send', j.id, err instanceof Error ? err.message : String(err)),
        );
      }
    }
  } catch (err) {
    console.log('queued batch failed', err instanceof Error ? err.message : String(err));
  }

  console.log('poll complete; subrequests used:', budget.count);
}

export default {
  async scheduled(_event, env) {
    await poll(env);
  },
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === 'OPTIONS') return json(env, {});
      if (req.method === 'POST' && pathname === '/topup') return await topup(req, env);
      if (req.method === 'POST' && pathname === '/webhook/verifytaka') return await webhook(req, env);
      if (req.method === 'POST' && pathname === '/uploads') return await uploadInputFrame(req, env);
      if (req.method === 'POST' && pathname === '/jobs') return await createJob(req, env);
      const inputMatch = pathname.match(/^\/inputs\/([0-9a-f-]{36})\/([0-9a-f-]{36}\.(?:jpg|png|webp))$/i);
      if ((req.method === 'GET' || req.method === 'HEAD') && inputMatch) {
        return await serveInputFrame(req, env, inputMatch[1], inputMatch[2]);
      }
      const m = pathname.match(/^\/(jobs|videos)\/([0-9a-f-]{36})$/i);
      if ((req.method === 'GET' || req.method === 'HEAD') && m) {
        return await readJob(req, env, m[1], m[2]);
      }
      return json(env, { error: 'not_found' }, 404);
    } catch (err) {
      console.log('unhandled worker error', err instanceof Error ? err.message : String(err));
      return json(env, { error: 'server' }, 500);
    }
  },
};
