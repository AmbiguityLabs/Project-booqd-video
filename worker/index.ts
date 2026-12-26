import {
  INPUT_IMAGE_KEY_RE,
  INPUT_KEY_RE,
  INPUT_MEDIA_EXTS,
  STRICT_UUID_RE,
  TERMINAL_FAIL_STATUSES,
  computeCreditCost,
  getBeatApiBaseUrl,
  getDraftFinalUsdPerSec,
  isModelEnabled,
  isMultiModelRpcEnabled,
} from './core/config.ts';
import { createSubrequestBudget, db, patchJobs, registerWaitUntil, requireAuth, rpc } from './core/db.ts';
import { agoIso, corsHeaders, isAllowedVideoUrl, jsonResponse, parseSingleByteRange } from './core/http.ts';
import {
  buildSignedInputUrl,
  handleServeInputFrame,
  handleUploadInputFrame,
  streamVideoToR2,
} from './core/media.ts';
import {
  completeBeatApiTask,
  fetchLiveVideoMetadata,
  handleBeatApiAdmin,
  handleBeatApiWebhook,
  handleCancelJob,
  handlePublicCatalog,
  resolveBeatApiCallbackUrl,
  toRetailLivePricing,
  uploadToBeatApiFiles,
  verifyAdminKey,
} from './core/beatapi-platform.ts';
import {
  handleEstimateJob,
  handleGetMe,
  handleGetModel,
  handleGetWallet,
  handleHealth,
  handleListJobs,
  handleListLedger,
  handleListOrders,
  handleListShowcase,
} from './core/account.ts';
import { apiError, apiHeaders, apiJson, readIdempotencyKey, resolveRequestId } from './core/api.ts';
import { buildOpenApiSpec, handleDocs } from './core/openapi.ts';
import { handleCreateApiKey, handleListApiKeys, handleRevokeApiKey } from './core/api-keys.ts';
import {
  handleCancelGeneration,
  handleCreateGeneration,
  handleEstimateGeneration,
  handleGetAsset,
  handleGetCatalogModel,
  handleGetGeneration,
  handleListGenerations,
  handleUnifiedCatalog,
  pollGenerations,
} from './core/dynamic-engine.ts';
import { handleBeatApiExtras } from './core/beatapi-extras.ts';
import { handleTopup, handleVerifyTakaWebhook } from './core/payments.ts';
import { getAdapter, listAdapters } from './core/registry.ts';
import type { Env, JobRow, RawJobInput, SubrequestBudget } from './types.ts';

const INPUT_ROUTE_RE = new RegExp(`^\\/inputs\\/([0-9a-f-]{36})\\/([0-9a-f-]{36}\\.(?:${INPUT_MEDIA_EXTS}))$`, 'i');

async function sendJob(env: Env, job: JobRow, retry = false, budget: SubrequestBudget | null = null): Promise<void> {
  if (!retry && !(await rpc<boolean>(env, 'claim_job', { p_job: job.id }, budget))) return;

  // Never silently turn an unknown/missing model row into kling-v4.5-preview 1080p (16x cost blow-up).
  let modelId = typeof job.model === 'string' && job.model.trim() ? job.model.trim() : '';
  if (!modelId) {
    if (!isMultiModelRpcEnabled(env) && (job.resolution === '480p' || job.resolution === '1080p')) {
      modelId = 'kling-v4.5-preview';
    } else {
      console.log('Job missing model identifier; flagged for review', job.id, job.resolution);
      await patchJobs(
        env,
        `id=eq.${job.id}&review_reason=is.null`,
        { review_reason: 'missing_model' },
        budget,
      ).catch(() => {});
      return;
    }
  }
  const adapter = getAdapter(modelId);
  if (!adapter) {
    console.log('Unsupported model on job dispatch; cancelling job', job.id, modelId);
    await rpc(env, 'fail_job', { p_job: job.id }, budget);
    return;
  }

  const parsedCreatedMs = typeof job.created_at === 'string' ? Date.parse(job.created_at) : NaN;
  const createdAtMs = Number.isFinite(parsedCreatedMs) ? parsedCreatedMs : Date.now();

  let built;
  try {
    built = await adapter.buildRequest(
      job,
      {
        jobId: job.id,
        createdAtMs,
        signKey: (r2Key) => buildSignedInputUrl(env, r2Key, createdAtMs),
      },
      env,
    );
  } catch (err) {
    console.log('Could not prepare generation request', job.id, err instanceof Error ? err.message : String(err));
    await patchJobs(
      env,
      `id=eq.${job.id}&review_reason=is.null`,
      { review_reason: 'send_config_error' },
      budget,
    ).catch(() => {});
    return;
  }

  const requestBody =
    built.provider === 'beatapi' && built.body.callback_url === undefined
      ? (() => {
          const cb = resolveBeatApiCallbackUrl(env);
          return cb ? { ...built.body, callback_url: cb } : built.body;
        })()
      : built.body;

  // On retry, resend the EXACT serialized body string stored on first dispatch.
  const serializedBody = retry && typeof job.outbound_body === 'string' && job.outbound_body.length > 0
    ? job.outbound_body
    : JSON.stringify(requestBody);

  if (!retry && built.provider === 'beatapi') {
    await patchJobs(env, `id=eq.${job.id}`, { outbound_body: serializedBody }, budget).catch(() => {});
  }

  let res: Response;
  try {
    if (budget) budget.take(1);
    res = await fetch(built.url, {
      method: 'POST',
      headers: built.headers,
      body: serializedBody,
    });
  } catch (err) {
    console.log('Network error while dispatching job', job.id, err instanceof Error ? err.message : String(err));
    await patchJobs(
      env,
      `id=eq.${job.id}&review_reason=is.null`,
      { review_reason: 'send_network_error' },
      budget,
    ).catch(() => {});
    return;
  }

  const d = (await res.json().catch(() => null)) as {
    data?: { id?: unknown; task_id?: unknown };
    error?: { code?: unknown; message?: unknown };
  } | null;

  const isBeat = built.provider === 'beatapi';
  const taskId = isBeat ? d?.data?.id : d?.data?.task_id;
  // Definite unaccepted rejections ONLY (409/500/502/504 left in 'sending' to prevent free-video double spend)
  const rejected = [400, 401, 402, 403, 404, 422, 429, ...(isBeat ? [410, 503] : [])];

  if (res.ok && typeof taskId === 'string' && taskId.length > 0) {
    await rpc(env, 'set_task', { p_job: job.id, p_task: taskId }, budget);
  } else if (!retry && rejected.includes(res.status)) {
    console.log('Generation request rejected by provider', job.id, modelId, res.status, d?.error?.code, d?.error?.message);
    await rpc(env, 'fail_job', { p_job: job.id }, budget);
  } else {
    console.log('Uncertain dispatch response; flagged for review', job.id, res.status, d?.error?.code);
    await patchJobs(
      env,
      `id=eq.${job.id}&review_reason=is.null`,
      { review_reason: 'send_unknown' },
      budget,
    ).catch(() => {});
  }
}

async function handleListModels(req: Request, env: Env): Promise<Response> {
  const wantLive = new URL(req.url).searchParams.get('live') === 'true';
  const liveMeta = wantLive ? await fetchLiveVideoMetadata(env) : null;
  const models = listAdapters().map((a) => {
    const live = liveMeta?.get(a.id);
    return {
      id: a.id,
      family: a.family,
      name: a.displayName,
      enabled: isModelEnabled(env, a.id),
      providers: a.providers,
      default_provider: a.defaultProvider,
      input_modes: a.inputModes,
      requires_topup: live?.requires_topup ?? a.requiresTopup,
      pricing_note: a.pricingNote,
      capabilities: a.capabilities ?? {},
      ...(wantLive
        ? {
            availability: live?.availability ?? null,
            availability_checked_at: live?.availability_checked_at ?? null,
            contract_version: live?.contract_version ?? null,
            live_pricing: toRetailLivePricing(live?.live_pricing ?? [], env),
          }
        : {}),
    };
  });
  return jsonResponse(env, { data: models });
}

async function handleCreateJob(req: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(req, env, 'generate');
  if (!auth.ok) {
    return jsonResponse(env, { error: auth.code, message: auth.message }, auth.status);
  }
  const uid = auth.principal.userId;

  if (!(await rpc<boolean>(env, 'hit_job_create', { p_user: uid }))) {
    return jsonResponse(env, { error: 'rate_limited', message: 'Too many requests. Please wait a moment and try again.' }, 429);
  }

  const body = (await req.json().catch(() => null)) as (RawJobInput & { key?: unknown }) | null;
  if (!body || typeof body !== 'object') {
    return jsonResponse(env, { error: 'input', message: 'Please send a valid JSON request body.' }, 400);
  }

  const key = readIdempotencyKey(req, body.key);
  if (!key) {
    return jsonResponse(
      env,
      { error: 'input', message: 'Please provide a valid idempotency key (8–64 letters, numbers, hyphens, or underscores).' },
      400,
    );
  }

  // Backward-compatible default model for legacy clients that omit "model"
  const modelId = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : 'kling-v4.5-preview';
  const adapter = getAdapter(modelId);
  if (!adapter) {
    return jsonResponse(env, { error: 'unsupported_model', message: `The model "${modelId}" is not supported.` }, 400);
  }

  if (!isModelEnabled(env, modelId)) {
    return jsonResponse(
      env,
      {
        error: 'model_disabled',
        message: `The model "${modelId}" is currently unavailable. Please choose another model or try again later.`,
      },
      403,
    );
  }

  const validation = adapter.validate({ ...body, model: modelId });
  if (!validation.ok) {
    return jsonResponse(env, { error: validation.error, message: validation.message }, 400);
  }
  const spec = validation.spec;

  // Legacy mode without params_json polls 480p Kling jobs on PiAPI; block BeatAPI drafts until multi-model RPC is enabled.
  if (!isMultiModelRpcEnabled(env) && (spec.params.draft === true || typeof spec.params.draft_task_id === 'string')) {
    return jsonResponse(
      env,
      {
        error: 'model_disabled',
        message: 'Draft video generation is currently unavailable. Please try again later.',
      },
      403,
    );
  }

  // Fail closed BEFORE debiting the user or claiming the job if the routed provider key is missing.
  if (spec.provider === 'piapi' && !env.PIAPI_KEY) {
    return jsonResponse(env, { error: 'provider_config', message: 'This generation service is temporarily unavailable. Please try again shortly.' }, 500);
  }
  if (spec.provider === 'beatapi' && !env.BEATAPI_KEY) {
    return jsonResponse(env, { error: 'provider_config', message: 'This generation service is temporarily unavailable. Please try again shortly.' }, 500);
  }

  // For draft -> final jobs, never guess 5s: look up the real completed draft job owned by this user and matching model.
  if (typeof spec.params.draft_task_id === 'string' && spec.params.draft_task_id) {
    const draftTaskId = spec.params.draft_task_id;
    const [draftJob] = await db<JobRow[]>(
      env,
      `jobs?provider_task_id=eq.${encodeURIComponent(draftTaskId)}&user_id=eq.${uid}&select=id,seconds,status,model,params_json,created_at`,
    );
    const isDraftRow = Boolean((draftJob?.params_json as { draft?: unknown } | null)?.draft);
    if (!draftJob || draftJob.status !== 'done' || draftJob.model !== spec.model || !isDraftRow) {
      return jsonResponse(
        env,
        {
          error: 'invalid_draft',
          message: 'Please select a completed draft created with the same model.',
        },
        400,
      );
    }
    const draftCreatedMs = typeof draftJob.created_at === 'string' ? Date.parse(draftJob.created_at) : NaN;
    if (Number.isFinite(draftCreatedMs) && Date.now() - draftCreatedMs > 7 * 24 * 3600 * 1000) {
      return jsonResponse(
        env,
        {
          error: 'invalid_draft',
          message: 'This draft has expired. Drafts remain valid for 7 days.',
        },
        400,
      );
    }
    const realSeconds = Number.isInteger(draftJob.seconds) && draftJob.seconds > 0 ? draftJob.seconds : 0;
    if (!realSeconds) {
      return jsonResponse(env, { error: 'input', message: 'Could not determine the duration of the selected draft.' }, 400);
    }
    const perSec = getDraftFinalUsdPerSec(spec.model, spec.resolution);
    spec.seconds = realSeconds;
    if (perSec > 0) {
      spec.estimatedUsd = Math.round(realSeconds * perSec * 10000) / 10000;
    }
  }

  // Verify every R2 input key belongs to this user and actually exists
  for (const imgKey of spec.inputImageKeys) {
    const m = imgKey.match(INPUT_KEY_RE);
    if (!m || m[1].toLowerCase() !== uid.toLowerCase()) {
      return jsonResponse(env, { error: 'invalid_image_key' }, 400);
    }
    if (!(await env.VIDEOS.head(imgKey))) {
      return jsonResponse(env, { error: 'image_not_found' }, 400);
    }
  }

  const imageOnlyKeys = spec.inputImageKeys.filter((k) => INPUT_IMAGE_KEY_RE.test(k));
  const startKey = imageOnlyKeys[0] ?? null;
  const endKey = imageOnlyKeys[1] ?? null;

  let cost: number | null = null;
  const rpcArgs: Record<string, unknown> = {
    p_user: uid,
    p_key: key,
    p_prompt: spec.prompt || '',
    p_seconds: spec.seconds,
    p_res: spec.resolution,
    p_mode: spec.mode,
    p_aspect_ratio: isMultiModelRpcEnabled(env) ? spec.aspectRatio : spec.aspectRatio || '16:9',
    p_start_image_key: startKey,
    p_end_image_key: endKey,
    p_generate_audio: spec.generateAudio !== false,
  };
  if (isMultiModelRpcEnabled(env)) {
    cost = computeCreditCost(spec.estimatedUsd, env);
    if (cost === null) {
      return jsonResponse(
        env,
        { error: 'pricing_config', message: 'Pricing is temporarily unavailable. Please try again shortly.' },
        500,
      );
    }
    rpcArgs.p_cost = cost;
    rpcArgs.p_model = spec.model;
    rpcArgs.p_provider = spec.provider;
    rpcArgs.p_params_json = spec.params;
    rpcArgs.p_estimated_usd = spec.estimatedUsd;
  }

  let id: string;
  try {
    id = await rpc<string>(env, 'create_job', rpcArgs);
  } catch (err) {
    const msg = err instanceof Error ? err.message : '';
    const code = ['no_balance', 'key_reused', 'invalid_cost'].find((c) => msg.includes(c));
    if (!code) throw err;
    return jsonResponse(env, { error: code }, 400);
  }

  const [createdRow] = await db<JobRow[]>(env, `jobs?id=eq.${id}&select=created_at`).catch(() => []);
  await sendJob(env, {
    id,
    model: spec.model,
    provider: spec.provider,
    prompt: spec.prompt,
    seconds: spec.seconds,
    resolution: spec.resolution,
    mode: spec.mode,
    aspect_ratio: spec.aspectRatio,
    start_image_key: startKey,
    end_image_key: endKey,
    generate_audio: spec.generateAudio,
    params_json: spec.params,
    created_at: createdRow?.created_at || new Date().toISOString(),
  }).catch((err) => console.log('Initial job dispatch failed', id, err instanceof Error ? err.message : String(err)));

  return jsonResponse(env, {
    id,
    model: spec.model,
    provider: spec.provider,
    ...(cost !== null ? { cost } : {}),
  });
}

async function handleReadJobOrVideo(req: Request, env: Env, kind: 'jobs' | 'videos', id: string): Promise<Response> {
  if (!STRICT_UUID_RE.test(id)) return jsonResponse(env, { error: 'invalid_id' }, 400);
  const auth = await requireAuth(req, env, 'read');
  if (!auth.ok) return jsonResponse(env, { error: auth.code, message: auth.message }, auth.status);
  const uid = auth.principal.userId;

  const extraJobCols = isMultiModelRpcEnabled(env) ? ',model,provider,params_json,provider_task_id' : '';
  const [job] = await db<JobRow[]>(
    env,
    `jobs?id=eq.${id}&user_id=eq.${uid}&select=id,status,video_key,cost,review_reason${extraJobCols}`,
  );
  if (!job) return jsonResponse(env, { error: 'not_found' }, 404);

  if (kind === 'jobs') {
    const isDraftJob = Boolean((job.params_json as { draft?: unknown } | null)?.draft);
    const canExposeDraftTaskId =
      job.status === 'done' && isDraftJob && typeof job.provider_task_id === 'string' && job.provider_task_id.length > 0;
    const responseBody: Record<string, unknown> = {
      id: job.id,
      status: job.status,
      video_key: job.video_key,
      cost: job.cost,
      review: Boolean(job.review_reason),
    };
    if (isMultiModelRpcEnabled(env)) {
      responseBody.model = job.model ?? null;
      responseBody.provider = job.provider ?? null;
      responseBody.draft_task_id = canExposeDraftTaskId ? job.provider_task_id : null;
      if (Boolean((job.params_json as { return_last_frame?: unknown } | null)?.return_last_frame)) {
        let lastFrameKey: string | null = null;
        if (job.status === 'done') {
          for (const ext of ['jpg', 'png', 'webp']) {
            const candidate = `inputs/${uid}/${job.id}.${ext}`;
            if (await env.VIDEOS.head(candidate)) {
              lastFrameKey = candidate;
              break;
            }
          }
        }
        responseBody.last_frame_key = lastFrameKey;
      }
    }
    return jsonResponse(env, responseBody);
  }

  if (job.status !== 'done' || typeof job.video_key !== 'string' || !job.video_key.startsWith(`${uid}/`)) {
    return jsonResponse(env, { error: 'not_ready' }, 404);
  }

  const head = await env.VIDEOS.head(job.video_key);
  if (!head) return jsonResponse(env, { error: 'not_ready' }, 404);

  const isMov = job.video_key.toLowerCase().endsWith('.mov');
  const baseHeaders = corsHeaders(env, {
    'Content-Type': isMov ? 'video/quicktime' : 'video/mp4',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'Accept-Ranges': 'bytes',
    'Content-Disposition': isMov ? 'inline; filename="video.mov"' : 'inline; filename="video.mp4"',
  });

  if (req.method === 'HEAD') {
    return new Response(null, { status: 200, headers: { ...baseHeaders, 'Content-Length': String(head.size) } });
  }

  const rangeSpec = parseSingleByteRange(req.headers.get('Range'), head.size);
  if (rangeSpec?.invalid) {
    return new Response(null, { status: 416, headers: { ...baseHeaders, 'Content-Range': `bytes */${head.size}` } });
  }

  if (rangeSpec) {
    const slice = await env.VIDEOS.get(job.video_key, {
      range: { offset: rangeSpec.offset, length: rangeSpec.length },
    });
    if (!slice) return jsonResponse(env, { error: 'not_ready' }, 404);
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
  if (!file) return jsonResponse(env, { error: 'not_ready' }, 404);
  return new Response(file.body, { status: 200, headers: { ...baseHeaders, 'Content-Length': String(head.size) } });
}

async function flagStuck(env: Env, status: string, minutes: number, reason: string, budget: SubrequestBudget): Promise<void> {
  try {
    const rows = await patchJobs<{ id: string }[]>(
      env,
      `status=eq.${status}&status_at=lt.${agoIso(minutes)}&review_reason=is.null&select=id`,
      { review_reason: reason },
      budget,
    );
    if (rows?.length) console.log('Jobs flagged for review', reason, rows.map((j) => j.id).join(','));
  } catch (err) {
    console.log('Could not flag overdue jobs', reason, err instanceof Error ? err.message : String(err));
  }
}

async function checkRunningJob(env: Env, j: JobRow, budget: SubrequestBudget): Promise<void> {
  if (!budget.hasBudget(4) || !j.provider_task_id) return;
  const isDraft = Boolean((j.params_json as { draft?: unknown } | null)?.draft);
  const isLegacyKling480 =
    !j.provider &&
    (!j.model || j.model === 'kling-v4.5-preview') &&
    j.resolution === '480p' &&
    !isDraft;
  const isPi = j.provider === 'piapi' || isLegacyKling480;

  budget.take(1);
  const res = isPi
    ? await fetch(`https://api.piapi.ai/api/v1/task/${encodeURIComponent(j.provider_task_id)}`, {
        headers: { 'X-API-Key': env.PIAPI_KEY || '' },
      })
    : await fetch(`${getBeatApiBaseUrl(env)}/tasks/${encodeURIComponent(j.provider_task_id)}`, {
        headers: { Authorization: `Bearer ${env.BEATAPI_KEY}` },
      });

  if (!res.ok) return;

  const payload = (await res.json().catch(() => null)) as {
    data?: {
      status?: unknown;
      output?: {
        url?: unknown;
        video?: unknown;
        video_url?: unknown;
        media?: { type?: unknown; url?: unknown; mime_type?: unknown }[];
      };
      usage?: unknown;
    };
  } | null;
  const t = payload?.data;
  if (!isPi) {
    if (t) await completeBeatApiTask(env, j, t, budget);
    return;
  }

  const status = String(t?.status || '').toLowerCase();

  if (TERMINAL_FAIL_STATUSES.has(status)) {
    await rpc(env, 'fail_job', { p_job: j.id }, budget);
    return;
  }

  const videoUrl = t?.output?.video || t?.output?.video_url;
  if (status !== 'completed' || typeof videoUrl !== 'string' || !videoUrl) return;
  if (!isAllowedVideoUrl(videoUrl, env)) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'invalid_provider_url' }, budget).catch(() => {});
    return;
  }

  budget.take(1);
  const videoRes = await fetch(videoUrl, { redirect: 'manual' });
  if (videoRes.status >= 300 && videoRes.status < 400) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'provider_redirect' }, budget).catch(() => {});
    return;
  }
  if (!videoRes.ok) return;

  const ct = (videoRes.headers.get('Content-Type') || '').toLowerCase();
  if (!ct.startsWith('video/') && !ct.startsWith('application/octet-stream')) {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'invalid_media_type' }, budget).catch(() => {});
    return;
  }

  const key = `${j.user_id}/${j.id}.mp4`;
  try {
    await streamVideoToR2(env, key, videoRes, 'video/mp4');
  } catch {
    await patchJobs(env, `id=eq.${j.id}&review_reason=is.null`, { review_reason: 'media_too_large' }, budget).catch(() => {});
    return;
  }

  await rpc(env, 'finish_job', { p_job: j.id, p_video_key: key }, budget);
}

async function nextBatch(env: Env, filter: string, limit: number, budget: SubrequestBudget): Promise<JobRow[]> {
  if (!budget.hasBudget(2)) return [];
  const multiCols = isMultiModelRpcEnabled(env) ? ',model,provider,params_json,cost,estimated_usd,outbound_body' : '';
  const jobs = await db<JobRow[]>(
    env,
    `jobs?${filter}&order=last_checked_at.asc.nullsfirst&limit=${limit}` +
      `&select=id,user_id,prompt,seconds,resolution,provider_task_id,mode,aspect_ratio,start_image_key,end_image_key,generate_audio,created_at${multiCols}`,
    {},
    budget,
  );
  if (jobs?.length) {
    await patchJobs(
      env,
      `id=in.(${jobs.map((j) => j.id).join(',')})&select=id`,
      { last_checked_at: new Date().toISOString() },
      budget,
    );
  }
  return jobs || [];
}

async function poll(env: Env): Promise<void> {
  const budget = createSubrequestBudget();
  await flagStuck(env, 'sending', 15, 'send_unknown', budget);
  await flagStuck(env, 'running', 60, 'timeout', budget);

  try {
    const running = await rpc<JobRow[]>(env, 'claim_running_batch', { p_limit: 4 }, budget);
    for (const j of running || []) {
      if (!budget.hasBudget(4)) break;
      await checkRunningJob(env, j, budget).catch((err) =>
        console.log('Status check failed for job', j.id, err instanceof Error ? err.message : String(err)),
      );
    }
  } catch (err) {
    console.log('Running jobs sync failed', err instanceof Error ? err.message : String(err));
  }

  try {
    // Protected by BeatAPI Idempotency-Key: job.id and deterministic frame URL expiry from job.created_at.
    // Never retry PiAPI automatically because PiAPI has no Idempotency-Key header.
    const stuckFilter = isMultiModelRpcEnabled(env)
      ? `status=eq.sending&provider=eq.beatapi&status_at=lt.${agoIso(2)}&created_at=gt.${agoIso(23 * 60)}&or=(review_reason.is.null,review_reason.not.in.(send_config_error,missing_model))`
      : `status=eq.sending&resolution=eq.1080p&status_at=lt.${agoIso(2)}&created_at=gt.${agoIso(23 * 60)}&or=(review_reason.is.null,review_reason.not.in.(send_config_error,missing_model))`;
    for (const j of await nextBatch(env, stuckFilter, 1, budget)) {
      if (!budget.hasBudget(3)) break;
      await sendJob(env, j, true, budget).catch((err) =>
        console.log('Retry dispatch failed for job', j.id, err instanceof Error ? err.message : String(err)),
      );
    }
  } catch (err) {
    console.log('Pending retry sync failed', err instanceof Error ? err.message : String(err));
  }

  try {
    if (budget.hasBudget(4)) {
      const multiCols = isMultiModelRpcEnabled(env) ? ',model,provider,params_json' : '';
      const queued = await db<JobRow[]>(
        env,
        `jobs?status=eq.queued&created_at=lt.${agoIso(2)}` +
          `&select=id,prompt,seconds,resolution,mode,aspect_ratio,start_image_key,end_image_key,generate_audio,created_at${multiCols}` +
          '&order=created_at&limit=1',
        {},
        budget,
      );
      for (const j of queued || []) {
        if (!budget.hasBudget(4)) break;
        await sendJob(env, j, false, budget).catch((err) =>
          console.log('Queued job dispatch failed', j.id, err instanceof Error ? err.message : String(err)),
        );
      }
    }
  } catch (err) {
    console.log('Queued jobs sync failed', err instanceof Error ? err.message : String(err));
  }

  await pollGenerations(env, budget);
}

export default {
  async scheduled(_event: unknown, env: Env): Promise<void> {
    await poll(env);
  },

  async fetch(req: Request, env: Env, ctx?: { waitUntil?: (p: Promise<unknown>) => void }): Promise<Response> {
    if (ctx?.waitUntil) {
      registerWaitUntil(req, (p) => ctx.waitUntil?.(p));
    }
    const parsedUrl = new URL(req.url);
    const { pathname, searchParams, origin } = parsedUrl;
    const isV1 = pathname === '/v1' || pathname.startsWith('/v1/');
    const requestId = resolveRequestId(req);

    const attachV1Headers = (res: Response): Response => {
      if (!isV1) return res;
      const headers = new Headers(res.headers);
      for (const [k, v] of Object.entries(apiHeaders(requestId))) {
        headers.set(k, v);
      }
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    };

    try {
      if (req.method === 'OPTIONS') return jsonResponse(env, {}, 200, isV1 ? apiHeaders(requestId) : {});

      // Public discovery, health, and dynamic OpenAPI 3.1 contract
      if (req.method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
        return handleHealth(env, requestId);
      }
      if (req.method === 'GET' && (pathname === '/openapi.json' || pathname === '/v1/openapi.json')) {
        return apiJson(env, buildOpenApiSpec(env, origin), requestId, 200, { 'Cache-Control': 'public, max-age=300' });
      }
      if (req.method === 'GET' && (pathname === '/v1' || pathname === '/v1/docs')) {
        return handleDocs(env, requestId, origin);
      }

      // Normalize /v1/* routes so legacy unversioned paths stay 100% backward compatible
      const routePath = isV1 ? pathname.slice(3) || '/' : pathname;

      // Versioned developer-first endpoints
      if (isV1) {
        if (req.method === 'GET' && routePath === '/showcase') return await handleListShowcase(req, env, requestId);
        if (req.method === 'GET' && routePath === '/me') return await handleGetMe(req, env, requestId);
        if (req.method === 'GET' && routePath === '/wallet') return await handleGetWallet(req, env, requestId);
        if (req.method === 'GET' && routePath === '/ledger') return await handleListLedger(req, env, requestId);
        if (req.method === 'GET' && routePath === '/orders') return await handleListOrders(req, env, requestId);
        if (req.method === 'POST' && routePath === '/jobs/estimate') {
          return await handleEstimateJob(req, env, requestId);
        }
        if (req.method === 'GET' && routePath === '/jobs') return await handleListJobs(req, env, requestId);

        const modelMatch = routePath.match(/^\/models\/([A-Za-z0-9._-]+)$/);
        if (req.method === 'GET' && modelMatch) {
          return await handleGetModel(req, env, requestId, modelMatch[1]);
        }

        // Unified multi-category catalog (Video + Image + Audio + Text + Workflows)
        if (req.method === 'GET' && routePath === '/catalog/all') {
          return await handleUnifiedCatalog(req, env, requestId);
        }
        const catModelMatch = routePath.match(/^\/catalog\/(video|image|audio|text)\/([A-Za-z0-9._-]+)$/i);
        if (req.method === 'GET' && catModelMatch) {
          return await handleGetCatalogModel(env, requestId, catModelMatch[1], catModelMatch[2]);
        }

        // Unified billed Image / Audio / Text generations
        if (req.method === 'POST' && routePath === '/generations/estimate') {
          return await handleEstimateGeneration(req, env, requestId);
        }
        if (req.method === 'POST' && routePath === '/generations') {
          return await handleCreateGeneration(req, env, requestId);
        }
        if (req.method === 'GET' && routePath === '/generations') {
          return await handleListGenerations(req, env, requestId);
        }
        const genCancelMatch = routePath.match(/^\/generations\/([0-9a-f-]{36})\/cancel$/i);
        if (req.method === 'POST' && genCancelMatch) {
          return await handleCancelGeneration(req, env, requestId, genCancelMatch[1]);
        }
        const genMatch = routePath.match(/^\/generations\/([0-9a-f-]{36})$/i);
        if (req.method === 'GET' && genMatch) {
          return await handleGetGeneration(req, env, requestId, genMatch[1]);
        }
        const assetMatch = routePath.match(/^\/assets\/([0-9a-f-]{36})$/i);
        if (req.method === 'GET' && assetMatch) {
          return await handleGetAsset(req, env, requestId, assetMatch[1]);
        }

        // Developer API Key management (strictly JWT-only)
        if (req.method === 'POST' && routePath === '/keys') {
          return await handleCreateApiKey(req, env, requestId);
        }
        if (req.method === 'GET' && routePath === '/keys') {
          return await handleListApiKeys(req, env, requestId);
        }
        const keyDelMatch = routePath.match(/^\/keys\/([0-9a-f-]{36})$/i);
        if (req.method === 'DELETE' && keyDelMatch) {
          return await handleRevokeApiKey(req, env, requestId, keyDelMatch[1]);
        }
      }

      // Core shared endpoints (both legacy /* and versioned /v1/*)
      if (req.method === 'GET' && routePath === '/models') {
        return attachV1Headers(await handleListModels(req, env));
      }
      if (req.method === 'GET' && routePath === '/catalog') {
        return attachV1Headers(await handlePublicCatalog(req, env));
      }
      if (req.method === 'POST' && routePath === '/topup') {
        return attachV1Headers(await handleTopup(req, env));
      }
      if (req.method === 'POST' && routePath === '/webhook/verifytaka') {
        return await handleVerifyTakaWebhook(req, env);
      }
      if (req.method === 'POST' && routePath === '/webhook/beatapi') {
        return await handleBeatApiWebhook(req, env);
      }
      if (req.method === 'POST' && routePath === '/uploads') {
        if (searchParams.get('target') === 'beatapi') {
          const auth = await verifyAdminKey(req, env);
          if (!auth.ok) return attachV1Headers(jsonResponse(env, { error: auth.error }, auth.status));
          return attachV1Headers(await uploadToBeatApiFiles(req, env));
        }
        return attachV1Headers(await handleUploadInputFrame(req, env));
      }
      if (req.method === 'POST' && routePath === '/jobs') {
        return attachV1Headers(await handleCreateJob(req, env));
      }

      const cancelMatch = routePath.match(/^\/jobs\/([0-9a-f-]{36})\/cancel$/i);
      if (req.method === 'POST' && cancelMatch) {
        return attachV1Headers(await handleCancelJob(req, env, cancelMatch[1]));
      }

      if (routePath.startsWith('/admin/beatapi/')) {
        return attachV1Headers(await handleBeatApiAdmin(req, env, routePath.slice('/admin/beatapi/'.length)));
      }

      if (routePath.startsWith('/ai/')) {
        return attachV1Headers(await handleBeatApiExtras(req, env, routePath.slice('/ai/'.length)));
      }

      const inputMatch = pathname.match(INPUT_ROUTE_RE);
      if ((req.method === 'GET' || req.method === 'HEAD') && inputMatch) {
        return await handleServeInputFrame(req, env, inputMatch[1], inputMatch[2]);
      }

      const jobMatch = routePath.match(/^\/(jobs|videos)\/([0-9a-f-]{36})$/i);
      if ((req.method === 'GET' || req.method === 'HEAD') && jobMatch) {
        return attachV1Headers(await handleReadJobOrVideo(req, env, jobMatch[1] as 'jobs' | 'videos', jobMatch[2]));
      }

      return isV1
        ? apiError(env, requestId, 'not_found', 'The requested endpoint was not found.', 404)
        : jsonResponse(env, { error: 'not_found' }, 404);
    } catch (err) {
      console.log('Unexpected server error', requestId, err instanceof Error ? err.message : String(err));
      return isV1
        ? apiError(env, requestId, 'server', 'Something went wrong on our end. Please try again later.', 500)
        : jsonResponse(env, { error: 'server' }, 500);
    }
  },
};
