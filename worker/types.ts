export interface R2ObjectLike {
  size: number;
  body: ReadableStream<Uint8Array>;
}

export interface R2UploadedPartLike {
  partNumber: number;
  etag: string;
}

export interface R2MultipartUploadLike {
  uploadPart(partNumber: number, value: Uint8Array): Promise<R2UploadedPartLike>;
  complete(uploadedParts: R2UploadedPartLike[]): Promise<void>;
  abort(): Promise<void>;
}

export interface R2BucketLike {
  head(key: string): Promise<{ size: number } | null>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<R2ObjectLike | null>;
  put(
    key: string,
    value: ReadableStream<Uint8Array> | Uint8Array | Blob | null,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<void>;
  createMultipartUpload?(
    key: string,
    options?: { httpMetadata?: { contentType?: string } },
  ): Promise<R2MultipartUploadLike>;
}

export interface Env {
  SUPABASE_URL: string;
  SERVICE_KEY: string;
  VT_SECRET_KEY: string;
  VT_WEBHOOK_SECRET: string;
  SITE_URL: string;
  PIAPI_KEY?: string;
  BEATAPI_KEY: string;
  VIDEOS: R2BucketLike;
  // Optional config
  API_BASE_URL?: string;
  BEATAPI_BASE_URL?: string; // e.g. "https://api-asia.beatapi.io/v1" for Asia-optimized route
  INPUT_SIGNING_SECRET?: string;
  ALLOWED_VIDEO_HOSTS?: string;
  REQUIRE_WEBHOOK_TIMESTAMP?: string;
  USE_FAIL_ORDER_RPC?: string;
  ENABLE_MULTI_MODEL_RPC?: string; // Set "true" only AFTER running the DB migration that adds p_model/p_provider/p_params_json/p_estimated_usd/p_cost
  ALLOW_ALL_MODELS?: string;       // Set "true" only alongside ENABLE_MULTI_MODEL_RPC="true" to unlock all 34 live models
  CREDITS_PER_USD?: string;        // Required when ENABLE_MULTI_MODEL_RPC="true" (positive number, includes your margin)
  MAX_VIDEO_MB?: string;           // Optional override for max streamed MP4 size (default: 100 MB)
  BEATAPI_WEBHOOK_SECRET?: string; // Per-key callback secret (GET /v1/webhooks/default/secret) or whsec_* endpoint secret
  BEATAPI_CALLBACK_URL?: string;   // Optional public HTTPS URL (e.g. https://api.example.com/webhook/beatapi) auto-sent on BeatAPI creates
  ENABLE_BEATAPI_EXTRAS?: string;  // Set "true" to enable /ai/* BeatAPI product routes (image/audio/workflow/moderation/decisions/realtime)
  ENABLE_USAGE_RECONCILIATION?: string; // Set "true" after adding reconcile_job_usage RPC to reconcile actual BeatAPI usage
  ENABLE_DYNAMIC_GENERATIONS?: string;  // Set "true" after running 20261226_dynamic_platform.sql to unlock billed image/audio/text /v1/generations
  ENABLE_API_KEYS?: string;             // Set "true" after running 20261226_dynamic_platform.sql to unlock /v1/keys (vk_live_...)
  PAUSE_NEW_GENERATIONS?: string;       // Set "true" to pause new paid /v1/generations while keeping settlement/polling active
  MIN_TOPUP_BDT?: string;               // Optional integer min deposit BDT (50..50000; default 50 to match current DB constraint)
  DEPLOY_ADMIN_KEY?: string;            // Optional admin bearer key protecting /admin/beatapi/* ops endpoints on the server
}

export interface BeatApiUsage {
  credits_reserved: number | null;
  credits_charged: number | null;
  credits_settled: number | null;
  credits_refunded: number | null;
  billable_duration_seconds: number | null;
}

export type ProviderName = 'beatapi' | 'piapi';

export interface SubrequestBudget {
  readonly count: number;
  hasBudget(needed?: number): boolean;
  take(n?: number): void;
}

export interface RawJobInput {
  model: string;
  prompt?: unknown;
  duration?: unknown;
  seconds?: unknown; // backward-compatible alias for legacy POST /jobs callers
  resolution?: unknown;
  aspect_ratio?: unknown;
  images?: unknown;
  start_image_key?: unknown;
  end_image_key?: unknown;
  reference_images?: unknown;
  reference_videos?: unknown;
  reference_audios?: unknown;
  reference_video_seconds?: unknown;
  elements?: unknown;
  generate_audio?: unknown;
  sound?: unknown;
  keep_original_sound?: unknown;
  multi_shots?: unknown;
  multi_prompt?: unknown;
  draft?: unknown;
  draft_task_id?: unknown;
  task_type?: unknown;
  seed?: unknown;
  quality?: unknown;
  enable_translation?: unknown;
  watermark?: unknown;
  output_format?: unknown;
  return_last_frame?: unknown;
  scenes?: unknown;
  keyframes?: unknown;
  audio_prompt?: unknown;
  provider?: unknown; // optional explicit override e.g. "piapi" for kling-v4.5-preview 480p
}

export interface NormalizedJobSpec {
  model: string;
  family: string;
  provider: ProviderName;
  mode: string;
  prompt: string | null;
  seconds: number;
  resolution: string;
  aspectRatio: string | null;
  generateAudio: boolean | null;
  inputImageKeys: string[]; // all validated user-owned R2 input keys (images, videos, audios)
  params: Record<string, unknown>; // validated model-specific payload fields (URLs/keys resolved at send time)
  estimatedUsd: number;
}

export interface SendContext {
  jobId: string;
  createdAtMs: number;
  signKey: (r2Key: string) => Promise<string>;
}

export interface BuiltProviderRequest {
  provider: ProviderName;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface JobRow {
  id: string;
  user_id?: string;
  model?: string | null;
  provider?: ProviderName | null;
  prompt?: string | null;
  seconds: number;
  resolution: string;
  mode?: string | null;
  aspect_ratio?: string | null;
  start_image_key?: string | null;
  end_image_key?: string | null;
  generate_audio?: boolean | null;
  params_json?: Record<string, unknown> | null;
  provider_task_id?: string | null;
  status?: string;
  video_key?: string | null;
  cost?: number;
  estimated_usd?: number | null;
  review_reason?: string | null;
  outbound_body?: string | null;
  created_at?: string;
}

export interface ModelCapabilities {
  r2_references?: boolean;
  seed?: boolean;
  output_formats?: ('mp4' | 'mov')[];
  return_last_frame?: boolean;
  watermark?: boolean;
  enable_translation?: boolean;
  scenes?: boolean;
  keyframes?: boolean;
  audio_prompt?: boolean;
  multi_shots?: boolean;
  elements?: boolean;
  keep_original_sound?: boolean;
  draft_final?: boolean;
  edit?: boolean;
  extend?: boolean;
}

export interface ModelAdapter {
  id: string;
  family: string;
  displayName: string;
  providers: ProviderName[];
  defaultProvider: ProviderName;
  inputModes: string[];
  requiresTopup: boolean;
  pricingNote: string;
  capabilities?: ModelCapabilities;
  validate(input: RawJobInput): { ok: true; spec: NormalizedJobSpec } | { ok: false; error: string; message: string };
  buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest>;
}
