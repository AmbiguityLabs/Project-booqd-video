import type { BeatApiUsage, Env, JobRow, SubrequestBudget } from '../types.ts';
import {
  BEATAPI_TASK_ID_RE,
  MAX_BEATAPI_FILE_OTHER_BYTES,
  MAX_BEATAPI_FILE_VIDEO_BYTES,
  MAX_WEBHOOK_AGE_SEC,
  STRICT_UUID_RE,
  TERMINAL_FAIL_STATUSES,
  computeCreditCost,
  getBeatApiBaseUrl,
  isMultiModelRpcEnabled,
  isUsageReconciliationEnabled,
} from './config.ts';
import { db, patchJobs, requireAuth, rpc } from './db.ts';
import { isAllowedVideoUrl, isPublicHttpsUrl, jsonResponse, validHmacHex } from './http.ts';
import { detectMediaFormat, saveLastFrameToR2, streamVideoToR2 } from './media.ts';

const CATALOG_CACHE_TTL_MS = 5 * 60_000;
const VALID_USAGE_PERIODS = new Set(['24h', '7d', '30d', 'all']);
const VALID_MEDIA_TYPES = new Set(['video', 'image', 'audio']);
const VALID_TASK_STATUSES = new Set(['queued', 'processing', 'succeeded', 'failed']);

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const catalogCache = new Map<string, CacheEntry<unknown>>();
const seenWebhookEvents = new Map<string, number>();

function readNum(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function extractBeatApiUsage(raw: unknown): BeatApiUsage {
  const u = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    credits_reserved: readNum(u.credits_reserved),
    credits_charged: readNum(u.credits_charged),
    credits_settled: readNum(u.credits_settled),
    credits_refunded: readNum(u.credits_refunded),
    billable_duration_seconds: readNum(u.billable_duration_seconds),
  };
}

export interface UsageReconciliation {
  actualUsd: number | null;
  actualCredits: number | null;
  refundCredits: number;
  undercharged: boolean;
  billableSeconds: number | null;
}

/**
 * Reconciles BeatAPI's authoritative task `usage` against the credits reserved at job creation.
 * - Prefers `credits_settled` (> 0), falling back to `credits_charged` (> 0).
 * - Never trusts negative/non-finite numbers or computes credits when CREDITS_PER_USD is invalid.
 * - Flags `undercharged` when BeatAPI charged more than reserved (never debits user silently).
 * - Computes `refundCredits` strictly capped below `job.cost` so a completed job always costs >= 1 credit.
 */
export function computeUsageReconciliation(
  job: Pick<JobRow, 'cost'>,
  usage: BeatApiUsage,
  env: Env,
  opts: { requireMultiModelFlag?: boolean } = {},
): UsageReconciliation {
  const settled = usage.credits_settled !== null && usage.credits_settled > 0 ? usage.credits_settled : null;
  const charged = usage.credits_charged !== null && usage.credits_charged > 0 ? usage.credits_charged : null;
  const actualUsd = settled ?? charged;
  const billableSeconds =
    usage.billable_duration_seconds !== null && usage.billable_duration_seconds > 0
      ? usage.billable_duration_seconds
      : null;

  if (actualUsd === null) {
    return { actualUsd: null, actualCredits: null, refundCredits: 0, undercharged: false, billableSeconds };
  }

  const requireFlag = opts.requireMultiModelFlag !== false;
  const actualCredits = computeCreditCost(actualUsd, env);
  if (
    (requireFlag && !isMultiModelRpcEnabled(env)) ||
    actualCredits === null ||
    typeof job.cost !== 'number' ||
    !Number.isInteger(job.cost) ||
    job.cost <= 0
  ) {
    return { actualUsd, actualCredits, refundCredits: 0, undercharged: false, billableSeconds };
  }

  if (job.cost > actualCredits) {
    const refundCredits = Math.min(job.cost - actualCredits, Math.max(0, job.cost - 1));
    return { actualUsd, actualCredits, refundCredits, undercharged: false, billableSeconds };
  }
  if (actualCredits > job.cost) {
    return { actualUsd, actualCredits, refundCredits: 0, undercharged: true, billableSeconds };
  }
  return { actualUsd, actualCredits, refundCredits: 0, undercharged: false, billableSeconds };
}

export function resolveBeatApiCallbackUrl(env: Env): string | null {
  const candidate = env.BEATAPI_CALLBACK_URL?.trim() || '';
  if (!candidate || candidate.length > 2048 || !isPublicHttpsUrl(candidate)) return null;
  return candidate;
}

export async function verifyAdminKey(req: Request, env: Env): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const configured = env.DEPLOY_ADMIN_KEY?.trim() || '';
  if (!configured) {
    return { ok: false, status: 503, error: 'admin_disabled' };
  }
  const authHeader = req.headers.get('Authorization')?.trim() || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const provided = bearer || req.headers.get('X-Deploy-Key')?.trim() || '';
  if (!provided) {
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(configured)),
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
  ]);
  const ab = new Uint8Array(a);
  const bb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i];
  return diff === 0 ? { ok: true } : { ok: false, status: 401, error: 'unauthorized' };
}

export async function completeBeatApiTask(
  env: Env,
  j: JobRow,
  taskData: {
    status?: unknown;
    output?: {
      url?: unknown;
      video?: unknown;
      video_url?: unknown;
      media?: { type?: unknown; url?: unknown; mime_type?: unknown }[];
    };
    usage?: unknown;
  },
  budget: SubrequestBudget | null,
): Promise<{
  action: 'done' | 'failed' | 'pending' | 'review';
  usage: BeatApiUsage;
  actual_usd?: number | null;
  refunded_credits?: number;
  undercharged?: boolean;
  reason?: string;
}> {
  const usage = extractBeatApiUsage(taskData?.usage);
  const status = String(taskData?.status || '').toLowerCase();

  if (TERMINAL_FAIL_STATUSES.has(status)) {
    const settledUsd =
      typeof usage.credits_settled === 'number' && usage.credits_settled > 0
        ? usage.credits_settled
        : typeof usage.credits_charged === 'number' && usage.credits_charged > 0
          ? usage.credits_charged
          : 0;
    if (settledUsd > 0 && isMultiModelRpcEnabled(env)) {
      const chargedCredits = computeCreditCost(settledUsd, env);
      if (chargedCredits !== null && chargedCredits > 0) {
        console.log('Video task failed with partial/moderation charge', j.id, status, settledUsd, chargedCredits);
        try {
          const partialRefund = await rpc<number>(
            env,
            'fail_job_partial',
            { p_job: j.id, p_charged_credits: chargedCredits, p_actual_usd: settledUsd },
            budget,
          );
          return {
            action: 'failed',
            usage,
            actual_usd: settledUsd,
            refunded_credits: typeof partialRefund === 'number' && partialRefund > 0 ? partialRefund : 0,
          };
        } catch (err) {
          console.log('fail_job_partial unavailable; flagging for manual review', j.id, err instanceof Error ? err.message : String(err));
          await patchJobs(env, `id=eq.${j.id}`, { review_reason: 'partial_failure_charge' }, budget).catch(() => {});
          return { action: 'review', usage, actual_usd: settledUsd, reason: 'partial_failure_charge' };
        }
      }
    }
    console.log('Generation task failed', j.id, status, JSON.stringify(usage));
    await rpc(env, 'fail_job', { p_job: j.id }, budget);
    return { action: 'failed', usage };
  }

  const videoMediaItem = Array.isArray(taskData?.output?.media)
    ? taskData.output.media.find((m) => m && m.type === 'video' && typeof m.url === 'string') || taskData.output.media[0]
    : undefined;
  const videoUrl = taskData?.output?.url || videoMediaItem?.url;

  if (status !== 'succeeded' || typeof videoUrl !== 'string' || !videoUrl) {
    return { action: 'pending', usage };
  }
  if (!isAllowedVideoUrl(videoUrl, env)) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'invalid_provider_url' }, budget).catch(() => {});
    return { action: 'review', usage, reason: 'invalid_provider_url' };
  }

  if (budget) budget.take(1);
  const videoRes = await fetch(videoUrl, { redirect: 'manual' });
  if (videoRes.status >= 300 && videoRes.status < 400) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'provider_redirect' }, budget).catch(() => {});
    return { action: 'review', usage, reason: 'provider_redirect' };
  }
  if (!videoRes.ok) return { action: 'pending', usage };

  const ct = (videoRes.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.startsWith('video/') && !ct.startsWith('application/octet-stream')) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'invalid_media_type' }, budget).catch(() => {});
    return { action: 'review', usage, reason: 'invalid_media_type' };
  }

  const isMov = (j.params_json as { output_format?: unknown } | null)?.output_format === 'mov';
  const outExt = isMov ? 'mov' : 'mp4';
  const outContentType = isMov ? 'video/quicktime' : 'video/mp4';
  const key = `${j.user_id}/${j.id}.${outExt}`;
  try {
    await streamVideoToR2(env, key, videoRes, outContentType);
  } catch {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'media_too_large' }, budget).catch(() => {});
    return { action: 'review', usage, reason: 'media_too_large' };
  }

  const wantsLastFrame = Boolean((j.params_json as { return_last_frame?: unknown } | null)?.return_last_frame);
  if (wantsLastFrame && j.user_id && (!budget || budget.hasBudget(2))) {
    const lastFrameUrl = Array.isArray(taskData?.output?.media)
      ? taskData.output.media.find((m) => m && m.type === 'image' && typeof m.url === 'string')?.url
      : undefined;
    if (typeof lastFrameUrl === 'string' && lastFrameUrl && isAllowedVideoUrl(lastFrameUrl, env)) {
      try {
        if (budget) budget.take(1);
        const frameRes = await fetch(lastFrameUrl, { redirect: 'manual' });
        const frameCt = (frameRes.headers.get('Content-Type') || '').toLowerCase();
        if (frameRes.ok && frameCt.startsWith('image/')) {
          await saveLastFrameToR2(env, j.user_id, j.id, frameRes);
        }
      } catch {
        // Optional last frame fetch must never block completing the video job.
      }
    }
  }

  console.log('Generation task completed', j.id, JSON.stringify(usage));
  await rpc(env, 'finish_job', { p_job: j.id, p_video_key: key }, budget);

  const recon = computeUsageReconciliation(j, usage, env);
  let refundedCredits = 0;

  if (isUsageReconciliationEnabled(env) && recon.actualUsd !== null && (!budget || budget.hasBudget(1))) {
    try {
      const applied = await rpc<number>(
        env,
        'reconcile_job_usage',
        {
          p_job: j.id,
          p_actual_usd: recon.actualUsd,
          p_billable_seconds: recon.billableSeconds,
          p_refund_credits: recon.refundCredits,
          p_undercharged: recon.undercharged,
        },
        budget,
      );
      if (typeof applied === 'number' && Number.isInteger(applied) && applied > 0) {
        refundedCredits = applied;
      }
    } catch (err) {
      // Optional reconciliation must never block a completed video delivery.
      console.log('Usage reconciliation skipped', j.id, err instanceof Error ? err.message : String(err));
    }
  } else if (recon.undercharged && (!budget || budget.hasBudget(1))) {
    console.log('Usage exceeded initial estimate; flagged for review', j.id, JSON.stringify(recon));
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'undercharged_usage' }, budget).catch(() => {});
  }

  return {
    action: 'done',
    usage,
    actual_usd: recon.actualUsd,
    refunded_credits: refundedCredits,
    ...(recon.undercharged ? { undercharged: true } : {}),
  };
}

function recordWebhookEvent(eventId: string, nowMs = Date.now()): boolean {
  if (seenWebhookEvents.size > 2000) {
    const cutoff = nowMs - 3600_000;
    for (const [k, ts] of seenWebhookEvents) {
      if (ts < cutoff) seenWebhookEvents.delete(k);
    }
  }
  if (seenWebhookEvents.has(eventId)) return false;
  seenWebhookEvents.set(eventId, nowMs);
  return true;
}

/**
 * BeatAPI signed webhook handler (`POST /webhook/beatapi`).
 * Verifies exact HMAC-SHA256 hex digest over `${x-beatapi-timestamp}.${rawBody}` using BEATAPI_WEBHOOK_SECRET,
 * rejects stale timestamps (>5m), deduplicates on event `id`, and settles finished/failed video jobs immediately.
 */
export async function handleBeatApiWebhook(req: Request, env: Env): Promise<Response> {
  const secret = env.BEATAPI_WEBHOOK_SECRET?.trim() || '';
  if (!secret) return jsonResponse(env, { error: 'webhook_not_configured' }, 503);

  const tsHeader = req.headers.get('x-beatapi-timestamp')?.trim() || '';
  const sigHeader = req.headers.get('x-beatapi-signature')?.trim() || '';
  const eventHeader = req.headers.get('x-beatapi-event')?.trim() || '';

  const tsSec = Number(tsHeader);
  if (!/^\d+$/.test(tsHeader) || !Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > MAX_WEBHOOK_AGE_SEC) {
    return jsonResponse(env, { error: 'stale_timestamp' }, 401);
  }

  const rawBuf = new Uint8Array(await req.arrayBuffer());
  const prefix = new TextEncoder().encode(`${tsHeader}.`);
  const signedPayload = new Uint8Array(prefix.byteLength + rawBuf.byteLength);
  signedPayload.set(prefix, 0);
  signedPayload.set(rawBuf, prefix.byteLength);

  if (!(await validHmacHex(signedPayload, sigHeader, secret))) {
    return jsonResponse(env, { error: 'signature' }, 401);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(rawBuf)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(env, { error: 'invalid_payload' }, 400);
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(env, { error: 'invalid_json' }, 400);
  }

  const eventId = typeof body.id === 'string' && body.id ? body.id : '';
  if (eventId && seenWebhookEvents.has(eventId)) {
    return jsonResponse(env, { ok: true, duplicate: true });
  }

  const eventType = eventHeader || (typeof body.type === 'string' ? body.type : '');
  if (eventType !== 'task.succeeded' && eventType !== 'task.failed') {
    if (eventId) recordWebhookEvent(eventId);
    return jsonResponse(env, { ok: true, ignored: true });
  }

  const taskData = (body.data && typeof body.data === 'object' ? body.data : body) as {
    id?: unknown;
    status?: unknown;
    output?: {
      url?: unknown;
      video?: unknown;
      video_url?: unknown;
      media?: { type?: unknown; url?: unknown; mime_type?: unknown }[];
    };
    usage?: unknown;
  };

  const taskId = typeof taskData.id === 'string' ? taskData.id : '';
  if (!taskId || !BEATAPI_TASK_ID_RE.test(taskId)) {
    return jsonResponse(env, { ok: true, ignored: true });
  }

  const multiCols = isMultiModelRpcEnabled(env) ? ',model,provider,params_json,cost,estimated_usd' : '';
  const [job] = await db<JobRow[]>(
    env,
    `jobs?provider_task_id=eq.${encodeURIComponent(taskId)}&select=id,user_id,status,seconds,resolution,provider_task_id${multiCols}`,
  );
  if (!job) {
    const { tryHandleGenerationWebhook } = await import('./dynamic-engine.ts');
    const genResult = await tryHandleGenerationWebhook(env, taskId, {
      status: taskData.status || (eventType === 'task.failed' ? 'failed' : 'succeeded'),
      output: taskData.output as Record<string, unknown> | undefined,
      usage: taskData.usage,
    });
    if (genResult.matched) {
      if (eventId && genResult.action !== 'pending') recordWebhookEvent(eventId);
      return jsonResponse(env, {
        ok: true,
        target: 'generation',
        action: genResult.action,
        ...(genResult.refunded_credits !== undefined ? { refunded_credits: genResult.refunded_credits } : {}),
      });
    }
    return jsonResponse(env, { ok: true, ignored: true, reason: 'job_not_found' });
  }
  if (job.status === 'done' || job.status === 'failed') {
    if (eventId) recordWebhookEvent(eventId);
    return jsonResponse(env, { ok: true, already_final: true });
  }
  if (job.provider === 'piapi' || !job.user_id) {
    return jsonResponse(env, { ok: true, ignored: true });
  }

  const result = await completeBeatApiTask(
    env,
    job,
    {
      status: taskData.status || (eventType === 'task.failed' ? 'failed' : 'succeeded'),
      output: taskData.output,
      usage: taskData.usage,
    },
    null,
  );
  if (eventId && result.action !== 'pending') {
    recordWebhookEvent(eventId);
  }
  return jsonResponse(env, {
    ok: true,
    action: result.action,
    usage: result.usage,
    ...(result.actual_usd !== undefined ? { actual_usd: result.actual_usd } : {}),
    ...(result.refunded_credits !== undefined ? { refunded_credits: result.refunded_credits } : {}),
    ...(result.undercharged ? { undercharged: true } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
  });
}

/**
 * Cancels a queued BeatAPI task owned by the authenticated user (`POST /jobs/:id/cancel`).
 * Maps BeatAPI's exact 200 (cancelled & refunded), 409 task_not_queued, and 404 responses.
 */
export async function handleCancelJob(req: Request, env: Env, id: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(id)) return jsonResponse(env, { error: 'invalid_id' }, 400);
  const auth = await requireAuth(req, env, 'generate');
  if (!auth.ok) return jsonResponse(env, { error: auth.code, message: auth.message }, auth.status);
  const uid = auth.principal.userId;

  const multiCols = isMultiModelRpcEnabled(env) ? ',provider,model' : '';
  const [job] = await db<JobRow[]>(
    env,
    `jobs?id=eq.${id}&user_id=eq.${uid}&select=id,user_id,status,provider_task_id${multiCols}`,
  );
  if (!job) return jsonResponse(env, { error: 'not_found' }, 404);
  if (job.status === 'done' || job.status === 'failed') {
    return jsonResponse(env, { error: 'task_not_queued', message: `This job has already ${job.status === 'done' ? 'completed' : 'failed'} and cannot be cancelled.` }, 409);
  }
  if (job.provider === 'piapi') {
    return jsonResponse(env, { error: 'cancel_unsupported', message: 'Cancellation is not supported for this generation job.' }, 400);
  }
  if (!job.provider_task_id) {
    return jsonResponse(env, { error: 'task_not_queued', message: 'This job is not queued for cancellation yet. Please try again shortly.' }, 409);
  }
  if (!env.BEATAPI_KEY) {
    return jsonResponse(env, { error: 'provider_config', message: 'This generation service is temporarily unavailable. Please try again shortly.' }, 500);
  }

  const res = await fetch(`${getBeatApiBaseUrl(env)}/tasks/${encodeURIComponent(job.provider_task_id)}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
  });
  const payload = (await res.json().catch(() => null)) as {
    data?: { status?: unknown; error_code?: unknown; usage?: unknown };
    error?: { code?: unknown; message?: unknown };
  } | null;

  if (res.status === 200) {
    await rpc(env, 'fail_job', { p_job: job.id });
    return jsonResponse(env, {
      ok: true,
      id: job.id,
      status: 'failed',
      error_code: String(payload?.data?.error_code || 'task_cancelled'),
      usage: extractBeatApiUsage(payload?.data?.usage),
    });
  }
  if (res.status === 409) {
    return jsonResponse(env, { error: 'task_not_queued', message: String(payload?.error?.message || 'Task already started or finished.') }, 409);
  }
  if (res.status === 404) {
    return jsonResponse(env, { error: 'not_found' }, 404);
  }
  return jsonResponse(env, { error: 'cancel_failed', status: res.status, message: String(payload?.error?.message || 'Cancel failed.') }, 502);
}

/**
 * Uploads local media directly to BeatAPI `POST /v1/files` (video up to 100 MB, other up to 50 MB).
 * BeatAPI requires an exact `Content-Length` header and retains uploaded files for >=72 hours.
 */
export async function uploadToBeatApiFiles(req: Request, env: Env): Promise<Response> {
  if (!env.BEATAPI_KEY) {
    return jsonResponse(env, { error: 'provider_config', message: 'This service is temporarily unavailable. Please try again shortly.' }, 500);
  }

  const declaredLen = Number(req.headers.get('Content-Length'));
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BEATAPI_FILE_VIDEO_BYTES + 128_000) {
    return jsonResponse(env, { error: 'media_too_large' }, 413);
  }

  let fileBytes: Uint8Array;
  let filename = 'upload.bin';
  let mime = 'application/octet-stream';
  let purpose = 'input';

  const ct = (req.headers.get('Content-Type') || '').toLowerCase();
  if (ct.includes('multipart/form-data')) {
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!file || typeof file === 'string') return jsonResponse(env, { error: 'missing_file' }, 400);
    if (file.size > MAX_BEATAPI_FILE_VIDEO_BYTES) return jsonResponse(env, { error: 'media_too_large' }, 413);
    const purposeField = form?.get('purpose');
    if (typeof purposeField === 'string' && purposeField.trim()) purpose = purposeField.trim().slice(0, 64);
    filename = file.name || filename;
    mime = file.type || mime;
    fileBytes = new Uint8Array(await file.arrayBuffer());
  } else {
    const buf = await req.arrayBuffer();
    if (buf.byteLength > MAX_BEATAPI_FILE_VIDEO_BYTES) return jsonResponse(env, { error: 'media_too_large' }, 413);
    fileBytes = new Uint8Array(buf);
  }

  if (fileBytes.byteLength === 0) return jsonResponse(env, { error: 'empty_file' }, 400);

  const detected = detectMediaFormat(fileBytes);
  if (!detected) return jsonResponse(env, { error: 'unsupported_media_type' }, 400);
  const maxBytes = detected.kind === 'video' ? MAX_BEATAPI_FILE_VIDEO_BYTES : MAX_BEATAPI_FILE_OTHER_BYTES;
  if (fileBytes.byteLength > maxBytes) return jsonResponse(env, { error: 'media_too_large' }, 413);
  mime = detected.mime;
  if (filename === 'upload.bin') filename = `upload.${detected.ext}`;

  const outForm = new FormData();
  outForm.append('file', new Blob([fileBytes as BlobPart], { type: mime }), filename);
  outForm.append('purpose', purpose);

  const res = await fetch(`${getBeatApiBaseUrl(env)}/files`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
    body: outForm,
  });
  const data = await res.json().catch(() => null);
  return jsonResponse(env, data ?? { error: 'upstream_invalid' }, res.status);
}

export async function fetchCachedJson<T>(key: string, url: string): Promise<T | null> {
  const cached = catalogCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.data as T;
  }
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== 'object') return null;
    catalogCache.set(key, { expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, data });
    return data as T;
  } catch {
    return null;
  }
}

export interface LiveCatalogMeta {
  availability: string | null;
  availability_checked_at: string | null;
  contract_version: number | null;
  requires_topup: boolean | null;
  live_pricing: { id: string; spec: string; beatapiUsd: number; official: number | null }[];
}

export async function fetchLiveVideoMetadata(env: Env): Promise<Map<string, LiveCatalogMeta>> {
  const base = getBeatApiBaseUrl(env);
  const [modelsPayload, pricingPayload] = await Promise.all([
    fetchCachedJson<{
      data?: { data?: { id: string; availability?: string; availability_checked_at?: string; contract_version?: number; requires_topup?: boolean }[] };
    }>(`media:video:${base}`, `${base}/media/models?media_type=video`),
    fetchCachedJson<{
      data?: { groups?: { model: string; category: string; specs?: { id: string; spec: string; beatapiUsd: number; official: number | null }[] }[] };
    }>(`pricing:${base}`, `${base}/pricing`),
  ]);

  const map = new Map<string, LiveCatalogMeta>();
  const videoPricing = (pricingPayload?.data?.groups || []).filter((g) => g.category === 'video');
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const pricingByName = new Map(videoPricing.map((g) => [norm(g.model), g.specs || []]));

  const liveModels = modelsPayload?.data?.data || [];
  const allIds = liveModels.map((m) => m.id);
  for (const m of liveModels) {
    // Prevent prefix collisions (e.g. kling-v4 must not match kling-v4-flash specs, happywan vs happywan-beta).
    const longerIds = allIds.filter((other) => other !== m.id && other.startsWith(`${m.id}-`));
    const exactMatch =
      pricingByName.get(norm(m.id)) ||
      videoPricing.find((g) =>
        g.specs?.some(
          (s) =>
            s.id === m.id ||
            (s.id.startsWith(`${m.id}-`) && !longerIds.some((l) => s.id === l || s.id.startsWith(`${l}-`))),
        ),
      )?.specs ||
      [];
    map.set(m.id, {
      availability: m.availability ?? null,
      availability_checked_at: m.availability_checked_at ?? null,
      contract_version: typeof m.contract_version === 'number' ? m.contract_version : null,
      requires_topup: typeof m.requires_topup === 'boolean' ? m.requires_topup : null,
      live_pricing: exactMatch.map((s) => ({
        id: s.id,
        spec: s.spec,
        beatapiUsd: s.beatapiUsd,
        official: s.official ?? null,
      })),
    });
  }
  return map;
}

/**
 * Converts internal wholesale video pricing specs to public retail credits/BDT
 * without exposing BeatAPI wholesale USD or margin.
 */
export function toRetailLivePricing(
  specs: { id: string; spec: string; beatapiUsd: number; official: number | null }[],
  env: Env,
): { id: string; spec: string; cost_credits: number | null; estimated_bdt: number | null }[] {
  return specs.map((s) => {
    const credits = computeCreditCost(s.beatapiUsd, env);
    return {
      id: s.id,
      spec: s.spec,
      cost_credits: credits,
      estimated_bdt: credits !== null ? Math.round((credits / 1000) * 100) / 100 : null,
    };
  });
}

function stripWholesaleTextRates(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return payload;
  const clone = { ...(payload as Record<string, unknown>) };
  const nested = clone.data;
  const stripItem = (item: unknown): unknown => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const o = { ...(item as Record<string, unknown>) };
    delete o.input_usd_per_million;
    delete o.output_usd_per_million;
    delete o.beatapiUsd;
    delete o.official;
    delete o.pricing_usd;
    return o;
  };
  if (Array.isArray(nested)) {
    clone.data = nested.map(stripItem);
  } else if (nested && typeof nested === 'object') {
    const nd = { ...(nested as Record<string, unknown>) };
    if (Array.isArray(nd.data)) nd.data = nd.data.map(stripItem);
    clone.data = nd;
  }
  return clone;
}

/**
 * Public read-only live catalog endpoint (`GET /catalog`) exposing BeatAPI's live
 * media models (video/image/audio), workflows, text models (incl. free), and effects.
 * Raw wholesale pricing (`?pricing=true`) and wholesale USD token rates require DEPLOY_ADMIN_KEY.
 */
export async function handlePublicCatalog(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const base = getBeatApiBaseUrl(env);
  const mediaType = url.searchParams.get('media_type');
  const includePricing = url.searchParams.get('pricing') === 'true';

  if (includePricing) {
    const adminAuth = await verifyAdminKey(req, env);
    if (!adminAuth.ok) {
      return jsonResponse(
        env,
        { error: 'pricing_restricted', message: 'Raw wholesale pricing requires admin authorization.' },
        403,
      );
    }
  }

  if (mediaType) {
    if (!VALID_MEDIA_TYPES.has(mediaType)) {
      return jsonResponse(env, { error: 'input', message: 'media_type must be video, image, or audio' }, 400);
    }
    const data = await fetchCachedJson(`media:${mediaType}:${base}`, `${base}/media/models?media_type=${mediaType}`);
    if (!data) return jsonResponse(env, { error: 'catalog_unavailable' }, 502);
    return jsonResponse(env, data);
  }

  const [video, image, audio, workflows, text, effects, pricing] = await Promise.all([
    fetchCachedJson(`media:video:${base}`, `${base}/media/models?media_type=video`),
    fetchCachedJson(`media:image:${base}`, `${base}/media/models?media_type=image`),
    fetchCachedJson(`media:audio:${base}`, `${base}/media/models?media_type=audio`),
    fetchCachedJson(`workflows:${base}`, `${base}/workflows`),
    fetchCachedJson(`text:${base}`, `${base}/text/models`),
    fetchCachedJson(`effects:${base}`, `${base}/effects`),
    includePricing ? fetchCachedJson(`pricing:${base}`, `${base}/pricing`) : Promise.resolve(null),
  ]);

  return jsonResponse(env, {
    video,
    image,
    audio,
    workflows,
    text: includePricing ? text : stripWholesaleTextRates(text),
    effects,
    ...(includePricing ? { pricing } : {}),
  });
}

/**
 * Admin-only BeatAPI ops & stuck-job review/refund routes (`/admin/beatapi/*`),
 * strictly protected by DEPLOY_ADMIN_KEY.
 */
export async function handleBeatApiAdmin(req: Request, env: Env, subPath: string): Promise<Response> {
  const auth = await verifyAdminKey(req, env);
  if (!auth.ok) return jsonResponse(env, { error: auth.error }, auth.status);

  const url = new URL(req.url);

  // Local DB review queue & manual refund endpoints (do not require BEATAPI_KEY)
  if (req.method === 'GET' && subPath === 'reviews') {
    const table = (url.searchParams.get('table') || 'all').toLowerCase();
    if (!['all', 'jobs', 'generations'].includes(table)) {
      return jsonResponse(env, { error: 'input', message: 'table must be all, jobs, or generations' }, 400);
    }
    const rawLimit = Number(url.searchParams.get('limit') || '50');
    const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 100 ? rawLimit : 50;

    const [jobs, generations] = await Promise.all([
      table === 'generations'
        ? Promise.resolve([])
        : db<Record<string, unknown>[]>(
            env,
            `jobs?review_reason=not.is.null&order=created_at.desc&limit=${limit}` +
              `&select=id,user_id,model,provider,status,cost,review_reason,provider_task_id,created_at,status_at`,
          ).catch(() => []),
      table === 'jobs'
        ? Promise.resolve([])
        : db<Record<string, unknown>[]>(
            env,
            `generations?review_reason=not.is.null&order=created_at.desc&limit=${limit}` +
              `&select=id,user_id,category,model,provider,status,cost,refunded_credits,review_reason,provider_task_id,created_at,status_at`,
          ).catch(() => []),
    ]);
    return jsonResponse(env, { jobs: jobs || [], generations: generations || [] });
  }

  const reviewRefundMatch = subPath.match(/^reviews\/(jobs|generations)\/([0-9a-f-]{36})\/refund$/i);
  if (req.method === 'POST' && reviewRefundMatch) {
    const kind = reviewRefundMatch[1].toLowerCase();
    const recordId = reviewRefundMatch[2];
    if (!STRICT_UUID_RE.test(recordId)) {
      return jsonResponse(env, { error: 'input', message: 'Invalid UUID' }, 400);
    }
    const body = (await req.json().catch(() => ({}))) as {
      charged_credits?: unknown;
      actual_usd?: unknown;
    } | null;
    const chargedRaw = body?.charged_credits;
    const actualUsdRaw = body?.actual_usd;
    let chargedCredits = 0;
    if (chargedRaw !== undefined && chargedRaw !== null) {
      if (typeof chargedRaw !== 'number' || !Number.isSafeInteger(chargedRaw) || chargedRaw < 0) {
        return jsonResponse(env, { error: 'input', message: 'charged_credits must be a non-negative integer' }, 400);
      }
      chargedCredits = chargedRaw;
    }
    let actualUsd: number | null = null;
    if (actualUsdRaw !== undefined && actualUsdRaw !== null) {
      if (typeof actualUsdRaw !== 'number' || !Number.isFinite(actualUsdRaw) || actualUsdRaw < 0) {
        return jsonResponse(env, { error: 'input', message: 'actual_usd must be a non-negative number' }, 400);
      }
      actualUsd = actualUsdRaw;
    }

    if (kind === 'jobs') {
      if (chargedCredits > 0 || actualUsd !== null) {
        const refunded = await rpc<number>(env, 'fail_job_partial', {
          p_job: recordId,
          p_charged_credits: chargedCredits,
          p_actual_usd: actualUsd,
        });
        return jsonResponse(env, { ok: true, kind: 'job', id: recordId, refunded_credits: refunded ?? 0 });
      }
      const ok = await rpc<boolean>(env, 'fail_job', { p_job: recordId });
      if (!ok) {
        return jsonResponse(env, { error: 'not_refundable', message: 'Job is not in a refundable state (queued/sending/running).' }, 409);
      }
      return jsonResponse(env, { ok: true, kind: 'job', id: recordId, refunded: true });
    }

    if (chargedCredits > 0 || actualUsd !== null) {
      const refunded = await rpc<number>(env, 'fail_generation_partial', {
        p_gen: recordId,
        p_charged_credits: chargedCredits,
        p_actual_usd: actualUsd,
      });
      return jsonResponse(env, { ok: true, kind: 'generation', id: recordId, refunded_credits: refunded ?? 0 });
    }
    const ok = await rpc<boolean>(env, 'fail_generation', { p_gen: recordId });
    if (!ok) {
      return jsonResponse(
        env,
        { error: 'not_refundable', message: 'Generation is not in a refundable state (queued/sending/running).' },
        409,
      );
    }
    return jsonResponse(env, { ok: true, kind: 'generation', id: recordId, refunded: true });
  }

  if (!env.BEATAPI_KEY) return jsonResponse(env, { error: 'provider_config', message: 'This service is temporarily unavailable. Please try again shortly.' }, 500);

  const base = getBeatApiBaseUrl(env);
  const headers = { Authorization: `Bearer ${env.BEATAPI_KEY}`, 'Content-Type': 'application/json' };

  if (req.method === 'GET' && subPath === 'usage') {
    const period = url.searchParams.get('period') || 'all';
    if (!VALID_USAGE_PERIODS.has(period)) {
      return jsonResponse(env, { error: 'input', message: 'period must be 24h, 7d, 30d, or all' }, 400);
    }
    const res = await fetch(`${base}/usage?period=${encodeURIComponent(period)}`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  if (req.method === 'GET' && subPath === 'account') {
    const res = await fetch(`${base}/account`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  if (req.method === 'GET' && subPath === 'tasks') {
    const qs = new URLSearchParams();
    const statusParam = url.searchParams.get('status');
    if (statusParam) {
      const parts = statusParam.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.some((p) => !VALID_TASK_STATUSES.has(p))) {
        return jsonResponse(env, { error: 'input', message: 'Invalid status filter' }, 400);
      }
      qs.set('status', parts.join(','));
    }
    for (const k of ['model', 'created_after', 'created_before', 'cursor']) {
      const v = url.searchParams.get(k);
      if (v) qs.set(k, v);
    }
    const limitParam = url.searchParams.get('limit');
    if (limitParam) {
      const n = Number(limitParam);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        return jsonResponse(env, { error: 'input', message: 'limit must be integer 1-100' }, 400);
      }
      qs.set('limit', String(n));
    }
    const res = await fetch(`${base}/tasks${qs.toString() ? `?${qs.toString()}` : ''}`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  const taskMatch = subPath.match(/^tasks\/([^/]+)$/);
  if (req.method === 'GET' && taskMatch) {
    const taskId = taskMatch[1];
    if (!BEATAPI_TASK_ID_RE.test(taskId)) return jsonResponse(env, { error: 'invalid_task_id' }, 400);
    const res = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  const cancelMatch = subPath.match(/^tasks\/([^/]+)\/cancel$/);
  if (req.method === 'POST' && cancelMatch) {
    const taskId = cancelMatch[1];
    if (!BEATAPI_TASK_ID_RE.test(taskId)) return jsonResponse(env, { error: 'invalid_task_id' }, 400);
    const res = await fetch(`${base}/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  if (req.method === 'GET' && subPath === 'webhooks/secret') {
    const res = await fetch(`${base}/webhooks/default/secret`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  if (req.method === 'GET' && subPath === 'webhooks') {
    const res = await fetch(`${base}/webhooks`, { headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  if (req.method === 'POST' && subPath === 'webhooks') {
    const body = (await req.json().catch(() => null)) as { url?: unknown; events?: unknown; description?: unknown } | null;
    if (!body || !isPublicHttpsUrl(body.url) || String(body.url).length > 2048) {
      return jsonResponse(env, { error: 'input', message: 'url must be a public HTTPS URL (max 2048 chars)' }, 400);
    }
    const res = await fetch(`${base}/webhooks`, { method: 'POST', headers, body: JSON.stringify(body) });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  const whDelMatch = subPath.match(/^webhooks\/([A-Za-z0-9_-]+)$/);
  if (req.method === 'DELETE' && whDelMatch) {
    const res = await fetch(`${base}/webhooks/${encodeURIComponent(whDelMatch[1])}`, { method: 'DELETE', headers });
    return jsonResponse(env, await res.json().catch(() => null), res.status);
  }

  return jsonResponse(env, { error: 'not_found' }, 404);
}
