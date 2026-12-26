import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVideoApiClient, VideoApiError } from '../sdk/client.ts';
import { listAdapters } from '../worker/core/registry.ts';
import worker from '../worker/index.ts';
import type { Env, R2BucketLike } from '../worker/types.ts';

const TEST_USER = '11111111-1111-4111-8111-111111111111';
const TEST_JOB = '22222222-2222-4222-8222-222222222222';
const VALID_TOKEN = 'valid.test.token';

function createMemoryR2(): R2BucketLike {
  return {
    async head() {
      return null;
    },
    async get() {
      return null;
    },
    async put() {},
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: 'https://supabase.test',
    SERVICE_KEY: 'svc-secret-key-should-never-leak',
    VT_SECRET_KEY: 'vt-secret-should-never-leak',
    VT_WEBHOOK_SECRET: 'vt-webhook-should-never-leak',
    SITE_URL: 'https://app.example.com',
    BEATAPI_KEY: 'beat-secret-should-never-leak',
    PIAPI_KEY: 'piapi-secret-should-never-leak',
    ENABLE_MULTI_MODEL_RPC: 'true',
    ALLOW_ALL_MODELS: 'true',
    CREDITS_PER_USD: '150000',
    ENABLE_USAGE_RECONCILIATION: 'true',
    DEPLOY_ADMIN_KEY: 'admin-secret-key-12345',
    VIDEOS: createMemoryR2(),
    ...overrides,
  };
}

interface RecordedCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

async function withMockFetch(
  handler: (call: RecordedCall) => Response | Promise<Response>,
  run: (calls: RecordedCall[]) => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method || 'GET').toUpperCase();
    const headers = new Headers(init?.headers);
    let body: unknown = null;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const call: RecordedCall = { url, method, headers, body };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;

  try {
    await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('GET /v1/health returns accurate flags without leaking secrets and enforces exact CORS', async () => {
  const env = makeEnv();
  const res = await worker.fetch(
    new Request('https://api.example.com/v1/health', {
      headers: { 'X-Request-Id': 'req-health-123' },
    }),
    env,
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('X-Request-Id'), 'req-health-123');
  assert.equal(res.headers.get('X-API-Version'), '2026-12-25');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://app.example.com');
  assert.notEqual(res.headers.get('Access-Control-Allow-Origin'), '*');

  const text = await res.text();
  assert.ok(!text.includes('should-never-leak'));
  const body = JSON.parse(text);
  assert.equal(body.ok, true);
  assert.equal(body.model_count, listAdapters().length);
  assert.equal(body.features.all_models_enabled, true);
  assert.equal(body.features.usage_reconciliation_enabled, true);
  assert.deepEqual(body.providers_configured, { beatapi: true, piapi: true });
});

test('GET /openapi.json and /v1/openapi.json expose valid OpenAPI 3.1 covering all 34 models', async () => {
  const env = makeEnv();
  for (const path of ['/openapi.json', '/v1/openapi.json']) {
    const res = await worker.fetch(new Request(`https://api.example.com${path}`), env);
    assert.equal(res.status, 200);
    const spec = (await res.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
      'x-models': { id: string }[];
    };
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec['x-models'].length, listAdapters().length);
    assert.ok(spec.paths['/v1/jobs/estimate']);
    assert.ok(spec.paths['/v1/wallet']);
    assert.ok(spec.paths['/v1/ledger']);
    assert.ok(spec.paths['/v1/orders']);
  }

  const docsRes = await worker.fetch(new Request('https://api.example.com/v1/docs'), env);
  assert.equal(docsRes.status, 200);
  const docs = (await docsRes.json()) as { openapi_url: string; legacy_compatible: boolean };
  assert.equal(docs.openapi_url, 'https://api.example.com/v1/openapi.json');
  assert.equal(docs.legacy_compatible, true);
});

test('GET /v1/models/:id returns model metadata and 404 for unknown IDs', async () => {
  const env = makeEnv();
  const okRes = await worker.fetch(new Request('https://api.example.com/v1/models/kling-v4'), env);
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { data: { id: string; family: string; enabled: boolean } };
  assert.equal(okBody.data.id, 'kling-v4');
  assert.equal(okBody.data.family, 'kling');
  assert.equal(okBody.data.enabled, true);

  const missingRes = await worker.fetch(new Request('https://api.example.com/v1/models/nonexistent-model'), env);
  assert.equal(missingRes.status, 404);
  const errBody = (await missingRes.json()) as { error: { code: string; request_id: string } };
  assert.equal(errBody.error.code, 'not_found');
  assert.ok(errBody.error.request_id);
});

test('POST /v1/jobs/estimate performs dry-run validation & cost quote without DB/provider calls', async () => {
  const env = makeEnv();
  await withMockFetch(
    () => {
      throw new Error('estimate must not call external fetch');
    },
    async () => {
      const okRes = await worker.fetch(
        new Request('https://api.example.com/v1/jobs/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'kling-v4',
            prompt: 'Slow drone shot over tea garden',
            duration: 5,
            resolution: '720p',
          }),
        }),
        env,
      );
      assert.equal(okRes.status, 200);
      const ok = (await okRes.json()) as {
        data: { valid: boolean; estimated_usd?: number; cost_credits: number; estimated_bdt: number };
      };
      assert.equal(ok.data.valid, true);
      assert.equal(ok.data.estimated_usd, undefined);
      assert.equal(ok.data.cost_credits, 112500);
      assert.equal(ok.data.estimated_bdt, 112.5);

      // Undocumented param on kling-v4 rejected
      const badRes = await worker.fetch(
        new Request('https://api.example.com/v1/jobs/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'kling-v4',
            prompt: 'Test',
            duration: 5,
            resolution: '720p',
            seed: 42,
          }),
        }),
        env,
      );
      assert.equal(badRes.status, 400);
    },
  );
});

test('Protected /v1 account endpoints require JWT and return exact live schema rows scoped to user', async () => {
  const env = makeEnv();
  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/auth/v1/user')) {
        if (call.headers.get('Authorization') === `Bearer ${VALID_TOKEN}`) {
          return json({ id: TEST_USER });
        }
        return json({ error: 'invalid' }, 401);
      }
      if (call.url.includes('/rest/v1/wallets?')) {
        assert.ok(call.url.includes(`user_id=eq.${TEST_USER}`));
        assert.ok(!call.url.includes('updated_at'));
        return json([{ user_id: TEST_USER, balance: 25000 }]);
      }
      if (call.url.includes('/rest/v1/ledger?')) {
        assert.ok(call.url.includes(`user_id=eq.${TEST_USER}`));
        assert.ok(call.url.includes('select=id,delta,balance_after,reason,ref,created_at'));
        return json([
          {
            id: 7,
            delta: 5000,
            balance_after: 25000,
            reason: 'usage_refund',
            ref: 'job-1',
            created_at: '2026-12-25T10:00:00Z',
          },
        ]);
      }
      if (call.url.includes('/rest/v1/orders?')) {
        assert.ok(call.url.includes(`user_id=eq.${TEST_USER}`));
        assert.ok(call.url.includes('select=id,amount_bdt,credit,status,trx_id,failure_reason,created_at'));
        return json([
          {
            id: 'ord-1',
            amount_bdt: 100,
            credit: 100000,
            status: 'paid',
            trx_id: 'TRX123',
            failure_reason: null,
            created_at: '2026-12-25T09:00:00Z',
          },
        ]);
      }
      if (call.url.includes('/rest/v1/jobs?')) {
        assert.ok(call.url.includes(`user_id=eq.${TEST_USER}`));
        return json([
          {
            id: TEST_JOB,
            model: 'kling-v4',
            provider: 'beatapi',
            mode: 't2v',
            status: 'done',
            seconds: 5,
            resolution: '720p',
            aspect_ratio: '16:9',
            cost: 112500,
            estimated_usd: 0.75,
            actual_usd: 0.7,
            actual_billable_seconds: 5,
            refunded_credits: 7500,
            video_key: `${TEST_USER}/${TEST_JOB}.mp4`,
            review_reason: 'internal_secret_reason',
            created_at: '2026-12-25T08:00:00Z',
            status_at: '2026-12-25T08:02:00Z',
          },
        ]);
      }
      if (call.url.includes('/rest/v1/showcase?')) {
        return json([
          { id: 'sc-1', title: 'Demo', video_url: 'https://cdn.example.com/demo.mp4', created_at: '2026-12-25T00:00:00Z' },
        ]);
      }
      return json({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      // Unauthenticated requests must return 401
      for (const path of ['/v1/me', '/v1/wallet', '/v1/ledger', '/v1/orders', '/v1/jobs']) {
        const res = await worker.fetch(new Request(`https://api.example.com${path}`), env);
        assert.equal(res.status, 401, `${path} must return 401 without JWT`);
      }

      const authHeaders = { Authorization: `Bearer ${VALID_TOKEN}` };

      const wallet = (await (
        await worker.fetch(new Request('https://api.example.com/v1/wallet', { headers: authHeaders }), env)
      ).json()) as { data: { balance: number; balance_bdt: number } };
      assert.equal(wallet.data.balance, 25000);
      assert.equal(wallet.data.balance_bdt, 25);

      const ledger = (await (
        await worker.fetch(
          new Request('https://api.example.com/v1/ledger?reason=usage_refund&limit=999', { headers: authHeaders }),
          env,
        )
      ).json()) as { data: { reason: string }[]; meta: { limit: number } };
      assert.equal(ledger.meta.limit, 100);
      assert.equal(ledger.data[0].reason, 'usage_refund');

      // Injection / unknown filter rejected
      const badLedger = await worker.fetch(
        new Request('https://api.example.com/v1/ledger?reason=topup%29,or%28true', { headers: authHeaders }),
        env,
      );
      assert.equal(badLedger.status, 400);

      const badOrder = await worker.fetch(
        new Request('https://api.example.com/v1/orders?status=hacked', { headers: authHeaders }),
        env,
      );
      assert.equal(badOrder.status, 400);

      const jobs = (await (
        await worker.fetch(
          new Request('https://api.example.com/v1/jobs?status=done&model=kling-v4', { headers: authHeaders }),
          env,
        )
      ).json()) as { data: { review: boolean; refunded_credits: number; review_reason?: string }[] };
      assert.equal(jobs.data[0].review, true);
      assert.equal(jobs.data[0].refunded_credits, 7500);
      assert.equal(jobs.data[0].review_reason, undefined);

      const badJobModel = await worker.fetch(
        new Request('https://api.example.com/v1/jobs?model=unknown-model', { headers: authHeaders }),
        env,
      );
      assert.equal(badJobModel.status, 400);

      // Public showcase
      const scRes = await worker.fetch(new Request('https://api.example.com/v1/showcase?limit=5'), env);
      assert.equal(scRes.status, 200);
    },
  );
});

test('POST /v1/jobs accepts Idempotency-Key HTTP header without body.key and /v1/uploads?target=beatapi stays admin-only', async () => {
  const env = makeEnv();
  await withMockFetch(
    (call) => {
      if (call.url.endsWith('/auth/v1/user')) return json({ id: TEST_USER });
      if (call.url.endsWith('/rpc/hit_job_create')) return json(true);
      if (call.url.endsWith('/rpc/create_job')) {
        assert.equal((call.body as { p_key: string }).p_key, 'idem_header_key_12345');
        return json(TEST_JOB);
      }
      if (call.url.includes('/rest/v1/jobs?id=eq.')) {
        return json([{ created_at: '2026-12-25T10:00:00Z' }]);
      }
      if (call.url.endsWith('/rpc/claim_job')) return json(true);
      if (call.url.endsWith('/rpc/set_task')) return json(true);
      if (call.url.startsWith('https://api.beatapi.io/')) {
        return json({ data: { id: 'task_0123456789abcdef0123456789abcdef' } });
      }
      return json({ error: 'unexpected', url: call.url }, 500);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://api.example.com/v1/jobs', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${VALID_TOKEN}`,
            'Content-Type': 'application/json',
            'Idempotency-Key': 'idem_header_key_12345',
          },
          body: JSON.stringify({
            model: 'kling-v4',
            prompt: 'Ocean waves at dusk',
            duration: 5,
            resolution: '720p',
          }),
        }),
        env,
      );
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('X-Request-Id'));
      const data = (await res.json()) as { id: string; model: string };
      assert.equal(data.id, TEST_JOB);
      assert.equal(data.model, 'kling-v4');

      // Admin-only upload relay stays blocked for regular users
      const uploadRes = await worker.fetch(
        new Request('https://api.example.com/v1/uploads?target=beatapi', {
          method: 'POST',
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        }),
        env,
      );
      assert.equal(uploadRes.status, 401);

      // Paid /v1/ai/* stays blocked for regular users
      const aiRes = await worker.fetch(
        new Request('https://api.example.com/v1/ai/images/tasks', {
          method: 'POST',
          headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: 'test' }),
        }),
        env,
      );
      assert.equal(aiRes.status, 403);
    },
  );
});

test('TypeScript SDK client integrates cleanly with /v1 routes and surfaces VideoApiError', async () => {
  const env = makeEnv();
  let pollCount = 0;

  const client = createVideoApiClient({
    baseUrl: 'https://api.example.com',
    getToken: () => VALID_TOKEN,
    fetchImpl: (input, init) => {
      const req = new Request(input, init);
      const url = new URL(req.url);
      if (url.pathname === `/v1/jobs/${TEST_JOB}`) {
        pollCount += 1;
        return Promise.resolve(
          json(
            {
              id: TEST_JOB,
              status: pollCount >= 2 ? 'done' : 'running',
              video_key: pollCount >= 2 ? `${TEST_USER}/${TEST_JOB}.mp4` : null,
              cost: 112500,
              review: false,
            },
            200,
          ),
        );
      }
      return worker.fetch(req, env);
    },
  });

  const health = await client.health();
  assert.equal(health.model_count, listAdapters().length);

  const quote = await client.estimateJob({
    model: 'kling-v4',
    prompt: 'Forest rain',
    duration: 5,
    resolution: '720p',
  });
  assert.equal(quote.valid, true);
  assert.equal(quote.cost_credits, 112500);

  const finalJob = await client.waitForJob(TEST_JOB, { intervalMs: 1, timeoutMs: 2000 });
  assert.equal(finalJob.status, 'done');
  assert.equal(pollCount, 2);

  await assert.rejects(
    () => client.getModel('does-not-exist'),
    (err: unknown) => err instanceof VideoApiError && err.status === 404 && err.code === 'not_found' && Boolean(err.requestId),
  );
});
