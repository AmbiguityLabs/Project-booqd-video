/**
 * Zero-dependency isomorphic TypeScript SDK for the Multi-Model Video Generation API (/v1).
 * Works in browsers, Node.js 22+, Next.js, Deno, Bun, and edge runtimes.
 */

export interface VideoApiClientOptions {
  /** Base URL of your Video Generation API, e.g. "https://api.example.com". */
  baseUrl: string;
  /** Optional async or sync callback returning a Supabase user Bearer token. */
  getToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Optional developer API key (vk_live_...) sent via X-API-Key header. */
  apiKey?: string;
  /** Optional custom fetch implementation (useful for SSR or unit tests). */
  fetchImpl?: typeof fetch;
}

export interface PaginationOptions {
  limit?: number;
  offset?: number;
}

export interface PaginationMeta {
  limit: number;
  offset: number;
  count: number;
  has_more: boolean;
}

export interface ApiListResponse<T> {
  data: T[];
  meta: PaginationMeta;
}

export interface HealthResponse {
  ok: boolean;
  service: string;
  api_version: string;
  model_count: number;
  families: string[];
  features: {
    multi_model_enabled: boolean;
    all_models_enabled: boolean;
    usage_reconciliation_enabled: boolean;
    fail_order_rpc_enabled: boolean;
    beatapi_extras_enabled: boolean;
    webhook_timestamp_required: boolean;
    dynamic_generations_enabled?: boolean;
    api_keys_enabled?: boolean;
  };
  min_topup_bdt?: number;
  providers_configured: {
    beatapi: boolean;
    piapi: boolean;
  };
}

export interface ModelInfo {
  id: string;
  family: string;
  name: string;
  enabled: boolean;
  providers: ('beatapi' | 'piapi')[];
  default_provider: 'beatapi' | 'piapi';
  input_modes: string[];
  requires_topup: boolean;
  pricing_note: string;
  capabilities: Record<string, unknown>;
  availability?: unknown;
  availability_checked_at?: string | null;
  contract_version?: string | null;
  live_pricing?: unknown[];
}

export interface WalletInfo {
  user_id?: string;
  balance: number;
  currency: 'credits';
  credits_per_bdt: number;
  balance_bdt: number;
}

export interface MeResponse {
  user_id: string;
  wallet: Omit<WalletInfo, 'user_id'>;
  api_version: string;
}

export type LedgerReason =
  | 'topup'
  | 'job'
  | 'refund'
  | 'admin'
  | 'usage_refund'
  | 'generation'
  | 'generation_refund'
  | 'generation_usage_refund';

export interface LedgerEntry {
  id: number;
  delta: number;
  balance_after: number;
  reason: LedgerReason;
  ref: string;
  created_at: string;
}

export type OrderStatus = 'pending' | 'paid' | 'failed';

export interface OrderRecord {
  id: string;
  amount_bdt: number;
  credit: number;
  status: OrderStatus;
  trx_id: string | null;
  failure_reason: string | null;
  created_at: string;
}

export type JobStatus = 'queued' | 'sending' | 'running' | 'done' | 'failed';

export interface JobInput {
  model?: string;
  prompt?: string;
  duration?: number;
  seconds?: number;
  resolution?: string;
  aspect_ratio?: string;
  images?: string[];
  start_image_key?: string;
  end_image_key?: string;
  reference_images?: string[];
  reference_videos?: string[];
  reference_audios?: string[];
  elements?: Record<string, unknown>[];
  generate_audio?: boolean;
  sound?: boolean;
  keep_original_sound?: boolean;
  multi_shots?: boolean;
  multi_prompt?: Record<string, unknown>[];
  draft?: boolean;
  draft_task_id?: string;
  task_type?: 'auto' | 'reference' | 'edit' | 'extend';
  seed?: number;
  quality?: string;
  enable_translation?: boolean;
  watermark?: string;
  output_format?: 'mp4' | 'mov';
  return_last_frame?: boolean;
  scenes?: Record<string, unknown>[];
  keyframes?: Record<string, unknown>[];
  audio_prompt?: string;
  provider?: 'beatapi' | 'piapi';
  key?: string;
}

export interface JobEstimate {
  valid: boolean;
  enabled: boolean;
  provider_configured: boolean;
  model: string;
  family: string;
  provider: 'beatapi' | 'piapi';
  mode: string;
  seconds: number;
  resolution: string;
  aspect_ratio: string | null;
  generate_audio: boolean | null;
  required_uploads_count: number;
  required_image_keys_count: number;
  cost_credits: number | null;
  credits_per_bdt: number;
  estimated_bdt: number | null;
  note?: string;
}

export interface CreatedJob {
  id: string;
  model: string;
  provider: 'beatapi' | 'piapi';
  cost?: number;
}

export interface JobSummary {
  id: string;
  model: string | null;
  provider: string | null;
  mode: string | null;
  status: JobStatus;
  seconds: number;
  resolution: string;
  aspect_ratio: string | null;
  cost: number;
  actual_billable_seconds: number | null;
  refunded_credits: number | null;
  video_key: string | null;
  review: boolean;
  created_at: string;
  status_at: string;
}

export interface JobDetail {
  id: string;
  status: JobStatus;
  video_key: string | null;
  cost: number;
  review: boolean;
  model?: string | null;
  provider?: string | null;
  draft_task_id?: string | null;
  last_frame_key?: string | null;
}

export interface UploadResult {
  key: string;
  url: string;
  mime: string;
  kind: 'image' | 'video' | 'audio';
  size: number;
}

export interface ShowcaseItem {
  id: string;
  title: string;
  video_url: string;
  created_at: string;
}

export interface WaitForJobOptions {
  intervalMs?: number;
  timeoutMs?: number;
  onUpdate?: (job: JobDetail) => void;
  signal?: AbortSignal;
}

export class VideoApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    requestId: string | null = null,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'VideoApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      sp.set(k, String(v));
    }
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

function generateIdempotencyKey(): string {
  return `job_${crypto.randomUUID().replace(/-/g, '')}`;
}

export function createVideoApiClient(options: VideoApiClientOptions) {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  async function request<T>(
    path: string,
    init: RequestInit = {},
    opts: { auth?: boolean; requestId?: string } = {},
  ): Promise<T> {
    const headers = new Headers(init.headers);
    if (opts.requestId) headers.set('X-Request-Id', opts.requestId);
    if (opts.auth) {
      let authed = false;
      if (options.getToken) {
        const token = await options.getToken();
        if (token) {
          headers.set('Authorization', `Bearer ${token}`);
          authed = true;
        }
      }
      if (!authed && options.apiKey) {
        headers.set('X-API-Key', options.apiKey);
      }
    }

    const res = await fetchFn(`${baseUrl}${path}`, { ...init, headers });
    const reqId = res.headers.get('X-Request-Id');
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;

    if (!res.ok) {
      const errField = json?.error;
      if (errField && typeof errField === 'object') {
        const obj = errField as {
          code?: unknown;
          message?: unknown;
          request_id?: unknown;
          details?: Record<string, unknown>;
        };
        throw new VideoApiError(
          res.status,
          typeof obj.code === 'string' ? obj.code : 'api_error',
          typeof obj.message === 'string' ? obj.message : `Request failed with HTTP ${res.status}`,
          typeof obj.request_id === 'string' ? obj.request_id : reqId,
          obj.details,
        );
      }
      const code = typeof errField === 'string' ? errField : 'api_error';
      const msg =
        typeof json?.message === 'string' ? json.message : `Request failed (${code}, HTTP ${res.status})`;
      throw new VideoApiError(res.status, code, msg, reqId);
    }

    return json as T;
  }

  async function jsonPost<T>(
    path: string,
    body: unknown,
    opts: { auth?: boolean; headers?: Record<string, string> } = {},
  ): Promise<T> {
    return request<T>(
      path,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(opts.headers ?? {}) },
        body: JSON.stringify(body),
      },
      { auth: opts.auth },
    );
  }

  return {
    /** Public service liveness and feature readiness flags. */
    health(): Promise<HealthResponse> {
      return request<HealthResponse>('/v1/health');
    },

    /** Fetch the live OpenAPI 3.1 JSON specification. */
    getOpenApiSpec(): Promise<Record<string, unknown>> {
      return request<Record<string, unknown>>('/v1/openapi.json');
    },

    /** List all 34 live video models (set live: true for upstream availability & pricing). */
    listModels(opts: { live?: boolean } = {}): Promise<{ data: ModelInfo[] }> {
      return request<{ data: ModelInfo[] }>(`/v1/models${buildQuery({ live: opts.live })}`);
    },

    /** Fetch details and capabilities for a single model ID. */
    getModel(modelId: string, opts: { live?: boolean } = {}): Promise<{ data: ModelInfo }> {
      return request<{ data: ModelInfo }>(
        `/v1/models/${encodeURIComponent(modelId)}${buildQuery({ live: opts.live })}`,
      );
    },

    /** Fetch live BeatAPI catalog (video/image/audio/workflows/text/effects). */
    getCatalog(opts: { mediaType?: 'video' | 'image' | 'audio'; pricing?: boolean } = {}): Promise<Record<string, unknown>> {
      return request<Record<string, unknown>>(
        `/v1/catalog${buildQuery({ media_type: opts.mediaType, pricing: opts.pricing })}`,
      );
    },

    /** List public showcase videos. */
    listShowcase(opts: PaginationOptions = {}): Promise<ApiListResponse<ShowcaseItem>> {
      return request<ApiListResponse<ShowcaseItem>>(`/v1/showcase${buildQuery({ limit: opts.limit, offset: opts.offset })}`);
    },

    /** Authenticated user bootstrap (ID & wallet balance). */
    async me(): Promise<MeResponse> {
      const res = await request<{ data: MeResponse }>('/v1/me', {}, { auth: true });
      return res.data;
    },

    /** Authenticated credit wallet balance (1 BDT = 1,000 credits). */
    async getWallet(): Promise<WalletInfo> {
      const res = await request<{ data: WalletInfo }>('/v1/wallet', {}, { auth: true });
      return res.data;
    },

    /** List authenticated user wallet ledger entries. */
    listLedger(opts: PaginationOptions & { reason?: LedgerReason } = {}): Promise<ApiListResponse<LedgerEntry>> {
      return request<ApiListResponse<LedgerEntry>>(
        `/v1/ledger${buildQuery({ limit: opts.limit, offset: opts.offset, reason: opts.reason })}`,
        {},
        { auth: true },
      );
    },

    /** List authenticated user top-up orders. */
    listOrders(opts: PaginationOptions & { status?: OrderStatus } = {}): Promise<ApiListResponse<OrderRecord>> {
      return request<ApiListResponse<OrderRecord>>(
        `/v1/orders${buildQuery({ limit: opts.limit, offset: opts.offset, status: opts.status })}`,
        {},
        { auth: true },
      );
    },

    /** Create a VerifyTaka MFS top-up checkout session (50–50,000 integer BDT). */
    createTopup(amountBdt: number): Promise<{ url: string }> {
      return jsonPost<{ url: string }>('/v1/topup', { amount: amountBdt }, { auth: true });
    },

    /** Upload an input image, video, or audio file to R2 for use in job creation. */
    uploadMedia(file: Blob, filename = 'upload'): Promise<UploadResult> {
      const form = new FormData();
      form.append('file', file, filename);
      return request<UploadResult>('/v1/uploads', { method: 'POST', body: form }, { auth: true });
    },

    /** Dry-run validate job input and estimate cost in USD, credits, and BDT (zero debit). */
    async estimateJob(input: JobInput): Promise<JobEstimate> {
      const res = await jsonPost<{ data: JobEstimate }>('/v1/jobs/estimate', input, { auth: true });
      return res.data;
    },

    /** Create and queue a video generation job (uses Idempotency-Key HTTP header). */
    createJob(input: JobInput, idempotencyKey?: string): Promise<CreatedJob> {
      const key = idempotencyKey ?? input.key ?? generateIdempotencyKey();
      return jsonPost<CreatedJob>('/v1/jobs', input, {
        auth: true,
        headers: { 'Idempotency-Key': key },
      });
    },

    /** List authenticated user jobs with pagination and optional status/model filters. */
    listJobs(opts: PaginationOptions & { status?: JobStatus; model?: string } = {}): Promise<ApiListResponse<JobSummary>> {
      return request<ApiListResponse<JobSummary>>(
        `/v1/jobs${buildQuery({ limit: opts.limit, offset: opts.offset, status: opts.status, model: opts.model })}`,
        {},
        { auth: true },
      );
    },

    /** Fetch status for a single job owned by the authenticated user. */
    getJob(jobId: string): Promise<JobDetail> {
      return request<JobDetail>(`/v1/jobs/${encodeURIComponent(jobId)}`, {}, { auth: true });
    },

    /** Cancel a queued BeatAPI job and refund credits (owner only). */
    cancelJob(jobId: string): Promise<Record<string, unknown>> {
      return request<Record<string, unknown>>(
        `/v1/jobs/${encodeURIComponent(jobId)}/cancel`,
        { method: 'POST' },
        { auth: true },
      );
    },

    /** Poll a job until status reaches "done" or "failed" (or review === true). */
    async waitForJob(jobId: string, opts: WaitForJobOptions = {}): Promise<JobDetail> {
      const intervalMs = opts.intervalMs ?? 5000;
      const timeoutMs = opts.timeoutMs ?? 15 * 60_000;
      const started = Date.now();

      while (true) {
        if (opts.signal?.aborted) {
          throw new VideoApiError(0, 'aborted', 'Polling aborted by caller.');
        }
        const job = await this.getJob(jobId);
        opts.onUpdate?.(job);
        if (job.status === 'done' || job.status === 'failed' || job.review) {
          return job;
        }
        if (Date.now() - started >= timeoutMs) {
          throw new VideoApiError(408, 'timeout', `Job ${jobId} did not finish within ${timeoutMs}ms.`);
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
    },

    /** Fetch the authenticated video stream Response (supports byte Range header). */
    async getVideoResponse(jobId: string, range?: string): Promise<Response> {
      const headers = new Headers();
      let authed = false;
      if (options.getToken) {
        const token = await options.getToken();
        if (token) {
          headers.set('Authorization', `Bearer ${token}`);
          authed = true;
        }
      }
      if (!authed && options.apiKey) {
        headers.set('X-API-Key', options.apiKey);
      }
      if (range) headers.set('Range', range);
      return fetchFn(`${baseUrl}/v1/videos/${encodeURIComponent(jobId)}`, { headers });
    },

    /** Get the authenticated video endpoint URL. */
    getVideoUrl(jobId: string): string {
      return `${baseUrl}/v1/videos/${encodeURIComponent(jobId)}`;
    },

    /** Fetch unified catalog across video, image, audio, text, and workflows. */
    getUnifiedCatalog(opts: { category?: 'video' | 'image' | 'audio' | 'text' | 'workflows'; includeSchema?: boolean } = {}): Promise<Record<string, unknown>> {
      return request<Record<string, unknown>>(
        `/v1/catalog/all${buildQuery({ category: opts.category, include_schema: opts.includeSchema })}`,
      );
    },

    /** Fetch live JSON Schema & pricing specs for any model in video/image/audio/text. */
    getCatalogModel(category: 'video' | 'image' | 'audio' | 'text', modelId: string): Promise<{ data: Record<string, unknown> }> {
      return request<{ data: Record<string, unknown> }>(
        `/v1/catalog/${encodeURIComponent(category)}/${encodeURIComponent(modelId)}`,
      );
    },

    /** Dry-run validate and estimate cost for video, image, audio, or text (zero debit). */
    async estimateGeneration(input: Record<string, unknown> & { category: 'video' | 'image' | 'audio' | 'text'; model: string }): Promise<Record<string, unknown>> {
      const res = await jsonPost<{ data: Record<string, unknown> }>('/v1/generations/estimate', input, { auth: true });
      return res.data;
    },

    /** Create a billed image, audio, or text generation (or zero-cost *-free text). */
    createGeneration(
      input: Record<string, unknown> & { category: 'image' | 'audio' | 'text'; model: string },
      idempotencyKey?: string,
    ): Promise<{ data: Record<string, unknown> }> {
      const key = idempotencyKey ?? (typeof input.key === 'string' ? input.key : generateIdempotencyKey());
      return jsonPost<{ data: Record<string, unknown> }>('/v1/generations', input, {
        auth: true,
        headers: { 'Idempotency-Key': key },
      });
    },

    /** List authenticated user image/audio/text generations. */
    listGenerations(opts: PaginationOptions & { category?: 'image' | 'audio' | 'text'; status?: JobStatus } = {}): Promise<ApiListResponse<Record<string, unknown>>> {
      return request<ApiListResponse<Record<string, unknown>>>(
        `/v1/generations${buildQuery({ limit: opts.limit, offset: opts.offset, category: opts.category, status: opts.status })}`,
        {},
        { auth: true },
      );
    },

    /** Fetch status & output for a single image/audio/text generation. */
    async getGeneration(generationId: string): Promise<Record<string, unknown>> {
      const res = await request<{ data: Record<string, unknown> }>(
        `/v1/generations/${encodeURIComponent(generationId)}`,
        {},
        { auth: true },
      );
      return res.data;
    },

    /** Cancel a queued image/audio generation and refund credits. */
    cancelGeneration(generationId: string): Promise<Record<string, unknown>> {
      return request<Record<string, unknown>>(
        `/v1/generations/${encodeURIComponent(generationId)}/cancel`,
        { method: 'POST' },
        { auth: true },
      );
    },

    /** Create a scoped vk_live_... developer API key (JWT session required). */
    async createApiKey(input: { name: string; scopes?: ('generate' | 'read' | 'billing')[]; expires_in_days?: number }): Promise<{ data: Record<string, unknown>; notice: string }> {
      return jsonPost<{ data: Record<string, unknown>; notice: string }>('/v1/keys', input, { auth: true });
    },

    /** List developer API key metadata (JWT session required). */
    listApiKeys(): Promise<{ data: Record<string, unknown>[] }> {
      return request<{ data: Record<string, unknown>[] }>('/v1/keys', {}, { auth: true });
    },

    /** Revoke a developer API key immediately (JWT session required). */
    revokeApiKey(keyId: string): Promise<{ ok: boolean; id: string; revoked_at: string }> {
      return request<{ ok: boolean; id: string; revoked_at: string }>(
        `/v1/keys/${encodeURIComponent(keyId)}`,
        { method: 'DELETE' },
        { auth: true },
      );
    },
  };
}

export type VideoApiClient = ReturnType<typeof createVideoApiClient>;
