import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateApiKey, sha256Hex } from '../worker/core/api-keys.ts';
import { isPrivateOrBlockedHost, isPublicHttpsUrl } from '../worker/core/http.ts';
import {
  estimateMediaUsd,
  estimateTextTokens,
  estimateTextUsd,
  findPricingSpecsForModel,
  validateAgainstJsonSchema,
  validateChatMessages,
  type PricingGroup,
} from '../worker/core/schema-validator.ts';
import { createVideoApiClient } from '../sdk/client.ts';
import worker from '../worker/index.ts';
import type { Env, R2BucketLike } from '../worker/types.ts';

const TEST_USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '99999999-9999-4999-8999-999999999999';
const GEN_ID = '33333333-3333-4333-8333-333333333333';
const KEY_ID = '44444444-4444-4444-8444-444444444444';
const VALID_JWT = 'valid.jwt.token';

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
      return {
        size: b.byteLength,
        body: new ReadableStream({
          start(c) {
            c.enqueue(b);
            c.close();
          },
        }),
      };
    },
    async put(k, v) {
      if (v instanceof Uint8Array) store.set(k, v);
      else store.set(k, new Uint8Array(0));
    },
  };
}

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    SUPABASE_URL: 'https://supabase.test',
    SERVICE_KEY: 'svc-secret',
    VT_SECRET_KEY: 'vt-secret',
    VT_WEBHOOK_SECRET: 'vt-wh-secret',
    SITE_URL: 'https://app.example.com',
    API_BASE_URL: 'https://api.example.com',
    BEATAPI_KEY: 'beat-secret',
    CREDITS_PER_USD: '180000',
    ENABLE_MULTI_MODEL_RPC: 'true',
    ALLOW_ALL_MODELS: 'true',
    ENABLE_DYNAMIC_GENERATIONS: 'true',
    ENABLE_API_KEYS: 'true',
    VIDEOS: makeR2(),
    ...overrides,
  };
}

const SAMPLE_IMAGES = {
  data: {
    data: [
      {
        id: 'seedream-5.5',
        price_key: 'seedream-5.5',
        availability: 'available',
        requires_topup: true,
        input_schema: {
          type: 'object',
          required: ['model', 'prompt'],
          additionalProperties: false,
          properties: {
            model: { type: 'string' },
            prompt: { type: 'string', minLength: 1, maxLength: 1000 },
            resolution: { type: 'string', enum: ['1K', '1.5K', '2K'] },
            reference_images: { type: 'array', maxItems: 10, items: { type: 'string', format: 'uri' } },
          },
        },
      },
      {
        id: 'flux-3.1-image',
        price_key: 'flux-3.1-image',
        availability: 'available',
        requires_topup: true,
        input_schema: {
          type: 'object',
          required: ['model', 'prompt'],
          additionalProperties: false,
          properties: {
            model: { type: 'string' },
            prompt: { type: 'string' },
            quality: { type: 'string', enum: ['fast', 'quality'] },
            resolution: { type: 'string', enum: ['1K', '2K', '4K'] },
          },
        },
      },
    ],
  },
};

const SAMPLE_AUDIOS = {
  data: {
    data: [
      {
        id: 'seed-tts-3.0',
        price_key: 'seed-tts-3.0',
        availability: 'available',
        requires_topup: true,
        input_schema: {
          type: 'object',
          required: ['model', 'text'],
          properties: {
            model: { type: 'string' },
            text: { type: 'string', minLength: 1 },
          },
        },
      },
      {
        id: 'seed-audio-1.5',
        price_key: 'seed-audio-1.5',
        availability: 'available',
        requires_topup: true,
        input_schema: {
          type: 'object',
          required: ['model', 'prompt'],
          properties: {
            model: { type: 'string' },
            prompt: { type: 'string' },
            action: { type: 'string', enum: ['generate', 'video_to_audio', 'video_dubbing', 'separate'] },
            duration: { type: 'integer', minimum: 5, maximum: 300 },
          },
        },
      },
    ],
  },
};

const SAMPLE_TEXTS = {
  data: {
    data: [
      {
        id: 'glm-5.3-flash-free',
        family: 'glm',
        context_length: 128000,
        max_output_tokens: 8192,
      },
      {
        id: 'claude-fable-5-2',
        family: 'claude',
        context_length: 1000000,
        max_output_tokens: 128000,
        input_usd_per_million: 2.8,
        output_usd_per_million: 14,
      },
    ],
  },
};

const SAMPLE_PRICING: { data: { groups: PricingGroup[] } } = {
  data: {
    groups: [
      {
        model: 'Seedream 5.5',
        category: 'image',
        specs: [
          { id: 'seedream-5.5-1k', spec: '1 image · 1K', beatapiUsd: 0.0149 },
          { id: 'seedream-5.5-1k-ref4', spec: '1 image · 1K · 4 refs', beatapiUsd: 0.0377 },
          { id: 'seedream-5.5-1k-ref10', spec: '1 image · 1K · 10 refs', beatapiUsd: 0.0719 },
          { id: 'seedream-5.5-2k', spec: '1 image · 2K', beatapiUsd: 0.0264 },
        ],
      },
      {
        model: 'FLUX 3.1 Image',
        category: 'image',
        specs: [
          { id: 'flux-3.1-image-fast-1k', spec: '1 image · Fast · 1K', beatapiUsd: 0.015 },
          { id: 'flux-3.1-image-quality-4k', spec: '1 image · Quality · 4K', beatapiUsd: 0.28 },
        ],
      },
      {
        model: 'Seed TTS 3.0',
        category: 'audio',
        specs: [
          { id: 'seed-tts-3.0-chinese', spec: '1M Chinese characters', beatapiUsd: 30.88 },
          { id: 'seed-tts-3.0-other', spec: '1M other characters', beatapiUsd: 20.96 },
        ],
      },
      {
        model: 'Seed Audio 1.5',
        category: 'audio',
        specs: [
          { id: 'seed-audio-1.5-generate', spec: '1 min · generate', beatapiUsd: 0.15 },
          { id: 'seed-audio-1.5-video-to-audio', spec: '1 min · video_to_audio', beatapiUsd: 0.9 },
        ],
      },
    ],
  },
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function withMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  run: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

test('schema validator rejects undocumented fields, SSRF URLs, foreign R2 keys, and prototype keys', () => {
  const schema = SAMPLE_IMAGES.data.data[0].input_schema;

  // Rejects undocumented field when additionalProperties: false
  const badField = validateAgainstJsonSchema(
    { prompt: 'hi', hack_field: true },
    schema,
    { modelId: 'seedream-5.5', ownerUid: TEST_USER },
  );
  assert.equal(badField.ok, false);

  // Rejects SSRF internal URL
  const ssrf = validateAgainstJsonSchema(
    { prompt: 'hi', reference_images: ['https://169.254.169.254/latest/meta-data/'] },
    schema,
    { modelId: 'seedream-5.5', ownerUid: TEST_USER },
  );
  assert.equal(ssrf.ok, false);

  // Rejects R2 key belonging to another user
  const foreignKey = validateAgainstJsonSchema(
    { prompt: 'hi', reference_images: [`inputs/${OTHER_USER}/11111111-1111-4111-8111-aaaaaaaaaaaa.jpg`] },
    schema,
    { modelId: 'seedream-5.5', ownerUid: TEST_USER },
  );
  assert.equal(foreignKey.ok, false);

  // Strips user-supplied callback_url
  const clean = validateAgainstJsonSchema(
    { prompt: 'Sunset tea garden', resolution: '2K', callback_url: 'https://evil.example/hook' },
    schema,
    { modelId: 'seedream-5.5', ownerUid: TEST_USER },
  );
  assert.equal(clean.ok, true);
  if (clean.ok) {
    assert.equal('callback_url' in clean.value, false);
    assert.equal(clean.value.model, 'seedream-5.5');
  }
});

test('pricing engine handles Seedream ref surcharges, FLUX tiers, Seed TTS chars, Seed Audio minutes, and Bengali tokens', () => {
  const groups = SAMPLE_PRICING.data.groups;

  const noRef = estimateMediaUsd('image', 'seedream-5.5', 'seedream-5.5', { resolution: '1K' }, groups, ['seedream-5.5']);
  assert.equal(noRef?.estimatedUsd, 0.0149);

  const fourRef = estimateMediaUsd(
    'image',
    'seedream-5.5',
    'seedream-5.5',
    { resolution: '1K', reference_images: ['a', 'b', 'c'] },
    groups,
    ['seedream-5.5'],
  );
  assert.equal(fourRef?.estimatedUsd, 0.0377);

  const flux4k = estimateMediaUsd(
    'image',
    'flux-3.1-image',
    'flux-3.1-image',
    { quality: 'quality', resolution: '4K' },
    groups,
    ['flux-3.1-image'],
  );
  assert.equal(flux4k?.estimatedUsd, 0.28);

  const ttsEn = estimateMediaUsd('audio', 'seed-tts-3.0', 'seed-tts-3.0', { text: 'Hello world' }, groups, ['seed-tts-3.0']);
  assert.equal(ttsEn?.pricingBasis, 'per_char');
  assert.ok(ttsEn && ttsEn.estimatedUsd > 0);

  const audV2a = estimateMediaUsd(
    'audio',
    'seed-audio-1.5',
    'seed-audio-1.5',
    { action: 'video_to_audio', duration: 90 },
    groups,
    ['seed-audio-1.5'],
  );
  assert.equal(audV2a?.pricingBasis, 'per_minute_cap');
  assert.equal(audV2a?.estimatedUsd, 1.8); // ceil(90/60) * 0.9

  const bnTokens = estimateTextTokens([{ role: 'user', content: 'আমার একটি সুন্দর ভিডিও স্ক্রিপ্ট চাই' }]);
  const enTokens = estimateTextTokens([{ role: 'user', content: 'hello world' }]);
  assert.ok(bnTokens > enTokens);

  const paidEst = estimateTextUsd(SAMPLE_TEXTS.data.data[1], bnTokens, 1024);
  assert.equal(paidEst?.isFree, false);
  assert.ok(paidEst && paidEst.estimatedUsd > 0);

  const freeEst = estimateTextUsd(SAMPLE_TEXTS.data.data[0], bnTokens, 1024);
  assert.deepEqual(freeEst, { estimatedUsd: 0, isFree: true });
});

test('unified catalog, paid text reserve/refund, free text, and API key privilege boundaries work end-to-end', async () => {
  const { rawKey } = generateApiKey();
  const keyHash = await sha256Hex(rawKey);
  const env = makeEnv();

  await withMockFetch(
    (url, init) => {
      if (url.endsWith('/media/models?media_type=image')) return json(SAMPLE_IMAGES);
      if (url.endsWith('/media/models?media_type=audio')) return json(SAMPLE_AUDIOS);
      if (url.endsWith('/text/models')) return json(SAMPLE_TEXTS);
      if (url.endsWith('/workflows')) return json({ data: { data: [{ id: 'music-video', name: 'Music Video' }] } });
      if (url.endsWith('/pricing')) return json(SAMPLE_PRICING);

      if (url.endsWith('/auth/v1/user')) {
        const auth = new Headers(init?.headers).get('Authorization');
        return auth === `Bearer ${VALID_JWT}` ? json({ id: TEST_USER }) : json({ error: 'invalid' }, 401);
      }

      if (url.includes(`/rest/v1/api_keys?key_hash=eq.${keyHash}`)) {
        return json([{ id: KEY_ID, user_id: TEST_USER, scopes: ['generate', 'read'], expires_at: null }]);
      }
      if (url.includes('/rest/v1/api_keys?')) {
        return json([]);
      }

      if (url.endsWith('/rpc/hit_job_create')) return json(true);
      if (url.endsWith('/rpc/reserve_generation')) return json(GEN_ID);
      if (url.endsWith('/rpc/claim_generation')) return json(true);
      if (url.endsWith('/rpc/finish_generation')) {
        const body = JSON.parse(String(init?.body || '{}')) as { p_refund_credits: number; p_input_tokens: number; p_output_tokens: number };
        assert.ok(body.p_refund_credits > 0, 'unused reserved credits must be refunded');
        assert.equal(body.p_input_tokens, 20);
        assert.equal(body.p_output_tokens, 30);
        return json(body.p_refund_credits);
      }
      if (url.endsWith('/chat/completions')) {
        return json({
          id: 'chatcmpl-1',
          choices: [{ message: { role: 'assistant', content: 'Done!' } }],
          usage: { prompt_tokens: 20, completion_tokens: 30 },
        });
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      // 1. Unified catalog returns all categories & counts
      const catRes = await worker.fetch(new Request('https://api.example.com/v1/catalog/all'), env);
      assert.equal(catRes.status, 200);
      const cat = (await catRes.json()) as { counts: { image: number; audio: number; text: number; video: number } };
      assert.equal(cat.counts.image, 2);
      assert.equal(cat.counts.audio, 2);
      assert.equal(cat.counts.text, 2);
      assert.equal(cat.counts.video, 34);

      // 2. Dry-run estimate for paid image model
      const estRes = await worker.fetch(
        new Request('https://api.example.com/v1/generations/estimate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category: 'image', model: 'flux-3.1-image', prompt: 'Mountain', quality: 'quality', resolution: '4K' }),
        }),
        env,
      );
      assert.equal(estRes.status, 200);
      const est = (await estRes.json()) as { data: { estimated_usd?: number; cost_credits: number; estimated_bdt: number } };
      assert.equal(est.data.estimated_usd, undefined);
      assert.equal(est.data.cost_credits, 50400);
      assert.equal(est.data.estimated_bdt, 50.4);

      // 3. Free text model runs with cost = 0 via developer API key (X-API-Key)
      const freeRes = await worker.fetch(
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
          body: JSON.stringify({
            category: 'text',
            model: 'glm-5.3-flash-free',
            messages: [{ role: 'user', content: 'Hi' }],
          }),
        }),
        env,
      );
      assert.equal(freeRes.status, 200);
      const freeData = (await freeRes.json()) as { data: { is_free: boolean; cost: number } };
      assert.equal(freeData.data.is_free, true);
      assert.equal(freeData.data.cost, 0);

      // 4. Paid text model reserves max cost & immediately refunds unused tokens
      const paidRes = await worker.fetch(
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${rawKey}`,
            'Idempotency-Key': 'txt_paid_key_1234',
          },
          body: JSON.stringify({
            category: 'text',
            model: 'claude-fable-5-2',
            max_tokens: 2048,
            messages: [{ role: 'user', content: 'Hi' }],
          }),
        }),
        env,
      );
      assert.equal(paidRes.status, 200);
      const paidData = (await paidRes.json()) as { data: { refunded_credits: number; cost: number; net_cost: number } };
      assert.ok(paidData.data.refunded_credits > 0);
      assert.ok(paidData.data.net_cost < paidData.data.cost);

      // 5. Security: API key MUST NOT be allowed to list/create/revoke /v1/keys (JWT-only!)
      const keysAttempt = await worker.fetch(
        new Request('https://api.example.com/v1/keys', { headers: { 'X-API-Key': rawKey } }),
        env,
      );
      assert.equal(keysAttempt.status, 401);

      const keysBearerAttempt = await worker.fetch(
        new Request('https://api.example.com/v1/keys', { headers: { Authorization: `Bearer ${rawKey}` } }),
        env,
      );
      assert.equal(keysBearerAttempt.status, 401);

      // 6. Security: API key without 'billing' scope MUST be rejected with 403 insufficient_scope from /v1/topup
      const topupAttempt = await worker.fetch(
        new Request('https://api.example.com/v1/topup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
          body: JSON.stringify({ amount: 200 }),
        }),
        env,
      );
      assert.equal(topupAttempt.status, 403);
      const topupErr = (await topupAttempt.json()) as { error: string };
      assert.equal(topupErr.error, 'insufficient_scope');

      // 7. Configurable MIN_TOPUP_BDT blocks deposits below configured minimum
      const minEnv = makeEnv({ MIN_TOPUP_BDT: '200' });
      const lowTopup = await worker.fetch(
        new Request('https://api.example.com/v1/topup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${VALID_JWT}` },
          body: JSON.stringify({ amount: 100 }),
        }),
        minEnv,
      );
      assert.equal(lowTopup.status, 400);
      const lowErr = (await lowTopup.json()) as { error: string; message: string };
      assert.equal(lowErr.error, 'amount');
      assert.ok(lowErr.message.includes('200'));
    },
  );
});

test('audit regressions: SSRF host hardening, nested prototype keys, URL schemes, chat SSRF, and sibling pricing isolation', () => {
  // SSRF host hardening
  for (const host of [
    'localhost.',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0x7f000001',
    '2130706433',
    '100.64.0.1',
    '198.18.0.1',
    'metadata',
  ]) {
    assert.equal(isPrivateOrBlockedHost(host), true, `expected ${host} to be blocked`);
  }
  assert.equal(isPublicHttpsUrl('https://[::ffff:127.0.0.1]/secret'), false);
  assert.equal(isPublicHttpsUrl('https://cdn.example.com/media.png'), true);

  // Nested prototype pollution & dangerous URI schemes in permissive schemas
  const permissiveSchema = {
    type: 'object',
    properties: {
      prompt: { type: 'string' },
      image_url: { type: 'string' },
    },
  };
  const nestedProto = validateAgainstJsonSchema(
    JSON.parse('{"prompt":"ok","extra":{"nested":{"__proto__":{"polluted":true}}}}'),
    permissiveSchema,
    { modelId: 'demo', ownerUid: TEST_USER },
  );
  assert.equal(nestedProto.ok, false);

  const fileUri = validateAgainstJsonSchema(
    { prompt: 'ok', image_url: 'file:///etc/passwd' },
    permissiveSchema,
    { modelId: 'demo', ownerUid: TEST_USER },
  );
  assert.equal(fileUri.ok, false);

  const jsUri = validateAgainstJsonSchema(
    { prompt: 'ok', image_url: 'javascript:alert(1)' },
    permissiveSchema,
    { modelId: 'demo', ownerUid: TEST_USER },
  );
  assert.equal(jsUri.ok, false);

  // Multimodal chat message SSRF & role validation
  const badChatSsrf = validateChatMessages([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://169.254.169.254/latest/meta-data/' } }] },
  ]);
  assert.equal(badChatSsrf.ok, false);

  const badChatIpv6 = validateChatMessages([
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://[::ffff:127.0.0.1]/a.png' } }] },
  ]);
  assert.equal(badChatIpv6.ok, false);

  const badChatRole = validateChatMessages([{ role: 'admin', content: 'hi' }]);
  assert.equal(badChatRole.ok, false);

  // Bengali multimodal token counting must exceed ASCII of same char count
  const bnMulti = estimateTextTokens([{ role: 'user', content: [{ type: 'text', text: 'আমার ভিডিও তৈরি করো' }] }]);
  const enMulti = estimateTextTokens([{ role: 'user', content: [{ type: 'text', text: 'make my video now!' }] }]);
  assert.ok(bnMulti > enMulti);

  // Sibling pricing isolation
  const groups: PricingGroup[] = [
    { model: 'Seedream 5.5 Beta', category: 'image', specs: [{ id: 'seedream-5.5-beta-1k', spec: '1K', beatapiUsd: 0.99 }] },
    { model: 'Suno V6 Mini', category: 'audio', specs: [{ id: 'suno-v6-mini-generate', spec: 'gen', beatapiUsd: 0.05 }] },
  ];
  assert.deepEqual(
    findPricingSpecsForModel('seedream-5.5', 'seedream-5.5', 'image', groups, ['seedream-5.5', 'seedream-5.5-beta']),
    [],
  );
  assert.deepEqual(
    findPricingSpecsForModel('suno-v6', 'suno-v6', 'audio', groups, ['suno-v6', 'suno-v6-mini']),
    [],
  );
});

test('audit regressions: read-only API key scopes, waitUntil touch, unsafe asset MIME block, topup preflight, and SDK fallback', async () => {
  const { rawKey } = generateApiKey();
  const keyHash = await sha256Hex(rawKey);
  const env = makeEnv();
  const waitUntilPromises: Promise<unknown>[] = [];
  let createOrderCalled = false;

  await withMockFetch(
    (url, init) => {
      if (url.includes(`/rest/v1/api_keys?key_hash=eq.${keyHash}`)) {
        return json([{ id: KEY_ID, user_id: TEST_USER, scopes: ['read'], expires_at: null }]);
      }
      if (url.includes('/rest/v1/api_keys?id=eq.')) {
        return new Response(null, { status: 204 });
      }
      if (url.includes('/rest/v1/wallets?user_id=eq.')) {
        return json([{ user_id: TEST_USER, balance: 50000 }]);
      }
      if (url.includes('/rest/v1/generations?id=eq.')) {
        return json([
          {
            id: GEN_ID,
            status: 'done',
            output_key: null,
            output_json: { url: 'https://cdn.beatapi.io/out/evil.svg' },
          },
        ]);
      }
      if (url === 'https://cdn.beatapi.io/out/evil.svg') {
        return new Response('<svg onload=alert(1)></svg>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      if (url.endsWith('/rpc/hit_topup') || url.endsWith('/rpc/create_order')) {
        createOrderCalled = true;
        return json('should-not-happen');
      }
      if (url.endsWith('/auth/v1/user')) {
        const auth = new Headers(init?.headers).get('Authorization');
        return auth === `Bearer ${VALID_JWT}` ? json({ id: TEST_USER }) : json({ error: 'invalid' }, 401);
      }
      return json({ error: 'unexpected', url }, 500);
    },
    async () => {
      const ctx = { waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p) };

      // 1. Read-only key works on GET /v1/wallet and schedules last_used_at via waitUntil
      const walletRes = await worker.fetch(
        new Request('https://api.example.com/v1/wallet', { headers: { 'X-API-Key': rawKey } }),
        env,
        ctx,
      );
      assert.equal(walletRes.status, 200);
      assert.ok(waitUntilPromises.length >= 1, 'expected ctx.waitUntil to be called for API key touch');
      await Promise.all(waitUntilPromises);

      // 2. Read-only key blocked with 403 insufficient_scope on mutating endpoints
      for (const req of [
        new Request('https://api.example.com/v1/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
          body: JSON.stringify({ prompt: 'hi' }),
        }),
        new Request(`https://api.example.com/v1/jobs/${GEN_ID}/cancel`, {
          method: 'POST',
          headers: { 'X-API-Key': rawKey },
        }),
        new Request('https://api.example.com/v1/uploads', {
          method: 'POST',
          headers: { 'X-API-Key': rawKey },
        }),
        new Request('https://api.example.com/v1/topup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
          body: JSON.stringify({ amount: 100 }),
        }),
        new Request('https://api.example.com/v1/generations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-API-Key': rawKey },
          body: JSON.stringify({ category: 'text', model: 'glm-5.3-flash-free', messages: [{ role: 'user', content: 'hi' }] }),
        }),
      ]) {
        const res = await worker.fetch(req, env, ctx);
        assert.equal(res.status, 403, `expected 403 for ${req.method} ${req.url}`);
        const body = (await res.json()) as { error: string | { code: string } };
        const code = typeof body.error === 'string' ? body.error : body.error.code;
        assert.equal(code, 'insufficient_scope');
      }

      // 3. Asset proxy rejects image/svg+xml active content
      const assetRes = await worker.fetch(
        new Request(`https://api.example.com/v1/assets/${GEN_ID}`, { headers: { 'X-API-Key': rawKey } }),
        env,
        ctx,
      );
      assert.equal(assetRes.status, 502);
      const assetErr = (await assetRes.json()) as { error: { code: string } };
      assert.equal(assetErr.error.code, 'invalid_media_type');

      // 4. Top-up fails closed BEFORE hit_topup/create_order when VT_SECRET_KEY is missing
      const unconfiguredTopup = await worker.fetch(
        new Request('https://api.example.com/v1/topup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${VALID_JWT}` },
          body: JSON.stringify({ amount: 100 }),
        }),
        makeEnv({ VT_SECRET_KEY: '' }),
      );
      assert.equal(unconfiguredTopup.status, 500);
      assert.equal(createOrderCalled, false);
    },
  );

  // 5. SDK falls back to apiKey when getToken returns null, including getVideoResponse
  const seenHeaders: Headers[] = [];
  const client = createVideoApiClient({
    baseUrl: 'https://api.example.com',
    getToken: async () => null,
    apiKey: rawKey,
    fetchImpl: async (_url, init) => {
      seenHeaders.push(new Headers(init?.headers));
      return new Response(JSON.stringify({ data: { balance: 10 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await client.getWallet();
  await client.getVideoResponse(GEN_ID);
  assert.equal(seenHeaders[0].get('X-API-Key'), rawKey);
  assert.equal(seenHeaders[1].get('X-API-Key'), rawKey);
});

