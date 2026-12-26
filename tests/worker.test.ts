import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/index.ts';
import { computeUsageReconciliation, fetchLiveVideoMetadata } from '../worker/core/beatapi-platform.ts';
import { getAdapter } from '../worker/core/registry.ts';
import type { Env, JobRow, R2BucketLike } from '../worker/types.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const JOB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const JOB_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRAFT_TASK_ID = 'task_0123456789abcdef0123456789abcdef';
const TEST_CREDITS_PER_USD = 150_000; // Test fixture rate inside 120,000..500,000; real value lives in env.CREDITS_PER_USD

function makeR2(): R2BucketLike {
  const store = new Map<string, Uint8Array>();
  return {
    async head(key: string) {
      const buf = store.get(key);
      return buf ? { size: buf.byteLength } : null;
    },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const buf = store.get(key);
      if (!buf) return null;
      const slice = options?.range
        ? buf.subarray(options.range.offset, options.range.offset + options.range.length)
        : buf;
      return {
        size: slice.byteLength,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(slice);
            controller.close();
          },
        }),
      };
    },
    async put(key: string, value) {
      if (value instanceof Uint8Array) {
        store.set(key, value);
      } else if (value instanceof ReadableStream) {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(chunk);
          total += chunk.byteLength;
        }
        const merged = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        store.set(key, merged);
      } else {
        store.set(key, new Uint8Array(0));
      }
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: 'https://mock.supabase.co',
    SERVICE_KEY: 'mock-service-key',
    VT_SECRET_KEY: 'mock-vt',
    VT_WEBHOOK_SECRET: 'mock-wh',
    SITE_URL: 'https://app.example.com',
    API_BASE_URL: 'https://api.example.com',
    BEATAPI_KEY: 'mock-beat-key',
    PIAPI_KEY: 'mock-pi-key',
    ENABLE_MULTI_MODEL_RPC: 'true',
    ALLOW_ALL_MODELS: 'true',
    CREDITS_PER_USD: String(TEST_CREDITS_PER_USD),
    VIDEOS: makeR2(),
    ...overrides,
  };
}

interface RecordedCall {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

function headersToObj(headers?: HeadersInit): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  new Headers(headers).forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

function jsonRes(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withMockFetch<T>(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  fn: (calls: RecordedCall[]) => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    let parsedBody: unknown = undefined;
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body);
      } catch {
        parsedBody = init.body;
      }
    }
    const call: RecordedCall = {
      method,
      url,
      headers: headersToObj(init?.headers),
      body: parsedBody,
    };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;

  try {
    return await fn(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function postJobReq(body: Record<string, unknown>, token = 'user-a-token'): Request {
  return new Request('https://api.example.com/jobs', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

function authHandler(url: string, headers: Record<string, string>): Response | null {
  if (url === 'https://mock.supabase.co/auth/v1/user') {
    const auth = headers['authorization'] || '';
    if (auth.includes('user-a-token')) return jsonRes({ id: USER_A });
    if (auth.includes('user-b-token')) return jsonRes({ id: USER_B });
    return jsonRes({ error: 'unauthorized' }, 401);
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. Price per model & CREDITS_PER_USD enforcement
// ---------------------------------------------------------------------------
test('price per model: passes worker-computed cost, model, provider, params_json to create_job', async () => {
  const cases: {
    name: string;
    payload: Record<string, unknown>;
    expectedProvider: 'beatapi' | 'piapi';
  }[] = [
    {
      name: 'muse-video-2 720p 10s',
      payload: { key: 'idem_muse_001', model: 'muse-video-2', prompt: 'Ocean waves', duration: 10, resolution: '720p' },
      expectedProvider: 'beatapi',
    },
    {
      name: 'seedance-2.6 1080p 30s',
      payload: { key: 'idem_seed_001', model: 'seedance-2.6', prompt: 'City drone shot', duration: 30, resolution: '1080p' },
      expectedProvider: 'beatapi',
    },
    {
      name: 'veo-3.1 1080p fixed 8s',
      payload: { key: 'idem_veo_001', model: 'veo-3.1', prompt: 'Mountain sunrise', resolution: '1080p' },
      expectedProvider: 'beatapi',
    },
    {
      name: 'kling-v4.5-preview piapi 480p 5s',
      payload: { key: 'idem_kling_pi_001', model: 'kling-v4.5-preview', prompt: 'Runner', duration: 5, resolution: '480p' },
      expectedProvider: 'piapi',
    },
    {
      name: 'kling-v4.5-preview beatapi 480p draft 5s',
      payload: { key: 'idem_kling_dr_001', model: 'kling-v4.5-preview', prompt: 'Runner draft', duration: 5, resolution: '480p', draft: true },
      expectedProvider: 'beatapi',
    },
    {
      name: 'kling-v4.5-preview beatapi 1080p 5s',
      payload: { key: 'idem_kling_1080_001', model: 'kling-v4.5-preview', prompt: 'Runner HD', duration: 5, resolution: '1080p' },
      expectedProvider: 'beatapi',
    },
  ];

  const env = makeEnv();
  const capturedCosts: Record<string, number> = {};

  for (const tc of cases) {
    const adapter = getAdapter(String(tc.payload.model));
    assert.ok(adapter, `Adapter missing for ${tc.payload.model}`);
    const check = adapter.validate({ ...(tc.payload as Record<string, unknown>), model: String(tc.payload.model) });
    assert.equal(check.ok, true, tc.name);
    if (!check.ok) continue;
    const expectedCost = Math.ceil(check.spec.estimatedUsd * TEST_CREDITS_PER_USD);

    await withMockFetch(
      (call) => {
        const authRes = authHandler(call.url, call.headers);
        if (authRes) return authRes;
        if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
        if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes(JOB_1);
        if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
        if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
        if (call.url.startsWith(`${env.SUPABASE_URL}/rest/v1/jobs`)) {
          return jsonRes([{ created_at: '2026-12-24T12:00:00.000Z' }]);
        }
        if (call.url.includes('api.piapi.ai/api/v1/task')) return jsonRes({ data: { task_id: 'pi_task_1' } });
        if (call.url.includes('api.beatapi.io/v1/videos/tasks')) return jsonRes({ data: { id: DRAFT_TASK_ID } });
        return jsonRes({ error: 'unexpected_url', url: call.url }, 500);
      },
      async (calls) => {
        const res = await worker.fetch(postJobReq(tc.payload), env);
        assert.equal(res.status, 200, `${tc.name} status`);
        const json = (await res.json()) as Record<string, unknown>;
        assert.equal(json.cost, expectedCost, `${tc.name} response cost`);
        assert.equal(json.provider, tc.expectedProvider, `${tc.name} provider`);

        const rpcCall = calls.find((c) => c.url.endsWith('/rest/v1/rpc/create_job'));
        assert.ok(rpcCall, `${tc.name} create_job called`);
        const args = rpcCall.body as Record<string, unknown>;
        assert.equal(args.p_cost, expectedCost, `${tc.name} p_cost`);
        assert.equal(args.p_model, tc.payload.model, `${tc.name} p_model`);
        assert.equal(args.p_provider, tc.expectedProvider, `${tc.name} p_provider`);
        assert.equal(args.p_estimated_usd, check.spec.estimatedUsd, `${tc.name} p_estimated_usd`);
        assert.equal(typeof args.p_params_json, 'object', `${tc.name} p_params_json`);
        capturedCosts[tc.name] = expectedCost;
      },
    );
  }

  // Confirm Seedance 1080p 30s costs dramatically more than Muse 720p 10s
  assert.ok(
    capturedCosts['seedance-2.6 1080p 30s'] > capturedCosts['muse-video-2 720p 10s'] * 50,
    `Expected Seedance 30s (${capturedCosts['seedance-2.6 1080p 30s']}) to far exceed Muse 10s (${capturedCosts['muse-video-2 720p 10s']})`,
  );
  // Confirm BeatAPI 1080p > BeatAPI 480p draft > PiAPI 480p for Kling 4.5 Preview
  assert.ok(capturedCosts['kling-v4.5-preview beatapi 1080p 5s'] > capturedCosts['kling-v4.5-preview beatapi 480p draft 5s']);
  assert.ok(capturedCosts['kling-v4.5-preview beatapi 480p draft 5s'] > capturedCosts['kling-v4.5-preview piapi 480p 5s']);
});

test('pricing config fail-closed & non-Kling gating when flags off', async () => {
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      return jsonRes({ error: 'unexpected' }, 500);
    },
    async (calls) => {
      const noRateEnv = makeEnv({ CREDITS_PER_USD: '' });
      const res1 = await worker.fetch(
        postJobReq({ key: 'idem_no_rate_01', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '1080p' }),
        noRateEnv,
      );
      assert.equal(res1.status, 500);
      assert.equal(((await res1.json()) as { error: string }).error, 'pricing_config');

      const flagsOffEnv = makeEnv({ ALLOW_ALL_MODELS: 'false' });
      const res2 = await worker.fetch(
        postJobReq({ key: 'idem_gated_001', model: 'seedance-2.6', prompt: 'Hi', duration: 5, resolution: '1080p' }),
        flagsOffEnv,
      );
      assert.equal(res2.status, 403);
      assert.equal(((await res2.json()) as { error: string }).error, 'model_disabled');
      assert.equal(calls.some((c) => c.url.includes('beatapi.io') || c.url.includes('piapi.ai')), false);
    },
  );
});

test('reference_video_seconds spoofing ignored and happywan edit without duration uses 45s cap', () => {
  const klingV4 = getAdapter('kling-v4')!;
  const a = klingV4.validate({
    model: 'kling-v4',
    prompt: 'Style transfer',
    duration: 5,
    resolution: '1080p',
    reference_videos: ['https://example.com/ref.mp4'],
    reference_video_seconds: 1,
  });
  const b = klingV4.validate({
    model: 'kling-v4',
    prompt: 'Style transfer',
    duration: 5,
    resolution: '1080p',
    reference_videos: ['https://example.com/ref.mp4'],
    reference_video_seconds: 30,
  });
  assert.equal(a.ok && b.ok, true);
  if (a.ok && b.ok) assert.equal(a.spec.estimatedUsd, b.spec.estimatedUsd);

  const happywan = getAdapter('happywan')!;
  const hwEdit = happywan.validate({
    model: 'happywan',
    prompt: 'Make it sunset',
    task_type: 'edit',
    resolution: '1080p',
    reference_videos: ['https://example.com/clip.mp4'],
  });
  assert.equal(hwEdit.ok, true);
  if (hwEdit.ok) {
    assert.equal(hwEdit.spec.seconds, 45);
    assert.ok(hwEdit.spec.estimatedUsd > 1, `Expected edit estimate > $1, got ${hwEdit.spec.estimatedUsd}`);
  }
});

// ---------------------------------------------------------------------------
// 2. Idempotency key reuse with different model or params
// ---------------------------------------------------------------------------
test('key reuse with different model or params returns 400 key_reused and never calls provider', async () => {
  const env = makeEnv();
  const seenKeys = new Map<string, string>();

  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) {
        const args = call.body as Record<string, unknown>;
        const sig = JSON.stringify({
          model: args.p_model,
          provider: args.p_provider,
          res: args.p_res,
          sec: args.p_seconds,
          params: args.p_params_json,
          cost: args.p_cost,
        });
        const k = String(args.p_key);
        if (seenKeys.has(k) && seenKeys.get(k) !== sig) {
          return jsonRes({ message: 'key_reused' }, 400);
        }
        seenKeys.set(k, sig);
        return jsonRes(JOB_1);
      }
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.url.startsWith(`${env.SUPABASE_URL}/rest/v1/jobs`)) return jsonRes([{ created_at: '2026-12-24T12:00:00.000Z' }]);
      if (call.url.includes('api.beatapi.io/v1/videos/tasks')) return jsonRes({ data: { id: DRAFT_TASK_ID } });
      return jsonRes({ error: 'unexpected' }, 500);
    },
    async (calls) => {
      // First request with muse-video-2 succeeds
      const r1 = await worker.fetch(
        postJobReq({ key: 'idem_shared_key_1', model: 'muse-video-2', prompt: 'Bird', duration: 5, resolution: '720p' }),
        env,
      );
      assert.equal(r1.status, 200);
      const providerCallsAfterFirst = calls.filter((c) => c.url.includes('api.beatapi.io')).length;
      assert.equal(providerCallsAfterFirst, 1);

      // Reusing same key with seedance-2.6 must fail with key_reused and NOT hit provider
      const r2 = await worker.fetch(
        postJobReq({ key: 'idem_shared_key_1', model: 'seedance-2.6', prompt: 'Bird', duration: 5, resolution: '1080p' }),
        env,
      );
      assert.equal(r2.status, 400);
      assert.equal(((await r2.json()) as { error: string }).error, 'key_reused');
      const providerCallsAfterSecond = calls.filter((c) => c.url.includes('api.beatapi.io')).length;
      assert.equal(providerCallsAfterSecond, 1);
    },
  );
});

// ---------------------------------------------------------------------------
// 3. Resend after crash preserves model, provider, params_json & skips PiAPI
// ---------------------------------------------------------------------------
test('poll() resends stuck Muse 720p as Muse 720p (never Kling 4.5 1080p) and flags missing_model', async () => {
  const env = makeEnv();
  const stuckMuse: JobRow = {
    id: JOB_1,
    user_id: USER_A,
    model: 'muse-video-2',
    provider: 'beatapi',
    prompt: 'Forest rain',
    seconds: 10,
    resolution: '720p',
    mode: 't2v',
    aspect_ratio: '16:9',
    generate_audio: true,
    params_json: {},
    created_at: '2026-12-24T12:00:00.000Z',
  };
  const missingModelJob: JobRow = {
    id: JOB_2,
    user_id: USER_A,
    model: null,
    provider: null,
    prompt: 'Legacy orphan',
    seconds: 5,
    resolution: '720p',
    mode: 't2v',
    aspect_ratio: '16:9',
    generate_audio: true,
    params_json: {},
    created_at: '2026-12-24T12:00:00.000Z',
  };

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/claim_running_batch')) return jsonRes([]);
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.method === 'PATCH' && call.url.includes('/rest/v1/jobs')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.sending')) {
        assert.ok(call.url.includes('provider=eq.beatapi'), 'stuck sending filter must exclude piapi');
        assert.ok(call.url.includes('model,provider,params_json'), 'stuck sending query must load model,provider,params_json');
        return jsonRes([stuckMuse]);
      }
      if (call.method === 'GET' && call.url.includes('status=eq.queued')) {
        assert.ok(call.url.includes('model,provider,params_json'), 'queued query must load model,provider,params_json');
        return jsonRes([missingModelJob]);
      }
      if (call.url.includes('api.beatapi.io/v1/videos/tasks')) {
        return jsonRes({ data: { id: DRAFT_TASK_ID } });
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      await worker.scheduled({}, env);

      const resendCall = calls.find((c) => c.url.includes('api.beatapi.io/v1/videos/tasks'));
      assert.ok(resendCall, 'BeatAPI resend should happen');
      const sentBody = resendCall.body as Record<string, unknown>;
      assert.equal(sentBody.model, 'muse-video-2');
      assert.equal(sentBody.resolution, '720p');
      assert.equal(sentBody.duration, 10);
      assert.equal(resendCall.headers['idempotency-key'], JOB_1);

      const missingPatch = calls.find(
        (c) =>
          c.method === 'PATCH' &&
          c.url.includes(`id=eq.${JOB_2}`) &&
          (c.body as { review_reason?: string })?.review_reason === 'missing_model',
      );
      assert.ok(missingPatch, 'Missing-model job must be flagged for review instead of falling back to Kling 4.5 1080p');
      assert.equal(calls.some((c) => c.url.includes('api.piapi.ai')), false, 'Never auto-resend to PiAPI');
    },
  );
});

// ---------------------------------------------------------------------------
// 4. 480p draft polling routes to BeatAPI, NOT PiAPI
// ---------------------------------------------------------------------------
test('poll() routes 480p drafts & Grok 480p to BeatAPI and PiAPI 480p to PiAPI', async () => {
  const env = makeEnv();
  const runningJobs: JobRow[] = [
    {
      id: '33333333-3333-4333-8333-333333333333',
      user_id: USER_A,
      model: 'kling-v4.5-preview',
      provider: null, // even if legacy provider missing, draft=true must poll BeatAPI
      seconds: 5,
      resolution: '480p',
      provider_task_id: DRAFT_TASK_ID,
      params_json: { draft: true },
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      user_id: USER_A,
      model: 'grok-imagine-video-1.5',
      provider: null, // non-Kling 480p must poll BeatAPI
      seconds: 5,
      resolution: '480p',
      provider_task_id: 'task_grok_480',
      params_json: {},
    },
    {
      id: '55555555-5555-4555-8555-555555555555',
      user_id: USER_A,
      model: 'kling-v4.5-preview',
      provider: 'piapi',
      seconds: 5,
      resolution: '480p',
      provider_task_id: 'pi_kling_480',
      params_json: {},
    },
  ];

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/claim_running_batch')) return jsonRes(runningJobs);
      if (call.method === 'PATCH' && call.url.includes('/rest/v1/jobs')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.sending')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.queued')) return jsonRes([]);
      if (call.url.includes('api.beatapi.io/v1/tasks/')) return jsonRes({ data: { status: 'processing' } });
      if (call.url.includes('api.piapi.ai/api/v1/task/')) return jsonRes({ data: { status: 'processing' } });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      await worker.scheduled({}, env);

      assert.ok(
        calls.some((c) => c.url.includes(`api.beatapi.io/v1/tasks/${DRAFT_TASK_ID}`)),
        'Kling 480p draft must poll BeatAPI',
      );
      assert.ok(
        calls.some((c) => c.url.includes('api.beatapi.io/v1/tasks/task_grok_480')),
        'Grok 480p must poll BeatAPI',
      );
      assert.ok(
        calls.some((c) => c.url.includes('api.piapi.ai/api/v1/task/pi_kling_480')),
        'Kling 480p piapi job must poll PiAPI',
      );
      assert.equal(
        calls.some((c) => c.url.includes(`api.piapi.ai/api/v1/task/${DRAFT_TASK_ID}`)),
        false,
        '480p draft must NEVER poll PiAPI',
      );
    },
  );
});

// ---------------------------------------------------------------------------
// 5. Draft -> Final ownership, exposure, real-duration billing & aspect_ratio: null
// ---------------------------------------------------------------------------
test('draft -> final exposes draft_task_id only to owner, bills real draft seconds, and rejects invalid sources', async () => {
  const env = makeEnv();

  // Part A: GET /jobs/:id exposes draft_task_id ONLY for owner's completed draft
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.includes(`id=eq.${JOB_1}&user_id=eq.${USER_A}`)) {
        return jsonRes([
          {
            id: JOB_1,
            status: 'done',
            video_key: `${USER_A}/${JOB_1}.mp4`,
            cost: 49,
            review_reason: null,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            params_json: { draft: true },
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url.includes(`id=eq.${JOB_1}&user_id=eq.${USER_B}`)) {
        return jsonRes([]);
      }
      if (call.url.includes(`id=eq.${JOB_2}&user_id=eq.${USER_A}`)) {
        return jsonRes([
          {
            id: JOB_2,
            status: 'done',
            video_key: `${USER_A}/${JOB_2}.mp4`,
            cost: 49,
            review_reason: null,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            params_json: {}, // NOT a draft
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      return jsonRes([]);
    },
    async () => {
      const ownerRes = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}`, { headers: { Authorization: 'Bearer user-a-token' } }),
        env,
      );
      assert.equal(ownerRes.status, 200);
      assert.equal(((await ownerRes.json()) as Record<string, unknown>).draft_task_id, DRAFT_TASK_ID);

      const otherUserRes = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}`, { headers: { Authorization: 'Bearer user-b-token' } }),
        env,
      );
      assert.equal(otherUserRes.status, 404);

      const nonDraftRes = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_2}`, { headers: { Authorization: 'Bearer user-a-token' } }),
        env,
      );
      assert.equal(nonDraftRes.status, 200);
      assert.equal(((await nonDraftRes.json()) as Record<string, unknown>).draft_task_id, null);
    },
  );

  // Part B: Valid draft -> final uses real draft seconds (12s, not default 5s) and passes p_aspect_ratio: null
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}&user_id=eq.${USER_A}`)) {
        return jsonRes([
          {
            id: JOB_1,
            seconds: 12,
            status: 'done',
            model: 'kling-v4.5-preview',
            params_json: { draft: true },
          },
        ]);
      }
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes(JOB_2);
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.url.includes(`id=eq.${JOB_2}`)) return jsonRes([{ created_at: '2026-12-24T12:00:00.000Z' }]);
      if (call.url.includes('api.beatapi.io/v1/videos/tasks')) return jsonRes({ data: { id: 'task_final_1' } });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({
          key: 'idem_draft_final_ok',
          model: 'kling-v4.5-preview',
          draft_task_id: DRAFT_TASK_ID,
          resolution: '1080p',
        }),
        env,
      );
      assert.equal(res.status, 200);
      const rpcCall = calls.find((c) => c.url.endsWith('/rest/v1/rpc/create_job'));
      assert.ok(rpcCall);
      const args = rpcCall.body as Record<string, unknown>;
      const expectedUsd = Math.round(12 * 0.1576 * 10000) / 10000;
      const expectedCost = Math.ceil(expectedUsd * TEST_CREDITS_PER_USD);
      assert.equal(args.p_mode, 'draft_final');
      assert.equal(args.p_seconds, 12);
      assert.equal(args.p_aspect_ratio, null);
      assert.equal(args.p_estimated_usd, expectedUsd);
      assert.equal(args.p_cost, expectedCost);
    },
  );

  // Part C: Reject wrong owner, unfinished draft, non-draft, and wrong model
  const invalidDrafts: { name: string; rows: Record<string, unknown>[] }[] = [
    { name: 'wrong owner (no row returned)', rows: [] },
    {
      name: 'unfinished draft',
      rows: [{ id: JOB_1, seconds: 10, status: 'running', model: 'kling-v4.5-preview', params_json: { draft: true } }],
    },
    {
      name: 'non-draft source job',
      rows: [{ id: JOB_1, seconds: 10, status: 'done', model: 'kling-v4.5-preview', params_json: {} }],
    },
    {
      name: 'different model',
      rows: [{ id: JOB_1, seconds: 10, status: 'done', model: 'seedance-2.5', params_json: { draft: true } }],
    },
  ];

  for (const inv of invalidDrafts) {
    await withMockFetch(
      (call) => {
        const authRes = authHandler(call.url, call.headers);
        if (authRes) return authRes;
        if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
        if (call.url.includes('provider_task_id=eq.')) return jsonRes(inv.rows);
        return jsonRes({ error: 'unexpected', url: call.url }, 500);
      },
      async (calls) => {
        const res = await worker.fetch(
          postJobReq({
            key: 'idem_draft_final_bad',
            model: 'kling-v4.5-preview',
            draft_task_id: DRAFT_TASK_ID,
            resolution: '1080p',
          }),
          env,
        );
        assert.equal(res.status, 400, inv.name);
        assert.equal(((await res.json()) as { error: string }).error, 'invalid_draft', inv.name);
        assert.equal(calls.some((c) => c.url.includes('api.beatapi.io')), false, inv.name);
      },
    );
  }
});

// ---------------------------------------------------------------------------
// 6. Insufficient balance & invalid_cost rejection
// ---------------------------------------------------------------------------
test('insufficient balance returns 400 no_balance without calling provider', async () => {
  const env = makeEnv();
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes({ message: 'no_balance' }, 400);
      return jsonRes({ error: 'unexpected' }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_no_bal_001', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '1080p' }),
        env,
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: string }).error, 'no_balance');
      assert.equal(calls.some((c) => c.url.includes('beatapi.io') || c.url.includes('piapi.ai')), false);
    },
  );
});

test('invalid_cost from create_job returns 400 invalid_cost without calling provider', async () => {
  const env = makeEnv();
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes({ message: 'invalid_cost' }, 400);
      return jsonRes({ error: 'unexpected' }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_bad_cost_01', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '1080p' }),
        env,
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: string }).error, 'invalid_cost');
      assert.equal(calls.some((c) => c.url.includes('beatapi.io') || c.url.includes('piapi.ai')), false);
    },
  );
});

// ---------------------------------------------------------------------------
// 7. Routing audit fixes: pre-debit key check, PiAPI theapi.app/video_url, explicit beatapi 480p
// ---------------------------------------------------------------------------
test('missing provider key fails closed before create_job debit', async () => {
  const noPiEnv = makeEnv({ PIAPI_KEY: undefined });
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_no_pi_key', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '480p' }),
        noPiEnv,
      );
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { error: string }).error, 'provider_config');
      assert.equal(calls.some((c) => c.url.includes('create_job')), false);
    },
  );

  const noBeatEnv = makeEnv({ BEATAPI_KEY: '' });
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_no_bt_key', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '1080p' }),
        noBeatEnv,
      );
      assert.equal(res.status, 500);
      assert.equal(((await res.json()) as { error: string }).error, 'provider_config');
      assert.equal(calls.some((c) => c.url.includes('create_job')), false);
    },
  );
});

test('PiAPI completed output.video_url on img.theapi.app finishes job cleanly', async () => {
  const env = makeEnv();
  const piJob: JobRow = {
    id: JOB_1,
    user_id: USER_A,
    model: 'kling-v4.5-preview',
    provider: 'piapi',
    seconds: 5,
    resolution: '480p',
    provider_task_id: 'pi_task_theapi',
    params_json: {},
  };

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/claim_running_batch')) return jsonRes([piJob]);
      if (call.method === 'PATCH' && call.url.includes('/rest/v1/jobs')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.sending')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.queued')) return jsonRes([]);
      if (call.url === 'https://api.piapi.ai/api/v1/task/pi_task_theapi') {
        return jsonRes({
          data: { status: 'completed', output: { video_url: 'https://img.theapi.app/ephemeral/out.mp4' } },
        });
      }
      if (call.url === 'https://img.theapi.app/ephemeral/out.mp4') {
        return new Response(new Uint8Array([0, 0, 0, 24]), {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': '4' },
        });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      await worker.scheduled({}, env);
      const finishCall = calls.find((c) => c.url.endsWith('/rest/v1/rpc/finish_job'));
      assert.ok(finishCall, 'finish_job should be called for img.theapi.app video_url');
      assert.equal(
        calls.some((c) => c.method === 'PATCH' && (c.body as { review_reason?: string })?.review_reason === 'invalid_provider_url'),
        false,
      );
    },
  );
});

test('explicit provider=beatapi 480p job without params.draft stays on BeatAPI', async () => {
  const kling = getAdapter('kling-v4.5-preview')!;
  const built = await kling.buildRequest(
    {
      id: JOB_1,
      model: 'kling-v4.5-preview',
      provider: 'beatapi',
      prompt: 'Test',
      seconds: 5,
      resolution: '480p',
      aspect_ratio: '16:9',
      generate_audio: true,
      params_json: {},
      created_at: '2026-12-24T12:00:00.000Z',
    },
    { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://api.example.com/${k}` },
    makeEnv(),
  );
  assert.equal(built.provider, 'beatapi');
  assert.ok(built.url.includes('api.beatapi.io/v1/videos/tasks'));
});

// ---------------------------------------------------------------------------
// 8. Official BeatAPI doc compliance & typed R2 media uploads
// ---------------------------------------------------------------------------
test('GET /models exposes exact 34 live models with capabilities and excludes retired models', async () => {
  const res = await worker.fetch(new Request('https://api.example.com/models'), makeEnv());
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: { id: string; capabilities?: Record<string, unknown> }[] };
  assert.equal(body.data.length, 34);
  for (const retired of [
    'kling-2.6-motion-control',
    'kling-3-motion-control',
    'happyhorse-1.0',
    'happyhorse-1.1',
    'magi-2-beta',
  ]) {
    assert.equal(body.data.some((m) => m.id === retired), false, `${retired} must be excluded`);
  }

  const seedance25 = body.data.find((m) => m.id === 'seedance-2.5');
  assert.ok(seedance25);
  assert.deepEqual(seedance25.capabilities?.output_formats, ['mp4', 'mov']);
  assert.equal(seedance25.capabilities?.return_last_frame, true);
  assert.equal(seedance25.capabilities?.r2_references, true);
  assert.equal(seedance25.capabilities?.draft_final, true);

  const klingV4 = body.data.find((m) => m.id === 'kling-v4');
  assert.ok(klingV4);
  assert.equal(klingV4.capabilities?.elements, true);
  assert.equal(klingV4.capabilities?.keep_original_sound, true);
  assert.equal(klingV4.capabilities?.r2_references, true);
});

test('official BeatAPI validation edge rules: kling-v4, seedance-2.5, veo-3.1, muse-video-2', () => {
  const refImg = `inputs/${USER_A}/11111111-1111-4111-8111-aaaaaaaaaaaa.jpg`;

  // kling-v4: keep_original_sound=false without reference_videos must be rejected
  const klingV4 = getAdapter('kling-v4')!;
  const kv4False = klingV4.validate({
    model: 'kling-v4',
    prompt: 'Street scene',
    keep_original_sound: false,
  });
  assert.equal(kv4False.ok, false);

  // seedance-2.5: draft=true cannot use task_type edit or extend
  const seedance25 = getAdapter('seedance-2.5')!;
  const s25EditDraft = seedance25.validate({
    model: 'seedance-2.5',
    prompt: 'Edit clip',
    resolution: '480p',
    draft: true,
    task_type: 'edit',
    reference_videos: ['https://example.com/in.mp4'],
  });
  assert.equal(s25EditDraft.ok, false);

  const s25RefDraft = seedance25.validate({
    model: 'seedance-2.5',
    prompt: 'Ref clip',
    resolution: '480p',
    draft: true,
    task_type: 'reference',
    reference_images: [refImg],
  });
  assert.equal(s25RefDraft.ok, true);

  // veo-3.1: aspect_ratio="auto" is forbidden with reference_images
  const veo = getAdapter('veo-3.1')!;
  const veoAutoRef = veo.validate({
    model: 'veo-3.1',
    prompt: 'Forest light',
    aspect_ratio: 'auto',
    reference_images: [refImg],
  });
  assert.equal(veoAutoRef.ok, false);

  const veoOkRef = veo.validate({
    model: 'veo-3.1',
    prompt: 'Forest light',
    aspect_ratio: '16:9',
    reference_images: [refImg],
    enable_translation: true,
    watermark: 'Studio',
  });
  assert.equal(veoOkRef.ok, true);

  // muse-video-2: keyframes[].timestamp must be <= duration
  const muse = getAdapter('muse-video-2')!;
  const museBadKf = muse.validate({
    model: 'muse-video-2',
    prompt: 'Timeline clip',
    duration: 8,
    keyframes: [{ timestamp: 10, prompt: 'Past end' }],
  });
  assert.equal(museBadKf.ok, false);

  const museOkKf = muse.validate({
    model: 'muse-video-2',
    prompt: 'Timeline clip',
    duration: 8,
    keyframes: [{ timestamp: 8, prompt: 'At end' }],
  });
  assert.equal(museOkKf.ok, true);
});

test('draft_task_id rejects drafts older than 7 days', async () => {
  const env = makeEnv();
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();

  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.includes('provider_task_id=eq.')) {
        return jsonRes([
          {
            id: JOB_1,
            seconds: 5,
            status: 'done',
            model: 'kling-v4.5-preview',
            params_json: { draft: true },
            created_at: eightDaysAgo,
          },
        ]);
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({
          key: 'idem_draft_expired_1',
          model: 'kling-v4.5-preview',
          draft_task_id: DRAFT_TASK_ID,
          resolution: '1080p',
        }),
        env,
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: string }).error, 'invalid_draft');
      assert.equal(calls.some((c) => c.url.includes('api.beatapi.io')), false);
    },
  );
});

test('POST /uploads and GET /inputs/:uid/:file handle image, video, and audio with byte-range 206', async () => {
  const env = makeEnv();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
  const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 36, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]);

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/hit_upload')) return jsonRes(true);
      return authHandler(call.url, call.headers) || jsonRes({ error: 'unexpected' }, 500);
    },
    async () => {
      for (const sample of [
        { name: 'png', bytes: pngBytes, expectedKind: 'image', expectedMime: 'image/png' },
        { name: 'mp4', bytes: mp4Bytes, expectedKind: 'video', expectedMime: 'video/mp4' },
        { name: 'wav', bytes: wavBytes, expectedKind: 'audio', expectedMime: 'audio/wav' },
      ]) {
        const upRes = await worker.fetch(
          new Request('https://api.example.com/uploads', {
            method: 'POST',
            headers: { Authorization: 'Bearer user-a-token', 'Content-Type': sample.expectedMime },
            body: sample.bytes,
          }),
          env,
        );
        assert.equal(upRes.status, 200, `${sample.name} upload status`);
        const upJson = (await upRes.json()) as { key: string; url: string; mime: string; kind: string; size: number };
        assert.equal(upJson.kind, sample.expectedKind, sample.name);
        assert.equal(upJson.mime, sample.expectedMime, sample.name);
        assert.equal(upJson.size, sample.bytes.byteLength, sample.name);

        const getRes = await worker.fetch(new Request(upJson.url), env);
        assert.equal(getRes.status, 200, `${sample.name} full GET`);
        assert.equal(getRes.headers.get('Content-Type'), sample.expectedMime);
        assert.equal(getRes.headers.get('Accept-Ranges'), 'bytes');

        const rangeRes = await worker.fetch(
          new Request(upJson.url, { headers: { Range: 'bytes=4-7' } }),
          env,
        );
        assert.equal(rangeRes.status, 206, `${sample.name} range GET`);
        assert.equal(rangeRes.headers.get('Content-Range'), `bytes 4-7/${sample.bytes.byteLength}`);
        const sliceBytes = new Uint8Array(await rangeRes.arrayBuffer());
        assert.deepEqual(sliceBytes, sample.bytes.subarray(4, 8));
      }
    },
  );
});

test('seedance-2.5 MOV output and return_last_frame parse official output.media[] items', async () => {
  const env = makeEnv();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const movBytes = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20]);

  const runningJob: JobRow = {
    id: JOB_1,
    user_id: USER_A,
    model: 'seedance-2.5',
    provider: 'beatapi',
    seconds: 5,
    resolution: '720p',
    provider_task_id: 'task_seedance_mov_1',
    params_json: { output_format: 'mov', return_last_frame: true },
  };

  let finishedVideoKey = '';
  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/claim_running_batch')) return jsonRes([runningJob]);
      if (call.method === 'PATCH' && call.url.includes('/rest/v1/jobs')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.sending')) return jsonRes([]);
      if (call.method === 'GET' && call.url.includes('status=eq.queued')) return jsonRes([]);
      if (call.url === 'https://api.beatapi.io/v1/tasks/task_seedance_mov_1') {
        return jsonRes({
          data: {
            status: 'succeeded',
            output: {
              url: 'https://cdn.beatapi.io/out/clip.mov',
              media: [
                { type: 'video', url: 'https://cdn.beatapi.io/out/clip.mov', mime_type: 'video/quicktime' },
                { type: 'image', url: 'https://cdn.beatapi.io/out/last.png', mime_type: 'image/png' },
              ],
            },
          },
        });
      }
      if (call.url === 'https://cdn.beatapi.io/out/clip.mov') {
        return new Response(movBytes, {
          status: 200,
          headers: { 'Content-Type': 'video/quicktime', 'Content-Length': String(movBytes.byteLength) },
        });
      }
      if (call.url === 'https://cdn.beatapi.io/out/last.png') {
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png', 'Content-Length': String(pngBytes.byteLength) },
        });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) {
        finishedVideoKey = String((call.body as { p_video_key: string }).p_video_key);
        return jsonRes(true);
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      await worker.scheduled({}, env);
    },
  );

  assert.equal(finishedVideoKey, `${USER_A}/${JOB_1}.mov`);
  assert.ok(await env.VIDEOS.head(`inputs/${USER_A}/${JOB_1}.png`), 'last frame image must be persisted in R2');

  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.includes(`id=eq.${JOB_1}&user_id=eq.${USER_A}`)) {
        return jsonRes([
          {
            id: JOB_1,
            status: 'done',
            video_key: finishedVideoKey,
            cost: 100,
            review_reason: null,
            model: 'seedance-2.5',
            provider: 'beatapi',
            params_json: { output_format: 'mov', return_last_frame: true },
            provider_task_id: 'task_seedance_mov_1',
          },
        ]);
      }
      return jsonRes([]);
    },
    async () => {
      const jobRes = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}`, { headers: { Authorization: 'Bearer user-a-token' } }),
        env,
      );
      assert.equal(jobRes.status, 200);
      const jobJson = (await jobRes.json()) as Record<string, unknown>;
      assert.equal(jobJson.last_frame_key, `inputs/${USER_A}/${JOB_1}.png`);

      const vidRes = await worker.fetch(
        new Request(`https://api.example.com/videos/${JOB_1}`, { headers: { Authorization: 'Bearer user-a-token' } }),
        env,
      );
      assert.equal(vidRes.status, 200);
      assert.equal(vidRes.headers.get('Content-Type'), 'video/quicktime');
      assert.equal(vidRes.headers.get('Content-Disposition'), 'inline; filename="video.mov"');
    },
  );
});

test('all families resolve R2 reference keys into signed URLs and omit undocumented fields', async () => {
  const refImg = `inputs/${USER_A}/11111111-1111-4111-8111-aaaaaaaaaaaa.jpg`;
  const refVid = `inputs/${USER_A}/22222222-2222-4222-8222-bbbbbbbbbbbb.mp4`;
  const refAud = `inputs/${USER_A}/33333333-3333-4333-8333-cccccccccccc.mp3`;

  const cases: { input: Record<string, unknown>; expectBody: Record<string, unknown>; expectR2: string[] }[] = [
    {
      input: {
        model: 'veo-3.1',
        prompt: 'Forest light',
        resolution: '720p',
        aspect_ratio: '16:9',
        reference_images: [refImg],
        enable_translation: false,
        watermark: 'MyApp',
      },
      expectBody: { reference_images: [`https://s/${refImg}`], enable_translation: false, watermark: 'MyApp' },
      expectR2: [refImg],
    },
    {
      input: {
        model: 'gemini-omni-1.2-flash',
        prompt: 'Neon street',
        duration: 5,
        reference_images: [refImg],
        reference_videos: [refVid],
      },
      expectBody: {
        reference_images: [`https://s/${refImg}`],
        reference_videos: [`https://s/${refVid}`],
      },
      expectR2: [refImg, refVid],
    },
    {
      input: {
        model: 'minimax-h3',
        prompt: 'Calm lake',
        duration: 6,
        reference_images: [refImg],
        reference_audios: [refAud],
      },
      expectBody: { reference_images: [`https://s/${refImg}`], reference_audios: [`https://s/${refAud}`] },
      expectR2: [refImg, refAud],
    },
    {
      input: {
        model: 'minimax-h3-max',
        prompt: 'Mountain ridge',
        duration: 5,
        seed: 42,
      },
      expectBody: { seed: 42 },
      expectR2: [],
    },
    {
      input: {
        model: 'wan-3.0',
        prompt: 'Ocean cliff',
        duration: 5,
        reference_videos: [refVid],
      },
      expectBody: { reference_videos: [`https://s/${refVid}`] },
      expectR2: [refVid],
    },
    {
      input: {
        model: 'pixverse-v7',
        prompt: 'Anime rooftop',
        duration: 5,
        reference_images: [refImg],
      },
      expectBody: { reference_images: [`https://s/${refImg}`] },
      expectR2: [refImg],
    },
    {
      input: {
        model: 'muse-video-2',
        prompt: 'Desert wind',
        duration: 6,
        reference_audios: [refAud],
        audio_prompt: 'Soft wind blowing',
      },
      expectBody: { reference_audios: [`https://s/${refAud}`], audio_prompt: 'Soft wind blowing' },
      expectR2: [refAud],
    },
  ];

  const env = makeEnv();
  for (const tc of cases) {
    const id = String(tc.input.model);
    const adapter = getAdapter(id)!;
    const check = adapter.validate(tc.input as { model: string });
    assert.equal(check.ok, true, `${id} validate`);
    if (!check.ok) continue;
    assert.deepEqual(check.spec.inputImageKeys.sort(), tc.expectR2.sort(), `${id} r2 keys`);

    const built = await adapter.buildRequest(
      {
        id: JOB_1,
        model: id,
        provider: 'beatapi',
        prompt: check.spec.prompt,
        seconds: check.spec.seconds,
        resolution: check.spec.resolution,
        aspect_ratio: check.spec.aspectRatio,
        generate_audio: check.spec.generateAudio,
        params_json: check.spec.params,
        created_at: '2026-12-24T12:00:00.000Z',
      },
      { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://s/${k}` },
      env,
    );
    for (const [k, v] of Object.entries(tc.expectBody)) {
      assert.deepEqual(built.body[k], v, `${id} body.${k}`);
    }
    for (const forbidden of ['negative_prompt', 'camera_control', 'prompt_optimizer', 'shot_type', 'style']) {
      assert.equal(forbidden in built.body, false, `${id} must not send undocumented ${forbidden}`);
    }
  }
});

test('POST /jobs stores only image R2 keys in p_start_image_key/p_end_image_key', async () => {
  const env = makeEnv();
  const refVid = `inputs/${USER_A}/22222222-2222-4222-8222-bbbbbbbbbbbb.mp4`;
  const refAud = `inputs/${USER_A}/33333333-3333-4333-8333-cccccccccccc.mp3`;
  await env.VIDEOS.put(refVid, new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]));
  await env.VIDEOS.put(refAud, new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0, 0, 0]));

  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes(JOB_1);
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.url.startsWith(`${env.SUPABASE_URL}/rest/v1/jobs`)) {
        return jsonRes([{ created_at: '2026-12-24T12:00:00.000Z' }]);
      }
      if (call.url.includes('api.beatapi.io/v1/videos/tasks')) return jsonRes({ data: { id: DRAFT_TASK_ID } });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({
          key: 'idem_r2_non_img_01',
          model: 'minimax-h3',
          prompt: 'Soundtrack clip',
          duration: 6,
          reference_videos: [refVid],
          reference_audios: [refAud],
        }),
        env,
      );
      assert.equal(res.status, 200);
      const rpcCall = calls.find((c) => c.url.endsWith('/rest/v1/rpc/create_job'));
      assert.ok(rpcCall);
      const args = rpcCall.body as Record<string, unknown>;
      assert.equal(args.p_start_image_key, null);
      assert.equal(args.p_end_image_key, null);
    },
  );
});

test('gemini-omni-1.2-flash uses live BeatAPI pricing (-57% drop verified from beatapi.io/pricing)', () => {
  const omni12 = getAdapter('gemini-omni-1.2-flash')!;
  const expected: Record<string, number> = { '720p': 0.021, '1080p': 0.0312, '4K': 0.0627 };
  for (const [res, perSec] of Object.entries(expected)) {
    const check = omni12.validate({
      model: 'gemini-omni-1.2-flash',
      prompt: 'Rainy street',
      duration: 8,
      resolution: res,
    });
    assert.equal(check.ok, true, res);
    if (check.ok) {
      assert.equal(check.spec.estimatedUsd, Math.round(perSec * 8 * 10000) / 10000, `${res} 8s price`);
    }
  }
});

test('CREDITS_PER_USD rejects unsafe rates outside 120000..500000 before debit', async () => {
  for (const badRate of ['1', '100', '119999', '500001']) {
    await withMockFetch(
      (call) => {
        const authRes = authHandler(call.url, call.headers);
        if (authRes) return authRes;
        if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
        return jsonRes({ error: 'unexpected', url: call.url }, 500);
      },
      async (calls) => {
        const res = await worker.fetch(
          postJobReq({ key: `idem_bad_rate_${badRate}`, model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '1080p' }),
          makeEnv({ CREDITS_PER_USD: badRate }),
        );
        assert.equal(res.status, 500, `rate=${badRate}`);
        assert.equal(((await res.json()) as { error: string }).error, 'pricing_config', `rate=${badRate}`);
        assert.equal(calls.some((c) => c.url.includes('create_job')), false);
      },
    );
  }
});

test('kling-v4.5-preview draft and draft_task_id are blocked when ENABLE_MULTI_MODEL_RPC is off', async () => {
  const legacyEnv = makeEnv({ ENABLE_MULTI_MODEL_RPC: 'false', ALLOW_ALL_MODELS: 'false' });
  for (const payload of [
    { key: 'idem_draft_off_1', model: 'kling-v4.5-preview', prompt: 'Hi', duration: 5, resolution: '480p', draft: true },
    { key: 'idem_draft_off_2', model: 'kling-v4.5-preview', draft_task_id: DRAFT_TASK_ID, resolution: '1080p' },
  ]) {
    await withMockFetch(
      (call) => {
        const authRes = authHandler(call.url, call.headers);
        if (authRes) return authRes;
        if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
        return jsonRes({ error: 'unexpected', url: call.url }, 500);
      },
      async (calls) => {
        const res = await worker.fetch(postJobReq(payload), legacyEnv);
        assert.equal(res.status, 403, payload.key);
        assert.equal(((await res.json()) as { error: string }).error, 'model_disabled', payload.key);
        assert.equal(calls.some((c) => c.url.includes('create_job') || c.url.includes('beatapi.io')), false);
      },
    );
  }
});

test('POST /uploads enforces per-user rate limit (20/min) without blocking other users', async () => {
  const env = makeEnv();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const spamUser = '99999999-9999-4999-8999-999999999999';
  const otherUser = '88888888-8888-4888-8888-888888888888';

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/rest/v1/rpc/hit_upload')) return jsonRes(true);
      if (call.url === 'https://mock.supabase.co/auth/v1/user') {
        const auth = call.headers['authorization'] || '';
        if (auth.includes('spam-token')) return jsonRes({ id: spamUser });
        if (auth.includes('other-token')) return jsonRes({ id: otherUser });
      }
      return jsonRes({ error: 'unexpected' }, 500);
    },
    async () => {
      for (let i = 0; i < 20; i++) {
        const okRes = await worker.fetch(
          new Request('https://api.example.com/uploads', {
            method: 'POST',
            headers: { Authorization: 'Bearer spam-token', 'Content-Type': 'image/png' },
            body: pngBytes,
          }),
          env,
        );
        assert.equal(okRes.status, 200, `upload #${i + 1} should succeed`);
      }

      const blockedRes = await worker.fetch(
        new Request('https://api.example.com/uploads', {
          method: 'POST',
          headers: { Authorization: 'Bearer spam-token', 'Content-Type': 'image/png' },
          body: pngBytes,
        }),
        env,
      );
      assert.equal(blockedRes.status, 429);
      assert.equal(((await blockedRes.json()) as { error: string }).error, 'rate_limited');

      const otherRes = await worker.fetch(
        new Request('https://api.example.com/uploads', {
          method: 'POST',
          headers: { Authorization: 'Bearer other-token', 'Content-Type': 'image/png' },
          body: pngBytes,
        }),
        env,
      );
      assert.equal(otherRes.status, 200, 'other user should not be blocked');
    },
  );
});

test('official BeatAPI doc audit: minimax-h3, happywan, grok-1.5, pixverse-v7, muse-video-2, seedance-* edge rules', async () => {
  const refImg = `inputs/${USER_A}/11111111-1111-4111-8111-aaaaaaaaaaaa.jpg`;
  const refVid = `inputs/${USER_A}/22222222-2222-4222-8222-bbbbbbbbbbbb.mp4`;
  const refAud = `inputs/${USER_A}/33333333-3333-4333-8333-cccccccccccc.mp3`;

  // MiniMax H3 / H3 Fast: no adaptive in text mode, no audio-only reference_audios
  for (const id of ['minimax-h3', 'minimax-h3-fast']) {
    const adapter = getAdapter(id)!;
    assert.equal(
      adapter.validate({ model: id, prompt: 'Text only', aspect_ratio: 'adaptive' }).ok,
      false,
      `${id} must reject adaptive in text mode`,
    );
    assert.equal(
      adapter.validate({ model: id, prompt: 'Audio only', reference_audios: [refAud] }).ok,
      false,
      `${id} must reject audio-only reference_audios`,
    );
  }

  // HappyWan / HappyWan Prime: edit forbids explicit duration (!=-1) and fixed aspect_ratio (!=adaptive)
  for (const id of ['happywan', 'happywan-prime']) {
    const adapter = getAdapter(id)!;
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', duration: 10, reference_videos: [refVid] }).ok,
      false,
      `${id} edit must reject explicit duration`,
    );
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', duration: -1, reference_videos: [refVid] }).ok,
      true,
      `${id} edit allows duration=-1`,
    );
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', aspect_ratio: '16:9', reference_videos: [refVid] }).ok,
      false,
      `${id} edit must reject fixed aspect_ratio`,
    );
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', aspect_ratio: 'adaptive', reference_videos: [refVid] }).ok,
      true,
      `${id} edit allows aspect_ratio=adaptive`,
    );
  }

  // Grok Imagine Video 1.5: single image forbids aspect_ratio and omits it from built body
  const grok = getAdapter('grok-imagine-video-1.5')!;
  assert.equal(
    grok.validate({ model: 'grok-imagine-video-1.5', prompt: 'Animate', images: [refImg], aspect_ratio: '16:9' }).ok,
    false,
  );
  const grokOk = grok.validate({ model: 'grok-imagine-video-1.5', prompt: 'Animate', images: [refImg] });
  assert.equal(grokOk.ok, true);
  if (grokOk.ok) {
    assert.equal(grokOk.spec.aspectRatio, null);
    const built = await grok.buildRequest(
      {
        id: JOB_1,
        model: 'grok-imagine-video-1.5',
        provider: 'beatapi',
        prompt: 'Animate',
        seconds: 8,
        resolution: '480p',
        aspect_ratio: null,
        params_json: grokOk.spec.params,
        created_at: '2026-12-24T12:00:00.000Z',
      },
      { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://s/${k}` },
      makeEnv(),
    );
    assert.equal('aspect_ratio' in built.body, false);
  }

  // PixVerse V7: audio-only reference_audios rejected
  const pixverse = getAdapter('pixverse-v7')!;
  assert.equal(
    pixverse.validate({ model: 'pixverse-v7', prompt: 'Anime', reference_audios: [refAud] }).ok,
    false,
  );

  // Muse Video 2: edit/extend need reference_videos and forbid scenes
  const muse = getAdapter('muse-video-2')!;
  assert.equal(muse.validate({ model: 'muse-video-2', prompt: 'Edit', task_type: 'edit' }).ok, false);
  assert.equal(
    muse.validate({
      model: 'muse-video-2',
      prompt: 'Extend',
      task_type: 'extend',
      reference_videos: [refVid],
      scenes: [{ prompt: 'Shot 1', duration: 4 }],
    }).ok,
    false,
  );

  // Seedance 2 / 2-fast / 2-mini: audio-only rejected; Seedance 2 forbids 1080p with reference_images
  for (const id of ['seedance-2', 'seedance-2-fast', 'seedance-2-mini']) {
    const adapter = getAdapter(id)!;
    assert.equal(
      adapter.validate({ model: id, prompt: 'Audio only', reference_audios: [refAud] }).ok,
      false,
      `${id} must reject audio-only reference_audios`,
    );
  }
  const sd2 = getAdapter('seedance-2')!;
  assert.equal(
    sd2.validate({ model: 'seedance-2', prompt: 'Ref', resolution: '1080p', reference_images: [refImg] }).ok,
    false,
  );

  // Seedance 2.5 / 2.6 / 2.6-flash: task_type edit omits duration & fixed aspect_ratio; reference requires refs
  for (const id of ['seedance-2.5', 'seedance-2.6', 'seedance-2.6-flash']) {
    const adapter = getAdapter(id)!;
    assert.equal(adapter.validate({ model: id, prompt: 'Ref', task_type: 'reference' }).ok, false);
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', duration: 6, reference_videos: [refVid] }).ok,
      false,
    );
    assert.equal(
      adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', aspect_ratio: '16:9', reference_videos: [refVid] }).ok,
      false,
    );
    const editOk = adapter.validate({ model: id, prompt: 'Edit', task_type: 'edit', reference_videos: [refVid] });
    assert.equal(editOk.ok, true, `${id} edit without duration/aspect_ratio`);
    if (editOk.ok) {
      const built = await adapter.buildRequest(
        {
          id: JOB_1,
          model: id,
          provider: 'beatapi',
          prompt: 'Edit',
          seconds: editOk.spec.seconds,
          resolution: editOk.spec.resolution,
          aspect_ratio: editOk.spec.aspectRatio,
          generate_audio: editOk.spec.generateAudio,
          params_json: editOk.spec.params,
          created_at: '2026-12-24T12:00:00.000Z',
        },
        { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://s/${k}` },
        makeEnv(),
      );
      assert.equal('duration' in built.body, false, `${id} edit must omit duration`);
      assert.equal('aspect_ratio' in built.body, false, `${id} edit must omit aspect_ratio`);
    }
  }
});

// ---------------------------------------------------------------------------
// 9. BeatAPI platform features: webhooks, callback_url, cancel, live sync, files, admin, extras
// ---------------------------------------------------------------------------
async function signBeatApiWebhook(secret: string, timestampSec: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${timestampSec}.${rawBody}`)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('POST /webhook/beatapi verifies HMAC, timestamp, dedup, completes job with usage, and fails task.failed', async () => {
  const secret = 'beatapi-wh-secret-test';
  const env = makeEnv({ BEATAPI_WEBHOOK_SECRET: secret });
  const nowSec = String(Math.floor(Date.now() / 1000));
  const staleSec = String(Math.floor(Date.now() / 1000) - 600);
  const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]);

  const succeedPayload = JSON.stringify({
    id: 'evt_succ_1',
    type: 'task.succeeded',
    data: {
      id: DRAFT_TASK_ID,
      status: 'succeeded',
      output: { url: 'https://cdn.beatapi.io/out/webhook.mp4' },
      usage: {
        credits_reserved: 0.788,
        credits_charged: 0.788,
        credits_settled: 0.788,
        credits_refunded: 0,
        billable_duration_seconds: 5,
      },
    },
  });
  const validSig = await signBeatApiWebhook(secret, nowSec, succeedPayload);

  // Invalid signature -> 401
  const badSigRes = await worker.fetch(
    new Request('https://api.example.com/webhook/beatapi', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-beatapi-event': 'task.succeeded',
        'x-beatapi-timestamp': nowSec,
        'x-beatapi-signature': '0'.repeat(64),
      },
      body: succeedPayload,
    }),
    env,
  );
  assert.equal(badSigRes.status, 401);
  assert.equal(((await badSigRes.json()) as { error: string }).error, 'signature');

  // Stale timestamp -> 401
  const staleSig = await signBeatApiWebhook(secret, staleSec, succeedPayload);
  const staleRes = await worker.fetch(
    new Request('https://api.example.com/webhook/beatapi', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-beatapi-event': 'task.succeeded',
        'x-beatapi-timestamp': staleSec,
        'x-beatapi-signature': staleSig,
      },
      body: succeedPayload,
    }),
    env,
  );
  assert.equal(staleRes.status, 401);
  assert.equal(((await staleRes.json()) as { error: string }).error, 'stale_timestamp');

  // Valid succeeded webhook -> streams video, finishes job, returns usage
  await withMockFetch(
    (call) => {
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}`)) {
        return jsonRes([
          {
            id: JOB_1,
            user_id: USER_A,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            status: 'running',
            seconds: 5,
            resolution: '1080p',
            params_json: {},
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url === 'https://cdn.beatapi.io/out/webhook.mp4') {
        return new Response(mp4Bytes, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(mp4Bytes.byteLength) },
        });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const okRes = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.succeeded',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': validSig,
          },
          body: succeedPayload,
        }),
        env,
      );
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { ok: boolean; action: string; usage: { credits_charged: number; billable_duration_seconds: number } };
      assert.equal(okJson.ok, true);
      assert.equal(okJson.action, 'done');
      assert.equal(okJson.usage.credits_charged, 0.788);
      assert.equal(okJson.usage.billable_duration_seconds, 5);
      assert.equal(calls.some((c) => c.url.endsWith('/rest/v1/rpc/finish_job')), true);

      // Duplicate event ID -> ignored cleanly without calling DB again
      const dupRes = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.succeeded',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': validSig,
          },
          body: succeedPayload,
        }),
        env,
      );
      assert.equal(dupRes.status, 200);
      assert.equal(((await dupRes.json()) as { duplicate?: boolean }).duplicate, true);
    },
  );

  // task.failed -> calls fail_job
  const failPayload = JSON.stringify({
    id: 'evt_fail_1',
    type: 'task.failed',
    data: { id: DRAFT_TASK_ID, status: 'failed', usage: { credits_refunded: 0.5 } },
  });
  const failSig = await signBeatApiWebhook(secret, nowSec, failPayload);
  await withMockFetch(
    (call) => {
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}`)) {
        return jsonRes([
          {
            id: JOB_2,
            user_id: USER_A,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            status: 'running',
            seconds: 5,
            resolution: '1080p',
            params_json: {},
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url.endsWith('/rest/v1/rpc/fail_job')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const failRes = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.failed',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': failSig,
          },
          body: failPayload,
        }),
        env,
      );
      assert.equal(failRes.status, 200);
      const failJson = (await failRes.json()) as { action: string; usage: { credits_refunded: number } };
      assert.equal(failJson.action, 'failed');
      assert.equal(failJson.usage.credits_refunded, 0.5);
      assert.equal(calls.some((c) => c.url.endsWith('/rest/v1/rpc/fail_job')), true);
    },
  );
});

test('sendJob attaches callback_url for BeatAPI only (never PiAPI) when BEATAPI_CALLBACK_URL is set', async () => {
  const cbUrl = 'https://api.example.com/webhook/beatapi';
  const env = makeEnv({ BEATAPI_CALLBACK_URL: cbUrl });

  // BeatAPI job gets callback_url
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes(JOB_1);
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.url.includes('/rest/v1/jobs')) return jsonRes([{ created_at: '2026-12-25T00:00:00.000Z' }]);
      if (call.url.includes('api.beatapi.io/v1/videos/tasks')) return jsonRes({ data: { id: DRAFT_TASK_ID } });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_cb_beat_01', model: 'kling-v4.5-preview', prompt: 'Sunrise', duration: 5, resolution: '1080p' }),
        env,
      );
      assert.equal(res.status, 200);
      const beatCall = calls.find((c) => c.url.includes('api.beatapi.io/v1/videos/tasks'));
      assert.ok(beatCall);
      assert.equal((beatCall.body as Record<string, unknown>).callback_url, cbUrl);
    },
  );

  // PiAPI job never gets callback_url
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/create_job')) return jsonRes(JOB_2);
      if (call.url.endsWith('/rest/v1/rpc/claim_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/set_task')) return jsonRes(true);
      if (call.url.includes('/rest/v1/jobs')) return jsonRes([{ created_at: '2026-12-25T00:00:00.000Z' }]);
      if (call.url.includes('api.piapi.ai/api/v1/task')) return jsonRes({ data: { task_id: 'pi_123' } });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        postJobReq({ key: 'idem_cb_pi_001', model: 'kling-v4.5-preview', prompt: 'Sunrise', duration: 5, resolution: '480p' }),
        env,
      );
      assert.equal(res.status, 200);
      const piCall = calls.find((c) => c.url.includes('api.piapi.ai/api/v1/task'));
      assert.ok(piCall);
      assert.equal('callback_url' in (piCall.body as Record<string, unknown>), false);
    },
  );
});

test('POST /jobs/:id/cancel maps 200 refund, 409 task_not_queued, 404 owner mismatch, and 400 PiAPI', async () => {
  const env = makeEnv();

  // 200 cancel succeeds -> calls fail_job
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.includes(`id=eq.${JOB_1}&user_id=eq.${USER_A}`)) {
        return jsonRes([{ id: JOB_1, user_id: USER_A, status: 'running', provider: 'beatapi', provider_task_id: DRAFT_TASK_ID }]);
      }
      if (call.url === `https://api.beatapi.io/v1/tasks/${DRAFT_TASK_ID}/cancel`) {
        return jsonRes({ data: { status: 'failed', error_code: 'task_cancelled', usage: { credits_refunded: 0.788 } } });
      }
      if (call.url.endsWith('/rest/v1/rpc/fail_job')) return jsonRes(true);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}/cancel`, {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token' },
        }),
        env,
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { ok: boolean; error_code: string; usage: { credits_refunded: number } };
      assert.equal(json.ok, true);
      assert.equal(json.error_code, 'task_cancelled');
      assert.equal(json.usage.credits_refunded, 0.788);
      assert.equal(calls.some((c) => c.url.endsWith('/rest/v1/rpc/fail_job')), true);
    },
  );

  // 409 task_not_queued
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.includes(`id=eq.${JOB_1}`)) {
        return jsonRes([{ id: JOB_1, user_id: USER_A, status: 'running', provider: 'beatapi', provider_task_id: DRAFT_TASK_ID }]);
      }
      if (call.url.endsWith('/cancel')) {
        return jsonRes({ error: { code: 'task_not_queued', message: 'Already processing' } }, 409);
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}/cancel`, {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token' },
        }),
        env,
      );
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { error: string }).error, 'task_not_queued');
    },
  );

  // 404 wrong owner
  await withMockFetch(
    (call) => authHandler(call.url, call.headers) || jsonRes([]),
    async () => {
      const res = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_1}/cancel`, {
          method: 'POST',
          headers: { Authorization: 'Bearer user-b-token' },
        }),
        env,
      );
      assert.equal(res.status, 404);
    },
  );

  // 400 cancel_unsupported on PiAPI
  await withMockFetch(
    (call) =>
      authHandler(call.url, call.headers) ||
      jsonRes([{ id: JOB_2, user_id: USER_A, status: 'running', provider: 'piapi', provider_task_id: 'pi_123' }]),
    async () => {
      const res = await worker.fetch(
        new Request(`https://api.example.com/jobs/${JOB_2}/cancel`, {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token' },
        }),
        env,
      );
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: string }).error, 'cancel_unsupported');
    },
  );
});

test('GET /models?live=true merges live availability/pricing and GET /catalog returns public catalog', async () => {
  const env = makeEnv();
  await withMockFetch(
    (call) => {
      if (call.url.includes('/media/models?media_type=video')) {
        return jsonRes({
          data: {
            data: [
              {
                id: 'kling-v4.5-preview',
                availability: 'available',
                availability_checked_at: '2026-12-25T00:00:00Z',
                contract_version: 2,
                requires_topup: false,
              },
            ],
          },
        });
      }
      if (call.url.includes('/media/models?media_type=image')) return jsonRes({ data: { data: [{ id: 'flux-2' }] } });
      if (call.url.includes('/media/models?media_type=audio')) return jsonRes({ data: { data: [{ id: 'suno-5' }] } });
      if (call.url.includes('/workflows')) return jsonRes({ data: [{ id: 'music-video' }] });
      if (call.url.includes('/text/models')) return jsonRes({ data: [{ id: 'glm-5.3-flash-free' }] });
      if (call.url.includes('/effects')) return jsonRes({ data: [] });
      if (call.url.includes('/pricing')) {
        return jsonRes({
          data: {
            groups: [
              {
                model: 'Kling 4.5 Preview',
                category: 'video',
                specs: [{ id: 'kling-v4.5-preview-1080p', spec: '1080p', beatapiUsd: 0.1576, official: 0.22 }],
              },
            ],
          },
        });
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const liveRes = await worker.fetch(new Request('https://api.example.com/models?live=true'), env);
      assert.equal(liveRes.status, 200);
      const liveBody = (await liveRes.json()) as {
        data: {
          id: string;
          availability: string;
          contract_version: number;
          live_pricing: { beatapiUsd?: number; official?: number; cost_credits: number; estimated_bdt: number }[];
        }[];
      };
      const k45 = liveBody.data.find((m) => m.id === 'kling-v4.5-preview')!;
      assert.equal(k45.availability, 'available');
      assert.equal(k45.contract_version, 2);
      assert.equal(k45.live_pricing[0]?.beatapiUsd, undefined);
      assert.equal(k45.live_pricing[0]?.official, undefined);
      assert.ok(k45.live_pricing[0]?.cost_credits > 0);
      assert.ok(k45.live_pricing[0]?.estimated_bdt > 0);

      // Public /catalog?pricing=true is blocked without admin key
      const unauthCatRes = await worker.fetch(new Request('https://api.example.com/catalog?pricing=true'), env);
      assert.equal(unauthCatRes.status, 403);

      // Public /catalog works without wholesale pricing
      const pubCatRes = await worker.fetch(new Request('https://api.example.com/catalog'), env);
      assert.equal(pubCatRes.status, 200);
      const pubCatJson = (await pubCatRes.json()) as Record<string, unknown>;
      assert.ok(pubCatJson.video);
      assert.ok(pubCatJson.image);
      assert.ok(pubCatJson.audio);
      assert.ok(pubCatJson.workflows);
      assert.ok(pubCatJson.text);
      assert.equal(pubCatJson.pricing, undefined);

      // Admin /catalog?pricing=true succeeds with DEPLOY_ADMIN_KEY
      const adminEnv = { ...env, DEPLOY_ADMIN_KEY: 'adm_secret_123' };
      const catRes = await worker.fetch(
        new Request('https://api.example.com/catalog?pricing=true', {
          headers: { Authorization: 'Bearer adm_secret_123' },
        }),
        adminEnv,
      );
      assert.equal(catRes.status, 200);
      const catJson = (await catRes.json()) as Record<string, unknown>;
      assert.ok(catJson.pricing);
    },
  );
});

test('POST /uploads?target=beatapi requires DEPLOY_ADMIN_KEY, checks Content-Length, rejects unknown bytes, and relays valid media', async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

  // 503 when DEPLOY_ADMIN_KEY is not configured (even for a logged-in user)
  const unsetRes = await worker.fetch(
    new Request('https://api.example.com/uploads?target=beatapi', {
      method: 'POST',
      headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'image/png' },
      body: pngBytes,
    }),
    makeEnv({ DEPLOY_ADMIN_KEY: undefined, ENABLE_BEATAPI_EXTRAS: 'true' }),
  );
  assert.equal(unsetRes.status, 503);

  const env = makeEnv({ DEPLOY_ADMIN_KEY: 'super-secret-admin', ENABLE_BEATAPI_EXTRAS: 'true' });

  // Unauthenticated -> 401
  const unauthRes = await worker.fetch(
    new Request('https://api.example.com/uploads?target=beatapi', { method: 'POST', body: pngBytes }),
    env,
  );
  assert.equal(unauthRes.status, 401);

  // Regular user JWT must be rejected (401 unauthorized), even with extras enabled
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      return jsonRes({ error: 'beatapi_should_not_be_called', url: call.url }, 500);
    },
    async (calls) => {
      const userRes = await worker.fetch(
        new Request('https://api.example.com/uploads?target=beatapi', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'image/png' },
          body: pngBytes,
        }),
        env,
      );
      assert.equal(userRes.status, 401);
      assert.equal(((await userRes.json()) as { error: string }).error, 'unauthorized');
      assert.equal(calls.some((c) => c.url.includes('beatapi.io')), false);
    },
  );

  // Admin with unknown binary bytes -> 400 unsupported_media_type
  const badBytesRes = await worker.fetch(
    new Request('https://api.example.com/uploads?target=beatapi', {
      method: 'POST',
      headers: { Authorization: 'Bearer super-secret-admin', 'Content-Type': 'application/octet-stream' },
      body: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]),
    }),
    env,
  );
  assert.equal(badBytesRes.status, 400);
  assert.equal(((await badBytesRes.json()) as { error: string }).error, 'unsupported_media_type');

  // Admin with oversized declared Content-Length -> 413 media_too_large before buffering
  const tooLargeRes = await worker.fetch(
    new Request('https://api.example.com/uploads?target=beatapi', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer super-secret-admin',
        'Content-Type': 'video/mp4',
        'Content-Length': String(120 * 1024 * 1024),
      },
      body: pngBytes,
    }),
    env,
  );
  assert.equal(tooLargeRes.status, 413);

  // Admin with valid PNG -> relays to BeatAPI /v1/files
  await withMockFetch(
    (call) => {
      if (call.url === 'https://api.beatapi.io/v1/files') {
        return jsonRes({ data: { id: 'file_123', url: 'https://cdn.beatapi.io/files/file_123.png' } });
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/uploads?target=beatapi', {
          method: 'POST',
          headers: { Authorization: 'Bearer super-secret-admin', 'Content-Type': 'image/png' },
          body: pngBytes,
        }),
        env,
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as { data: { id: string } };
      assert.equal(body.data.id, 'file_123');
    },
  );
});

test('/admin/beatapi/* enforces DEPLOY_ADMIN_KEY (503 unset, 401 wrong, 200 valid)', async () => {
  // 503 when DEPLOY_ADMIN_KEY is not configured
  const unsetRes = await worker.fetch(
    new Request('https://api.example.com/admin/beatapi/usage?period=7d'),
    makeEnv({ DEPLOY_ADMIN_KEY: undefined }),
  );
  assert.equal(unsetRes.status, 503);

  const env = makeEnv({ DEPLOY_ADMIN_KEY: 'super-secret-admin' });
  // 401 when wrong key
  const badRes = await worker.fetch(
    new Request('https://api.example.com/admin/beatapi/usage?period=7d', {
      headers: { 'X-Deploy-Key': 'wrong' },
    }),
    env,
  );
  assert.equal(badRes.status, 401);

  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/usage?period=7d')) return jsonRes({ data: { period: '7d', total_usd: 1.25 } });
      if (call.url.endsWith('/account')) return jsonRes({ data: { balance_usd: 42 } });
      if (call.url.endsWith('/tasks?status=queued&limit=5')) return jsonRes({ data: [] });
      if (call.url.endsWith('/webhooks/default/secret')) return jsonRes({ data: { secret: 'whsec_test' } });
      if (call.method === 'POST' && call.url.endsWith('/webhooks')) return jsonRes({ data: { id: 'wh_1' } }, 201);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const hdrs = { Authorization: 'Bearer super-secret-admin' };
      assert.equal((await worker.fetch(new Request('https://api.example.com/admin/beatapi/usage?period=7d', { headers: hdrs }), env)).status, 200);
      assert.equal((await worker.fetch(new Request('https://api.example.com/admin/beatapi/account', { headers: hdrs }), env)).status, 200);
      assert.equal((await worker.fetch(new Request('https://api.example.com/admin/beatapi/tasks?status=queued&limit=5', { headers: hdrs }), env)).status, 200);
      assert.equal((await worker.fetch(new Request('https://api.example.com/admin/beatapi/webhooks/secret', { headers: hdrs }), env)).status, 200);
      const createWh = await worker.fetch(
        new Request('https://api.example.com/admin/beatapi/webhooks', {
          method: 'POST',
          headers: { ...hdrs, 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: 'https://api.example.com/webhook/beatapi', events: ['task.succeeded'] }),
        }),
        env,
      );
      assert.equal(createWh.status, 201);
    },
  );
});

test('/ai/* blocks unbilled non-admin paid & realtime access, allows *-free text for JWT users, and validates specs for admin', async () => {
  const lockedEnv = makeEnv({ ENABLE_BEATAPI_EXTRAS: 'false' });

  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      if (call.url.endsWith('/rest/v1/rpc/hit_job_create')) return jsonRes(true);
      if (call.url.endsWith('/chat/completions')) return jsonRes({ choices: [{ message: { content: 'hi' } }] });
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const modLocked = await worker.fetch(
        new Request('https://api.example.com/ai/moderations', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ input: 'hello' }),
        }),
        lockedEnv,
      );
      assert.equal(modLocked.status, 403);
      assert.equal(((await modLocked.json()) as { error: string }).error, 'extras_disabled');

      // Free text model works for JWT user even when flag is off
      const freeOk = await worker.fetch(
        new Request('https://api.example.com/ai/text', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'glm-5.3-flash-free', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        lockedEnv,
      );
      assert.equal(freeOk.status, 200);

      // Paid text model rejected for non-admin user
      const paidBlocked = await worker.fetch(
        new Request('https://api.example.com/ai/text', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'gpt-5', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        lockedEnv,
      );
      assert.equal(paidBlocked.status, 403);
      assert.equal(((await paidBlocked.json()) as { error: string }).error, 'model_disabled');
    },
  );

  const openEnv = makeEnv({ ENABLE_BEATAPI_EXTRAS: 'true', DEPLOY_ADMIN_KEY: 'super-secret-admin' });

  // Non-admin JWT users are STILL blocked from paid routes and realtime session read/delete even when flag is true
  await withMockFetch(
    (call) => {
      const authRes = authHandler(call.url, call.headers);
      if (authRes) return authRes;
      return jsonRes({ error: 'beatapi_must_not_be_called', url: call.url }, 500);
    },
    async (calls) => {
      for (const req of [
        new Request('https://api.example.com/ai/images/tasks', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ model: 'flux-2', prompt: 'cat' }),
        }),
        new Request('https://api.example.com/ai/realtime/sessions', {
          method: 'POST',
          headers: { Authorization: 'Bearer user-a-token', 'Content-Type': 'application/json' },
          body: JSON.stringify({ max_duration_seconds: 60, allowed_origins: ['https://app.example.com'] }),
        }),
        new Request('https://api.example.com/ai/realtime/sessions/sess_123', {
          method: 'GET',
          headers: { Authorization: 'Bearer user-b-token' },
        }),
        new Request('https://api.example.com/ai/realtime/sessions/sess_123', {
          method: 'DELETE',
          headers: { Authorization: 'Bearer user-b-token' },
        }),
      ]) {
        const res = await worker.fetch(req, openEnv);
        assert.equal(res.status, 403);
        assert.equal(((await res.json()) as { error: string }).error, 'billing_required');
      }
      assert.equal(calls.some((c) => c.url.includes('beatapi.io')), false);
    },
  );

  // Admin callers pass auth and enforce full BeatAPI extra spec validation + no-store on realtime responses
  await withMockFetch(
    () => jsonRes({ data: { id: 'ok_1' } }),
    async () => {
      const adminHeaders = { Authorization: 'Bearer super-secret-admin', 'Content-Type': 'application/json' };
      const postAi = (path: string, body: unknown) =>
        worker.fetch(
          new Request(`https://api.example.com/ai/${path}`, {
            method: 'POST',
            headers: adminHeaders,
            body: JSON.stringify(body),
          }),
          openEnv,
        );

      assert.equal((await postAi('moderations', { input: 'safe prompt' })).status, 200);
      assert.equal(
        (await postAi('decisions', { model: 'jev-1.14-free', state: {}, questions: [{ type: 'noul' }] })).status,
        400,
      );
      assert.equal(
        (await postAi('decisions', { model: 'jev-1.14', state: { prompt: 'hi' }, questions: [{ type: 'noul' }] })).status,
        200,
      );
      assert.equal((await postAi('images/tasks', { model: 'flux-2', prompt: 'cat' })).status, 200);
      assert.equal((await postAi('audios/tasks', { model: 'suno-5', prompt: 'jazz' })).status, 200);
      assert.equal(
        (await postAi('workflows/ecommerce-video/tasks', { images: ['https://example.com/p.jpg'], duration: 5 })).status,
        400,
      );
      assert.equal(
        (await postAi('workflows/ecommerce-video/tasks', { images: ['https://example.com/p.jpg'], duration: 15 })).status,
        200,
      );
      assert.equal(
        (await postAi('workflows/ecommerce-video/tasks', { images: ['https://example.com/p.jpg'], duration: 15, callback_url: 'http://127.0.0.1/hook' })).status,
        400,
      );
      assert.equal(
        (await postAi('workflows/music-video/tasks', { audio_url: 'https://example.com/song.mp3' })).status,
        200,
      );
      assert.equal(
        (await postAi('workflows/video-analysis/tasks', { video_url: 'https://example.com/v.mp4', prompt: 'summarize' })).status,
        200,
      );
      assert.equal((await postAi('effects/tasks', { effect_id: 'eff_1' })).status, 200);
      assert.equal(
        (await postAi('realtime/sessions', { max_duration_seconds: 30, allowed_origins: ['https://app.example.com'] })).status,
        400,
      );
      const rtCreate = await postAi('realtime/sessions', {
        max_duration_seconds: 60,
        allowed_origins: ['https://app.example.com'],
      });
      assert.equal(rtCreate.status, 200);
      assert.equal(rtCreate.headers.get('Cache-Control'), 'no-store');
      const rtGet = await worker.fetch(
        new Request('https://api.example.com/ai/realtime/sessions/sess_123', {
          method: 'GET',
          headers: { Authorization: 'Bearer super-secret-admin' },
        }),
        openEnv,
      );
      assert.equal(rtGet.status, 200);
      assert.equal(rtGet.headers.get('Cache-Control'), 'no-store');
    },
  );
});

test('usage reconciliation: computes refunds/undercharges accurately, handles opt-in RPC and failure resilience', async () => {
  const env = makeEnv({ ENABLE_USAGE_RECONCILIATION: 'true' });
  const envOff = makeEnv({ ENABLE_USAGE_RECONCILIATION: 'false' });

  // Pure helper checks (TEST_CREDITS_PER_USD = 150_000)
  const over = computeUsageReconciliation(
    { cost: 200_000 },
    { credits_reserved: 1.5, credits_charged: 1.2, credits_settled: 1.0, credits_refunded: null, billable_duration_seconds: 5 },
    env,
  );
  assert.equal(over.actualUsd, 1.0);
  assert.equal(over.actualCredits, 150_000);
  assert.equal(over.refundCredits, 50_000);
  assert.equal(over.undercharged, false);
  assert.equal(over.billableSeconds, 5);

  // Cap refund at cost - 1 so completed job never becomes free
  const tinyActual = computeUsageReconciliation(
    { cost: 10 },
    { credits_reserved: null, credits_charged: 0.000001, credits_settled: null, credits_refunded: null, billable_duration_seconds: null },
    env,
  );
  assert.equal(tinyActual.refundCredits, 9);

  // Ignore invalid / non-positive values
  const invalidUsage = computeUsageReconciliation(
    { cost: 100 },
    { credits_reserved: null, credits_charged: -1, credits_settled: 0, credits_refunded: null, billable_duration_seconds: -5 },
    env,
  );
  assert.equal(invalidUsage.actualUsd, null);
  assert.equal(invalidUsage.refundCredits, 0);
  assert.equal(invalidUsage.billableSeconds, null);

  // Undercharge flagged when actual > reserved
  const under = computeUsageReconciliation(
    { cost: 100_000 },
    { credits_reserved: null, credits_charged: null, credits_settled: 1.0, credits_refunded: null, billable_duration_seconds: 8 },
    env,
  );
  assert.equal(under.undercharged, true);
  assert.equal(under.refundCredits, 0);

  // Webhook with ENABLE_USAGE_RECONCILIATION='true' invokes reconcile_job_usage with exact refund
  const secret = 'whsec_recon_test_secret';
  const nowSec = String(Math.floor(Date.now() / 1000));
  const mp4Bytes = new Uint8Array([0, 0, 0, 20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  const reconPayload = JSON.stringify({
    id: 'evt_recon_ok_1',
    type: 'task.succeeded',
    data: {
      id: DRAFT_TASK_ID,
      status: 'succeeded',
      output: { url: 'https://cdn.beatapi.io/out/recon.mp4' },
      usage: { credits_settled: 1.0, credits_charged: 1.2, billable_duration_seconds: 6 },
    },
  });
  const reconSig = await signBeatApiWebhook(secret, nowSec, reconPayload);
  const webhookEnv = makeEnv({ ENABLE_USAGE_RECONCILIATION: 'true', BEATAPI_WEBHOOK_SECRET: secret });

  await withMockFetch(
    (call) => {
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}`)) {
        return jsonRes([
          {
            id: JOB_1,
            user_id: USER_A,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            status: 'running',
            seconds: 8,
            resolution: '1080p',
            cost: 200_000,
            estimated_usd: 1.3333,
            params_json: {},
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url === 'https://cdn.beatapi.io/out/recon.mp4') {
        return new Response(mp4Bytes, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/reconcile_job_usage')) return jsonRes(50_000);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.succeeded',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': reconSig,
          },
          body: reconPayload,
        }),
        webhookEnv,
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { action: string; actual_usd: number; refunded_credits: number };
      assert.equal(json.action, 'done');
      assert.equal(json.actual_usd, 1.0);
      assert.equal(json.refunded_credits, 50_000);
      const recCall = calls.find((c) => c.url.endsWith('/rest/v1/rpc/reconcile_job_usage'));
      assert.ok(recCall);
      assert.deepEqual(recCall.body, {
        p_job: JOB_1,
        p_actual_usd: 1.0,
        p_billable_seconds: 6,
        p_refund_credits: 50_000,
        p_undercharged: false,
      });
    },
  );

  // Undercharge with flag OFF patches review_reason='undercharged_usage' without calling RPC
  const underPayload = JSON.stringify({
    id: 'evt_recon_under_1',
    type: 'task.succeeded',
    data: {
      id: DRAFT_TASK_ID,
      status: 'succeeded',
      output: { url: 'https://cdn.beatapi.io/out/under.mp4' },
      usage: { credits_settled: 1.0, billable_duration_seconds: 8 },
    },
  });
  const underSig = await signBeatApiWebhook(secret, nowSec, underPayload);
  const webhookEnvOff = { ...envOff, BEATAPI_WEBHOOK_SECRET: secret };
  await withMockFetch(
    (call) => {
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}`)) {
        return jsonRes([
          {
            id: JOB_2,
            user_id: USER_A,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            status: 'running',
            seconds: 8,
            resolution: '1080p',
            cost: 100_000,
            estimated_usd: 0.6667,
            params_json: {},
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url === 'https://cdn.beatapi.io/out/under.mp4') {
        return new Response(mp4Bytes, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) return jsonRes(true);
      if (call.method === 'PATCH' && call.url.includes(`id=eq.${JOB_2}`)) return jsonRes([]);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async (calls) => {
      const res = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.succeeded',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': underSig,
          },
          body: underPayload,
        }),
        webhookEnvOff,
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { action: string; undercharged?: boolean; refunded_credits?: number };
      assert.equal(json.action, 'done');
      assert.equal(json.undercharged, true);
      assert.equal(json.refunded_credits, 0);
      assert.equal(calls.some((c) => c.url.endsWith('/rest/v1/rpc/reconcile_job_usage')), false);
      const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes(`id=eq.${JOB_2}`));
      assert.ok(patch);
      assert.deepEqual(patch.body, { review_reason: 'undercharged_usage' });
    },
  );

  // RPC failure must still deliver finished video cleanly
  const failRpcPayload = JSON.stringify({
    id: 'evt_recon_rpcfail_1',
    type: 'task.succeeded',
    data: {
      id: DRAFT_TASK_ID,
      status: 'succeeded',
      output: { url: 'https://cdn.beatapi.io/out/rpcfail.mp4' },
      usage: { credits_settled: 0.8 },
    },
  });
  const failRpcSig = await signBeatApiWebhook(secret, nowSec, failRpcPayload);
  await withMockFetch(
    (call) => {
      if (call.url.includes(`provider_task_id=eq.${DRAFT_TASK_ID}`)) {
        return jsonRes([
          {
            id: JOB_1,
            user_id: USER_A,
            model: 'kling-v4.5-preview',
            provider: 'beatapi',
            status: 'running',
            seconds: 8,
            resolution: '1080p',
            cost: 200_000,
            params_json: {},
            provider_task_id: DRAFT_TASK_ID,
          },
        ]);
      }
      if (call.url === 'https://cdn.beatapi.io/out/rpcfail.mp4') {
        return new Response(mp4Bytes, { status: 200, headers: { 'Content-Type': 'video/mp4' } });
      }
      if (call.url.endsWith('/rest/v1/rpc/finish_job')) return jsonRes(true);
      if (call.url.endsWith('/rest/v1/rpc/reconcile_job_usage')) return jsonRes({ message: 'missing function' }, 404);
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/webhook/beatapi', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-beatapi-event': 'task.succeeded',
            'x-beatapi-timestamp': nowSec,
            'x-beatapi-signature': failRpcSig,
          },
          body: failRpcPayload,
        }),
        webhookEnv,
      );
      assert.equal(res.status, 200);
      const json = (await res.json()) as { action: string; refunded_credits: number };
      assert.equal(json.action, 'done');
      assert.equal(json.refunded_credits, 0);
    },
  );
});

test('fetchLiveVideoMetadata avoids prefix collisions between sibling model IDs', async () => {
  const env = makeEnv({ BEATAPI_BASE_URL: 'https://api-asia.beatapi.io/v1' });
  await withMockFetch(
    (call) => {
      if (call.url.includes('/media/models?media_type=video')) {
        return jsonRes({
          data: {
            data: [
              { id: 'kling-v4' },
              { id: 'kling-v4-flash' },
              { id: 'happywan' },
              { id: 'happywan-beta' },
            ],
          },
        });
      }
      if (call.url.includes('/pricing')) {
        return jsonRes({
          data: {
            groups: [
              {
                model: 'Kling V4 Flash Series',
                category: 'video',
                specs: [{ id: 'kling-v4-flash-720p', spec: '720p', beatapiUsd: 0.0799, official: 0.12 }],
              },
              {
                model: 'HappyWan Beta Series',
                category: 'video',
                specs: [{ id: 'happywan-beta-720p', spec: '720p', beatapiUsd: 1.95, official: null }],
              },
            ],
          },
        });
      }
      return jsonRes({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const meta = await fetchLiveVideoMetadata(env);
      assert.deepEqual(meta.get('kling-v4')?.live_pricing, []);
      assert.equal(meta.get('kling-v4-flash')?.live_pricing[0]?.beatapiUsd, 0.0799);
      assert.deepEqual(meta.get('happywan')?.live_pricing, []);
      assert.equal(meta.get('happywan-beta')?.live_pricing[0]?.beatapiUsd, 1.95);
    },
  );
});

test('official BeatAPI doc guards: wan reference_images, kling-v4 unsupported fields, grok & minimax native audio', async () => {
  const refImg = `inputs/${USER_A}/11111111-1111-4111-8111-aaaaaaaaaaaa.png`;
  const refVid = `inputs/${USER_A}/22222222-2222-4222-8222-bbbbbbbbbbbb.mp4`;
  const refAud = `inputs/${USER_A}/33333333-3333-4333-8333-cccccccccccc.mp3`;

  // wan-3.0 and wan-3.0-prime must reject reference_images
  for (const id of ['wan-3.0', 'wan-3.0-prime']) {
    const adapter = getAdapter(id)!;
    const res = adapter.validate({ model: id, prompt: 'Test', duration: 5, reference_images: [refImg] });
    assert.equal(res.ok, false, `${id} must reject reference_images`);
    if (!res.ok) assert.match(res.message, /reference_images/);
  }

  // kling-v4 must reject generate_audio, sound, negative_prompt, and seed
  const klingV4 = getAdapter('kling-v4')!;
  for (const badField of [
    { generate_audio: true },
    { sound: true },
    { negative_prompt: 'blur' },
    { seed: 42 },
  ]) {
    const res = klingV4.validate({ model: 'kling-v4', prompt: 'Ocean', duration: 5, ...badField });
    assert.equal(res.ok, false, `kling-v4 must reject ${Object.keys(badField)[0]}`);
  }

  // grok-imagine-video-1.5 reports generateAudio: true, rejects reference_videos/audios, never sends generate_audio
  const env = makeEnv();
  const grok = getAdapter('grok-imagine-video-1.5')!;
  assert.equal(grok.validate({ model: 'grok-imagine-video-1.5', prompt: 'Wave', reference_videos: [refVid] }).ok, false);
  assert.equal(grok.validate({ model: 'grok-imagine-video-1.5', prompt: 'Wave', reference_audios: [refAud] }).ok, false);
  const grokOk = grok.validate({ model: 'grok-imagine-video-1.5', prompt: 'Wave', duration: 5 });
  assert.equal(grokOk.ok, true);
  if (grokOk.ok) {
    assert.equal(grokOk.spec.generateAudio, true);
    const built = await grok.buildRequest(
      {
        id: JOB_1,
        model: 'grok-imagine-video-1.5',
        provider: 'beatapi',
        prompt: grokOk.spec.prompt,
        seconds: grokOk.spec.seconds,
        resolution: grokOk.spec.resolution,
        aspect_ratio: grokOk.spec.aspectRatio,
        generate_audio: grokOk.spec.generateAudio,
        params_json: grokOk.spec.params,
        created_at: '2026-12-24T12:00:00.000Z',
      },
      { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://s/${k}` },
      env,
    );
    assert.equal('generate_audio' in built.body, false);
  }

  // minimax-h3 and minimax-h3-fast report generateAudio: true without sending generate_audio in body
  for (const id of ['minimax-h3', 'minimax-h3-fast']) {
    const adapter = getAdapter(id)!;
    const ok = adapter.validate({ model: id, prompt: 'City rain', duration: 5 });
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.spec.generateAudio, true);
      const built = await adapter.buildRequest(
        {
          id: JOB_1,
          model: id,
          provider: 'beatapi',
          prompt: ok.spec.prompt,
          seconds: ok.spec.seconds,
          resolution: ok.spec.resolution,
          aspect_ratio: ok.spec.aspectRatio,
          generate_audio: ok.spec.generateAudio,
          params_json: ok.spec.params,
          created_at: '2026-12-24T12:00:00.000Z',
        },
        { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://s/${k}` },
        env,
      );
      assert.equal('generate_audio' in built.body, false);
    }
  }
});

