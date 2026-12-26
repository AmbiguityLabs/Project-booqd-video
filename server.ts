import 'dotenv/config';
import express, { type Request as ExpressRequest, type Response as ExpressResponse } from 'express';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { deployWorker, getDeployConfigStatus } from './scripts/deploy-worker.ts';
import { listAdapters } from './worker/core/registry.ts';
import worker from './worker/index.ts';
import type { Env, R2BucketLike, R2ObjectLike } from './worker/types.ts';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';

if (process.env.NODE_ENV === 'production' && process.env.ALLOW_IN_MEMORY_STORAGE !== 'true') {
  console.error(
    'Refusing to start server.ts in production: it uses ephemeral in-memory storage (R2 stub) and does not run cron polling. ' +
      'Deploy worker/index.ts to Cloudflare Workers instead, or set ALLOW_IN_MEMORY_STORAGE=true only for non-persistent testing.',
  );
  process.exit(1);
}

function verifyDeployAdminAuth(req: ExpressRequest, res: ExpressResponse): boolean {
  const configuredKey = process.env.DEPLOY_ADMIN_KEY?.trim() || '';
  if (!configuredKey) {
    res.status(503).json({
      ok: false,
      error: 'deploy_disabled',
      message: 'Set DEPLOY_ADMIN_KEY in environment secrets to enable admin deployment routes.',
    });
    return false;
  }

  const authHeader = req.get('authorization')?.trim() || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const providedKey = bearerToken || req.get('x-deploy-key')?.trim() || '';
  if (!providedKey) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return false;
  }

  const expectedDigest = crypto.createHash('sha256').update(configuredKey).digest();
  const providedDigest = crypto.createHash('sha256').update(providedKey).digest();
  if (!crypto.timingSafeEqual(expectedDigest, providedDigest)) {
    res.status(401).json({ ok: false, error: 'unauthorized' });
    return false;
  }
  return true;
}

function createInMemoryR2Bucket(): R2BucketLike {
  const store = new Map<string, { data: Uint8Array; contentType?: string }>();

  const toReadableStream = (slice: Uint8Array): ReadableStream<Uint8Array> =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(slice);
        controller.close();
      },
    });

  return {
    async head(key: string): Promise<{ size: number } | null> {
      const entry = store.get(key);
      return entry ? { size: entry.data.byteLength } : null;
    },

    async get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectLike | null> {
      const entry = store.get(key);
      if (!entry) return null;
      const slice = options?.range
        ? entry.data.subarray(options.range.offset, options.range.offset + options.range.length)
        : entry.data;
      return {
        size: slice.byteLength,
        body: toReadableStream(slice),
      };
    },

    async put(
      key: string,
      value: ReadableStream<Uint8Array> | Uint8Array | Blob | null,
      options?: { httpMetadata?: { contentType?: string } },
    ): Promise<void> {
      let bytes: Uint8Array;
      if (value === null) {
        bytes = new Uint8Array(0);
      } else if (value instanceof Uint8Array) {
        bytes = new Uint8Array(value);
      } else if (value instanceof Blob) {
        bytes = new Uint8Array(await value.arrayBuffer());
      } else {
        const reader = value.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const { done, value: chunk } = await reader.read();
          if (done) break;
          chunks.push(chunk);
          total += chunk.byteLength;
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      store.set(key, {
        data: bytes,
        contentType: options?.httpMetadata?.contentType,
      });
    },
  };
}

function buildWorkerEnv(): Env {
  const origin = process.env.SITE_URL?.trim() || `http://localhost:${PORT}`;
  return {
    SUPABASE_URL: process.env.SUPABASE_URL?.trim() || '',
    SERVICE_KEY: process.env.SERVICE_KEY?.trim() || '',
    VT_SECRET_KEY: process.env.VT_SECRET_KEY?.trim() || '',
    VT_WEBHOOK_SECRET: process.env.VT_WEBHOOK_SECRET?.trim() || '',
    SITE_URL: origin,
    PIAPI_KEY: process.env.PIAPI_KEY?.trim() || undefined,
    BEATAPI_KEY: process.env.BEATAPI_KEY?.trim() || '',
    VIDEOS: createInMemoryR2Bucket(),
    API_BASE_URL: process.env.API_BASE_URL?.trim() || undefined,
    BEATAPI_BASE_URL: process.env.BEATAPI_BASE_URL?.trim() || undefined,
    BEATAPI_WEBHOOK_SECRET: process.env.BEATAPI_WEBHOOK_SECRET?.trim() || undefined,
    BEATAPI_CALLBACK_URL: process.env.BEATAPI_CALLBACK_URL?.trim() || undefined,
    ENABLE_BEATAPI_EXTRAS: process.env.ENABLE_BEATAPI_EXTRAS?.trim() || undefined,
    DEPLOY_ADMIN_KEY: process.env.DEPLOY_ADMIN_KEY?.trim() || undefined,
    INPUT_SIGNING_SECRET: process.env.INPUT_SIGNING_SECRET?.trim() || undefined,
    ALLOWED_VIDEO_HOSTS: process.env.ALLOWED_VIDEO_HOSTS?.trim() || undefined,
    REQUIRE_WEBHOOK_TIMESTAMP: process.env.REQUIRE_WEBHOOK_TIMESTAMP?.trim() || undefined,
    USE_FAIL_ORDER_RPC: process.env.USE_FAIL_ORDER_RPC?.trim() || undefined,
    ENABLE_MULTI_MODEL_RPC: process.env.ENABLE_MULTI_MODEL_RPC?.trim() || undefined,
    ALLOW_ALL_MODELS: process.env.ALLOW_ALL_MODELS?.trim() || undefined,
    CREDITS_PER_USD: process.env.CREDITS_PER_USD?.trim() || undefined,
    ENABLE_USAGE_RECONCILIATION: process.env.ENABLE_USAGE_RECONCILIATION?.trim() || undefined,
    ENABLE_DYNAMIC_GENERATIONS: process.env.ENABLE_DYNAMIC_GENERATIONS?.trim() || undefined,
    ENABLE_API_KEYS: process.env.ENABLE_API_KEYS?.trim() || undefined,
    MIN_TOPUP_BDT: process.env.MIN_TOPUP_BDT?.trim() || undefined,
    MAX_VIDEO_MB: process.env.MAX_VIDEO_MB?.trim() || undefined,
  };
}

const workerEnv = buildWorkerEnv();
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);

// Keep raw request bytes untouched for HMAC webhook verification and multipart media uploads (up to 25 MB videos).
app.use(express.raw({ type: '*/*', limit: '28mb' }));

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.get(['/', '/health', '/api/health'], (_req, res) => {
  res.json({
    ok: true,
    service: 'video-generation-api',
    storage: 'in-memory-ephemeral',
    productionReady: false,
    models: listAdapters().length,
    routes: [
      'GET /v1/health',
      'GET /v1/docs',
      'GET /v1/openapi.json (alias: /openapi.json)',
      'GET /v1/models (?live=true) & GET /v1/models/:id',
      'GET /v1/catalog & GET /v1/catalog/all & GET /v1/catalog/:category/:modelId',
      'GET /v1/showcase (?limit=&offset=)',
      'GET /v1/me',
      'GET /v1/wallet',
      'GET /v1/ledger (?limit=&offset=&reason=)',
      'GET /v1/orders (?limit=&offset=&status=)',
      'POST /v1/jobs/estimate (dry-run validation & cost quote)',
      'GET /v1/jobs (?limit=&offset=&status=&model=)',
      'POST /v1/jobs (supports Idempotency-Key header or body.key)',
      'GET /v1/jobs/:id & POST /v1/jobs/:id/cancel',
      'GET|HEAD /v1/videos/:id',
      'POST /v1/generations/estimate (unified video/image/audio/text quote)',
      'GET|POST /v1/generations & GET /v1/generations/:id & POST /v1/generations/:id/cancel',
      'GET /v1/assets/:id',
      'GET|POST /v1/keys & DELETE /v1/keys/:id (JWT-only)',
      'POST /v1/uploads (JWT/API key -> R2; ?target=beatapi requires DEPLOY_ADMIN_KEY)',
      'POST /v1/topup',
      'GET /inputs/:userId/:file',
      'POST /webhook/verifytaka',
      'POST /webhook/beatapi',
      'GET|POST|DELETE /admin/beatapi/* (DEPLOY_ADMIN_KEY)',
      'POST|GET|DELETE /ai/* (DEPLOY_ADMIN_KEY; *-free text open to JWT users)',
      'GET /api/admin/deploy/status (DEPLOY_ADMIN_KEY)',
      'POST /api/admin/deploy (DEPLOY_ADMIN_KEY)',
    ],
  });
});

app.get('/api/admin/deploy/status', (req: ExpressRequest, res: ExpressResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyDeployAdminAuth(req, res)) return;
  res.json({ ok: true, ...getDeployConfigStatus() });
});

app.post('/api/admin/deploy', async (req: ExpressRequest, res: ExpressResponse) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!verifyDeployAdminAuth(req, res)) return;

  let payload: Record<string, unknown> = {};
  if (Buffer.isBuffer(req.body) && req.body.length > 0) {
    try {
      const parsed = JSON.parse(req.body.toString('utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        res.status(400).json({ ok: false, error: 'invalid_json_object' });
        return;
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      res.status(400).json({ ok: false, error: 'invalid_json' });
      return;
    }
  }

  const mode = payload.mode === 'hard-delete' ? 'hard-delete' : 'replace';
  if (mode === 'hard-delete' && payload.confirmHardDelete !== true) {
    res.status(400).json({
      ok: false,
      error: 'confirmation_required',
      message: 'Pass confirmHardDelete: true to delete the previous script before redeploying (note: Cloudflare deletes secrets on DELETE).',
    });
    return;
  }

  const dryRun = payload.dryRun === true;
  const syncSecretsFromEnv = payload.syncSecretsFromEnv === true;
  const cronSchedule = typeof payload.cronSchedule === 'string' ? payload.cronSchedule : undefined;

  try {
    const result = await deployWorker({ mode, dryRun, syncSecretsFromEnv, cronSchedule });
    res.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'deploy_failed';
    console.error('Admin deploy error:', message);
    res.status(502).json({ ok: false, error: 'deploy_failed', message });
  }
});

app.all('*', async (req: ExpressRequest, res: ExpressResponse) => {
  try {
    const protocol = req.protocol || 'http';
    const host = req.get('host') || `localhost:${PORT}`;
    const targetUrl = `${protocol}://${host}${req.originalUrl}`;

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else {
        headers.set(name, value);
      }
    }

    const method = req.method.toUpperCase();
    const hasBody = method !== 'GET' && method !== 'HEAD';
    const rawBody = hasBody && Buffer.isBuffer(req.body) && req.body.length > 0 ? new Uint8Array(req.body) : undefined;

    const webReq = new Request(targetUrl, {
      method,
      headers,
      body: rawBody,
    });

    const webRes = await worker.fetch(webReq, workerEnv);

    res.status(webRes.status);
    webRes.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });

    if (!webRes.body || method === 'HEAD') {
      res.end();
      return;
    }

    Readable.fromWeb(webRes.body as unknown as NodeReadableStream<Uint8Array>).pipe(res);
  } catch (err) {
    console.error('Server request error:', err instanceof Error ? err.message : String(err));
    res.status(500).json({ error: 'server' });
  }
});

app.listen(PORT, HOST, () => {
  console.warn(
    '[WARN] server.ts uses ephemeral in-memory storage (R2 stub) and does not run scheduled cron polling. Deploy worker/index.ts to Cloudflare Workers for production.',
  );
  console.log(`Backend server running on http://${HOST}:${PORT}`);
});
