import type { Env } from '../types.ts';
import {
  FREE_TEXT_MODELS,
  getBeatApiBaseUrl,
  isBeatApiExtrasEnabled,
} from './config.ts';
import { requireAuth, rpc } from './db.ts';
import { isPublicHttpsUrl, jsonResponse } from './http.ts';
import { resolveBeatApiCallbackUrl, verifyAdminKey } from './beatapi-platform.ts';
import { validateChatMessages } from './schema-validator.ts';

/**
 * Exposes all remaining BeatAPI APIs on the same BEATAPI_KEY with exact official validation:
 *  - POST /ai/moderations                    -> POST /v1/moderations
 *  - POST /ai/decisions                      -> POST /v1/decisions (jev-1.14 / jev-1.13; blocks retired *-free)
 *  - POST /ai/text                           -> POST /v1/chat/completions (free models allowlist for users; any model for admin)
 *  - POST /ai/images/tasks                   -> POST /v1/images/tasks (35 live models)
 *  - POST /ai/audios/tasks                   -> POST /v1/audios/tasks (8 live models)
 *  - POST /ai/workflows/ecommerce-video/tasks -> POST /v1/ecommerce-video/tasks
 *  - POST /ai/workflows/music-video/tasks    -> POST /v1/music-video/tasks
 *  - POST /ai/workflows/video-analysis/tasks -> POST /v1/video-analysis/tasks
 *  - POST /ai/effects/tasks                  -> POST /v1/effects/tasks
 *  - POST /ai/realtime/sessions              -> POST /v1/realtime/sessions (15|60|300s, 1-10 allowed_origins)
 *  - GET|DELETE /ai/realtime/sessions/:id    -> GET|DELETE /v1/realtime/sessions/:id
 *
 * Security model:
 *  - Admin callers presenting a valid DEPLOY_ADMIN_KEY may access all /ai/* routes.
 *  - Authenticated JWT users may ONLY call POST /ai/text with zero-cost FREE_TEXT_MODELS (*-free), rate-limited via hit_job_create.
 *  - All paid /ai/* routes and realtime sessions fail closed for non-admin users:
 *      * 403 extras_disabled when ENABLE_BEATAPI_EXTRAS !== "true"
 *      * 403 billing_required when ENABLE_BEATAPI_EXTRAS === "true" (prevents unbilled BeatAPI spend and
 *        cross-user realtime session read/delete until per-endpoint credit debiting and realtime_sessions ownership checks are wired).
 */

const VALID_DECISION_MODELS = new Set(['jev-1.14', 'jev-1.13']);
const VALID_REALTIME_DURATIONS = new Set([15, 60, 300]);
const VALID_QUESTION_TYPES = new Set(['noul', 'choice', 'score', 'box']);
const REALTIME_SESSION_ID_RE = /^realtime\/sessions\/([A-Za-z0-9_-]{1,128})$/;

function buildHeaders(env: Env, req: Request, includeIdempotency = false): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${env.BEATAPI_KEY}`,
    'Content-Type': 'application/json',
  };
  if (includeIdempotency) {
    const idem = req.headers.get('Idempotency-Key')?.trim() || '';
    if (idem && idem.length <= 255) headers['Idempotency-Key'] = idem;
  }
  return headers;
}

function attachCallbackUrl(body: Record<string, unknown>, env: Env): Record<string, unknown> {
  if (body.callback_url !== undefined) return body;
  const cb = resolveBeatApiCallbackUrl(env);
  return cb ? { ...body, callback_url: cb } : body;
}

function validateOptionalCallbackUrl(body: Record<string, unknown>): boolean {
  if (body.callback_url === undefined) return true;
  return isPublicHttpsUrl(body.callback_url) && String(body.callback_url).length <= 2048;
}

async function authorizeExtras(
  req: Request,
  env: Env,
  allowFreeUserWithoutFlag = false,
): Promise<{ ok: true; isAdmin: boolean; uid: string | null } | { ok: false; res: Response }> {
  const adminCheck = await verifyAdminKey(req, env);
  if (adminCheck.ok) {
    return { ok: true, isAdmin: true, uid: null };
  }

  const auth = await requireAuth(req, env, allowFreeUserWithoutFlag ? 'generate' : undefined);
  if (!auth.ok) {
    return { ok: false, res: jsonResponse(env, { error: auth.code, message: auth.message }, auth.status) };
  }
  const uid = auth.principal.userId;

  if (!allowFreeUserWithoutFlag) {
    if (!isBeatApiExtrasEnabled(env)) {
      return {
        ok: false,
        res: jsonResponse(
          env,
          {
            error: 'extras_disabled',
            message: 'This feature is currently disabled.',
          },
          403,
        ),
      };
    }

    // Never proxy paid BeatAPI endpoints or shared realtime session IDs for non-admin JWT users without
    // server-side credit charging and owner verification (see public.realtime_sessions in supabase/schema.sql).
    return {
      ok: false,
      res: jsonResponse(
        env,
        {
          error: 'billing_required',
          message: 'This feature requires an active billing plan or administrator access.',
        },
        403,
      ),
    };
  }

  const allowed = await rpc<boolean>(env, 'hit_job_create', { p_user: uid }).catch(() => false);
  if (!allowed) return { ok: false, res: jsonResponse(env, { error: 'rate_limited' }, 429) };

  return { ok: true, isAdmin: false, uid };
}

function validateUrlList(arr: unknown, min: number, max: number): string[] | null {
  if (!Array.isArray(arr) || arr.length < min || arr.length > max) return null;
  for (const item of arr) {
    if (!isPublicHttpsUrl(item)) return null;
  }
  return arr as string[];
}

export async function handleBeatApiExtras(req: Request, env: Env, subPath: string): Promise<Response> {
  const isFreeTextRoute = req.method === 'POST' && subPath === 'text';
  const auth = await authorizeExtras(req, env, isFreeTextRoute);
  if (!auth.ok) return auth.res;

  if (!env.BEATAPI_KEY) {
    return jsonResponse(env, { error: 'provider_config', message: 'This service is temporarily unavailable. Please try again shortly.' }, 500);
  }

  const base = getBeatApiBaseUrl(env);

  // 1) Moderation API (POST /v1/moderations) — $0.08/1M input tokens, output free
  if (req.method === 'POST' && subPath === 'moderations') {
    const body = (await req.json().catch(() => null)) as { input?: unknown; model?: unknown } | null;
    if (!body || body.input === undefined) {
      return jsonResponse(env, { error: 'input', message: 'input is required (string or array of text/image_url items)' }, 400);
    }
    if (Array.isArray(body.input)) {
      let imgCount = 0;
      for (const item of body.input) {
        if (item && typeof item === 'object' && (item as { type?: unknown }).type === 'image_url') {
          const url = ((item as { image_url?: { url?: unknown } }).image_url || {}).url;
          if (!isPublicHttpsUrl(url)) {
            return jsonResponse(env, { error: 'input', message: 'moderation image_url.url must be a public HTTPS URL' }, 400);
          }
          imgCount++;
        }
      }
      if (imgCount > 4) {
        return jsonResponse(env, { error: 'input', message: 'Moderation API accepts at most 4 images per request' }, 400);
      }
    } else if (typeof body.input !== 'string' || !body.input.trim()) {
      return jsonResponse(env, { error: 'input', message: 'input must be a non-empty string or array' }, 400);
    }
    const res = await fetch(`${base}/moderations`, {
      method: 'POST',
      headers: buildHeaders(env, req),
      body: JSON.stringify(body),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 2) Decisions API (POST /v1/decisions) — jev-1.14 / jev-1.13 ($0.0441/1M input tokens)
  if (req.method === 'POST' && subPath === 'decisions') {
    const body = (await req.json().catch(() => null)) as {
      model?: unknown;
      state?: unknown;
      questions?: unknown;
      images?: unknown;
    } | null;
    if (!body || typeof body.model !== 'string' || !VALID_DECISION_MODELS.has(body.model)) {
      return jsonResponse(
        env,
        { error: 'input', message: 'model must be "jev-1.14" or "jev-1.13" (*-free JEV models were retired on 2026-11-05)' },
        400,
      );
    }
    if (body.state === undefined || body.state === null) {
      return jsonResponse(env, { error: 'input', message: 'state is required' }, 400);
    }
    if (!Array.isArray(body.questions) || body.questions.length === 0) {
      return jsonResponse(env, { error: 'input', message: 'questions must be a non-empty array' }, 400);
    }
    for (const q of body.questions) {
      const qType = q && typeof q === 'object' ? String((q as { type?: unknown }).type || '') : '';
      if (!VALID_QUESTION_TYPES.has(qType)) {
        return jsonResponse(env, { error: 'input', message: 'each question type must be noul, choice, score, or box' }, 400);
      }
    }
    if (body.images !== undefined && !validateUrlList(body.images, 1, 10)) {
      return jsonResponse(env, { error: 'input', message: 'images must be 1-10 public HTTPS URLs' }, 400);
    }
    const res = await fetch(`${base}/decisions`, {
      method: 'POST',
      headers: buildHeaders(env, req),
      body: JSON.stringify(body),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 3) Text API (POST /v1/chat/completions) — strictly allowlists the 4 *-free models for non-admin users
  if (req.method === 'POST' && subPath === 'text') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages) || body.messages.length === 0) {
      return jsonResponse(env, { error: 'input', message: 'model and non-empty messages array are required' }, 400);
    }
    if (!auth.isAdmin && !FREE_TEXT_MODELS.has(body.model)) {
      return jsonResponse(
        env,
        {
          error: 'model_disabled',
          message: `Only free text models (${Array.from(FREE_TEXT_MODELS).join(', ')}) are available for standard accounts.`,
        },
        403,
      );
    }
    if (body.stream === true) {
      return jsonResponse(env, { error: 'input', message: 'stream=true is not enabled on this proxy; omit stream' }, 400);
    }
    const msgCheck = validateChatMessages(body.messages);
    if (!msgCheck.ok) {
      return jsonResponse(env, { error: msgCheck.error, message: msgCheck.message }, 400);
    }
    const outboundPayload: Record<string, unknown> = {
      model: body.model,
      messages: msgCheck.value,
      stream: false,
    };
    if (body.temperature !== undefined) {
      if (typeof body.temperature !== 'number' || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2) {
        return jsonResponse(env, { error: 'input', message: 'temperature must be a number between 0 and 2' }, 400);
      }
      outboundPayload.temperature = body.temperature;
    }
    if (body.top_p !== undefined) {
      if (typeof body.top_p !== 'number' || !Number.isFinite(body.top_p) || body.top_p <= 0 || body.top_p > 1) {
        return jsonResponse(env, { error: 'input', message: 'top_p must be a number in (0, 1]' }, 400);
      }
      outboundPayload.top_p = body.top_p;
    }
    const HARD_CAP_FREE_MAX_TOKENS = 4096;
    if (body.max_tokens !== undefined) {
      if (typeof body.max_tokens !== 'number' || !Number.isInteger(body.max_tokens) || body.max_tokens < 1) {
        return jsonResponse(env, { error: 'input', message: 'max_tokens must be a positive integer' }, 400);
      }
      outboundPayload.max_tokens = Math.min(body.max_tokens, HARD_CAP_FREE_MAX_TOKENS);
    }
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: buildHeaders(env, req),
      body: JSON.stringify(outboundPayload),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 4) Image API (POST /v1/images/tasks)
  if (req.method === 'POST' && subPath === 'images/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.model !== 'string' || !body.model.trim()) {
      return jsonResponse(env, { error: 'input', message: 'model is required for /v1/images/tasks' }, 400);
    }
    if (body.callback_url !== undefined && (!isPublicHttpsUrl(body.callback_url) || String(body.callback_url).length > 2048)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/images/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 5) Audio API (POST /v1/audios/tasks)
  if (req.method === 'POST' && subPath === 'audios/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.model !== 'string' || !body.model.trim()) {
      return jsonResponse(env, { error: 'input', message: 'model is required for /v1/audios/tasks' }, 400);
    }
    if (body.callback_url !== undefined && (!isPublicHttpsUrl(body.callback_url) || String(body.callback_url).length > 2048)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/audios/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 6) Workflow: Ecommerce Video (POST /v1/ecommerce-video/tasks)
  if (req.method === 'POST' && subPath === 'workflows/ecommerce-video/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !validateUrlList(body.images, 1, 7)) {
      return jsonResponse(env, { error: 'input', message: 'images must be 1-7 public HTTPS URLs' }, 400);
    }
    if (typeof body.duration !== 'number' || !Number.isInteger(body.duration) || body.duration < 10 || body.duration > 60) {
      return jsonResponse(env, { error: 'input', message: 'duration must be integer 10-60' }, 400);
    }
    if (!validateOptionalCallbackUrl(body)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/ecommerce-video/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 7) Workflow: Music Video (POST /v1/music-video/tasks)
  if (req.method === 'POST' && subPath === 'workflows/music-video/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !isPublicHttpsUrl(body.audio_url)) {
      return jsonResponse(env, { error: 'input', message: 'audio_url must be a public HTTPS URL' }, 400);
    }
    if (body.images !== undefined && !validateUrlList(body.images, 1, 20)) {
      return jsonResponse(env, { error: 'input', message: 'images must be public HTTPS URLs' }, 400);
    }
    if (!validateOptionalCallbackUrl(body)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/music-video/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 8) Workflow: Video Analysis (POST /v1/video-analysis/tasks)
  if (req.method === 'POST' && subPath === 'workflows/video-analysis/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || !isPublicHttpsUrl(body.video_url)) {
      return jsonResponse(env, { error: 'input', message: 'video_url must be a public HTTPS URL' }, 400);
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
      return jsonResponse(env, { error: 'input', message: 'prompt is required' }, 400);
    }
    if (!validateOptionalCallbackUrl(body)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/video-analysis/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 9) Effect API (POST /v1/effects/tasks)
  if (req.method === 'POST' && subPath === 'effects/tasks') {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse(env, { error: 'input', message: 'JSON object body required' }, 400);
    }
    if (!validateOptionalCallbackUrl(body)) {
      return jsonResponse(env, { error: 'input', message: 'callback_url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/effects/tasks`, {
      method: 'POST',
      headers: buildHeaders(env, req, true),
      body: JSON.stringify(attachCallbackUrl(body, env)),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  // 10) Realtime API (POST/GET/DELETE /v1/realtime/sessions) — admin-only until per-user billing & ownership lookup exist.
  if (req.method === 'POST' && subPath === 'realtime/sessions') {
    const body = (await req.json().catch(() => null)) as {
      max_duration_seconds?: unknown;
      allowed_origins?: unknown;
      metadata?: unknown;
    } | null;
    if (!body || typeof body.max_duration_seconds !== 'number' || !VALID_REALTIME_DURATIONS.has(body.max_duration_seconds)) {
      return jsonResponse(env, { error: 'input', message: 'max_duration_seconds must be 15, 60, or 300' }, 400);
    }
    if (!Array.isArray(body.allowed_origins) || body.allowed_origins.length < 1 || body.allowed_origins.length > 10) {
      return jsonResponse(env, { error: 'input', message: 'allowed_origins must contain 1-10 exact origins' }, 400);
    }
    for (const origin of body.allowed_origins) {
      if (typeof origin !== 'string' || !/^https?:\/\/[^/\s]+$/i.test(origin)) {
        return jsonResponse(env, { error: 'input', message: 'each allowed_origins item must be an exact origin URL' }, 400);
      }
    }
    const res = await fetch(`${base}/realtime/sessions`, {
      method: 'POST',
      headers: buildHeaders(env, req),
      body: JSON.stringify(body),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status, { 'Cache-Control': 'no-store' });
  }

  const rtMatch = subPath.match(REALTIME_SESSION_ID_RE);
  if (rtMatch && (req.method === 'GET' || req.method === 'DELETE')) {
    const res = await fetch(`${base}/realtime/sessions/${encodeURIComponent(rtMatch[1])}`, {
      method: req.method,
      headers: buildHeaders(env, req),
    });
    return jsonResponse(env, await res.json().catch(() => null), res.status, { 'Cache-Control': 'no-store' });
  }

  return jsonResponse(env, { error: 'not_found' }, 404);
}
