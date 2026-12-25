import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/index.ts';
import { getAdapter } from '../worker/core/registry.ts';
import type { Env, JobRow, R2BucketLike } from '../worker/types.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const JOB_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const JOB_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRAFT_TASK_ID = 'task_0123456789abcdef0123456789abcdef';
const TEST_CREDITS_PER_USD = 100; // Test fixture rate only; real value lives in env.CREDITS_PER_USD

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
// 8. Upgraded provider features across families & media uploads
// ---------------------------------------------------------------------------
test('GET /models exposes 35 models with capabilities metadata and excludes retired kling-2.6-motion-control', async () => {
  const res = await worker.fetch(new Request('https://api.example.com/models'), makeEnv());
  assert.equal(res.status, 200);
  const body = (await res.json()) as { data: { id: string; capabilities?: Record<string, unknown> }[] };
  assert.equal(body.data.length, 35);
  assert.equal(body.data.some((m) => m.id === 'kling-2.6-motion-control'), false);

  const motion = body.data.find((m) => m.id === 'kling-3-motion-control');
  assert.ok(motion, 'kling-3-motion-control must be listed');
  assert.equal(motion.capabilities?.motion_control, true);
  assert.equal(motion.capabilities?.r2_references, true);

  const seedance25 = body.data.find((m) => m.id === 'seedance-2.5');
  assert.ok(seedance25);
  assert.deepEqual(seedance25.capabilities?.output_formats, ['mp4', 'mov']);
  assert.equal(seedance25.capabilities?.return_last_frame, true);
});

test('kling-3-motion-control enforces orientation duration cap and resolves R2 image + video keys', async () => {
  const adapter = getAdapter('kling-3-motion-control')!;
  const imgKey = `inputs/${USER_A}/11111111-1111-4111-8111-222222222222.png`;
  const vidKey = `inputs/${USER_A}/33333333-3333-4333-8333-444444444444.mp4`;

  // image orientation rejects duration > 10
  const tooLongImg = adapter.validate({
    model: 'kling-3-motion-control',
    character_orientation: 'image',
    duration: 15,
    resolution: '720p',
    images: [imgKey],
    reference_videos: [vidKey],
  });
  assert.equal(tooLongImg.ok, false);

  // video orientation accepts up to 30s with optional BeatAPI controls
  const okVideo = adapter.validate({
    model: 'kling-3-motion-control',
    character_orientation: 'video',
    duration: 20,
    resolution: '1080p',
    images: [imgKey],
    reference_videos: [vidKey],
    background_source: 'video',
    keep_original_sound: false,
    prompt: 'Dance smoothly',
    negative_prompt: 'blurry, jitter',
  });
  assert.equal(okVideo.ok, true);
  if (!okVideo.ok) return;
  assert.equal(okVideo.spec.provider, 'beatapi');
  assert.equal(okVideo.spec.estimatedUsd, 3.2);
  assert.deepEqual(okVideo.spec.inputImageKeys.sort(), [imgKey, vidKey].sort());

  const built = await adapter.buildRequest(
    {
      id: JOB_1,
      model: 'kling-3-motion-control',
      provider: 'beatapi',
      prompt: okVideo.spec.prompt,
      seconds: okVideo.spec.seconds,
      resolution: okVideo.spec.resolution,
      params_json: okVideo.spec.params,
      created_at: '2026-12-24T12:00:00.000Z',
    },
    { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://signed.example.com/${k}` },
    makeEnv(),
  );
  assert.equal(built.provider, 'beatapi');
  assert.equal(built.body.character_orientation, 'video');
  assert.equal(built.body.background_source, 'video');
  assert.equal(built.body.keep_original_sound, false);
  assert.equal(built.body.negative_prompt, 'blurry, jitter');
  assert.deepEqual(built.body.images, [`https://signed.example.com/${imgKey}`]);
  assert.deepEqual(built.body.reference_videos, [`https://signed.example.com/${vidKey}`]);
});

test('kling-v4.5-preview blocks negative_prompt on PiAPI 480p and forwards it on BeatAPI routes', async () => {
  const kling = getAdapter('kling-v4.5-preview')!;

  const piRejected = kling.validate({
    model: 'kling-v4.5-preview',
    prompt: 'A cat walking',
    duration: 5,
    resolution: '480p',
    negative_prompt: 'watermark, blur',
  });
  assert.equal(piRejected.ok, false);

  for (const tc of [
    { name: 'beatapi 480p draft', resolution: '480p', draft: true },
    { name: 'beatapi 1080p', resolution: '1080p', draft: false },
  ]) {
    const ok = kling.validate({
      model: 'kling-v4.5-preview',
      prompt: 'A cat walking',
      duration: 5,
      resolution: tc.resolution,
      ...(tc.draft ? { draft: true } : {}),
      negative_prompt: 'watermark, blur',
    });
    assert.equal(ok.ok, true, tc.name);
    if (!ok.ok) continue;
    assert.equal(ok.spec.provider, 'beatapi', tc.name);
    const built = await kling.buildRequest(
      {
        id: JOB_1,
        model: 'kling-v4.5-preview',
        provider: 'beatapi',
        prompt: ok.spec.prompt,
        seconds: ok.spec.seconds,
        resolution: ok.spec.resolution,
        aspect_ratio: ok.spec.aspectRatio,
        generate_audio: ok.spec.generateAudio,
        params_json: ok.spec.params,
        created_at: '2026-12-24T12:00:00.000Z',
      },
      { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://signed.example.com/${k}` },
      makeEnv(),
    );
    assert.equal(built.body.negative_prompt, 'watermark, blur', tc.name);
  }
});

test('kling-v3 validates and forwards camera_control', async () => {
  const klingV3 = getAdapter('kling-v3')!;

  const badType = klingV3.validate({
    model: 'kling-v3',
    prompt: 'Mountain flyover',
    camera_control: { type: 'orbit_invalid' },
  });
  assert.equal(badType.ok, false);

  const badAxis = klingV3.validate({
    model: 'kling-v3',
    prompt: 'Mountain flyover',
    camera_control: { type: 'simple', config: { zoom: 15 } },
  });
  assert.equal(badAxis.ok, false);

  const ok = klingV3.validate({
    model: 'kling-v3',
    prompt: 'Mountain flyover',
    resolution: '1080p',
    camera_control: { type: 'simple', config: { pan: -4, zoom: 6 } },
    negative_prompt: 'fog',
  });
  assert.equal(ok.ok, true);
  if (!ok.ok) return;

  const built = await klingV3.buildRequest(
    {
      id: JOB_1,
      model: 'kling-v3',
      provider: 'beatapi',
      prompt: ok.spec.prompt,
      seconds: ok.spec.seconds,
      resolution: ok.spec.resolution,
      aspect_ratio: ok.spec.aspectRatio,
      params_json: ok.spec.params,
      created_at: '2026-12-24T12:00:00.000Z',
    },
    { jobId: JOB_1, createdAtMs: Date.now(), signKey: async (k) => `https://signed.example.com/${k}` },
    makeEnv(),
  );
  assert.deepEqual(built.body.camera_control, { type: 'simple', config: { pan: -4, zoom: 6 } });
  assert.equal(built.body.negative_prompt, 'fog');
});

test('POST /uploads and GET /inputs/:uid/:file handle image, video, and audio with byte-range 206', async () => {
  const env = makeEnv();
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const mp4Bytes = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]);
  const wavBytes = new Uint8Array([0x52, 0x49, 0x46, 0x46, 36, 0, 0, 0, 0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20]);

  await withMockFetch(
    (call) => authHandler(call.url, call.headers) || jsonRes({ error: 'unexpected' }, 500),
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

test('seedance-2.5 MOV output and return_last_frame save video/quicktime + last frame image in R2', async () => {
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
              last_frame_url: 'https://cdn.beatapi.io/out/last.png',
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

test('other model families accept and forward new provider features and R2 reference keys', async () => {
  const refImg = `inputs/${USER_A}/11111111-1111-4111-8111-aaaaaaaaaaaa.jpg`;
  const refVid = `inputs/${USER_A}/22222222-2222-4222-8222-bbbbbbbbbbbb.mp4`;
  const refAud = `inputs/${USER_A}/33333333-3333-4333-8333-cccccccccccc.mp3`;

  const cases: { input: Record<string, unknown>; expectBody: Record<string, unknown>; expectR2: string[] }[] = [
    {
      input: {
        model: 'veo-3.1',
        prompt: 'Forest light',
        resolution: '720p',
        reference_images: [refImg],
        negative_prompt: 'blur',
        seed: 42,
      },
      expectBody: { negative_prompt: 'blur', seed: 42, reference_images: [`https://s/${refImg}`] },
      expectR2: [refImg],
    },
    {
      input: {
        model: 'gemini-omni-1.2-flash',
        prompt: 'Neon street',
        duration: 5,
        reference_images: [refImg],
        reference_videos: [refVid],
        negative_prompt: 'flicker',
        seed: 7,
      },
      expectBody: {
        negative_prompt: 'flicker',
        seed: 7,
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
        reference_audios: [refAud],
        negative_prompt: 'shake',
        prompt_optimizer: true,
      },
      expectBody: {
        negative_prompt: 'shake',
        prompt_optimizer: true,
        reference_audios: [`https://s/${refAud}`],
      },
      expectR2: [refAud],
    },
    {
      input: {
        model: 'wan-3.0',
        prompt: 'Ocean cliff',
        duration: 5,
        shot_type: 'multi',
        watermark: false,
        negative_prompt: 'text',
      },
      expectBody: { shot_type: 'multi', watermark: false, negative_prompt: 'text' },
      expectR2: [],
    },
    {
      input: {
        model: 'pixverse-v7',
        prompt: 'Anime rooftop',
        duration: 5,
        reference_images: [refImg],
        style: 'anime',
        seed: 123,
        negative_prompt: 'lowres',
      },
      expectBody: {
        style: 'anime',
        seed: 123,
        negative_prompt: 'lowres',
        reference_images: [`https://s/${refImg}`],
      },
      expectR2: [refImg],
    },
    {
      input: {
        model: 'muse-video-2',
        prompt: 'Desert wind',
        duration: 6,
        reference_audios: [refAud],
        negative_prompt: 'artifacts',
      },
      expectBody: { negative_prompt: 'artifacts', reference_audios: [`https://s/${refAud}`] },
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


