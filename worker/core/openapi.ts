import type { Env } from '../types.ts';
import { API_VERSION, CREDITS_PER_BDT, apiJson } from './api.ts';
import { isModelEnabled } from './config.ts';
import { listAdapters } from './registry.ts';

export function buildOpenApiSpec(env: Env, origin: string): Record<string, unknown> {
  const adapters = listAdapters();
  const modelIds = adapters.map((a) => a.id);

  const bearerAuth = [{ BearerAuth: [] }];
  const userOrKeyAuth = [{ BearerAuth: [] }, { ApiKeyAuth: [] }];
  const adminAuth = [{ AdminKeyAuth: [] }];

  const errRef = { $ref: '#/components/schemas/ApiError' };
  const jsonErr = (description: string) => ({
    description,
    content: { 'application/json': { schema: errRef } },
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Multi-Model Video Generation API',
      version: API_VERSION,
      description:
        'REST API for multi-model AI video generation, cost estimation, media uploads, asynchronous job management, wallet billing, and webhooks.',
    },
    servers: [{ url: origin }],
    tags: [
      { name: 'System', description: 'Health, discovery, and OpenAPI schema' },
      { name: 'Models', description: 'Live video model metadata & catalog' },
      { name: 'Account', description: 'Authenticated wallet, ledger, and payment orders' },
      { name: 'Media', description: 'Signed R2 media upload & streaming' },
      { name: 'Jobs', description: 'Dry-run estimate, creation, listing, status, cancel, and video streaming' },
      { name: 'Generations', description: 'Unified schema-driven Image, Audio, and Text generation with atomic reserve & refund' },
      { name: 'Keys', description: 'Developer API key management (JWT session required)' },
      { name: 'Payments', description: 'VerifyTaka MFS top-up & webhook' },
      { name: 'Admin', description: 'DEPLOY_ADMIN_KEY-protected BeatAPI ops & paid /ai/* proxies' },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Supabase user access token (or vk_live_... API key on supported endpoints).',
        },
        ApiKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
          description: 'Scoped developer API key (vk_live_...). Cannot be used to manage /v1/keys.',
        },
        AdminKeyAuth: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Deploy-Key',
          description: 'DEPLOY_ADMIN_KEY (also accepted as Authorization: Bearer <DEPLOY_ADMIN_KEY>).',
        },
      },
      parameters: {
        Limit: {
          name: 'limit',
          in: 'query',
          schema: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        },
        Offset: {
          name: 'offset',
          in: 'query',
          schema: { type: 'integer', minimum: 0, maximum: 100000, default: 0 },
        },
        IdempotencyKeyHeader: {
          name: 'Idempotency-Key',
          in: 'header',
          schema: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$' },
          description: 'Unique idempotency key per job attempt (alternative to body.key).',
        },
      },
      schemas: {
        ApiError: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'request_id'],
              properties: {
                code: { type: 'string' },
                message: { type: 'string' },
                request_id: { type: 'string' },
                details: { type: 'object' },
              },
            },
          },
        },
        PaginationMeta: {
          type: 'object',
          required: ['limit', 'offset', 'count', 'has_more'],
          properties: {
            limit: { type: 'integer' },
            offset: { type: 'integer' },
            count: { type: 'integer' },
            has_more: { type: 'boolean' },
          },
        },
        JobInput: {
          type: 'object',
          properties: {
            key: {
              type: 'string',
              pattern: '^[A-Za-z0-9_-]{8,64}$',
              description: 'Optional if Idempotency-Key header is provided on POST /v1/jobs.',
            },
            model: { type: 'string', enum: modelIds, default: 'kling-v4.5-preview' },
            prompt: { type: 'string' },
            duration: { type: 'integer', minimum: 1, maximum: 60 },
            seconds: { type: 'integer', minimum: 1, maximum: 60, description: 'Alias for duration.' },
            resolution: { type: 'string', enum: ['480p', '720p', '768p', '1080p', '2K', '4K', 'std', 'pro'] },
            aspect_ratio: { type: 'string' },
            images: { type: 'array', items: { type: 'string' } },
            reference_images: { type: 'array', items: { type: 'string' } },
            reference_videos: { type: 'array', items: { type: 'string' } },
            reference_audios: { type: 'array', items: { type: 'string' } },
            generate_audio: { type: 'boolean' },
            task_type: { type: 'string', enum: ['auto', 'reference', 'edit', 'extend'] },
            draft: { type: 'boolean' },
            draft_task_id: { type: 'string' },
            seed: { type: 'integer' },
            return_last_frame: { type: 'boolean' },
            output_format: { type: 'string', enum: ['mp4', 'mov'] },
            provider: { type: 'string', enum: ['beatapi', 'piapi'] },
          },
        },
        ModelSummary: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            family: { type: 'string' },
            name: { type: 'string' },
            enabled: { type: 'boolean' },
            providers: { type: 'array', items: { type: 'string' } },
            default_provider: { type: 'string' },
            input_modes: { type: 'array', items: { type: 'string' } },
            requires_topup: { type: 'boolean' },
            pricing_note: { type: 'string' },
            capabilities: { type: 'object' },
          },
        },
      },
    },
    'x-models': adapters.map((a) => ({
      id: a.id,
      family: a.family,
      name: a.displayName,
      enabled: isModelEnabled(env, a.id),
      providers: a.providers,
      default_provider: a.defaultProvider,
      input_modes: a.inputModes,
      requires_topup: a.requiresTopup,
      pricing_note: a.pricingNote,
      capabilities: a.capabilities ?? {},
    })),
    paths: {
      '/v1/health': {
        get: {
          tags: ['System'],
          summary: 'Liveness and non-secret feature readiness flags',
          responses: { '200': { description: 'Service status' } },
        },
      },
      '/v1/openapi.json': {
        get: {
          tags: ['System'],
          summary: 'Dynamic OpenAPI 3.1 JSON specification',
          responses: { '200': { description: 'OpenAPI 3.1 document' } },
        },
      },
      '/v1/docs': {
        get: {
          tags: ['System'],
          summary: 'Structured JSON developer route directory',
          responses: { '200': { description: 'API route directory & quickstart' } },
        },
      },
      '/v1/models': {
        get: {
          tags: ['Models'],
          summary: 'List all 34 live video models',
          parameters: [{ name: 'live', in: 'query', schema: { type: 'boolean' } }],
          responses: { '200': { description: 'Model array' } },
        },
      },
      '/v1/models/{id}': {
        get: {
          tags: ['Models'],
          summary: 'Get a single model definition and capabilities',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', enum: modelIds } },
            { name: 'live', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: 'Model details' }, '404': jsonErr('Model not found') },
        },
      },
      '/v1/catalog': {
        get: {
          tags: ['Models'],
          summary: 'Public live BeatAPI catalog (video/image/audio/workflows/text/effects)',
          parameters: [
            { name: 'media_type', in: 'query', schema: { type: 'string', enum: ['video', 'image', 'audio'] } },
            { name: 'pricing', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: 'Catalog summary' } },
        },
      },
      '/v1/showcase': {
        get: {
          tags: ['Models'],
          summary: 'List public showcase videos',
          parameters: [
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
          ],
          responses: { '200': { description: 'Showcase items' } },
        },
      },
      '/v1/me': {
        get: {
          tags: ['Account'],
          summary: 'Authenticated user bootstrap (user ID & wallet summary)',
          security: userOrKeyAuth,
          responses: { '200': { description: 'Current user profile & wallet' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/wallet': {
        get: {
          tags: ['Account'],
          summary: 'Get credit wallet balance',
          security: userOrKeyAuth,
          responses: { '200': { description: 'Wallet balance (1 BDT = 1,000 credits)' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/ledger': {
        get: {
          tags: ['Account'],
          summary: 'List wallet ledger entries for the current user',
          security: userOrKeyAuth,
          parameters: [
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
            {
              name: 'reason',
              in: 'query',
              schema: {
                type: 'string',
                enum: ['topup', 'job', 'refund', 'admin', 'usage_refund', 'generation', 'generation_refund', 'generation_usage_refund'],
              },
            },
          ],
          responses: { '200': { description: 'Paginated ledger rows' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/orders': {
        get: {
          tags: ['Account'],
          summary: 'List top-up orders for the current user',
          security: userOrKeyAuth,
          parameters: [
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['pending', 'paid', 'failed'] } },
          ],
          responses: { '200': { description: 'Paginated order rows' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/uploads': {
        post: {
          tags: ['Media'],
          summary: 'Upload validated image/video/audio input media to R2 (admin-only with ?target=beatapi)',
          security: userOrKeyAuth,
          parameters: [
            { name: 'target', in: 'query', schema: { type: 'string', enum: ['beatapi'] } },
          ],
          responses: { '200': { description: 'Uploaded R2 key and signed URL' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/jobs/estimate': {
        post: {
          tags: ['Jobs'],
          summary: 'Dry-run validate job parameters and calculate USD, credit, and BDT estimate (zero debit)',
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/JobInput' } } },
          },
          responses: { '200': { description: 'Validation result and estimated cost' }, '400': jsonErr('Invalid input') },
        },
      },
      '/v1/jobs': {
        get: {
          tags: ['Jobs'],
          summary: 'List authenticated user jobs with pagination & filters',
          security: userOrKeyAuth,
          parameters: [
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
            {
              name: 'status',
              in: 'query',
              schema: { type: 'string', enum: ['queued', 'sending', 'running', 'done', 'failed'] },
            },
            { name: 'model', in: 'query', schema: { type: 'string', enum: modelIds } },
          ],
          responses: { '200': { description: 'Paginated job list' }, '401': jsonErr('Unauthorized') },
        },
        post: {
          tags: ['Jobs'],
          summary: 'Create a video generation job (supports Idempotency-Key header or body.key)',
          security: userOrKeyAuth,
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyHeader' }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/JobInput' } } },
          },
          responses: { '200': { description: 'Job queued & dispatched' }, '400': jsonErr('Validation or billing error'), '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/jobs/{id}': {
        get: {
          tags: ['Jobs'],
          summary: 'Get job status (owner only)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Job status' }, '404': jsonErr('Not found') },
        },
      },
      '/v1/jobs/{id}/cancel': {
        post: {
          tags: ['Jobs'],
          summary: 'Cancel a queued BeatAPI job and refund credits (owner only)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Cancelled' }, '409': jsonErr('Task already running or finished') },
        },
      },
      '/v1/videos/{id}': {
        get: {
          tags: ['Jobs'],
          summary: 'Stream finished MP4/MOV video with single byte-range support (owner only)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Video stream' }, '206': { description: 'Partial byte range' } },
        },
      },
      '/v1/catalog/all': {
        get: {
          tags: ['Models'],
          summary: 'Unified live catalog across Video (34), Image (35), Audio (8), Text (63), and Workflows (3)',
          parameters: [
            { name: 'category', in: 'query', schema: { type: 'string', enum: ['video', 'image', 'audio', 'text', 'workflows'] } },
            { name: 'include_schema', in: 'query', schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: 'Unified catalog' } },
        },
      },
      '/v1/catalog/{category}/{id}': {
        get: {
          tags: ['Models'],
          summary: 'Get live JSON Schema and pricing specs for any model in video/image/audio/text',
          parameters: [
            { name: 'category', in: 'path', required: true, schema: { type: 'string', enum: ['video', 'image', 'audio', 'text'] } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          ],
          responses: { '200': { description: 'Model schema & pricing' }, '404': jsonErr('Model not found') },
        },
      },
      '/v1/generations/estimate': {
        post: {
          tags: ['Generations'],
          summary: 'Unified dry-run validator and USD/credit/BDT cost quote for video, image, audio, or text',
          responses: { '200': { description: 'Validation & estimate' }, '400': jsonErr('Invalid input') },
        },
      },
      '/v1/generations': {
        get: {
          tags: ['Generations'],
          summary: 'List authenticated user image/audio/text generations',
          security: userOrKeyAuth,
          parameters: [
            { $ref: '#/components/parameters/Limit' },
            { $ref: '#/components/parameters/Offset' },
            { name: 'category', in: 'query', schema: { type: 'string', enum: ['image', 'audio', 'text'] } },
            { name: 'status', in: 'query', schema: { type: 'string', enum: ['queued', 'sending', 'running', 'done', 'failed'] } },
          ],
          responses: { '200': { description: 'Paginated generations' }, '401': jsonErr('Unauthorized') },
        },
        post: {
          tags: ['Generations'],
          summary: 'Create a billed image, audio, or text generation (free text models incur 0 credits)',
          security: userOrKeyAuth,
          parameters: [{ $ref: '#/components/parameters/IdempotencyKeyHeader' }],
          responses: { '200': { description: 'Synchronous text result' }, '202': { description: 'Async task queued' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/generations/{id}': {
        get: {
          tags: ['Generations'],
          summary: 'Get generation status and output (owner only; refreshes running BeatAPI tasks)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Generation record' }, '404': jsonErr('Not found') },
        },
      },
      '/v1/generations/{id}/cancel': {
        post: {
          tags: ['Generations'],
          summary: 'Cancel a queued image/audio generation and refund credits (owner only)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Cancelled & refunded' }, '409': jsonErr('Not cancellable') },
        },
      },
      '/v1/assets/{id}': {
        get: {
          tags: ['Generations'],
          summary: 'Stream completed image or audio output (owner only)',
          security: userOrKeyAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Media stream' }, '404': jsonErr('Not ready') },
        },
      },
      '/v1/keys': {
        get: {
          tags: ['Keys'],
          summary: 'List developer API key metadata (JWT session only)',
          security: bearerAuth,
          responses: { '200': { description: 'API keys list' }, '401': jsonErr('Unauthorized') },
        },
        post: {
          tags: ['Keys'],
          summary: 'Create a scoped vk_live_... developer API key (JWT session only; shown once)',
          security: bearerAuth,
          responses: { '201': { description: 'API key created' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/v1/keys/{id}': {
        delete: {
          tags: ['Keys'],
          summary: 'Revoke a developer API key immediately (JWT session only)',
          security: bearerAuth,
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
          responses: { '200': { description: 'Revoked' }, '404': jsonErr('Not found') },
        },
      },
      '/v1/topup': {
        post: {
          tags: ['Payments'],
          summary: `Create VerifyTaka MFS checkout session (configurable min–50,000 BDT; 1 BDT = ${CREDITS_PER_BDT} credits)`,
          security: userOrKeyAuth,
          responses: { '200': { description: 'Checkout URL' }, '400': jsonErr('Invalid amount') },
        },
      },
      '/webhook/verifytaka': {
        post: {
          tags: ['Payments'],
          summary: 'VerifyTaka HMAC-verified payment webhook',
          responses: { '200': { description: 'Settled or ignored' }, '401': jsonErr('Invalid signature') },
        },
      },
      '/webhook/beatapi': {
        post: {
          tags: ['Jobs'],
          summary: 'BeatAPI HMAC-verified task completion webhook',
          responses: { '200': { description: 'Processed' }, '401': jsonErr('Invalid signature') },
        },
      },
      '/admin/beatapi/{action}': {
        get: {
          tags: ['Admin'],
          summary: 'Admin BeatAPI ops proxy (usage, account, tasks, webhooks)',
          security: adminAuth,
          responses: { '200': { description: 'Upstream response' }, '401': jsonErr('Unauthorized') },
        },
      },
      '/ai/{action}': {
        post: {
          tags: ['Admin'],
          summary: 'BeatAPI extra endpoints (*-free text open to JWT users; paid/realtime routes admin-only)',
          security: adminAuth,
          responses: { '200': { description: 'Upstream response' }, '403': jsonErr('Forbidden') },
        },
      },
    },
  };
}

export function handleDocs(env: Env, requestId: string, origin: string): Response {
  return apiJson(env, {
    service: 'video-generation-api',
    api_version: API_VERSION,
    openapi_url: `${origin}/v1/openapi.json`,
    legacy_openapi_url: `${origin}/openapi.json`,
    credits_per_bdt: CREDITS_PER_BDT,
    auth: {
      user_routes: 'Authorization: Bearer <access_token> or X-API-Key: vk_live_...',
      key_management: 'Authorization: Bearer <access_token> (JWT session only)',
      admin_routes: 'X-Deploy-Key: <admin_api_key> (or Authorization: Bearer <admin_api_key>)',
      idempotency: 'Idempotency-Key header (8–64 characters) or body.key on POST /v1/jobs and POST /v1/generations',
    },
    endpoints: {
      public: [
        'GET /v1/health',
        'GET /v1/openapi.json',
        'GET /v1/docs',
        'GET /v1/models (?live=true)',
        'GET /v1/models/:id (?live=true)',
        'GET /v1/catalog (?media_type=video|image|audio&pricing=true)',
        'GET /v1/catalog/all (?category=video|image|audio|text|workflows&include_schema=true)',
        'GET /v1/catalog/:category/:id',
        'GET /v1/showcase (?limit=&offset=)',
        'POST /v1/jobs/estimate',
        'POST /v1/generations/estimate',
      ],
      authenticated: [
        'GET /v1/me',
        'GET /v1/wallet',
        'GET /v1/ledger (?limit=&offset=&reason=)',
        'GET /v1/orders (?limit=&offset=&status=)',
        'POST /v1/topup',
        'POST /v1/uploads',
        'GET /v1/jobs (?limit=&offset=&status=&model=)',
        'POST /v1/jobs',
        'GET /v1/jobs/:id',
        'POST /v1/jobs/:id/cancel',
        'GET|HEAD /v1/videos/:id',
        'GET /v1/generations (?limit=&offset=&category=&status=)',
        'POST /v1/generations',
        'GET /v1/generations/:id',
        'POST /v1/generations/:id/cancel',
        'GET /v1/assets/:id',
        'GET|POST /v1/keys (JWT-only)',
        'DELETE /v1/keys/:id (JWT-only)',
      ],
      webhooks: ['POST /webhook/verifytaka', 'POST /webhook/beatapi'],
      admin: ['POST /v1/uploads?target=beatapi', 'GET|POST|DELETE /admin/beatapi/*', 'POST|GET|DELETE /ai/*'],
    },
    legacy_compatible: true,
    note: 'All unversioned routes (/models, /jobs, /uploads, /topup, /videos/:id, /catalog, etc.) remain fully supported.',
  }, requestId);
}
