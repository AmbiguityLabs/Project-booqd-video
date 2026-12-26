import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker/index.ts';
import { createSubrequestBudget } from '../worker/core/db.ts';
import { completeBeatApiTask } from '../worker/core/beatapi-platform.ts';
import { completeBeatApiGeneration, pollGenerations } from '../worker/core/dynamic-engine.ts';
import { streamVideoToR2 } from '../worker/core/media.ts';
import {
  estimateMediaUsd,
  estimateTextTokens,
  validateAgainstJsonSchema,
  validateOutputCount,
  type PricingGroup,
} from '../worker/core/schema-validator.ts';
import type { Env, R2BucketLike } from '../worker/types.ts';

const OWNER_UID = '11111111-1111-4111-8111-111111111111';
const OTHER_UID = '22222222-2222-4222-8222-222222222222';
const GEN_ID = '33333333-3333-4333-8333-333333333333';
const FILE_ID = '44444444-4444-4444-8444-444444444444';

function makeR2(): R2BucketLike {
  const store = new Map<string, Uint8Array>();
  return {
    async head(k) {
      const b = store.get(k);
      return b ? { size: b.byteLength } : null;
    },
    async get(k) {
      const b = store.get(k);
      if (!b) return null;
      return { size: b.byteLength, body: new ReadableStream({ start(c) { c.enqueue(b); c.close(); } }) };
    },
    async put(k, v) {
      if (v instanceof Uint8Array) store.set(k, v);
      else store.set(k, new Uint8Array([1, 2, 3]));
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: 'https://mock.supabase.co',
    SERVICE_KEY: 'srv',
    VT_SECRET_KEY: 'vt',
    VT_WEBHOOK_SECRET: 'vt_wh',
    SITE_URL: 'https://app.example.com',
    API_BASE_URL: 'https://api.example.com',
    BEATAPI_KEY: 'beat_key',
    CREDITS_PER_USD: '180000',
    ENABLE_DYNAMIC_GENERATIONS: 'true',
    ENABLE_API_KEYS: 'true',
    ENABLE_MULTI_MODEL_RPC: 'true',
    VIDEOS: makeR2(),
    ...overrides,
  };
}

async function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

test('estimateTextTokens bills 500k-char tool_calls over 100k tokens and separates vision allowance', () => {
  const bigToolPayload = 'a'.repeat(500_000);
  const tokens = estimateTextTokens([
    {
      role: 'assistant',
      name: 'helper_bot',
      tool_call_id: 'call_123',
      content: null,
      tool_calls: [{ id: 'call_123', type: 'function', function: { name: 'run', arguments: bigToolPayload } }],
    },
  ]);
  assert.ok(tokens > 100_000, `Expected > 100000 tokens for 500k tool_calls, got ${tokens}`);

  const withImg = estimateTextTokens([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'Describe' },
        { type: 'image_url', image_url: { url: 'https://cdn.example.com/very/long/path.png' } },
      ],
    },
  ]);
  assert.ok(withImg >= 2000, `Expected vision allowance >= 2000, got ${withImg}`);
});

test('estimateMediaUsd applies live reference surcharges, rejects invalid n, and picks higher tier when size+resolution both set', () => {
  const groups: PricingGroup[] = [
    {
      category: 'image',
      model: 'Seedream 5.5',
      specs: [
        {
          id: 'seedream-5.5-1k',
          spec: '1 image · 1K',
          beatapiUsd: 0.0149,
          surcharges: [{ unit: 'reference_image', beatapiUsd: 0.0057, spec: 'Each reference image' }],
        },
        {
          id: 'seedream-5.5-1k-ref4',
          spec: '1 image · 1K · with 4 reference images',
          beatapiUsd: 0.0377,
          surcharges: [{ unit: 'reference_image', beatapiUsd: 0.0057, spec: 'Each reference image' }],
        },
        {
          id: 'seedream-5.5-2k',
          spec: '1 image · 2K',
          beatapiUsd: 0.0264,
          surcharges: [{ unit: 'reference_image', beatapiUsd: 0.0057, spec: 'Each reference image' }],
        },
      ],
    },
  ];

  // 2 output images at 1K + 3 reference images + 1 element = 0.0149 * 2 + 0.0057 * 4 = 0.0526
  const est = estimateMediaUsd(
    'image',
    'seedream-5.5',
    'seedream-5.5',
    { prompt: 'cat', resolution: '1K', n: 2, reference_images: ['a', 'b', 'c'], elements: ['e1'] },
    groups,
    ['seedream-5.5'],
  );
  assert.ok(est);
  assert.equal(est.estimatedUsd, 0.0526);

  // Invalid / >16 n rejected (null), never silently defaulted to 1
  assert.equal(
    estimateMediaUsd('image', 'seedream-5.5', 'seedream-5.5', { prompt: 'cat', n: 20 }, groups, ['seedream-5.5']),
    null,
  );
  assert.equal(
    estimateMediaUsd('image', 'seedream-5.5', 'seedream-5.5', { prompt: 'cat', n: 0 }, groups, ['seedream-5.5']),
    null,
  );

  // Both size=1K and resolution=2K picks higher price (2K = 0.0264)
  const higher = estimateMediaUsd(
    'image',
    'seedream-5.5',
    'seedream-5.5',
    { prompt: 'cat', size: '1K', resolution: '2K' },
    groups,
    ['seedream-5.5'],
  );
  assert.equal(higher?.estimatedUsd, 0.0264);
});

test('validateAgainstJsonSchema blocks foreign R2 keys in arbitrary field names and schema-less arrays', () => {
  const foreignKey = `inputs/${OTHER_UID}/${FILE_ID}.png`;
  const r1 = validateAgainstJsonSchema(
    { custom_note: foreignKey },
    { type: 'object', properties: { custom_note: { type: 'string' } } },
    { modelId: 'm1', ownerUid: OWNER_UID },
  );
  assert.equal(r1.ok, false);

  const r2 = validateAgainstJsonSchema(
    { extras: [foreignKey] },
    { type: 'object', properties: { extras: { type: 'array' } } },
    { modelId: 'm1', ownerUid: OWNER_UID },
  );
  assert.equal(r2.ok, false);

  // Valid own key collected regardless of field name
  const ownKey = `inputs/${OWNER_UID}/${FILE_ID}.png`;
  const r3 = validateAgainstJsonSchema(
    { extras: [ownKey] },
    { type: 'object', properties: { extras: { type: 'array' } } },
    { modelId: 'm1', ownerUid: OWNER_UID },
  );
  assert.equal(r3.ok, true);
  if (r3.ok) assert.deepEqual(r3.r2Keys, [ownKey]);
});

test('PAUSE_NEW_GENERATIONS pauses new paid requests with 503 while /v1/health reports paused', async () => {
  const env = makeEnv({ PAUSE_NEW_GENERATIONS: 'true', BEATAPI_BASE_URL: 'https://api.beatapi.io/v1' });
  const healthRes = await worker.fetch(new Request('https://api.example.com/v1/health'), env);
  const health = (await healthRes.json()) as { features: { new_generations_paused: boolean; dynamic_generations_enabled: boolean } };
  assert.equal(health.features.dynamic_generations_enabled, true);
  assert.equal(health.features.new_generations_paused, true);

  await withMockFetch(
    (url) => {
      if (url.endsWith('/auth/v1/user')) return json({ id: OWNER_UID });
      if (url.endsWith('/rest/v1/rpc/hit_job_create')) return json(true);
      if (url.includes('/media/models?media_type=image')) {
        return json({ data: { data: [{ id: 'flux-3.1', input_schema: { type: 'object', properties: { prompt: { type: 'string' } } } }] } });
      }
      if (url.includes('/media/models?media_type=audio')) return json({ data: { data: [] } });
      if (url.includes('/text/models')) return json({ data: { data: [] } });
      if (url.includes('/workflows')) return json({ data: { data: [] } });
      if (url.includes('/pricing')) {
        return json({ data: { groups: [{ category: 'image', model: 'Flux 3.1', specs: [{ id: 'flux-3.1', spec: '1 image', beatapiUsd: 0.05 }] }] } });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer valid_jwt',
            'Content-Type': 'application/json',
            'Idempotency-Key': 'paused_key_1234',
          },
          body: JSON.stringify({ category: 'image', model: 'flux-3.1', prompt: 'sunset' }),
        }),
        env,
      );
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'generations_paused');
    },
  );
});

test('Text settlement guards missing choices (no finish/refund) and usage_missing (flag after finish, 0 USD treated missing)', async () => {
  const env = makeEnv({ BEATAPI_BASE_URL: 'https://api-asia.beatapi.io/v1' });
  const baseCatalog = (url: string): Response | null => {
    if (url.endsWith('/auth/v1/user')) return json({ id: OWNER_UID });
    if (url.endsWith('/rest/v1/rpc/hit_job_create')) return json(true);
    if (url.endsWith('/rest/v1/rpc/reserve_generation')) return json(GEN_ID);
    if (url.endsWith('/rest/v1/rpc/claim_generation')) return json(true);
    if (url.includes('/media/models?')) return json({ data: { data: [] } });
    if (url.includes('/workflows')) return json({ data: { data: [] } });
    if (url.includes('/pricing')) return json({ data: { groups: [] } });
    if (url.includes('/text/models')) {
      return json({ data: { data: [{ id: 'gpt-paid', input_usd_per_million: 2, output_usd_per_million: 8 }] } });
    }
    return null;
  };

  // Case A: Non-JSON / missing choices -> no finish_generation, no refund, send_unknown patch
  const callsA: string[] = [];
  await withMockFetch(
    (url, init) => {
      callsA.push(`${init?.method || 'GET'} ${url}`);
      const c = baseCatalog(url);
      if (c) return c;
      if (url.endsWith('/chat/completions')) return json({ weird: true });
      if (url.includes('/rest/v1/generations?id=eq.')) {
        assert.ok(String(init?.body || '').includes('send_unknown'));
        return new Response(null, { status: 204 });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer valid_jwt',
            'Content-Type': 'application/json',
            'Idempotency-Key': 'txt_no_choices_1',
          },
          body: JSON.stringify({ category: 'text', model: 'gpt-paid', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        env,
      );
      assert.equal(res.status, 502);
      assert.ok(!callsA.some((c) => c.includes('finish_generation')));
      assert.ok(!callsA.some((c) => c.includes('fail_generation')));
    },
  );

  // Case B: choices present, provider USD = 0 and no tokens -> finish_generation with actualUsd=null, refund=0, THEN usage_missing patch
  const seqB: string[] = [];
  await withMockFetch(
    (url, init) => {
      const c = baseCatalog(url);
      if (c) return c;
      if (url.endsWith('/chat/completions')) {
        return json({ choices: [{ message: { content: 'hello' } }], usage: { credits_settled: 0 } });
      }
      if (url.endsWith('/rest/v1/rpc/finish_generation')) {
        seqB.push('finish');
        const body = JSON.parse(String(init?.body));
        assert.equal(body.p_actual_usd, null);
        assert.equal(body.p_refund_credits, 0);
        return json(0);
      }
      if (url.includes('/rest/v1/generations?id=eq.') && init?.method === 'PATCH') {
        seqB.push('patch_usage_missing');
        assert.ok(String(init?.body || '').includes('usage_missing'));
        return new Response(null, { status: 204 });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: {
            Authorization: 'Bearer valid_jwt',
            'Content-Type': 'application/json',
            'Idempotency-Key': 'txt_zero_usd_01',
          },
          body: JSON.stringify({ category: 'text', model: 'gpt-paid', messages: [{ role: 'user', content: 'hi' }] }),
        }),
        env,
      );
      assert.equal(res.status, 200);
      const data = (await res.json()) as { data: { estimated_usd?: unknown; actual_usd?: unknown; refunded_credits: number } };
      assert.equal(data.data.estimated_usd, undefined);
      assert.equal(data.data.actual_usd, undefined);
      assert.equal(data.data.refunded_credits, 0);
      assert.deepEqual(seqB, ['finish', 'patch_usage_missing']);
    },
  );
});

test('completeBeatApiGeneration uses fail_generation_partial when failed task carries settled charge', async () => {
  const env = makeEnv();
  let seenRpc = '';
  let seenArgs: Record<string, unknown> = {};
  await withMockFetch(
    (url, init) => {
      if (url.includes('/rest/v1/rpc/')) {
        seenRpc = url.split('/rest/v1/rpc/')[1];
        seenArgs = JSON.parse(String(init?.body || '{}'));
        return json(500);
      }
      return json({ error: 'unexpected' }, 500);
    },
    async () => {
      const res = await completeBeatApiGeneration(
        env,
        { id: GEN_ID, user_id: OWNER_UID, category: 'image', model: 'm', provider: 'beatapi', status: 'running', cost: 2000 },
        { status: 'failed', usage: { credits_settled: 0.005 } },
        null,
      );
      assert.equal(res.action, 'failed');
      assert.equal(seenRpc, 'fail_generation_partial');
      assert.equal(seenArgs.p_charged_credits, 900);
    },
  );
});

test('pollGenerations refunds stuck queued and retries image sending with exact outbound_body without auto-refund', async () => {
  const env = makeEnv();
  const calls: { url: string; body?: string; method?: string }[] = [];
  const savedBody = '{"model":"flux-3.1","prompt":"exact-frozen-body"}';

  await withMockFetch(
    (url, init) => {
      calls.push({ url, body: init?.body ? String(init.body) : undefined, method: init?.method });
      if (url.includes('status=eq.queued')) return json([{ id: 'q-1' }]);
      if (url.endsWith('/rest/v1/rpc/fail_queued_generation')) return json(true);
      if (url.includes('status=eq.sending&category=in.(image,audio)')) {
        return json([{ id: 's-img-1', category: 'image', outbound_body: savedBody }]);
      }
      if (url.endsWith('/images/tasks')) {
        // Provider returns 400 on retry — must NOT auto-refund!
        return json({ error: { message: 'bad' } }, 400);
      }
      if (url.endsWith('/rest/v1/rpc/claim_running_generations')) return json([]);
      return new Response(null, { status: 204 });
    },
    async () => {
      await pollGenerations(env, createSubrequestBudget());
      assert.ok(calls.some((c) => c.url.endsWith('/rest/v1/rpc/fail_queued_generation')));
      const imgRetry = calls.find((c) => c.url.endsWith('/images/tasks'));
      assert.ok(imgRetry);
      assert.equal(imgRetry.body, savedBody);
      assert.ok(!calls.some((c) => c.url.endsWith('/rest/v1/rpc/fail_generation')));
    },
  );
});

test('POST /ai/text strips extra body keys (no spread) and caps max_tokens', async () => {
  const env = makeEnv();
  let forwarded: Record<string, unknown> = {};
  await withMockFetch(
    (url, init) => {
      if (url.endsWith('/auth/v1/user')) return json({ id: OWNER_UID });
      if (url.endsWith('/rest/v1/rpc/hit_job_create')) return json(true);
      if (url.endsWith('/chat/completions')) {
        forwarded = JSON.parse(String(init?.body || '{}'));
        return json({ choices: [{ message: { content: 'ok' } }] });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/ai/text', {
          method: 'POST',
          headers: { Authorization: 'Bearer valid_jwt', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'glm-5.3-flash-free',
            messages: [{ role: 'user', content: 'hi' }],
            max_tokens: 999999,
            temperature: 0.5,
            extra_evil_field: 'should_not_pass',
            callback_url: 'https://evil.example.com/hook',
          }),
        }),
        env,
      );
      assert.equal(res.status, 200);
      assert.equal(forwarded.max_tokens, 4096);
      assert.equal(forwarded.temperature, 0.5);
      assert.equal(forwarded.stream, false);
      assert.equal(forwarded.extra_evil_field, undefined);
      assert.equal(forwarded.callback_url, undefined);
    },
  );
});

test('streamVideoToR2 streams unknown-length video over 32MB via R2 multipart upload and aborts on oversize', async () => {
  const uploadedParts: { partNumber: number; size: number }[] = [];
  let completed = false;
  let aborted = false;

  const r2: R2BucketLike = {
    async head() { return null; },
    async get() { return null; },
    async put() {},
    async createMultipartUpload() {
      return {
        async uploadPart(partNumber, value) {
          uploadedParts.push({ partNumber, size: value.byteLength });
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(parts) {
          assert.equal(parts.length, uploadedParts.length);
          completed = true;
        },
        async abort() {
          aborted = true;
        },
      };
    },
  };

  // Stream 40 MB in 5 MB chunks with NO Content-Length header
  const chunk = new Uint8Array(5 * 1024 * 1024);
  let sent = 0;
  const stream40mb = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= 8) { controller.close(); return; }
      sent++;
      controller.enqueue(chunk);
    },
  });
  await streamVideoToR2(makeEnv({ VIDEOS: r2, MAX_VIDEO_MB: '50' }), `${OWNER_UID}/big.mp4`, new Response(stream40mb), 'video/mp4');
  assert.equal(completed, true);
  assert.equal(aborted, false);
  const totalBytes = uploadedParts.reduce((s, p) => s + p.size, 0);
  assert.equal(totalBytes, 40 * 1024 * 1024);
  assert.ok(uploadedParts.every((p, idx) => idx === uploadedParts.length - 1 || p.size >= 5 * 1024 * 1024));

  // Oversize (> MAX_VIDEO_MB=10) aborts cleanly
  completed = false;
  aborted = false;
  let sent2 = 0;
  const stream15mb = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent2 >= 3) { controller.close(); return; }
      sent2++;
      controller.enqueue(chunk);
    },
  });
  await assert.rejects(
    () => streamVideoToR2(makeEnv({ VIDEOS: r2, MAX_VIDEO_MB: '10' }), `${OWNER_UID}/too-big.mp4`, new Response(stream15mb), 'video/mp4'),
    /media_too_large_unbounded/,
  );
  assert.equal(completed, false);
  assert.equal(aborted, true);
});

test('validateOutputCount and estimateMediaUsd reject conflicting count aliases (n + num_images)', () => {
  const conflict = validateOutputCount({ n: 1, num_images: 16 });
  assert.equal(conflict.ok, false);
  assert.equal(validateOutputCount({ n: 4, count: 4 }).ok, false);

  const groups: PricingGroup[] = [
    { category: 'image', model: 'Flux', specs: [{ id: 'flux-1k', spec: '1 image', beatapiUsd: 0.02 }] },
  ];
  assert.equal(
    estimateMediaUsd('image', 'flux', 'flux', { prompt: 'x', n: 1, num_images: 16 }, groups, ['flux']),
    null,
  );
  const ok = estimateMediaUsd('image', 'flux', 'flux', { prompt: 'x', num_images: 3 }, groups, ['flux']);
  assert.equal(ok?.estimatedUsd, 0.06);
});

test('completeBeatApiTask calls fail_job_partial on failed video carrying moderation/settled charge', async () => {
  const env = makeEnv();
  let seenRpc = '';
  let seenArgs: Record<string, unknown> = {};
  await withMockFetch(
    (url, init) => {
      if (url.includes('/rest/v1/rpc/')) {
        seenRpc = url.split('/rest/v1/rpc/')[1];
        seenArgs = JSON.parse(String(init?.body || '{}'));
        return json(8200);
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const res = await completeBeatApiTask(
        env,
        { id: GEN_ID, user_id: OWNER_UID, status: 'running', cost: 10000 } as never,
        { status: 'moderated', usage: { credits_settled: 0.01 } },
        null,
      );
      assert.equal(res.action, 'failed');
      assert.equal(seenRpc, 'fail_job_partial');
      assert.equal(seenArgs.p_charged_credits, 1800);
      assert.equal(seenArgs.p_actual_usd, 0.01);
      assert.equal(res.refunded_credits, 8200);
    },
  );
});

test('admin review endpoints require DEPLOY_ADMIN_KEY and support list + full/partial refunds', async () => {
  const env = makeEnv({ DEPLOY_ADMIN_KEY: 'adm_key_xyz' });
  await withMockFetch(
    (url, init) => {
      if (url.includes('/rest/v1/jobs?review_reason=not.is.null')) {
        return json([{ id: GEN_ID, status: 'running', review_reason: 'send_unknown', cost: 5000 }]);
      }
      if (url.includes('/rest/v1/generations?review_reason=not.is.null')) {
        return json([]);
      }
      if (url.endsWith('/rest/v1/rpc/fail_job_partial')) {
        const body = JSON.parse(String(init?.body || '{}'));
        assert.equal(body.p_charged_credits, 1000);
        return json(4000);
      }
      if (url.endsWith('/rest/v1/rpc/fail_generation')) {
        return json(true);
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const unauth = await worker.fetch(new Request('https://api.example.com/admin/beatapi/reviews'), env);
      assert.equal(unauth.status, 401);

      const listRes = await worker.fetch(
        new Request('https://api.example.com/admin/beatapi/reviews', {
          headers: { Authorization: 'Bearer adm_key_xyz' },
        }),
        env,
      );
      assert.equal(listRes.status, 200);
      const list = (await listRes.json()) as { jobs: { id: string }[]; generations: unknown[] };
      assert.equal(list.jobs.length, 1);

      const jobRefundRes = await worker.fetch(
        new Request(`https://api.example.com/admin/beatapi/reviews/jobs/${GEN_ID}/refund`, {
          method: 'POST',
          headers: { Authorization: 'Bearer adm_key_xyz', 'Content-Type': 'application/json' },
          body: JSON.stringify({ charged_credits: 1000, actual_usd: 0.005 }),
        }),
        env,
      );
      assert.equal(jobRefundRes.status, 200);
      const jobRefund = (await jobRefundRes.json()) as { refunded_credits: number };
      assert.equal(jobRefund.refunded_credits, 4000);

      const genRefundRes = await worker.fetch(
        new Request(`https://api.example.com/admin/beatapi/reviews/generations/${FILE_ID}/refund`, {
          method: 'POST',
          headers: { Authorization: 'Bearer adm_key_xyz', 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        }),
        env,
      );
      assert.equal(genRefundRes.status, 200);
    },
  );
});

test('public /v1/catalog endpoints never leak wholesale USD costs', async () => {
  const env = makeEnv({ BEATAPI_BASE_URL: 'https://api.beatapi.io/v1' });
  await withMockFetch(
    (url) => {
      if (url.includes('/media/models?media_type=image')) {
        return json({ data: { data: [{ id: 'flux-3.1', input_schema: { type: 'object', properties: { prompt: { type: 'string' } } } }] } });
      }
      if (url.includes('/media/models?media_type=audio')) return json({ data: { data: [] } });
      if (url.includes('/text/models')) {
        return json({ data: { data: [{ id: 'gpt-paid', input_usd_per_million: 2, output_usd_per_million: 8 }] } });
      }
      if (url.includes('/workflows')) return json({ data: { data: [] } });
      if (url.includes('/pricing')) {
        return json({ data: { groups: [{ category: 'image', model: 'Flux 3.1', specs: [{ id: 'flux-3.1', spec: '1 image', beatapiUsd: 0.05 }] }] } });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const allRes = await worker.fetch(new Request('https://api.example.com/v1/catalog/all'), env);
      const allText = await allRes.text();
      assert.ok(!allText.includes('pricing_usd'));
      assert.ok(!allText.includes('input_usd_per_million'));
      assert.ok(!allText.includes('output_usd_per_million'));
      assert.ok(!allText.includes('beatapiUsd'));

      const imgRes = await worker.fetch(new Request('https://api.example.com/v1/catalog/image/flux-3.1'), env);
      assert.equal(imgRes.status, 200);
      const imgBody = (await imgRes.json()) as { data: { pricing_specs: { usd?: unknown; cost_credits: number }[] } };
      assert.equal(imgBody.data.pricing_specs[0]?.usd, undefined);
      assert.ok(imgBody.data.pricing_specs[0]?.cost_credits > 0);
    },
  );
});

