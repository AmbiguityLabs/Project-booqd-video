import type { Env, SubrequestBudget } from '../types.ts';
import {
  CREDITS_PER_BDT,
  apiError,
  apiJson,
  parsePagination,
  readIdempotencyKey,
  validateEnumParam,
} from './api.ts';
import {
  BEATAPI_TASK_ID_RE,
  FREE_TEXT_MODELS,
  INPUT_KEY_RE,
  MAX_INPUT_AUDIO_BYTES,
  MAX_INPUT_IMAGE_BYTES,
  STRICT_UUID_RE,
  TERMINAL_FAIL_STATUSES,
  computeCreditCost,
  getBeatApiBaseUrl,
  isDynamicGenerationsEnabled,
  isModelEnabled,
  isMultiModelRpcEnabled,
  isNewGenerationsPaused,
} from './config.ts';
import {
  computeUsageReconciliation,
  extractBeatApiUsage,
  fetchCachedJson,
  resolveBeatApiCallbackUrl,
} from './beatapi-platform.ts';
import { authenticatedUserId, db, requireAuth, rpc } from './db.ts';
import { isAllowedVideoUrl, isPublicHttpsUrl } from './http.ts';
import { buildSignedInputUrl } from './media.ts';
import { getAdapter, listAdapters } from './registry.ts';
import {
  computeActualTextUsd,
  estimateMediaUsd,
  estimateTextTokens,
  estimateTextUsd,
  findPricingSpecsForModel,
  validateAgainstJsonSchema,
  validateChatMessages,
  validateOutputCount,
  type JsonSchema,
  type PricingGroup,
  type TextModelMeta,
} from './schema-validator.ts';

export type GenerationCategory = 'image' | 'audio' | 'text';
export type CatalogCategory = 'video' | GenerationCategory;

const ALLOWED_GEN_CATEGORIES = new Set<string>(['image', 'audio', 'text']);
const ALLOWED_CATALOG_CATEGORIES = new Set<string>(['video', 'image', 'audio', 'text']);
const ALLOWED_GEN_STATUSES = new Set<string>(['queued', 'sending', 'running', 'done', 'failed']);
const DEFAULT_MAX_TEXT_OUTPUT_TOKENS = 2048;
const HARD_MAX_TEXT_OUTPUT_TOKENS = 8192;
const MAX_STORED_ASSET_BYTES = Math.max(MAX_INPUT_IMAGE_BYTES, MAX_INPUT_AUDIO_BYTES); // 15 MB

interface UpstreamMediaModel {
  id: string;
  price_key?: string;
  input_schema?: JsonSchema;
  output_type?: string;
  availability?: string;
  availability_checked_at?: string;
  contract_version?: number;
  requires_topup?: boolean;
}

export interface GenerationRow {
  id: string;
  user_id?: string;
  category: GenerationCategory;
  model: string;
  provider: string;
  status: string;
  provider_task_id?: string | null;
  params_json?: Record<string, unknown> | null;
  output_json?: Record<string, unknown> | null;
  output_key?: string | null;
  cost: number | string;
  estimated_usd?: number | string | null;
  actual_usd?: number | string | null;
  refunded_credits?: number | string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  review_reason?: string | null;
  outbound_body?: string | null;
  last_checked_at?: string | null;
  created_at?: string;
  status_at?: string;
}

interface CatalogSnapshot {
  images: UpstreamMediaModel[];
  audios: UpstreamMediaModel[];
  texts: TextModelMeta[];
  workflows: { id: string; name?: string; description?: string }[];
  pricingGroups: PricingGroup[];
}

async function loadCatalogSnapshot(env: Env): Promise<CatalogSnapshot> {
  const base = getBeatApiBaseUrl(env);
  const [imgRes, audRes, txtRes, wfRes, priceRes] = await Promise.all([
    fetchCachedJson<{ data?: { data?: UpstreamMediaModel[] } }>(
      `media:image:${base}`,
      `${base}/media/models?media_type=image`,
    ),
    fetchCachedJson<{ data?: { data?: UpstreamMediaModel[] } }>(
      `media:audio:${base}`,
      `${base}/media/models?media_type=audio`,
    ),
    fetchCachedJson<{ data?: { data?: TextModelMeta[] } }>(`text:${base}`, `${base}/text/models`),
    fetchCachedJson<{ data?: { data?: { id: string; name?: string; description?: string }[] } }>(
      `workflows:${base}`,
      `${base}/workflows`,
    ),
    fetchCachedJson<{ data?: { groups?: PricingGroup[] } }>(`pricing:${base}`, `${base}/pricing`),
  ]);

  return {
    images: Array.isArray(imgRes?.data?.data) ? imgRes!.data!.data! : [],
    audios: Array.isArray(audRes?.data?.data) ? audRes!.data!.data! : [],
    texts: Array.isArray(txtRes?.data?.data) ? txtRes!.data!.data! : [],
    workflows: Array.isArray(wfRes?.data?.data) ? wfRes!.data!.data! : [],
    pricingGroups: Array.isArray(priceRes?.data?.groups) ? priceRes!.data!.groups! : [],
  };
}

function toNumber(v: unknown, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function safeCostToBdt(cost: number | null): number | null {
  if (cost === null) return null;
  return Math.round((cost / CREDITS_PER_BDT) * 100) / 100;
}

function inferImagePricePreview(
  model: UpstreamMediaModel,
  category: 'image' | 'audio',
  groups: PricingGroup[],
  allIds: string[],
  env: Env,
): { min_credits: number | null; max_credits: number | null; min_bdt: number | null; max_bdt: number | null; spec_count: number } {
  const specs = findPricingSpecsForModel(model.id, model.price_key, category, groups, allIds);
  const credits = specs
    .map((s) => computeCreditCost(s.beatapiUsd, env))
    .filter((n): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0);
  if (!credits.length) {
    return { min_credits: null, max_credits: null, min_bdt: null, max_bdt: null, spec_count: 0 };
  }
  const minCredits = Math.min(...credits);
  const maxCredits = Math.max(...credits);
  return {
    min_credits: minCredits,
    max_credits: maxCredits,
    min_bdt: safeCostToBdt(minCredits),
    max_bdt: safeCostToBdt(maxCredits),
    spec_count: credits.length,
  };
}

function toRetailTextRates(
  meta: TextModelMeta,
  isFree: boolean,
  env: Env,
): {
  input_credits_per_million: number | null;
  output_credits_per_million: number | null;
  input_bdt_per_million: number | null;
  output_bdt_per_million: number | null;
} {
  if (isFree) {
    return {
      input_credits_per_million: 0,
      output_credits_per_million: 0,
      input_bdt_per_million: 0,
      output_bdt_per_million: 0,
    };
  }
  const inCredits =
    typeof meta.input_usd_per_million === 'number' && meta.input_usd_per_million > 0
      ? computeCreditCost(meta.input_usd_per_million, env)
      : meta.input_usd_per_million === 0
        ? 0
        : null;
  const outCredits =
    typeof meta.output_usd_per_million === 'number' && meta.output_usd_per_million > 0
      ? computeCreditCost(meta.output_usd_per_million, env)
      : meta.output_usd_per_million === 0
        ? 0
        : null;
  return {
    input_credits_per_million: inCredits,
    output_credits_per_million: outCredits,
    input_bdt_per_million: safeCostToBdt(inCredits),
    output_bdt_per_million: safeCostToBdt(outCredits),
  };
}

function serializeGeneration(row: GenerationRow): Record<string, unknown> {
  return {
    id: row.id,
    category: row.category,
    model: row.model,
    provider: row.provider,
    status: row.status,
    cost: toNumber(row.cost),
    refunded_credits: toNullableNumber(row.refunded_credits),
    input_tokens: row.input_tokens ?? null,
    output_tokens: row.output_tokens ?? null,
    output: row.output_json ?? null,
    has_asset: Boolean(row.output_key || extractPrimaryMediaUrl(row.output_json)),
    asset_url: row.status === 'done' && (row.output_key || extractPrimaryMediaUrl(row.output_json)) ? `/v1/assets/${row.id}` : null,
    review: Boolean(row.review_reason),
    created_at: row.created_at ?? null,
    status_at: row.status_at ?? null,
  };
}

function extractPrimaryMediaUrl(output: unknown): { url: string; kind: 'image' | 'audio' | 'video'; mime?: string } | null {
  if (!output || typeof output !== 'object') return null;
  const o = output as Record<string, unknown>;
  if (Array.isArray(o.media)) {
    for (const item of o.media) {
      if (item && typeof item === 'object') {
        const m = item as Record<string, unknown>;
        if (typeof m.url === 'string' && isPublicHttpsUrl(m.url)) {
          const t = String(m.type || '').toLowerCase();
          return {
            url: m.url,
            kind: t === 'audio' ? 'audio' : t === 'video' ? 'video' : 'image',
            mime: typeof m.mime_type === 'string' ? m.mime_type : undefined,
          };
        }
      }
    }
  }
  if (Array.isArray(o.tracks)) {
    for (const track of o.tracks) {
      if (track && typeof track === 'object') {
        const t = track as Record<string, unknown>;
        const u = t.audio_url || t.url;
        if (typeof u === 'string' && isPublicHttpsUrl(u)) {
          return { url: u, kind: 'audio', mime: 'audio/mpeg' };
        }
      }
    }
  }
  if (Array.isArray(o.images)) {
    for (const img of o.images) {
      const u = typeof img === 'string' ? img : img && typeof img === 'object' ? (img as Record<string, unknown>).url : null;
      if (typeof u === 'string' && isPublicHttpsUrl(u)) {
        return { url: u, kind: 'image' };
      }
    }
  }
  for (const field of ['url', 'image_url', 'audio_url']) {
    const v = o[field];
    if (typeof v === 'string' && isPublicHttpsUrl(v)) {
      return { url: v, kind: field === 'audio_url' ? 'audio' : 'image' };
    }
  }
  return null;
}

function extFromMime(mime: string, fallbackKind: 'image' | 'audio' | 'video'): string {
  const m = mime.toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  if (m.includes('wav')) return 'wav';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('mp4') || m.includes('m4a')) return fallbackKind === 'audio' ? 'm4a' : 'mp4';
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  return fallbackKind === 'audio' ? 'mp3' : fallbackKind === 'video' ? 'mp4' : 'png';
}

function mimeFromKey(key: string): string {
  const ext = key.split('.').pop()?.toLowerCase() || '';
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'wav') return 'audio/wav';
  if (ext === 'ogg') return 'audio/ogg';
  if (ext === 'm4a') return 'audio/mp4';
  if (ext === 'mp3') return 'audio/mpeg';
  if (ext === 'mp4') return 'video/mp4';
  return 'application/octet-stream';
}

async function replaceR2KeysWithSignedUrls(
  value: unknown,
  env: Env,
  createdAtMs: number,
  ownerUid: string,
): Promise<unknown> {
  if (typeof value === 'string') {
    const m = value.match(INPUT_KEY_RE);
    if (m) {
      if (!ownerUid || m[1].toLowerCase() !== ownerUid.toLowerCase()) {
        throw new Error('foreign_r2_key');
      }
      return buildSignedInputUrl(env, value, createdAtMs);
    }
    return value;
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) out.push(await replaceR2KeysWithSignedUrls(item, env, createdAtMs, ownerUid));
    return out;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = await replaceR2KeysWithSignedUrls(v, env, createdAtMs, ownerUid);
    }
    return out;
  }
  return value;
}

/**
 * GET /v1/catalog/all
 * Unified live catalog across Video (34), Image (35), Audio (8), Text (63), and Workflows (3).
 */
export async function handleUnifiedCatalog(req: Request, env: Env, requestId: string): Promise<Response> {
  const { searchParams } = new URL(req.url);
  const categoryFilter = searchParams.get('category')?.trim().toLowerCase() || '';
  const includeSchema = searchParams.get('include_schema') === 'true';

  if (categoryFilter && !ALLOWED_CATALOG_CATEGORIES.has(categoryFilter) && categoryFilter !== 'workflows') {
    return apiError(env, requestId, 'input', 'category must be video, image, audio, text, or workflows.', 400);
  }

  const snap = await loadCatalogSnapshot(env);
  const dynEnabled = isDynamicGenerationsEnabled(env);
  const imageIds = snap.images.map((m) => m.id);
  const audioIds = snap.audios.map((m) => m.id);

  const videos = listAdapters().map((a) => ({
    id: a.id,
    category: 'video',
    family: a.family,
    name: a.displayName,
    enabled: isModelEnabled(env, a.id),
    providers: a.providers,
    input_modes: a.inputModes,
    requires_topup: a.requiresTopup,
    pricing_note: a.pricingNote,
  }));

  const images = snap.images.map((m) => {
    const range = inferImagePricePreview(m, 'image', snap.pricingGroups, imageIds, env);
    return {
      id: m.id,
      category: 'image',
      enabled: dynEnabled && Boolean(env.BEATAPI_KEY?.trim()),
      availability: m.availability ?? null,
      requires_topup: m.requires_topup ?? true,
      price_key: m.price_key ?? m.id,
      pricing: range,
      ...(includeSchema ? { input_schema: m.input_schema ?? null } : {}),
    };
  });

  const audios = snap.audios.map((m) => {
    const range = inferImagePricePreview(m, 'audio', snap.pricingGroups, audioIds, env);
    return {
      id: m.id,
      category: 'audio',
      enabled: dynEnabled && Boolean(env.BEATAPI_KEY?.trim()),
      availability: m.availability ?? null,
      requires_topup: m.requires_topup ?? true,
      price_key: m.price_key ?? m.id,
      pricing: range,
      ...(includeSchema ? { input_schema: m.input_schema ?? null } : {}),
    };
  });

  const texts = snap.texts.map((m) => {
    const isFree = FREE_TEXT_MODELS.has(m.id) || m.id.endsWith('-free');
    return {
      id: m.id,
      category: 'text',
      family: m.family ?? null,
      is_free: isFree,
      enabled: isFree ? Boolean(env.BEATAPI_KEY?.trim()) : dynEnabled && Boolean(env.BEATAPI_KEY?.trim()),
      context_length: m.context_length ?? null,
      max_output_tokens: m.max_output_tokens ?? null,
      ...toRetailTextRates(m, isFree, env),
      capabilities: m.capabilities ?? [],
      modalities: m.modalities ?? null,
      description: m.description ?? null,
    };
  });

  const counts = {
    video: videos.length,
    image: images.length,
    audio: audios.length,
    text: texts.length,
    workflows: snap.workflows.length,
    total_models: videos.length + images.length + audios.length + texts.length,
  };

  if (categoryFilter === 'video') return apiJson(env, { counts, data: videos }, requestId, 200, { 'Cache-Control': 'public, max-age=120' });
  if (categoryFilter === 'image') return apiJson(env, { counts, data: images }, requestId, 200, { 'Cache-Control': 'public, max-age=120' });
  if (categoryFilter === 'audio') return apiJson(env, { counts, data: audios }, requestId, 200, { 'Cache-Control': 'public, max-age=120' });
  if (categoryFilter === 'text') return apiJson(env, { counts, data: texts }, requestId, 200, { 'Cache-Control': 'public, max-age=120' });
  if (categoryFilter === 'workflows') return apiJson(env, { counts, data: snap.workflows }, requestId, 200, { 'Cache-Control': 'public, max-age=120' });

  return apiJson(
    env,
    {
      counts,
      dynamic_generations_enabled: dynEnabled,
      credits_per_bdt: CREDITS_PER_BDT,
      data: {
        video: videos,
        image: images,
        audio: audios,
        text: texts,
        workflows: snap.workflows,
      },
    },
    requestId,
    200,
    { 'Cache-Control': 'public, max-age=120' },
  );
}

/**
 * GET /v1/catalog/:category/:modelId
 * Returns exact live schema and pricing specs for any model across video/image/audio/text.
 */
export async function handleGetCatalogModel(
  env: Env,
  requestId: string,
  categoryRaw: string,
  modelId: string,
): Promise<Response> {
  const category = categoryRaw.trim().toLowerCase() as CatalogCategory;
  if (!ALLOWED_CATALOG_CATEGORIES.has(category)) {
    return apiError(env, requestId, 'input', 'category must be video, image, audio, or text.', 400);
  }

  if (category === 'video') {
    const adapter = getAdapter(modelId);
    if (!adapter) return apiError(env, requestId, 'not_found', `Video model "${modelId}" was not found.`, 404);
    return apiJson(
      env,
      {
        data: {
          id: adapter.id,
          category: 'video',
          family: adapter.family,
          name: adapter.displayName,
          enabled: isModelEnabled(env, adapter.id),
          providers: adapter.providers,
          default_provider: adapter.defaultProvider,
          input_modes: adapter.inputModes,
          requires_topup: adapter.requiresTopup,
          pricing_note: adapter.pricingNote,
          capabilities: adapter.capabilities ?? {},
        },
      },
      requestId,
      200,
      { 'Cache-Control': 'public, max-age=120' },
    );
  }

  const snap = await loadCatalogSnapshot(env);
  if (category === 'image' || category === 'audio') {
    const list = category === 'image' ? snap.images : snap.audios;
    const found = list.find((m) => m.id === modelId);
    if (!found) return apiError(env, requestId, 'not_found', `${category} model "${modelId}" was not found.`, 404);
    const specs = findPricingSpecsForModel(
      found.id,
      found.price_key,
      category,
      snap.pricingGroups,
      list.map((m) => m.id),
    );

    return apiJson(
      env,
      {
        data: {
          id: found.id,
          category,
          enabled: isDynamicGenerationsEnabled(env) && Boolean(env.BEATAPI_KEY?.trim()),
          availability: found.availability ?? null,
          availability_checked_at: found.availability_checked_at ?? null,
          requires_topup: found.requires_topup ?? true,
          price_key: found.price_key ?? found.id,
          input_schema: found.input_schema ?? null,
          pricing_specs: specs.map((s) => {
            const credits = computeCreditCost(s.beatapiUsd, env);
            return {
              id: s.id,
              spec: s.spec,
              cost_credits: credits,
              estimated_bdt: safeCostToBdt(credits),
            };
          }),
        },
      },
      requestId,
      200,
      { 'Cache-Control': 'public, max-age=120' },
    );
  }

  const foundText = snap.texts.find((m) => m.id === modelId);
  if (!foundText) return apiError(env, requestId, 'not_found', `Text model "${modelId}" was not found.`, 404);
  const isFree = FREE_TEXT_MODELS.has(foundText.id) || foundText.id.endsWith('-free');
  const publicText = { ...(foundText as unknown as Record<string, unknown>) };
  delete publicText.input_usd_per_million;
  delete publicText.output_usd_per_million;
  return apiJson(
    env,
    {
      data: {
        ...publicText,
        category: 'text',
        is_free: isFree,
        enabled: isFree ? Boolean(env.BEATAPI_KEY?.trim()) : isDynamicGenerationsEnabled(env) && Boolean(env.BEATAPI_KEY?.trim()),
        ...toRetailTextRates(foundText, isFree, env),
      },
    },
    requestId,
    200,
    { 'Cache-Control': 'public, max-age=120' },
  );
}

interface PreparedDynamicRequest {
  category: GenerationCategory;
  modelId: string;
  isFree: boolean;
  sanitizedPayload: Record<string, unknown>;
  r2Keys: string[];
  estimatedUsd: number;
  costCredits: number;
  pricingBasis: string;
  matchedSpecId: string | null;
  requiresTopup: boolean;
  availability: string | null;
  textMeta?: TextModelMeta;
  inputTokensEst?: number;
  maxOutputTokens?: number;
}

async function validateAndPriceDynamic(
  category: GenerationCategory,
  rawBody: Record<string, unknown>,
  ownerUid: string | null,
  env: Env,
): Promise<{ ok: true; value: PreparedDynamicRequest } | { ok: false; code: string; message: string; status: number }> {
  const modelId = typeof rawBody.model === 'string' ? rawBody.model.trim() : '';
  if (!modelId) {
    return { ok: false, code: 'input', message: 'model is required.', status: 400 };
  }

  const snap = await loadCatalogSnapshot(env);

  if (category === 'text') {
    const meta = snap.texts.find((m) => m.id === modelId);
    if (!meta) {
      return { ok: false, code: 'unsupported_model', message: `Text model "${modelId}" is not available.`, status: 400 };
    }
    const msgCheck = validateChatMessages(rawBody.messages);
    if (!msgCheck.ok) {
      return { ok: false, code: msgCheck.error, message: msgCheck.message, status: 400 };
    }
    const messages = msgCheck.value;
    if (rawBody.stream === true) {
      return {
        ok: false,
        code: 'input',
        message: 'Streaming is not supported on metered text requests yet. Omit stream or set stream: false for exact usage billing.',
        status: 400,
      };
    }

    const modelMaxOut =
      typeof meta.max_output_tokens === 'number' && meta.max_output_tokens > 0
        ? Math.min(meta.max_output_tokens, HARD_MAX_TEXT_OUTPUT_TOKENS)
        : HARD_MAX_TEXT_OUTPUT_TOKENS;
    let maxTokens = DEFAULT_MAX_TEXT_OUTPUT_TOKENS;
    if (rawBody.max_tokens !== undefined) {
      if (typeof rawBody.max_tokens !== 'number' || !Number.isInteger(rawBody.max_tokens) || rawBody.max_tokens < 1) {
        return { ok: false, code: 'input', message: 'max_tokens must be a positive integer.', status: 400 };
      }
      maxTokens = Math.min(rawBody.max_tokens, modelMaxOut);
    } else {
      maxTokens = Math.min(DEFAULT_MAX_TEXT_OUTPUT_TOKENS, modelMaxOut);
    }

    const inputTokensEst = estimateTextTokens(messages);
    const est = estimateTextUsd(meta, inputTokensEst, maxTokens);
    if (!est) {
      return { ok: false, code: 'pricing_config', message: 'Pricing for this model is temporarily unavailable.', status: 500 };
    }

    const costCredits = est.isFree ? 0 : computeCreditCost(est.estimatedUsd, env);
    if (!est.isFree && costCredits === null) {
      return { ok: false, code: 'pricing_config', message: 'Pricing is temporarily unavailable. Please try again shortly.', status: 500 };
    }

    const payload: Record<string, unknown> = {
      model: modelId,
      messages,
      max_tokens: maxTokens,
      stream: false,
    };
    if (typeof rawBody.temperature === 'number' && rawBody.temperature >= 0 && rawBody.temperature <= 2) {
      payload.temperature = rawBody.temperature;
    }
    if (typeof rawBody.top_p === 'number' && rawBody.top_p > 0 && rawBody.top_p <= 1) {
      payload.top_p = rawBody.top_p;
    }

    return {
      ok: true,
      value: {
        category: 'text',
        modelId,
        isFree: est.isFree,
        sanitizedPayload: payload,
        r2Keys: [],
        estimatedUsd: est.estimatedUsd,
        costCredits: costCredits ?? 0,
        pricingBasis: est.isFree ? 'free' : 'per_token_cap',
        matchedSpecId: null,
        requiresTopup: !est.isFree,
        availability: 'available',
        textMeta: meta,
        inputTokensEst,
        maxOutputTokens: maxTokens,
      },
    };
  }

  // Image or Audio: validate dynamically against live upstream JSON Schema
  const modelList = category === 'image' ? snap.images : snap.audios;
  const meta = modelList.find((m) => m.id === modelId);
  if (!meta) {
    return { ok: false, code: 'unsupported_model', message: `${category} model "${modelId}" is not available.`, status: 400 };
  }

  // Strip wrapper-only keys before passing to upstream schema validator
  const upstreamCandidate: Record<string, unknown> = { ...rawBody };
  delete upstreamCandidate.category;
  delete upstreamCandidate.key;

  const validated = validateAgainstJsonSchema(upstreamCandidate, meta.input_schema, {
    modelId,
    ownerUid,
  });
  if (!validated.ok) {
    return { ok: false, code: validated.error, message: validated.message, status: 400 };
  }

  if (category === 'image') {
    const countCheck = validateOutputCount(validated.value);
    if (!countCheck.ok) {
      return { ok: false, code: countCheck.error, message: countCheck.message, status: 400 };
    }
  }

  const price = estimateMediaUsd(
    category,
    modelId,
    meta.price_key,
    validated.value,
    snap.pricingGroups,
    modelList.map((m) => m.id),
  );
  if (!price) {
    return { ok: false, code: 'pricing_config', message: 'Live pricing for this model is temporarily unavailable.', status: 500 };
  }

  const costCredits = computeCreditCost(price.estimatedUsd, env);
  if (costCredits === null) {
    return { ok: false, code: 'pricing_config', message: 'Pricing is temporarily unavailable. Please try again shortly.', status: 500 };
  }

  return {
    ok: true,
    value: {
      category,
      modelId,
      isFree: false,
      sanitizedPayload: validated.value,
      r2Keys: validated.r2Keys,
      estimatedUsd: price.estimatedUsd,
      costCredits,
      pricingBasis: price.pricingBasis,
      matchedSpecId: price.matchedSpecId,
      requiresTopup: meta.requires_topup ?? true,
      availability: meta.availability ?? null,
    },
  };
}

/**
 * POST /v1/generations/estimate
 * Unified dry-run validator & cost estimator for video, image, audio, and text. Zero debit.
 */
export async function handleEstimateGeneration(req: Request, env: Env, requestId: string): Promise<Response> {
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(env, requestId, 'input', 'Request body must be a JSON object.', 400);
  }

  const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() : 'image';
  if (category === 'video') {
    const { handleEstimateJob } = await import('./account.ts');
    return handleEstimateJob(new Request(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(body) }), env, requestId);
  }
  if (!ALLOWED_GEN_CATEGORIES.has(category)) {
    return apiError(env, requestId, 'input', 'category must be video, image, audio, or text.', 400);
  }

  const uid = await authenticatedUserId(req, env, 'read').catch(() => null);
  const prepared = await validateAndPriceDynamic(category as GenerationCategory, body, uid, env);
  if (!prepared.ok) {
    return apiError(env, requestId, prepared.code, prepared.message, prepared.status);
  }

  const p = prepared.value;
  const enabled =
    p.category === 'text' && p.isFree
      ? Boolean(env.BEATAPI_KEY?.trim())
      : isDynamicGenerationsEnabled(env) && Boolean(env.BEATAPI_KEY?.trim()) && isMultiModelRpcEnabled(env);

  return apiJson(
    env,
    {
      data: {
        valid: true,
        enabled,
        category: p.category,
        model: p.modelId,
        is_free: p.isFree,
        availability: p.availability,
        requires_topup: p.requiresTopup,
        pricing_basis: p.pricingBasis,
        matched_spec_id: p.matchedSpecId,
        cost_credits: p.isFree ? 0 : p.costCredits,
        credits_per_bdt: CREDITS_PER_BDT,
        estimated_bdt: p.isFree ? 0 : safeCostToBdt(p.costCredits),
        ...(p.category === 'text'
          ? {
              input_tokens_estimate: p.inputTokensEst,
              max_output_tokens_reserved: p.maxOutputTokens,
            }
          : { required_uploads_count: p.r2Keys.length }),
      },
    },
    requestId,
  );
}

/**
 * Settles a completed/failed async image or audio generation from webhook, cron poll, or GET status.
 */
export async function completeBeatApiGeneration(
  env: Env,
  row: GenerationRow,
  taskData: {
    status?: unknown;
    output?: Record<string, unknown>;
    usage?: unknown;
  },
  budget: SubrequestBudget | null,
): Promise<{ action: 'done' | 'failed' | 'pending' | 'review'; refunded_credits?: number }> {
  const usage = extractBeatApiUsage(taskData?.usage);
  const status = String(taskData?.status || '').toLowerCase();

  if (TERMINAL_FAIL_STATUSES.has(status)) {
    const settledUsd =
      typeof usage.credits_settled === 'number' && usage.credits_settled > 0
        ? usage.credits_settled
        : typeof usage.credits_charged === 'number' && usage.credits_charged > 0
          ? usage.credits_charged
          : 0;
    if (settledUsd > 0) {
      const chargedCredits = computeCreditCost(settledUsd, env);
      if (chargedCredits !== null && chargedCredits > 0) {
        console.log('Generation failed with partial provider charge', row.id, status, settledUsd, chargedCredits);
        const partialRefund = await rpc<number>(
          env,
          'fail_generation_partial',
          { p_gen: row.id, p_charged_credits: chargedCredits, p_actual_usd: settledUsd },
          budget,
        );
        return {
          action: 'failed',
          refunded_credits: typeof partialRefund === 'number' && partialRefund > 0 ? partialRefund : 0,
        };
      }
    }
    console.log('Generation failed; refunding credits', row.id, status);
    await rpc(env, 'fail_generation', { p_gen: row.id }, budget);
    return { action: 'failed' };
  }

  if (status !== 'succeeded') {
    return { action: 'pending' };
  }

  const outputObj = taskData.output && typeof taskData.output === 'object' ? taskData.output : {};
  const primary = extractPrimaryMediaUrl(outputObj);

  let outputKey: string | null = null;
  if (primary && row.user_id && isAllowedVideoUrl(primary.url, env) && (!budget || budget.hasBudget(2))) {
    try {
      if (budget) budget.take(1);
      const mediaRes = await fetch(primary.url, { redirect: 'manual' });
      const ct = (mediaRes.headers.get('Content-Type') || '').toLowerCase();
      const len = Number(mediaRes.headers.get('Content-Length') || 0);
      if (mediaRes.ok && (ct.startsWith('image/') || ct.startsWith('audio/')) && len > 0 && len <= MAX_STORED_ASSET_BYTES) {
        const bytes = new Uint8Array(await mediaRes.arrayBuffer());
        if (bytes.byteLength > 0 && bytes.byteLength <= MAX_STORED_ASSET_BYTES) {
          const ext = extFromMime(ct, primary.kind);
          const candidateKey = `outputs/${row.user_id}/${row.id}.${ext}`;
          await env.VIDEOS.put(candidateKey, bytes, { httpMetadata: { contentType: ct.split(';')[0] } });
          outputKey = candidateKey;
        }
      }
    } catch {
      // Asset caching is best-effort; output_json still retains the provider result.
    }
  }

  const recon = computeUsageReconciliation({ cost: toNumber(row.cost) }, usage, env, {
    requireMultiModelFlag: false,
  });
  const applied = await rpc<number>(
    env,
    'finish_generation',
    {
      p_gen: row.id,
      p_output_json: outputObj,
      p_output_key: outputKey,
      p_actual_usd: recon.actualUsd,
      p_refund_credits: recon.refundCredits,
      p_input_tokens: null,
      p_output_tokens: null,
      p_undercharged: recon.undercharged,
    },
    budget,
  );

  return {
    action: 'done',
    refunded_credits: typeof applied === 'number' && applied > 0 ? applied : 0,
  };
}

/**
 * POST /v1/generations
 * Unified billed creation endpoint for Image (35), Audio (8), and Text (63) models.
 */
export async function handleCreateGeneration(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'generate');
  if (!auth.ok) {
    return apiError(env, requestId, auth.code, auth.message, auth.status);
  }
  const uid = auth.principal.userId;

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(env, requestId, 'input', 'Request body must be a JSON object.', 400);
  }

  const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() : '';
  if (!ALLOWED_GEN_CATEGORIES.has(category)) {
    return apiError(
      env,
      requestId,
      'input',
      'category must be image, audio, or text. Use POST /v1/jobs for video generation.',
      400,
    );
  }

  if (!env.BEATAPI_KEY?.trim()) {
    return apiError(env, requestId, 'provider_config', 'This generation service is temporarily unavailable.', 500);
  }

  if (!(await rpc<boolean>(env, 'hit_job_create', { p_user: uid }))) {
    return apiError(env, requestId, 'rate_limited', 'Too many requests. Please wait a moment and try again.', 429);
  }

  const prepared = await validateAndPriceDynamic(category as GenerationCategory, body, uid, env);
  if (!prepared.ok) {
    return apiError(env, requestId, prepared.code, prepared.message, prepared.status);
  }
  const p = prepared.value;

  // Free text models bypass billing completely (rate-limited above)
  if (p.category === 'text' && p.isFree) {
    const res = await fetch(`${getBeatApiBaseUrl(env)}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.BEATAPI_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(p.sanitizedPayload),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      return apiJson(env, data ?? { error: 'upstream_error' }, requestId, res.status);
    }
    return apiJson(
      env,
      {
        data: {
          category: 'text',
          model: p.modelId,
          status: 'done',
          is_free: true,
          cost: 0,
          output: data,
        },
      },
      requestId,
    );
  }

  // All paid image/audio/text generations fail closed unless enabled
  if (!isDynamicGenerationsEnabled(env)) {
    return apiError(
      env,
      requestId,
      'generations_disabled',
      'Paid image, audio, and text generations are currently unavailable.',
      403,
    );
  }

  // Pause new paid requests while leaving ENABLE_DYNAMIC_GENERATIONS on so pending jobs settle normally
  if (isNewGenerationsPaused(env)) {
    return apiError(
      env,
      requestId,
      'generations_paused',
      'New paid generations are temporarily paused. Existing requests continue to settle normally.',
      503,
    );
  }

  const key = readIdempotencyKey(req, body.key);
  if (!key) {
    return apiError(
      env,
      requestId,
      'input',
      'Please provide a valid Idempotency-Key header (8–64 letters, numbers, hyphens, or underscores).',
      400,
    );
  }

  // Verify every referenced R2 input key belongs to this user and exists
  for (const r2Key of p.r2Keys) {
    const m = r2Key.match(INPUT_KEY_RE);
    if (!m || m[1].toLowerCase() !== uid.toLowerCase()) {
      return apiError(env, requestId, 'invalid_image_key', 'Referenced media key does not belong to your account.', 400);
    }
    if (!(await env.VIDEOS.head(r2Key))) {
      return apiError(env, requestId, 'image_not_found', 'Referenced uploaded media was not found.', 400);
    }
  }

  let genId: string;
  try {
    genId = await rpc<string>(env, 'reserve_generation', {
      p_user: uid,
      p_key: key,
      p_category: p.category,
      p_model: p.modelId,
      p_provider: 'beatapi',
      p_params_json: p.sanitizedPayload,
      p_cost: p.costCredits,
      p_estimated_usd: p.estimatedUsd,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    const code = ['no_balance', 'key_reused', 'invalid_cost', 'daily_cap'].find((c) => msg.includes(c));
    if (!code) throw err;
    return apiError(
      env,
      requestId,
      code,
      code === 'daily_cap'
        ? 'Global daily generation limit has been reached. Please try again tomorrow.'
        : code === 'no_balance'
          ? 'Insufficient wallet balance for this request.'
          : code === 'key_reused'
            ? 'This idempotency key was already used with different parameters.'
            : 'Unable to calculate cost for this request.',
      code === 'daily_cap' ? 429 : 400,
    );
  }

  // Synchronous metered Text generation: reserve -> execute -> refund exact unused tokens immediately!
  if (p.category === 'text') {
    const claimed = await rpc<boolean>(env, 'claim_generation', { p_gen: genId }).catch(() => false);
    if (!claimed) {
      const [existing] = await db<GenerationRow[]>(
        env,
        `generations?id=eq.${genId}&user_id=eq.${uid}&select=id,category,model,provider,status,cost,refunded_credits,input_tokens,output_tokens,output_json,output_key,review_reason,created_at,status_at`,
      ).catch(() => []);
      if (existing) {
        return apiJson(env, { data: serializeGeneration(existing) }, requestId);
      }
      return apiError(env, requestId, 'conflict', 'Request is already being processed.', 409);
    }

    let res: Response;
    try {
      res = await fetch(`${getBeatApiBaseUrl(env)}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.BEATAPI_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(p.sanitizedPayload),
      });
    } catch (err) {
      console.log('Text generation network error', genId, err instanceof Error ? err.message : String(err));
      await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ review_reason: 'send_network_error' }),
      }).catch(() => {});
      return apiError(env, requestId, 'upstream_error', 'Generation failed due to a network error. Please check status shortly.', 502);
    }

    const payload = (await res.json().catch(() => null)) as {
      choices?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; credits_settled?: unknown; credits_charged?: unknown };
      error?: { message?: unknown };
    } | null;

    if (!res.ok) {
      const definiteReject = [400, 401, 402, 403, 404, 410, 422, 429, 503].includes(res.status);
      if (definiteReject) {
        await rpc(env, 'fail_generation', { p_gen: genId }).catch(() => {});
      } else {
        await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ review_reason: 'send_unknown' }),
        }).catch(() => {});
      }
      return apiError(
        env,
        requestId,
        'generation_failed',
        typeof payload?.error?.message === 'string' ? payload.error.message : 'Unable to complete text generation.',
        definiteReject ? 400 : 502,
      );
    }

    // Non-JSON or missing choices: never finish or refund automatically; flag for operator review.
    if (!payload || !Array.isArray(payload.choices)) {
      await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ review_reason: 'send_unknown' }),
      }).catch(() => {});
      return apiError(env, requestId, 'upstream_error', 'Received an incomplete response from the provider. Please check status shortly.', 502);
    }

    const promptTokens = typeof payload.usage?.prompt_tokens === 'number' && payload.usage.prompt_tokens >= 0 ? payload.usage.prompt_tokens : 0;
    const completionTokens = typeof payload.usage?.completion_tokens === 'number' && payload.usage.completion_tokens >= 0 ? payload.usage.completion_tokens : 0;
    const hasTokens = promptTokens > 0 || completionTokens > 0;
    const providerUsage = extractBeatApiUsage(payload.usage);
    // Treat provider USD === 0 as missing usage info for paid text models (never assume free).
    const positiveProviderUsd =
      typeof providerUsage.credits_settled === 'number' && providerUsage.credits_settled > 0
        ? providerUsage.credits_settled
        : typeof providerUsage.credits_charged === 'number' && providerUsage.credits_charged > 0
          ? providerUsage.credits_charged
          : null;
    const rawTokenUsd = hasTokens && p.textMeta ? computeActualTextUsd(p.textMeta, promptTokens, completionTokens) : null;
    const positiveTokenUsd = typeof rawTokenUsd === 'number' && rawTokenUsd > 0 ? rawTokenUsd : null;
    const actualUsd = positiveProviderUsd ?? positiveTokenUsd;
    const usageMissing = actualUsd === null;

    let refundCredits = 0;
    let undercharged = false;
    if (actualUsd !== null && actualUsd > 0) {
      const actualCredits = computeCreditCost(actualUsd, env);
      if (actualCredits !== null) {
        if (p.costCredits > actualCredits) {
          refundCredits = Math.min(p.costCredits - actualCredits, Math.max(0, p.costCredits - 1));
        } else if (actualCredits > p.costCredits) {
          undercharged = true;
        }
      }
    }

    const appliedRefund = await rpc<number>(env, 'finish_generation', {
      p_gen: genId,
      p_output_json: payload,
      p_output_key: null,
      p_actual_usd: actualUsd,
      p_refund_credits: refundCredits,
      p_input_tokens: hasTokens ? promptTokens : null,
      p_output_tokens: hasTokens ? completionTokens : null,
      p_undercharged: undercharged,
    }).catch(() => 0);

    // Flag usage_missing AFTER finish_generation so status transition trigger never clears it.
    if (usageMissing) {
      await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ review_reason: 'usage_missing' }),
      }).catch(() => {});
    }

    return apiJson(
      env,
      {
        data: {
          id: genId,
          category: 'text',
          model: p.modelId,
          provider: 'beatapi',
          status: 'done',
          cost: p.costCredits,
          refunded_credits: typeof appliedRefund === 'number' ? appliedRefund : 0,
          net_cost: p.costCredits - (typeof appliedRefund === 'number' ? appliedRefund : 0),
          input_tokens: hasTokens ? promptTokens : null,
          output_tokens: hasTokens ? completionTokens : null,
          output: payload,
        },
      },
      requestId,
    );
  }

  // Asynchronous Image or Audio task
  const claimed = await rpc<boolean>(env, 'claim_generation', { p_gen: genId }).catch(() => false);
  if (!claimed) {
    return apiJson(
      env,
      {
        data: {
          id: genId,
          category: p.category,
          model: p.modelId,
          provider: 'beatapi',
          cost: p.costCredits,
        },
      },
      requestId,
    );
  }

  const [createdRow] = await db<GenerationRow[]>(
    env,
    `generations?id=eq.${genId}&select=created_at&limit=1`,
  ).catch(() => []);
  const parsedCreatedMs = typeof createdRow?.created_at === 'string' ? Date.parse(createdRow.created_at) : NaN;
  const createdAtMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : Date.now();
  let outboundBody: Record<string, unknown>;
  try {
    outboundBody = (await replaceR2KeysWithSignedUrls(p.sanitizedPayload, env, createdAtMs, uid)) as Record<string, unknown>;
  } catch {
    await rpc(env, 'fail_generation', { p_gen: genId }).catch(() => {});
    return apiError(env, requestId, 'invalid_image_key', 'Referenced media key does not belong to your account.', 400);
  }
  const cb = resolveBeatApiCallbackUrl(env);
  if (cb) outboundBody.callback_url = cb;
  const serializedOutbound = JSON.stringify(outboundBody);

  // Persist exact outbound JSON string so retries send the identical payload with Idempotency-Key: genId.
  await db(env, `generations?id=eq.${genId}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ outbound_body: serializedOutbound }),
  }).catch(() => {});

  const upstreamPath = p.category === 'image' ? 'images/tasks' : 'audios/tasks';
  let res: Response;
  try {
    res = await fetch(`${getBeatApiBaseUrl(env)}/${upstreamPath}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.BEATAPI_KEY}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': genId,
      },
      body: serializedOutbound,
    });
  } catch (err) {
    console.log('Media generation dispatch error', genId, err instanceof Error ? err.message : String(err));
    await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ review_reason: 'send_network_error' }),
    }).catch(() => {});
    return apiJson(env, { data: { id: genId, category: p.category, model: p.modelId, status: 'sending', cost: p.costCredits } }, requestId, 202);
  }

  const upstreamJson = (await res.json().catch(() => null)) as {
    data?: { id?: unknown };
    error?: { code?: unknown; message?: unknown };
  } | null;
  const taskId = upstreamJson?.data?.id;
  const rejected = [400, 401, 402, 403, 404, 410, 422, 429, 503];

  if (res.ok && typeof taskId === 'string' && taskId.length > 0) {
    await rpc(env, 'set_generation_task', { p_gen: genId, p_task: taskId });
    return apiJson(
      env,
      {
        data: {
          id: genId,
          category: p.category,
          model: p.modelId,
          provider: 'beatapi',
          status: 'running',
          cost: p.costCredits,
        },
      },
      requestId,
      202,
    );
  }

  if (rejected.includes(res.status)) {
    console.log('Media generation rejected by provider', genId, p.modelId, res.status, upstreamJson?.error?.code);
    await rpc(env, 'fail_generation', { p_gen: genId });
    return apiError(
      env,
      requestId,
      'generation_rejected',
      typeof upstreamJson?.error?.message === 'string'
        ? upstreamJson.error.message
        : 'The request could not be accepted by the model provider. Your credits have been refunded.',
      400,
    );
  }

  await db(env, `generations?id=eq.${genId}&review_reason=is.null`, {
    method: 'PATCH',
    headers: { Prefer: 'return=minimal' },
    body: JSON.stringify({ review_reason: 'send_unknown' }),
  }).catch(() => {});

  return apiJson(env, { data: { id: genId, category: p.category, model: p.modelId, status: 'sending', cost: p.costCredits } }, requestId, 202);
}

export async function handleListGenerations(req: Request, env: Env, requestId: string): Promise<Response> {
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  if (!isDynamicGenerationsEnabled(env)) {
    return apiError(env, requestId, 'generations_disabled', 'Dynamic generations are currently unavailable.', 403);
  }

  const { searchParams } = new URL(req.url);
  const pagination = parsePagination(searchParams, 20, 100);
  if (!pagination.ok) return apiError(env, requestId, 'input', pagination.message, 400);

  const catCheck = validateEnumParam(searchParams.get('category'), ALLOWED_GEN_CATEGORIES, 'category');
  if (!catCheck.ok) return apiError(env, requestId, 'input', catCheck.message, 400);

  const statusCheck = validateEnumParam(searchParams.get('status'), ALLOWED_GEN_STATUSES, 'status');
  if (!statusCheck.ok) return apiError(env, requestId, 'input', statusCheck.message, 400);

  const catFilter = catCheck.value ? `&category=eq.${encodeURIComponent(catCheck.value)}` : '';
  const statusFilter = statusCheck.value ? `&status=eq.${encodeURIComponent(statusCheck.value)}` : '';
  const cols =
    'id,category,model,provider,status,cost,refunded_credits,input_tokens,output_tokens,output_json,output_key,review_reason,created_at,status_at';

  const rows = await db<GenerationRow[]>(
    env,
    `generations?user_id=eq.${uid}${catFilter}${statusFilter}&select=${cols}&order=created_at.desc&limit=${pagination.value.limit}&offset=${pagination.value.offset}`,
  );
  const data = (rows || []).map(serializeGeneration);

  return apiJson(
    env,
    {
      data,
      meta: {
        limit: pagination.value.limit,
        offset: pagination.value.offset,
        count: data.length,
        has_more: data.length === pagination.value.limit,
      },
    },
    requestId,
    200,
    { 'Cache-Control': 'private, no-store' },
  );
}

export async function handleGetGeneration(req: Request, env: Env, requestId: string, id: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(id)) return apiError(env, requestId, 'invalid_id', 'Invalid generation ID.', 400);
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  if (!isDynamicGenerationsEnabled(env)) {
    return apiError(env, requestId, 'generations_disabled', 'Dynamic generations are currently unavailable.', 403);
  }

  const cols =
    'id,user_id,category,model,provider,status,provider_task_id,cost,refunded_credits,input_tokens,output_tokens,output_json,output_key,review_reason,last_checked_at,created_at,status_at';
  const [row] = await db<GenerationRow[]>(env, `generations?id=eq.${id}&user_id=eq.${uid}&select=${cols}&limit=1`);
  if (!row) return apiError(env, requestId, 'not_found', 'Generation not found.', 404);

  // Instant status refresh on read (with 8s cooldown) so fast image/audio jobs return promptly without waiting for cron.
  const lastMs = row.last_checked_at ? Date.parse(row.last_checked_at) : 0;
  if (
    row.status === 'running' &&
    row.provider_task_id &&
    env.BEATAPI_KEY?.trim() &&
    Date.now() - lastMs > 8000
  ) {
    try {
      await db(env, `generations?id=eq.${row.id}`, {
        method: 'PATCH',
        headers: { Prefer: 'return=minimal' },
        body: JSON.stringify({ last_checked_at: new Date().toISOString() }),
      }).catch(() => {});

      const taskRes = await fetch(`${getBeatApiBaseUrl(env)}/tasks/${encodeURIComponent(row.provider_task_id)}`, {
        headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
      });
      if (taskRes.ok) {
        const taskJson = (await taskRes.json().catch(() => null)) as {
          data?: { status?: unknown; output?: Record<string, unknown>; usage?: unknown };
        } | null;
        if (taskJson?.data) {
          const settled = await completeBeatApiGeneration(env, row, taskJson.data, null);
          if (settled.action !== 'pending') {
            const [refreshed] = await db<GenerationRow[]>(env, `generations?id=eq.${id}&user_id=eq.${uid}&select=${cols}&limit=1`);
            if (refreshed) return apiJson(env, { data: serializeGeneration(refreshed) }, requestId, 200, { 'Cache-Control': 'private, no-store' });
          }
        }
      }
    } catch {
      // Return current DB snapshot if transient refresh fails.
    }
  }

  return apiJson(env, { data: serializeGeneration(row) }, requestId, 200, { 'Cache-Control': 'private, no-store' });
}

export async function handleCancelGeneration(req: Request, env: Env, requestId: string, id: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(id)) return apiError(env, requestId, 'invalid_id', 'Invalid generation ID.', 400);
  const auth = await requireAuth(req, env, 'generate');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  if (!isDynamicGenerationsEnabled(env)) {
    return apiError(env, requestId, 'generations_disabled', 'Dynamic generations are currently unavailable.', 403);
  }
  if (!env.BEATAPI_KEY?.trim()) {
    return apiError(env, requestId, 'provider_config', 'This generation service is temporarily unavailable.', 500);
  }

  const [row] = await db<GenerationRow[]>(
    env,
    `generations?id=eq.${id}&user_id=eq.${uid}&select=id,status,category,provider_task_id&limit=1`,
  );
  if (!row) return apiError(env, requestId, 'not_found', 'Generation not found.', 404);
  if (row.status === 'done' || row.status === 'failed') {
    return apiError(env, requestId, 'task_not_queued', 'This generation has already finished and cannot be cancelled.', 409);
  }
  if (!row.provider_task_id || !BEATAPI_TASK_ID_RE.test(row.provider_task_id)) {
    return apiError(env, requestId, 'task_not_queued', 'This generation is not queued for cancellation yet.', 409);
  }

  const res = await fetch(`${getBeatApiBaseUrl(env)}/tasks/${encodeURIComponent(row.provider_task_id)}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
  });
  if (res.status === 200) {
    await rpc(env, 'fail_generation', { p_gen: row.id });
    return apiJson(env, { ok: true, id: row.id, status: 'failed' }, requestId);
  }
  if (res.status === 409) {
    return apiError(env, requestId, 'task_not_queued', 'This task has already started or finished.', 409);
  }
  if (res.status === 404) {
    return apiError(env, requestId, 'not_found', 'Generation task was not found at provider.', 404);
  }
  return apiError(env, requestId, 'cancel_failed', 'Unable to cancel this generation right now.', 502);
}

/**
 * GET /v1/assets/:id
 * Owner-only delivery for completed image/audio outputs (R2 primary, safe allowlisted CDN fallback).
 */
const SAFE_ASSET_MIME_RE = /^(image\/(png|jpeg|jpg|webp|gif|avif)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/octet-stream)$/i;

export async function handleGetAsset(req: Request, env: Env, requestId: string, id: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(id)) return apiError(env, requestId, 'invalid_id', 'Invalid asset ID.', 400);
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return apiError(env, requestId, auth.code, auth.message, auth.status);
  const uid = auth.principal.userId;

  if (!isDynamicGenerationsEnabled(env)) {
    return apiError(env, requestId, 'generations_disabled', 'Assets are currently unavailable.', 403);
  }

  const [row] = await db<GenerationRow[]>(
    env,
    `generations?id=eq.${id}&user_id=eq.${uid}&select=id,status,output_key,output_json&limit=1`,
  );
  if (!row || row.status !== 'done') {
    return apiError(env, requestId, 'not_ready', 'Asset is not ready yet.', 404);
  }

  if (row.output_key && row.output_key.startsWith(`outputs/${uid}/`)) {
    const head = await env.VIDEOS.head(row.output_key);
    if (head) {
      const obj = await env.VIDEOS.get(row.output_key);
      if (obj) {
        return new Response(obj.body, {
          status: 200,
          headers: {
            'Content-Type': mimeFromKey(row.output_key),
            'Content-Length': String(head.size),
            'Cache-Control': 'private, no-store',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'; sandbox",
            'Access-Control-Allow-Origin': env.SITE_URL,
            Vary: 'Origin',
          },
        });
      }
    }
  }

  const primary = extractPrimaryMediaUrl(row.output_json);
  if (!primary || !isAllowedVideoUrl(primary.url, env)) {
    return apiError(env, requestId, 'not_ready', 'Asset output is unavailable.', 404);
  }
  const upstream = await fetch(primary.url, { redirect: 'manual' });
  if (!upstream.ok || (upstream.status >= 300 && upstream.status < 400)) {
    return apiError(env, requestId, 'not_ready', 'Asset output is temporarily unavailable.', 502);
  }
  const rawMime = (upstream.headers.get('Content-Type') || primary.mime || 'application/octet-stream')
    .split(';')[0]
    .trim()
    .toLowerCase();
  if (!SAFE_ASSET_MIME_RE.test(rawMime)) {
    await upstream.body?.cancel?.().catch(() => {});
    return apiError(env, requestId, 'invalid_media_type', 'Asset format is not permitted.', 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      'Content-Type': rawMime,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Access-Control-Allow-Origin': env.SITE_URL,
      Vary: 'Origin',
    },
  });
}

/**
 * Background poll hook called inside cron `poll()` when ENABLE_DYNAMIC_GENERATIONS="true".
 */
export async function pollGenerations(env: Env, budget: SubrequestBudget): Promise<void> {
  if (!isDynamicGenerationsEnabled(env) || !budget.hasBudget(4)) return;
  try {
    const ago2m = new Date(Date.now() - 2 * 60_000).toISOString();
    const ago15m = new Date(Date.now() - 15 * 60_000).toISOString();
    const ago60m = new Date(Date.now() - 60 * 60_000).toISOString();
    const ago24h = new Date(Date.now() - 24 * 3600_000).toISOString();

    // Flag overdue stuck generations for operator review without double-spending
    if (budget.hasBudget(2)) {
      await db(
        env,
        `generations?status=eq.sending&category=eq.text&status_at=lt.${encodeURIComponent(ago2m)}&review_reason=is.null&select=id`,
        { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ review_reason: 'send_unknown' }) },
        budget,
      ).catch(() => {});
      await db(
        env,
        `generations?status=eq.sending&status_at=lt.${encodeURIComponent(ago15m)}&review_reason=is.null&select=id`,
        { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ review_reason: 'send_unknown' }) },
        budget,
      ).catch(() => {});
      await db(
        env,
        `generations?status=eq.running&status_at=lt.${encodeURIComponent(ago60m)}&review_reason=is.null&select=id`,
        { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ review_reason: 'timeout' }) },
        budget,
      ).catch(() => {});
    }

    // Atomically refund stuck queued rows older than 2 minutes (queued-only RPC never touches sending/running).
    if (budget.hasBudget(3)) {
      const queuedRows = await db<{ id: string }[]>(
        env,
        `generations?status=eq.queued&created_at=lt.${encodeURIComponent(ago2m)}&select=id&order=created_at.asc&limit=2`,
        {},
        budget,
      ).catch(() => []);
      for (const q of queuedRows || []) {
        if (!budget.hasBudget(2)) break;
        await rpc(env, 'fail_queued_generation', { p_gen: q.id }, budget).catch(() => {});
      }
    }

    // Retry stuck image/audio 'sending' rows within 24h using the EXACT saved outbound_body and Idempotency-Key.
    // Never auto-refund on retry error; never retry text 'sending'.
    if (budget.hasBudget(4) && env.BEATAPI_KEY?.trim()) {
      const retryRows = await db<GenerationRow[]>(
        env,
        `generations?status=eq.sending&category=in.(image,audio)&outbound_body=not.is.null&status_at=lt.${encodeURIComponent(ago2m)}&created_at=gt.${encodeURIComponent(ago24h)}&or=(review_reason.is.null,review_reason.not.in.(send_config_error,missing_model))&select=id,category,outbound_body&order=last_checked_at.asc.nullsfirst&limit=1`,
        {},
        budget,
      ).catch(() => []);
      for (const r of retryRows || []) {
        if (!budget.hasBudget(3) || !r.outbound_body) break;
        await db(
          env,
          `generations?id=eq.${r.id}`,
          { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ last_checked_at: new Date().toISOString() }) },
          budget,
        ).catch(() => {});
        const upstreamPath = r.category === 'image' ? 'images/tasks' : 'audios/tasks';
        budget.take(1);
        const retryRes = await fetch(`${getBeatApiBaseUrl(env)}/${upstreamPath}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${env.BEATAPI_KEY}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': r.id,
          },
          body: r.outbound_body,
        }).catch(() => null);
        const retryJson = retryRes
          ? ((await retryRes.json().catch(() => null)) as { data?: { id?: unknown } } | null)
          : null;
        const taskId = retryJson?.data?.id;
        if (retryRes?.ok && typeof taskId === 'string' && taskId.length > 0) {
          await rpc(env, 'set_generation_task', { p_gen: r.id, p_task: taskId }, budget).catch(() => {});
        } else {
          await db(
            env,
            `generations?id=eq.${r.id}&review_reason=is.null`,
            { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ review_reason: 'send_unknown' }) },
            budget,
          ).catch(() => {});
        }
      }
    }

    const running = await rpc<GenerationRow[]>(env, 'claim_running_generations', { p_limit: 2 }, budget);
    for (const g of running || []) {
      if (!budget.hasBudget(4) || !g.provider_task_id) break;
      budget.take(1);
      const res = await fetch(`${getBeatApiBaseUrl(env)}/tasks/${encodeURIComponent(g.provider_task_id)}`, {
        headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
      });
      if (!res.ok) continue;
      const json = (await res.json().catch(() => null)) as {
        data?: { status?: unknown; output?: Record<string, unknown>; usage?: unknown };
      } | null;
      if (json?.data) {
        await completeBeatApiGeneration(env, g, json.data, budget).catch((err) =>
          console.log('Generation poll settlement failed', g.id, err instanceof Error ? err.message : String(err)),
        );
      }
    }
  } catch (err) {
    console.log('Running generations sync failed', err instanceof Error ? err.message : String(err));
  }
}

/**
 * Webhook fallback hook invoked by handleBeatApiWebhook when a BeatAPI task_id
 * belongs to `public.generations` (image/audio) instead of `public.jobs` (video).
 */
export async function tryHandleGenerationWebhook(
  env: Env,
  taskId: string,
  taskData: { status?: unknown; output?: Record<string, unknown>; usage?: unknown },
): Promise<{ matched: boolean; action?: string; refunded_credits?: number }> {
  if (!isDynamicGenerationsEnabled(env)) return { matched: false };
  const [gen] = await db<GenerationRow[]>(
    env,
    `generations?provider_task_id=eq.${encodeURIComponent(taskId)}&select=id,user_id,category,model,provider,status,provider_task_id,cost,estimated_usd&limit=1`,
  ).catch(() => []);
  if (!gen) return { matched: false };
  if (gen.status === 'done' || gen.status === 'failed') {
    return { matched: true, action: 'already_final' };
  }
  const result = await completeBeatApiGeneration(env, gen, taskData, null);
  return { matched: true, action: result.action, refunded_credits: result.refunded_credits };
}
