import type { Env, JobRow, RawJobInput } from '../types.ts';
import {
  API_VERSION,
  CREDITS_PER_BDT,
  apiError,
  apiJson,
  parsePagination,
  validateEnumParam,
} from './api.ts';
import { fetchLiveVideoMetadata, toRetailLivePricing } from './beatapi-platform.ts';
import {
  INPUT_IMAGE_KEY_RE,
  computeCreditCost,
  getDraftFinalUsdPerSec,
  getMinTopupBdt,
  isApiKeysEnabled,
  isBeatApiExtrasEnabled,
  isDynamicGenerationsEnabled,
  isModelEnabled,
  isMultiModelRpcEnabled,
  isNewGenerationsPaused,
  isUsageReconciliationEnabled,
} from './config.ts';
import { authenticatedUserId, db, requireAuth } from './db.ts';
import { getAdapter, listAdapters } from './registry.ts';

const ALLOWED_LEDGER_REASONS = new Set([
  'topup',
  'job',
  'refund',
  'admin',
  'usage_refund',
  'generation',
  'generation_refund',
  'generation_usage_refund',
]);
const ALLOWED_ORDER_STATUSES = new Set(['pending', 'paid', 'failed']);
const ALLOWED_JOB_STATUSES = new Set(['queued', 'sending', 'running', 'done', 'failed']);

interface WalletRow {
  user_id: string;
  balance: number | string;
}

interface LedgerRow {
  id: number;
  delta: number | string;
  balance_after: number | string;
  reason: string;
  ref: string;
  created_at: string;
}

interface OrderRow {
  id: string;
  amount_bdt: number;
  credit: number | string;
  status: string;
  trx_id: string | null;
  failure_reason: string | null;
  created_at: string;
}

interface JobListRow {
  id: string;
  model: string | null;
  provider: string | null;
  mode: string | null;
  status: string;
  seconds: number;
  resolution: string;
  aspect_ratio: string | null;
  cost: number | string;
  estimated_usd: number | string | null;
  actual_usd: number | string | null;
  actual_billable_seconds: number | string | null;
  refunded_credits: number | string | null;
  video_key: string | null;
  review_reason: string | null;
  created_at: string;
  status_at: string;
}

interface ShowcaseRow {
  id: string;
  title: string;
  video_url: string;
  created_at: string;
}

function toSafeNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function handleHealth(env: Env, requestId: string): Response {
  const adapters = listAdapters();
  const families = Array.from(new Set(adapters.map((a) => a.family))).sort();
  return apiJson(env, {
    ok: true,
    service: 'video-generation-api',
    api_version: API_VERSION,
    model_count: adapters.length,
    families,
    features: {
      multi_model_enabled: isMultiModelRpcEnabled(env),
      all_models_enabled: env.ALLOW_ALL_MODELS === 'true' && isMultiModelRpcEnabled(env),
      usage_reconciliation_enabled: isUsageReconciliationEnabled(env),
      fail_order_rpc_enabled: env.USE_FAIL_ORDER_RPC === 'true',
      beatapi_extras_enabled: isBeatApiExtrasEnabled(env),
      webhook_timestamp_required: env.REQUIRE_WEBHOOK_TIMESTAMP === 'true',
      dynamic_generations_enabled: isDynamicGenerationsEnabled(env),
      new_generations_paused: isNewGenerationsPaused(env),
      api_keys_enabled: isApiKeysEnabled(env),
    },
    min_topup_bdt: getMinTopupBdt(env),
    providers_configured: {
      beatapi: Boolean(env.BEATAPI_KEY?.trim()),
      piapi: Boolean(env.PIAPI_KEY?.trim()),
    },
  }, requestId);
}

export async function handleGetModel(req: Request, env: Env, requestId: string, modelId: string): Promise<Response> {
  const adapter = getAdapter(modelId);
  if (!adapter) {
    return apiError(env, requestId, 'not_found', `Model "${modelId}" was not found.`, 404);
  }
  const wantLive = new URL(req.url).searchParams.get('live') === 'true';
  const liveMeta = wantLive ? await fetchLiveVideoMetadata(env) : null;
  const live = liveMeta?.get(adapter.id);

  return apiJson(env, {
    data: {
      id: adapter.id,
      family: adapter.family,
      name: adapter.displayName,
      enabled: isModelEnabled(env, adapter.id),
      providers: adapter.providers,
      default_provider: adapter.defaultProvider,
      input_modes: adapter.inputModes,
      requires_topup: live?.requires_topup ?? adapter.requiresTopup,
      pricing_note: adapter.pricingNote,
      capabilities: adapter.capabilities ?? {},
      ...(wantLive
        ? {
            availability: live?.availability ?? null,
            availability_checked_at: live?.availability_checked_at ?? null,
            contract_version: live?.contract_version ?? null,
            live_pricing: toRetailLivePricing(live?.live_pricing ?? [], env),
          }
        : {}),
    },
  }, requestId);
}

/**
 * Dry-run validator & cost estimator.
 * Never mutates the DB, never debits credits, and never invokes upstream video providers.
 */
export async function handleEstimateJob(req: Request, env: Env, requestId: string): Promise<Response> {
  const body = (await req.json().catch(() => null)) as RawJobInput | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(env, requestId, 'input', 'Request body must be a JSON object.', 400);
  }

  const modelId = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'kling-v4.5-preview';
  const adapter = getAdapter(modelId);
  if (!adapter) {
    return apiError(env, requestId, 'unsupported_model', `Model "${modelId}" is not supported.`, 400);
  }

  const validation = adapter.validate({ ...body, model: modelId });
  if (!validation.ok) {
    return apiError(env, requestId, validation.error, validation.message, 400);
  }

  const spec = validation.spec;
  let draftWarning: string | null = null;
  if (typeof spec.params.draft_task_id === 'string' && spec.params.draft_task_id) {
    const uid = await authenticatedUserId(req, env, 'read').catch(() => null);
    if (uid) {
      const [draftJob] = await db<JobRow[]>(
        env,
        `jobs?provider_task_id=eq.${encodeURIComponent(spec.params.draft_task_id)}&user_id=eq.${uid}&select=seconds,status,model,params_json`,
      ).catch(() => []);
      const isDraftRow = Boolean((draftJob?.params_json as { draft?: unknown } | null)?.draft);
      if (draftJob && draftJob.status === 'done' && draftJob.model === spec.model && isDraftRow && draftJob.seconds > 0) {
        const perSec = getDraftFinalUsdPerSec(spec.model, spec.resolution);
        spec.seconds = draftJob.seconds;
        if (perSec > 0) spec.estimatedUsd = Math.round(draftJob.seconds * perSec * 10000) / 10000;
      } else {
        draftWarning = 'Could not match a completed draft owned by the authenticated user; showing base estimate.';
      }
    } else {
      draftWarning = 'Sign in to resolve the exact duration from your completed draft; showing base estimate.';
    }
  }

  const enabled = isModelEnabled(env, modelId);
  const providerConfigured = spec.provider === 'piapi' ? Boolean(env.PIAPI_KEY?.trim()) : Boolean(env.BEATAPI_KEY?.trim());
  const cost = isMultiModelRpcEnabled(env) ? computeCreditCost(spec.estimatedUsd, env) : null;
  const bdtEstimate = cost !== null ? Math.round((cost / CREDITS_PER_BDT) * 100) / 100 : null;

  return apiJson(env, {
    data: {
      valid: true,
      enabled,
      provider_configured: providerConfigured,
      model: spec.model,
      family: spec.family,
      provider: spec.provider,
      mode: spec.mode,
      seconds: spec.seconds,
      resolution: spec.resolution,
      aspect_ratio: spec.aspectRatio,
      generate_audio: spec.generateAudio,
      required_uploads_count: spec.inputImageKeys.length,
      required_image_keys_count: spec.inputImageKeys.filter((k) => INPUT_IMAGE_KEY_RE.test(k)).length,
      cost_credits: cost,
      credits_per_bdt: CREDITS_PER_BDT,
      estimated_bdt: bdtEstimate,
      ...(draftWarning ? { note: draftWarning } : {}),
    },
  }, requestId);
}

export async function handleGetWallet(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  const rows = await db<WalletRow[]>(env, `wallets?user_id=eq.${uid}&select=user_id,balance&limit=1`);
  const balance = rows?.length ? toSafeNumber(rows[0].balance, 0) : 0;

  return apiJson(env, {
    data: {
      user_id: uid,
      balance,
      currency: 'credits',
      credits_per_bdt: CREDITS_PER_BDT,
      balance_bdt: Math.round((balance / CREDITS_PER_BDT) * 100) / 100,
    },
  }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleGetMe(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  const rows = await db<WalletRow[]>(env, `wallets?user_id=eq.${uid}&select=user_id,balance&limit=1`);
  const balance = rows?.length ? toSafeNumber(rows[0].balance, 0) : 0;

  return apiJson(env, {
    data: {
      user_id: uid,
      wallet: {
        balance,
        currency: 'credits',
        credits_per_bdt: CREDITS_PER_BDT,
        balance_bdt: Math.round((balance / CREDITS_PER_BDT) * 100) / 100,
      },
      api_version: API_VERSION,
    },
  }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleListLedger(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  const { searchParams } = new URL(req.url);
  const pagination = parsePagination(searchParams, 20, 100);
  if (!pagination.ok) return apiError(env, requestId, 'input', pagination.message, 400);

  const reasonCheck = validateEnumParam(searchParams.get('reason'), ALLOWED_LEDGER_REASONS, 'reason');
  if (!reasonCheck.ok) return apiError(env, requestId, 'input', reasonCheck.message, 400);

  const reasonFilter = reasonCheck.value ? `&reason=eq.${encodeURIComponent(reasonCheck.value)}` : '';
  const rows = await db<LedgerRow[]>(
    env,
    `ledger?user_id=eq.${uid}${reasonFilter}` +
      `&select=id,delta,balance_after,reason,ref,created_at` +
      `&order=created_at.desc,id.desc&limit=${pagination.value.limit}&offset=${pagination.value.offset}`,
  );

  const data = (rows || []).map((r) => ({
    id: r.id,
    delta: toSafeNumber(r.delta),
    balance_after: toSafeNumber(r.balance_after),
    reason: r.reason,
    ref: r.ref,
    created_at: r.created_at,
  }));

  return apiJson(env, {
    data,
    meta: {
      limit: pagination.value.limit,
      offset: pagination.value.offset,
      count: data.length,
      has_more: data.length === pagination.value.limit,
    },
  }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleListOrders(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  const { searchParams } = new URL(req.url);
  const pagination = parsePagination(searchParams, 20, 100);
  if (!pagination.ok) return apiError(env, requestId, 'input', pagination.message, 400);

  const statusCheck = validateEnumParam(searchParams.get('status'), ALLOWED_ORDER_STATUSES, 'status');
  if (!statusCheck.ok) return apiError(env, requestId, 'input', statusCheck.message, 400);

  const statusFilter = statusCheck.value ? `&status=eq.${encodeURIComponent(statusCheck.value)}` : '';
  const rows = await db<OrderRow[]>(
    env,
    `orders?user_id=eq.${uid}${statusFilter}` +
      `&select=id,amount_bdt,credit,status,trx_id,failure_reason,created_at` +
      `&order=created_at.desc&limit=${pagination.value.limit}&offset=${pagination.value.offset}`,
  );

  const data = (rows || []).map((o) => ({
    id: o.id,
    amount_bdt: o.amount_bdt,
    credit: toSafeNumber(o.credit),
    status: o.status,
    trx_id: o.trx_id,
    failure_reason: o.failure_reason,
    created_at: o.created_at,
  }));

  return apiJson(env, {
    data,
    meta: {
      limit: pagination.value.limit,
      offset: pagination.value.offset,
      count: data.length,
      has_more: data.length === pagination.value.limit,
    },
  }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleListJobs(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  const { searchParams } = new URL(req.url);
  const pagination = parsePagination(searchParams, 20, 100);
  if (!pagination.ok) return apiError(env, requestId, 'input', pagination.message, 400);

  const statusCheck = validateEnumParam(searchParams.get('status'), ALLOWED_JOB_STATUSES, 'status');
  if (!statusCheck.ok) return apiError(env, requestId, 'input', statusCheck.message, 400);

  const rawModel = searchParams.get('model')?.trim() || '';
  if (rawModel && !getAdapter(rawModel)) {
    return apiError(env, requestId, 'unsupported_model', `Model "${rawModel}" is not supported.`, 400);
  }

  const statusFilter = statusCheck.value ? `&status=eq.${encodeURIComponent(statusCheck.value)}` : '';
  const modelFilter = rawModel ? `&model=eq.${encodeURIComponent(rawModel)}` : '';
  const selectCols =
    'id,model,provider,mode,status,seconds,resolution,aspect_ratio,cost,actual_billable_seconds,refunded_credits,video_key,review_reason,created_at,status_at';

  const rows = await db<JobListRow[]>(
    env,
    `jobs?user_id=eq.${uid}${statusFilter}${modelFilter}` +
      `&select=${selectCols}&order=created_at.desc&limit=${pagination.value.limit}&offset=${pagination.value.offset}`,
  );

  const data = (rows || []).map((j) => ({
    id: j.id,
    model: j.model,
    provider: j.provider,
    mode: j.mode,
    status: j.status,
    seconds: j.seconds,
    resolution: j.resolution,
    aspect_ratio: j.aspect_ratio,
    cost: toSafeNumber(j.cost),
    actual_billable_seconds: toNullableNumber(j.actual_billable_seconds),
    refunded_credits: toNullableNumber(j.refunded_credits),
    video_key: j.video_key,
    review: Boolean(j.review_reason),
    created_at: j.created_at,
    status_at: j.status_at,
  }));

  return apiJson(env, {
    data,
    meta: {
      limit: pagination.value.limit,
      offset: pagination.value.offset,
      count: data.length,
      has_more: data.length === pagination.value.limit,
    },
  }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleListShowcase(req: Request, env: Env, requestId: string): Promise<Response> {
  const { searchParams } = new URL(req.url);
  const pagination = parsePagination(searchParams, 20, 50);
  if (!pagination.ok) return apiError(env, requestId, 'input', pagination.message, 400);

  const rows = await db<ShowcaseRow[]>(
    env,
    `showcase?select=id,title,video_url,created_at&order=created_at.desc&limit=${pagination.value.limit}&offset=${pagination.value.offset}`,
  );

  return apiJson(env, {
    data: rows || [],
    meta: {
      limit: pagination.value.limit,
      offset: pagination.value.offset,
      count: (rows || []).length,
      has_more: (rows || []).length === pagination.value.limit,
    },
  }, requestId, 200, { 'Cache-Control': 'public, max-age=60' });
}
