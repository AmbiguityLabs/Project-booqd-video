# Multi-Model Video Generation API — Complete Developer Documentation

This document covers **every route, header, field, enum, limit, pricing formula, error code, lifecycle rule, database RPC, and environment variable** implemented in this repository (`worker/` and `server.ts`). Nothing is omitted or hidden.

---

## 1. Base URLs & Runtimes

| Environment | Base URL | Runtime | Storage & Cron |
|---|---|---|---|
| **Production (Cloudflare Worker `e`)** | `https://e.pasamaraooo49.workers.dev` *(or your custom domain)* | `worker/index.ts` (V8 Isolate) | Cloudflare R2 (`VIDEOS` → bucket `balance`) + Cron `*/1 * * * *` |
| **Local / Node.js wrapper** | `http://localhost:3000` | `server.ts` (Express) | **In-memory R2 stub** (data lost on restart) + **no automatic cron** |

### Global Limits & Rules
- **CORS:** Every Worker response includes:
  - `Access-Control-Allow-Origin: <SITE_URL>` (exact origin, never `*`)
  - `Access-Control-Allow-Methods: GET, POST, HEAD, OPTIONS`
  - `Access-Control-Allow-Headers: Authorization, Content-Type, Range`
  - `Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges`
  - `Vary: Origin`
  - Note: Admin routes (`/api/admin/deploy*`) on `server.ts` do **not** emit CORS headers.
- **UUID format (`STRICT_UUID_RE`):** `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` (case-insensitive).
- **Idempotency key (`IDEMPOTENCY_KEY_RE`):** `^[A-Za-z0-9_-]{8,64}$` (8–64 chars, letters/digits/`_`/`-`).
- **BeatAPI task ID (`BEATAPI_TASK_ID_RE`):** `^task_[0-9A-Za-z]{32}$`.
- **R2 input key (`INPUT_KEY_RE`):** `^inputs/<user-uuid>/<file-uuid>.(jpg|png|webp)$`.
- **Public URL validation (`isPublicHttpsUrl`):** All `reference_images`, `reference_videos`, `reference_audios`, `elements[].*`, and external `images` URLs **must** be `https://`, contain no username/password, and must not resolve to private/loopback/internal hosts (`localhost`, `0.0.0.0`, `::`, `::1`, `*.localhost`, `*.internal`, `*.local`, `metadata.google.internal`, `127.*`, `10.*`, `169.254.*`, `192.168.*`, `172.16–31.*`, `fc*`, `fd*`, `fe80*`).
- **Upload image limit:** `10 MB` (`10,485,760` bytes). Express raw body parser limit is `12 MB`.
- **Generated video limit:** `25 MB` (`Content-Length` known) or `15 MB` (chunked/unknown `Content-Length`).
- **Signed input frame URL TTL:** `24 hours` (`86,400` seconds), deterministically signed from `job.created_at` so retries reuse the exact same URL.
- **Top-up limits:** Integer BDT `50` to `50,000` only. Supported MFS: `BKASH`, `NAGAD`, `ROCKET`.

---

## 2. Authentication Matrix

| Route | Auth Required | Header / Mechanism |
|---|---|---|
| `GET /models` | None (Public) | — |
| `OPTIONS *` | None (Public) | CORS preflight |
| `POST /uploads` | Supabase User JWT | `Authorization: Bearer <access_token>` |
| `POST /jobs` | Supabase User JWT | `Authorization: Bearer <access_token>` |
| `GET\|HEAD /jobs/:id` | Supabase User JWT | `Authorization: Bearer <access_token>` (owner only) |
| `GET\|HEAD /videos/:id` | Supabase User JWT | `Authorization: Bearer <access_token>` (owner only) |
| `POST /topup` | Supabase User JWT | `Authorization: Bearer <access_token>` |
| `GET\|HEAD /inputs/:uid/:file` | HMAC Query Signature | `?exp=<unix_sec>&sig=<64-char hex HMAC-SHA256>` |
| `POST /webhook/verifytaka` | HMAC Header Signature | `X-VerifyTaka-Signature` (+ optional/enforced `X-VerifyTaka-Timestamp`) |
| `GET /`, `/health`, `/api/health` | None (`server.ts` only) | — |
| `GET /api/admin/deploy/status` | Deploy Admin Key (`server.ts` only) | `Authorization: Bearer <DEPLOY_ADMIN_KEY>` or `X-Deploy-Key` |
| `POST /api/admin/deploy` | Deploy Admin Key (`server.ts` only) | `Authorization: Bearer <DEPLOY_ADMIN_KEY>` or `X-Deploy-Key` |

> **Bearer Token Format:** Worker validates `Authorization` against `^Bearer\s+[A-Za-z0-9._-]+$` and verifies the user via `GET ${SUPABASE_URL}/auth/v1/user` using `apikey: SERVICE_KEY`.

---

## 3. Quickstart: Complete App Flow (TypeScript / `fetch`)

```ts
const API_BASE = 'https://e.pasamaraooo49.workers.dev';
const token = supabaseSession.access_token;

// 1. Discover available models & pricing notes
const { data: models } = await fetch(`${API_BASE}/models`).then((r) => r.json());

// 2. (Optional) Upload a start/end image frame (jpg, png, or webp, max 10 MB)
const form = new FormData();
form.append('file', imageFile);
const uploaded = await fetch(`${API_BASE}/uploads`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}` },
  body: form,
}).then((r) => r.json());
// -> { key: "inputs/<uid>/<uuid>.png", url: "https://.../inputs/...?exp=...&sig=...", mime: "image/png", size: 12345 }

// 3. Create a generation job (generate a unique idempotency key per attempt)
const key = `job_${crypto.randomUUID().replace(/-/g, '')}`;
const created = await fetch(`${API_BASE}/jobs`, {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    key,
    model: 'kling-v4.5-preview',
    prompt: 'Slow cinematic drone push-in over misty tea gardens at sunrise',
    duration: 5,
    resolution: '1080p',
    aspect_ratio: '16:9',
    images: [uploaded.key],
    generate_audio: true,
  }),
}).then((r) => r.json());
// -> { id: "<job-uuid>", model: "kling-v4.5-preview", provider: "beatapi", estimated_usd: 0.788 }

// 4. Poll job status every 5–10 seconds until status === "done" or "failed" (or review === true)
const job = await fetch(`${API_BASE}/jobs/${created.id}`, {
  headers: { Authorization: `Bearer ${token}` },
}).then((r) => r.json());
// -> { id, status: "done", video_key: "<uid>/<job-id>.mp4", cost: ..., review: false }

// 5. Fetch/stream the generated MP4 (note: <video src> cannot send Authorization headers,
//    so fetch with Bearer token -> createObjectURL(blob), OR proxy through your authenticated frontend)
const videoRes = await fetch(`${API_BASE}/videos/${created.id}`, {
  headers: { Authorization: `Bearer ${token}` },
});
const videoUrl = URL.createObjectURL(await videoRes.blob());
```

---

## 4. Complete Endpoint Reference

### 4.1 `GET /models`
Returns all **34 live video models** registered in `worker/core/registry.ts`.

**Response `200 OK`:**
```json
{
  "data": [
    {
      "id": "kling-v4.5-preview",
      "family": "kling",
      "name": "Kling 4.5 Preview",
      "providers": ["beatapi", "piapi"],
      "default_provider": "beatapi",
      "input_modes": ["text", "image", "frames", "draft_final"],
      "requires_topup": true,
      "pricing_note": "BeatAPI: $0.049/s (480p draft), $0.1576/s (1080p). PiAPI: $0.0333/s (480p std)."
    }
  ]
}
```

---

### 4.2 `POST /uploads`
Uploads an input frame image to R2 (`inputs/<uid>/<uuid>.<ext>`).

- **Auth:** Supabase Bearer JWT.
- **Accepted Content-Types:**
  1. `multipart/form-data` with field name **`file`**
  2. Raw binary image body (any other `Content-Type`)
- **Format detection:** Verified by **magic bytes** (not filename or MIME header):
  - JPEG (`FF D8 FF`) → `.jpg` (`image/jpeg`)
  - PNG (`89 50 4E 47 0D 0A 1A 0A`) → `.png` (`image/png`)
  - WebP (`RIFF....WEBP`) → `.webp` (`image/webp`)
- **Size limit:** `1` byte to `10 MB` (multipart `Content-Length` rejected above `10 MB + 64 KB`).

**Response `200 OK`:**
```json
{
  "key": "inputs/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.png",
  "url": "https://video.boooqd.com/inputs/1111.../2222....png?exp=1766680000&sig=<64-hex>",
  "mime": "image/png",
  "size": 482910
}
```
> Pass **`key`** in `images`, `start_image_key`, or `end_image_key` when calling `POST /jobs`. (Using `key` instead of `url` keeps ownership verified and lets the Worker re-sign deterministically on retry.)

**Errors:** `401 login`, `400 missing_file`, `400 empty_file`, `400 unsupported_image_type`, `413 image_too_large`.

---

### 4.3 `GET /inputs/:userId/:file` and `HEAD /inputs/:userId/:file`
Serves an uploaded input image to upstream providers (BeatAPI / PiAPI) using a short-lived HMAC signature.

- **Query parameters:**
  - `exp` *(required)*: Unix timestamp in seconds (`^\d+$`, must be `>= current_time`).
  - `sig` *(required)*: 64-char hex HMAC-SHA256 over `"frame-url:v1:inputs/<uid>/<file>:<exp>"` signed with `INPUT_SIGNING_SECRET` (fallback: `VT_WEBHOOK_SECRET`).
- **Response `200 OK`:** Raw image bytes with `Content-Type`, `Content-Length`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`.
- **Errors:** `403 expired`, `403 forbidden`, `404 not_found`.

---

### 4.4 `POST /jobs`
Validates inputs, deducts/holds balance via Supabase `create_job`, creates a `queued` job, and immediately attempts to dispatch it to BeatAPI or PiAPI.

- **Auth:** Supabase Bearer JWT.
- **Rate limit:** Checked via Supabase RPC `hit_job_create({ p_user: uid })`.
- **Headers:** `Content-Type: application/json`, `Authorization: Bearer <token>`.

**Common Request Fields:**

| Field | Type | Required | Rules |
|---|---|---|---|
| `key` | `string` | **Yes** | Idempotency key matching `^[A-Za-z0-9_-]{8,64}$`. Reusing returns `400 key_reused`. |
| `model` | `string` | No | Defaults to `"kling-v4.5-preview"` if omitted/blank. Must be one of the 34 IDs in Section 7. |
| `prompt` | `string` | Model-dependent | Trimmed non-empty string. Max `5000` chars on most models (`4096` Grok 1.5, `20000` HappyWan*). Omitted on `draft_task_id` jobs. |
| `duration` | `integer` | No | Seconds. Alias: **`seconds`** (`duration` takes precedence if both sent). Range & default depend on model. Forbidden on `veo-3.1`. |
| `resolution` | `string` | No | Model-dependent enum (`480p`, `720p`, `768p`, `1080p`, `2K`, `4K`, or `std`/`pro` on `kling-v3`). |
| `aspect_ratio` | `string` | No | Model-dependent enum. **Forbidden** on `minimax-h3-max`, `minimax-h3-max-turbo`, and when `images` are sent on `kling-v4`, `kling-v4-flash`, `magi-2`. |
| `images` | `string[]` | No | Array of R2 keys (`inputs/<uid>/<file>`) **owned by this user and existing in R2**, or public `https://` URLs. Cannot be combined with `reference_*` (or `elements` on `kling-v4`). |
| `start_image_key` | `string` | No | Legacy alias for 1st frame R2 key (ignored if `images` is provided). |
| `end_image_key` | `string` | No | Legacy alias for 2nd frame R2 key. **Requires** `start_image_key`. |
| `reference_images` | `string[]` | No | Public `https://` URLs only (cannot be R2 keys). Limits vary by model. |
| `reference_videos` | `string[]` | No | Public `https://` URLs only. Limits vary by model. |
| `reference_audios` | `string[]` | No | Public `https://` URLs only. Limits vary by model. |
| `reference_video_seconds` | `number` | No | Used for `estimated_usd` calculation on v2v surcharge models (defaults to `8` when omitted). |
| `generate_audio` | `boolean` | No | Audio toggle on supported models. Alias on `kling-v3`: `sound`. |
| `seed` | `integer` | No | Only on models supporting seeds (see Section 7). |
| `task_type` | `string` | No | `"auto" \| "reference" \| "edit" \| "extend"` on supported models. |
| `draft` | `boolean` | No | Only `kling-v4.5-preview` and `seedance-2.5` (requires `resolution: "480p"`). |
| `draft_task_id` | `string` | No | Only `kling-v4.5-preview` and `seedance-2.5` (matches `^task_[0-9A-Za-z]{32}$`). |
| `elements` | `object[]` | No | Only `kling-v4` and `kling-v3` (different schemas — see Section 7.1). |
| `multi_shots` / `multi_prompt` | `boolean` / `object[]` | No | Only `kling-v3`. |
| `keep_original_sound` | `boolean` | No | Only `kling-v4` (requires `reference_videos`). |
| `quality` / `enable_translation` / `watermark` | `string` / `boolean` / `string` | No | Only `veo-3.1`. |
| `return_last_frame` / `output_format` | `boolean` / `"mp4" \| "mov"` | No | Only supported `seedance-*` models. |
| `scenes` / `keyframes` / `audio_prompt` | `object[]` / `object[]` / `string` | No | Only `muse-video-2`. |

> **Important Note on `reference_*` URLs:** `validateUrlArray` enforces `isPublicHttpsUrl`. If you want to pass a user-uploaded frame as a reference URL, upload via `POST /uploads` first and pass its returned signed `url` (ensure `API_BASE_URL` is a public HTTPS origin, not `localhost`).

**Response `200 OK`:**
```json
{
  "id": "33333333-3333-3333-3333-333333333333",
  "model": "kling-v4.5-preview",
  "provider": "beatapi",
  "estimated_usd": 0.788
}
```

**Errors:** `401 login`, `429 rate_limited`, `400 input`, `400 unsupported_model`, `400 invalid_image_key`, `400 image_not_found`, `400 no_balance`, `400 key_reused`, `500 server`.

---

### 4.5 `GET /jobs/:id` and `HEAD /jobs/:id`
Returns job status for the authenticated owner (`:id` must match `STRICT_UUID_RE`).

**Response `200 OK`:**
```json
{
  "id": "33333333-3333-3333-3333-333333333333",
  "status": "done",
  "video_key": "11111111-1111-1111-1111-111111111111/33333333-3333-3333-3333-333333333333.mp4",
  "cost": 100,
  "review": false
}
```
- `review: true` means `review_reason` is non-null in the database (internal reason string is intentionally hidden from end users).
- **Possible `status` values:** `queued`, `sending`, `running`, `done`, `failed` *(exact labels depend on your Supabase RPCs).*

**Errors:** `400 invalid_id`, `401 login`, `404 not_found`.

---

### 4.6 `GET /videos/:id` and `HEAD /videos/:id`
Streams the finished MP4 from R2 for the authenticated owner.

- Requires `job.status === "done"` and `job.video_key` starting with `<uid>/`.
- Supports **single byte-range** requests (`Range: bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
  - Returns **`206 Partial Content`** with `Content-Range: bytes <start>-<end>/<total>`.
  - Returns **`416 Range Not Satisfiable`** with `Content-Range: bytes */<total>` for invalid ranges.
- **Response Headers:** `Content-Type: video/mp4`, `Cache-Control: private, no-store`, `Accept-Ranges: bytes`, `Content-Disposition: inline; filename="video.mp4"`, `X-Content-Type-Options: nosniff`, `Content-Length`.

**Errors:** `400 invalid_id`, `401 login`, `404 not_found`, `404 not_ready`, `416`.

---

### 4.7 `POST /topup`
Creates a VerifyTaka MFS checkout session (bKash / Nagad / Rocket).

- **Auth:** Supabase Bearer JWT.
- **Rate limit:** Checked via RPC `hit_topup({ p_user: uid })`.
- **Request Body:**
```json
{
  "amount": 500
}
```
  - `amount`: **integer** BDT between `50` and `50000` (inclusive).
- **Upstream call:** `POST https://vtapi.byzo.cc/v1/checkout/sessions` with `X-API-Key: VT_SECRET_KEY`, `merchant_order_id: orderId`, `success_url: "${SITE_URL}/wallet"`, `expires_in_seconds: 3600`.
- Validates that returned `checkout_url` uses `https:`.
- On upstream failure/network error, calls `fail_order` RPC if `USE_FAIL_ORDER_RPC === "true"`.

**Response `200 OK`:**
```json
{
  "url": "https://checkout.verifytaka.example/session/..."
}
```

**Errors:** `401 login`, `400 amount`, `429 rate_limited`, `502 checkout`.

---

### 4.8 `POST /webhook/verifytaka`
Receives payment confirmation webhooks from VerifyTaka.

- **Headers:**
  - `X-VerifyTaka-Signature` *(required)*: 64-char hex HMAC-SHA256 over the **exact raw request body** signed with `VT_WEBHOOK_SECRET`.
  - `X-VerifyTaka-Timestamp` *(required if `REQUIRE_WEBHOOK_TIMESTAMP === "true"`)*: Unix seconds; rejected with `401 stale_timestamp` if older/newer than `300s` (5 minutes).
- **Accepted Payload:**
  - `event === "payment.verified"` (`"payment.underpaid"` logs to `payment_reviews` and returns `{ ignored: true }`; any other event returns `{ ignored: true }`).
  - `merchant_order_id`: valid UUID.
  - `txn_id`: non-empty string.
  - `amount`: integer `50..50000`.
  - `crypto_payment !== true` (crypto payments are ignored & saved to `payment_reviews` with reason `"crypto"`).
  - `verification_method`: must be `"trxid"` or omitted.
  - `mfs_type`: case-insensitive `"BKASH" | "NAGAD" | "ROCKET"`.
- Calls RPC `settle_order({ p_order, p_trx, p_bdt })`.
- Any ignored/failed/invalid case writes a deduplicated record to `payment_reviews` (`on_conflict=trx_id,reason`).

**Response `200 OK`:** `{ "ok": true }` or `{ "ignored": true }`.
**Errors:** `401 signature`, `401 missing_timestamp`, `401 stale_timestamp`, `400 invalid_json`, `400 invalid_payload`, `400 invalid_fields`, `500 settle_failed`.

---

### 4.9 `server.ts` Only Routes (Node.js Wrapper)

| Route | Auth | Purpose |
|---|---|---|
| `GET /`, `/health`, `/api/health` | None | Returns `{ ok: true, service: "beatapi-worker-backend", models: 34, routes: [...] }`. |
| `GET /api/admin/deploy/status` | `DEPLOY_ADMIN_KEY` | Returns booleans for configured Cloudflare env vars, `authMode`, `workerName`, `cronSchedule`, and names of available worker secret keys in `process.env`. Returns `503 deploy_disabled` if `DEPLOY_ADMIN_KEY` is unset. |
| `POST /api/admin/deploy` | `DEPLOY_ADMIN_KEY` | Triggers `scripts/deploy-worker.ts`. Body: `{ mode?: "replace" \| "hard-delete", confirmHardDelete?: boolean, dryRun?: boolean, syncSecretsFromEnv?: boolean, cronSchedule?: string }`. `hard-delete` requires `confirmHardDelete: true`. |

---

## 5. Complete Error Code Reference

Every error response uses JSON: `{ "error": "<code>" }` (and validation errors on `POST /jobs` include `"message": "<detail>"`).

| HTTP | `error` | Where | Meaning |
|---|---|---|---|
| `400` | `input` | `POST /jobs` | Validation failed — read `message` for the exact field/rule. |
| `400` | `unsupported_model` | `POST /jobs` | Unknown `model` ID. |
| `400` | `invalid_image_key` | `POST /jobs` | R2 key does not belong to the authenticated user. |
| `400` | `image_not_found` | `POST /jobs` | R2 key does not exist in `VIDEOS` bucket. |
| `400` | `no_balance` | `POST /jobs` | Insufficient user credit balance (`create_job` RPC). |
| `400` | `key_reused` | `POST /jobs` | Idempotency `key` was already used (`create_job` RPC). |
| `400` | `invalid_id` | `GET /jobs/:id`, `/videos/:id` | `:id` is not a valid UUID. |
| `400` | `missing_file` / `empty_file` / `unsupported_image_type` | `POST /uploads` | Missing, empty, or non-JPG/PNG/WebP image. |
| `400` | `amount` | `POST /topup` | Not an integer between `50` and `50000`. |
| `400` | `invalid_json` / `invalid_payload` / `invalid_fields` | `POST /webhook/verifytaka` | Malformed webhook body or invalid order/trx/amount. |
| `401` | `login` | Auth routes | Missing, malformed, or invalid Supabase JWT. |
| `401` | `signature` / `missing_timestamp` / `stale_timestamp` | `POST /webhook/verifytaka` | Webhook HMAC or timestamp check failed. |
| `401` | `unauthorized` | `/api/admin/deploy*` | Missing or invalid `DEPLOY_ADMIN_KEY`. |
| `403` | `expired` / `forbidden` | `GET /inputs/:uid/:file` | Signed frame URL expired or HMAC mismatch. |
| `404` | `not_found` | Any | Unknown route, missing job, or missing input file. |
| `404` | `not_ready` | `GET /videos/:id` | Job not `done` or video missing in R2. |
| `413` | `image_too_large` | `POST /uploads` | Image exceeds `10 MB`. |
| `416` | *(empty body)* | `GET /videos/:id` | Invalid byte `Range` header. |
| `429` | `rate_limited` | `POST /jobs`, `POST /topup` | Per-user RPC rate limit exceeded. |
| `500` | `server` | Any | Unhandled runtime error (check Worker logs). |
| `500` | `settle_failed` | `POST /webhook/verifytaka` | `settle_order` RPC threw (saved to `payment_reviews`). |
| `502` | `checkout` | `POST /topup` | VerifyTaka request failed or returned invalid URL. |
| `503` | `deploy_disabled` | `/api/admin/deploy*` | `DEPLOY_ADMIN_KEY` is not set. |

---

## 6. Job Lifecycle, Retries, Refunds & Cancellation

```
POST /jobs
   │ (validation fails → NO debit, NO job)
   ▼
create_job RPC ──► queued (credits debited/held per Supabase RPC)
   │
   ▼ claim_job RPC
sending
   ├─ HTTP 2xx + valid taskId ──► set_task RPC ──► running
   ├─ Definite rejection (retry=false):
   │    • Both: 400, 401, 402, 403, 404, 422, 429
   │    • BeatAPI only: + 410, 503
   │    • Or unsupported model
   │    ──► fail_job RPC (refund path)
   ├─ Fetch/network throw ──► stays sending, review_reason="send_network_error" (NO auto-refund)
   └─ 409/500/502/504 / missing taskId / retry failure
        ──► stays sending, review_reason="send_unknown" (NO auto-refund)

Cron scheduled() → poll()  [max 38 subrequests per run]
   ├─ sending > 15m ──► review_reason="send_unknown" (NO auto-refund)
   ├─ running > 60m ──► review_reason="timeout" (NO auto-refund)
   ├─ claim_running_batch(4):
   │    • Provider status in {failed, cancelled, canceled, error, expired, timeout, moderated, nsfw}
   │      ──► fail_job RPC (refund path)
   │    • BeatAPI "succeeded" or PiAPI "completed" + valid video URL:
   │        - URL host not allowed ──► review_reason="invalid_provider_url"
   │        - HTTP 3xx redirect ──► review_reason="provider_redirect"
   │        - Non-video/octet-stream Content-Type ──► review_reason="invalid_media_type"
   │        - Size > limit / empty ──► review_reason="media_too_large"
   │        - Success ──► stream to R2 (<uid>/<job-id>.mp4) ──► finish_job RPC (status="done")
   ├─ sending + 1080p + 2m..23m old ──► retry 1 job with sendJob(retry=true) (safe via Idempotency-Key)
   └─ queued > 2m old ──► dispatch 1 job with sendJob(retry=false)
```

- **Allowed video download hosts (default):** `.piapi.ai`, `.beatapi.io`, `.klingai.com`, `.cloudfront.net`, `.amazonaws.com`, `.r2.cloudflarestorage.com`, `.storage.googleapis.com` (overridable via `ALLOWED_VIDEO_HOSTS`).
- **User cancellation:** There is **no** `POST /jobs/:id/cancel` or `DELETE /jobs/:id` endpoint. Once submitted, jobs run to completion even if the user closes the tab. If the **provider** returns `cancelled`/`canceled`, the worker calls `fail_job`.

---

## 7. Complete Model Reference (All 34 Live Models)

> All `estimated_usd` values come directly from each adapter's live BeatAPI/PiAPI pricing formula (rounded to 4 decimals). Multiply or convert to your app's own credit currency in your database/UI.
>
> **Omitted models:** `kling-2.6-motion-control` and `kling-3-motion-control` are intentionally excluded because BeatAPI returns `503 processing_unavailable`.

### 7.1 Kling Family (`worker/adapters/kling.ts` — 4 models)

| Model ID | Provider | Modes | Resolution (default) | Duration (default) | Aspect Ratio (default) | Pricing (USD) |
|---|---|---|---|---|---|---|
| `kling-v4.5-preview` | `beatapi`, `piapi` | `text`, `image`, `frames`, `draft_final` | `480p`, **`1080p`** | BeatAPI: `4–45s` (`5`); PiAPI: `3–45s` (`5`) | `16:9` (def), `9:16`, `1:1`, `4:3`, `3:4`, `21:9` | BeatAPI `480p draft`: **$0.049/s**; BeatAPI `1080p`: **$0.1576/s**; PiAPI `480p std`: **$0.0333/s** |
| `kling-v4` | `beatapi` | `text`, `image`, `frames`, `reference` | **`720p`**, `1080p` | `3–30s` (`5`) | `16:9` (def), `9:16`, `1:1`, `21:9` *(forbidden w/ `images`)* | `720p`: **$0.15/s** (v2v: `$1.44/8s + $0.09/extra ref s + $0.72/video element`); `1080p`: **$0.23/s** (v2v: `$2.24/8s + $0.14/extra ref s + $1.12/video element`) |
| `kling-v4-flash` | `beatapi` | `text`, `image`, `reference` | **`720p`** only | `3–20s` (`5`) | `16:9` (def), `9:16`, `1:1`, `21:9` *(forbidden w/ `images`)* | **$0.0799/s** (v2v: `$0.8568/8s + $0.05355/extra ref s`) |
| `kling-v3` | `beatapi` | `text`, `image`, `frames`, `multi_shots` | `std` (`720p`), **`pro`** (`1080p`) | `3–15s` (`5`) | `16:9` (def), `9:16`, `1:1` | `std`: **$0.11/s**; `pro`: **$0.13/s** |

**Exact Rules & Quirks:**
- **`kling-v4.5-preview`:**
  - **Hybrid routing for `480p`:** If `draft: true` or `provider: "beatapi"` → BeatAPI (requires `draft: true`!). Otherwise defaults to **PiAPI** (`mode: "std"`, omits `generate_audio`).
  - **Draft → Final:** Pass `{ model: "kling-v4.5-preview", draft_task_id: "task_...", resolution: "1080p" }` **without** `prompt`, `images`, `start_image_key`, `end_image_key`, `duration`, `seconds`, `aspect_ratio`, or `generate_audio`. Cannot combine `draft: true` with `draft_task_id`. Estimate billed at `5 × $0.1576` upfront; actual charge matches draft duration on completion.
  - `images`: max `2`. `generate_audio`: boolean (default `true`, ignored on PiAPI).
- **`kling-v4`:**
  - `images`: max `min(10, duration + 1)` keyframes. **Cannot** send `aspect_ratio`, `reference_*`, or `elements` when `images` is present.
  - `reference_images`: 1–10 URLs · `reference_videos`: 1–5 URLs · `reference_audios`: 1–3 URLs.
  - `elements` (max `7`): `{ name, description? (≤100 chars), tag?, element_input_urls (2–4) OR element_input_video_urls (1), element_input_audio_urls? (1) }`.
    - `name`: `^[\p{L}\p{N}_]{1,20}$`, unique case-insensitive, **cannot** match reserved names (`image_N`, `video_N`, `voice_N`, `keyframe_N`, `object_N`, `audio_N`, `first_frame`, `last_frame`).
    - `tag`: `character | animal | prop | costume | scene | effect | others`.
    - Limits: video elements ≤ `3`, `reference_videos + videoElements` ≤ `5`, total `refImages + refVideos + refAudios + elements` ≤ `15`.
  - `keep_original_sound`: boolean, requires `reference_videos`. Audio is always on (`generateAudio: true`).
- **`kling-v4-flash`:**
  - `images`: max `1` (no last frame). **Cannot** combine with `reference_*` or send `aspect_ratio` with `images`.
  - `reference_images`: 1–10 · `reference_videos`: 1–5. **No** `reference_audios` or `elements`.
- **`kling-v3`:**
  - Accepts `720p`/`1080p` aliases mapped to `std`/`pro`.
  - `images`: max `2`.
  - `multi_shots: true`: requires **exactly 1 image**, `multi_prompt` array of `1–5` shots `{ prompt (1–500 chars), duration (int 1–12) }`, and sum of shot durations **must equal `duration`**. `multi_prompt` without `multi_shots: true` is rejected.
  - `elements` (max `3`): `{ name, element_input_urls (1–4), description?, element_input_audio_urls? (1), start_time?, end_time? }`. `start_time` & `end_time` must be sent together (ints, `0–30000 ms`, span `3000–8000 ms`). **If `elements` is omitted, `prompt` cannot contain `@`.**
  - `sound` (alias `generate_audio`): boolean. Defaults to `multiShots`.

---

### 7.2 Seedance Family (`worker/adapters/seedance.ts` — 13 models, BeatAPI)

All Seedance models accept `aspect_ratio` from: `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`. Prompt max `5000` chars. `images` cannot be combined with `reference_*`. `seed` (when allowed): integer `-1..4294967295`.

**A. Pay-Per-Second Models (7) — default `aspect_ratio: "adaptive"`, `maxImages: 2`, `generate_audio` default `true`:**

| Model ID | Resolutions (default) | Duration (def) | Ref Limits (img/vid/aud) | Audio | Extras | Base USD/s (v2v 8s / +ref s) |
|---|---|---|---|---|---|---|
| `seedance-2.6` | **`720p`**, `1080p`, `4K` | `4–30s` (`5`) | 30 / 10 / 10 | optional | `seed`, `task_type` | `720p`: `$0.1963/s` (`$1.885` / `+$0.1175`) · `1080p`: `$0.4846/s` (`$4.6154` / `+$0.2877`) · `4K`: `$0.7817/s` (`$7.7339` / `+$0.4821`) |
| `seedance-2.6-flash` | `480p`, **`720p`**, `1080p` | `4–30s` (`5`) | 10 / 5 / 5 | optional* | `seed`, `task_type` | `480p`: `$0.0394/s` (`$0.3867` / `+$0.0241`) · `720p`: `$0.0816/s` (`$0.7762` / `+$0.0484`) · `1080p`: `$0.1641/s` (`$1.5593` / `+$0.0972`) |
| `seedance-2.5` | `480p`, **`720p`**, `1080p`, `4K` | `4–30s` (`5`) | 30 / 10 / 10 | optional | `seed`, `task_type`, `return_last_frame`, `output_format` (`mp4\|mov`), `draft`, `draft_task_id` | `480p`: `$0.0968/s` (`$0.927` / `+$0.0578`) · `720p`: `$0.1954/s` (`$1.8711` / `+$0.1166`) · `1080p`: `$0.4836/s` (`$4.6109` / `+$0.2874`) · `4K`: `$0.8266/s` (`$8.1393` / `+$0.5074`) |
| `seedance-2.5-flash` | `480p`, **`720p`** | `4–30s` (`5`) | 10 / 5 / 5 | optional* | `seed`, `return_last_frame`, `output_format` | `480p`: `$0.0597/s` (`$0.58` / `+$0.0362`) · `720p`: `$0.1284/s` (`$1.2474` / `+$0.0778`) |
| `seedance-2` | `480p`, **`720p`**, `1080p`, `4K` | `4–15s` (`5`) | 9 / 3 / 3 | optional | `seed`, `return_last_frame` | `480p`: `$0.0636/s` (`$0.618` / `+$0.0385`) · `720p`: `$0.1284/s` (`$1.2474` / `+$0.0778`) · `1080p`: `$0.3203/s` (`$3.1074` / `+$0.1937`) · `4K`: `$0.6532/s` (`$6.4152` / `+$0.3999`) |
| `seedance-2-fast` | `480p`, **`720p`** | `4–15s` (`5`) | 9 / 3 / 3 | optional | `seed`, `return_last_frame` | `480p`: `$0.0512/s` (`$0.4856` / `+$0.0303`) · `720p`: `$0.1033/s` (`$0.9801` / `+$0.0611`) |
| `seedance-2-mini` | `480p`, **`720p`** | `4–15s` (`5`) | 9 / 3 / 3 | **none** *(rejected if sent)* | `seed`, `return_last_frame` | `480p`: `$0.0170/s` (`$0.172` / `+$0.0107`) · `720p`: `$0.0360/s` (`$0.36` / `+$0.0224`) |

*\*`reference_audios` requires at least one `reference_images` or `reference_videos`.*
- **`seedance-2.5` Draft → Final:** `draft: true` requires `resolution: "480p"`. Passing `draft_task_id` only allows `resolution` (`"1080p"` default or `"4K"`), `output_format`, and `return_last_frame`.

**B. Fixed-Price Beta Models (6) — default `aspect_ratio: "16:9"`, NO first/last frame `images` (`maxImages: 0`), audio ALWAYS ON (`generate_audio: false` rejected), `reference_audios` requires visual ref, NO `seed`/`task_type`/`draft`/`return_last_frame`/`output_format`:**

| Model ID | Resolutions (def **`720p`**) | Duration (def `5`) | Ref Limits (img/vid/aud) | Fixed USD per Video (any duration) |
|---|---|---|---|---|
| `seedance-2.6-beta` | `720p`, `1080p`, `4K` | `4–30s` | 30 / 10 / 10 | `720p`: **$4.40** · `1080p`: **$10.86** · `4K`: **$17.52** |
| `seedance-2.6-flash-beta` | `480p`, `720p`, `1080p` | `4–30s` | 10 / 5 / 5 | `480p`: **$0.86** · `720p`: **$1.68** · `1080p`: **$3.37** |
| `seedance-2.5-beta` | `480p`, `720p`, `1080p`, `4K` | `4–30s` | 30 / 10 / 10 | `480p`: **$1.45** · `720p`: **$2.93** · `1080p`: **$7.25** · `4K`: **$12.40** |
| `seedance-2.5-flash-beta` | `480p`, `720p` | `4–30s` | 10 / 5 / 5 | `480p`: **$1.16** · `720p`: **$1.93** |
| `seedance-2-beta` | `480p`, `720p`, `1080p`, `4K` | `4–15s` | 9 / **0** / 3 | `480p`: **$0.74** · `720p`: **$1.03** · `1080p`: **$2.40** · `4K`: **$4.90** *(no `reference_videos`)* |
| `seedance-2-fast-beta` | `480p`, `720p` | `4–15s` | 9 / 3 / 3 | `480p`: **$0.38** · `720p`: **$0.78** |

---

### 7.3 Veo Family (`worker/adapters/veo.ts` — 1 model, BeatAPI)

| Model ID | Modes | Resolution (def) | Duration | Aspect Ratio (def) | `quality` (def) | Fixed 8s USD (incl. audio) |
|---|---|---|---|---|---|---|
| `veo-3.1` | `text`, `image`, `frames`, `reference` | **`720p`**, `1080p`, `4K` | **Fixed 8s** *(sending `duration`/`seconds` is rejected!)* | **`16:9`**, `9:16`, `auto` | **`fast`**, `lite` *(`"quality"` retired 2026-12-12)* | `lite`: `$0.15` / `$0.25` / `$0.75` · `fast`: `$0.30` / `$0.40` / `$0.90` |

- `images`: max `2` · `reference_images`: 1–3 URLs (cannot combine with `images`).
- Optional fields: `enable_translation` (`boolean`), `watermark` (`string`).

---

### 7.4 MiniMax H3 Family (`worker/adapters/minimax.ts` — 5 models, BeatAPI)

All models: `images` max `2` (cannot combine with `reference_*`), prompt max `5000` chars.

| Model ID | Resolutions (def **`768p`**) | Duration (def `5`) | Aspect Ratio | Ref (img/vid/aud) | Seed (`0..4294967295`) | USD/s |
|---|---|---|---|---|---|---|
| `minimax-h3` | `480p`, `768p`, `1080p`, `2K` | `4–30s` (`2K` max `15s`) | optional: `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | 9 / 3 / 3 | No | `$0.02` / `$0.03` / `$0.047` / `$0.05` *(16–30s = **2x**; `reference_videos` = **2x** + extra ref s)* |
| `minimax-h3-fast` | `480p`, `768p`, `1080p`, `2K` | `4–30s` (`2K` max `15s`) | same as above | 9 / 3 / 3 | No | `$0.04` / `$0.06` / `$0.094` / `$0.10` *(16–30s = **2x**; `reference_videos` = **2x** + extra ref s)* |
| `minimax-h3-normal` | `480p`, `768p`, `1080p` | `5–15s` | **`16:9`**, `9:16`, `1:1`, `4:3`, `3:4`, `21:9` | 4 / 1 / **0** | Yes | `$0.0175` / `$0.02` / `$0.025` |
| `minimax-h3-max` | `480p`, `768p`, `1080p` | `5–15s` | **Not accepted** | 0 / 0 / 0 | Yes | `$0.05` / `$0.08` / `$0.16` |
| `minimax-h3-max-turbo` | `480p`, `768p`, `1080p` | `5–15s` | **Not accepted** | 0 / 0 / 0 | Yes | `$0.025` / `$0.04` / `$0.08` |

---

### 7.5 Gemini Omni Family (`worker/adapters/gemini-omni.ts` — 2 models, BeatAPI)

| Model ID | Resolutions (def **`720p`**) | Duration (def `5`) | Aspect Ratio (def **`16:9`**) | Audio | USD/s |
|---|---|---|---|---|---|
| `gemini-omni-1.2-flash` | `720p`, `1080p`, `4K` | `3–15s` | `16:9`, `9:16` | Always on *(rejects `generate_audio` & `reference_audios`)* | `720p`: **$0.049/s** · `1080p`: **$0.0728/s** · `4K`: **$0.1463/s** |
| `gemini-omni-1.1-flash` | `720p`, `1080p`, `4K` | `3–10s` | `16:9`, `9:16` | Always on *(rejects `generate_audio` & `reference_audios`)* | `720p`: **$0.06/s** · `1080p`: **$0.09/s** · `4K`: **$0.18/s** |

- `images`: max `2` (cannot combine with `reference_*`).
- `reference_images`: 1–10 · `reference_videos`: 1–3 (**requires at least 1 `reference_images`**).

---

### 7.6 Wan & HappyWan Family (`worker/adapters/wan.ts` — 5 models, BeatAPI)

| Model ID | Modes | Resolutions (def **`720p`**) | Duration (def `5`) | Aspect Ratio | Frames / Refs | USD |
|---|---|---|---|---|---|---|
| `wan-3.0` | `text`, `image`, `frames`, `reference` | `480p`, `720p`, `1080p` | `2–30s` | **`16:9`**, `9:16`, `1:1`, `4:3`, `3:4` | `images` max 10 · `ref_vid` 1–5 · `ref_aud` 1–5 | `$0.0365` / `$0.073` / `$0.146` per sec *(2x w/ ref video + extra ref s)* |
| `wan-3.0-prime` | `text`, `image`, `frames`, `reference` | `480p`, `720p`, `1080p` | `4–30s` | **`16:9`**, `9:16`, `1:1`, `4:3`, `3:4` | `images` max 10 · `ref_vid` 1–5 · `ref_aud` 1–5 | `$0.0544` / `$0.112` / `$0.224` per sec *(2x w/ ref video)* |
| `happywan` | `text`, `image`, `frames`, `reference`, `edit`, `extend` | `480p`, `720p`, `1080p` | `4–45s` *(omitted/`-1` ok for `edit`)* | optional: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `adaptive` *(needs `ref_vid`)* | `images` max 2 · `ref_img` 1–50 · `ref_vid` 1–10 · `ref_aud` 1–10 *(needs visual ref)* | `$0.0353` / `$0.0706` / `$0.1412` per sec *(v2v: 2x base + extra ref s)* |
| `happywan-prime` | same as `happywan` | `480p`, `720p`, `1080p` | `4–45s` *(omitted/`-1` ok for `edit`)* | same as `happywan` | same as `happywan` | `$0.0529` / `$0.1059` / `$0.2118` per sec *(v2v: `$0.0886`/`$0.1774`/`$0.3547`/s + extra ref s)* |
| `happywan-beta` | `text`, `reference` | `480p`, `720p`, `1080p` | `4–45s` *(480p + ref_vid: `5–45s`)* | **`16:9`**, `9:16`, `1:1`, `4:3`, `3:4`, `21:9` *(no `21:9` at 480p w/ ref_vid)* | **No `images`** · `ref_img` 1–50 · `ref_vid` 1–10 · `ref_aud` 1–10 | **Fixed:** `480p` **$0.95** · `720p` **$1.95** · `1080p` **$3.50** |

- `happywan*` prompt max length: **`20000` chars**. `happywan` & `happywan-prime` accept `seed` (`0..2147483647`), `task_type` (`auto|reference|edit|extend`; `edit`/`extend` require `reference_videos`), and `generate_audio` (default `true`). `happywan-beta` always generates audio (`false` rejected).

---

### 7.7 Other Families (`worker/adapters/others.ts` — 4 models, BeatAPI)

| Model ID | Modes | Resolutions (def) | Duration (def) | Aspect Ratio (def **`16:9`**) | Special Rules | USD |
|---|---|---|---|---|---|---|
| `grok-imagine-video-1.5` | `text`, `image`, `reference` | **`480p`**, `720p`, `1080p` | `1–15s` (`8`) | `1:1`, `16:9`, `9:16`, `3:2`, `2:3`, `auto` | Prompt max **`4096`** chars. `images` max `1`. `reference_images`: 1–7 (`480p`/`720p`), **max `1` at `1080p`**. | `480p`: **$0.025/s** · `720p`: **$0.05/s** · `1080p`: **$0.09/s** |
| `pixverse-v7` | **`reference` only** | `480p`, **`720p`**, `1080p`, `2K` | `4–60s` (`5`) | `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `3:2`, `2:3` | **Requires** at least one `reference_*` (`img` 1–30, `vid` 1–5, `aud` 1–5). **No `images`**. Audio always on (`false` rejected). | `$0.0337` / `$0.0675` / `$0.135` / `$0.2531` per sec *(2x w/ ref video + extra ref s)* |
| `magi-2` | `text`, `image`, `frames`, `reference` | **`1080p`** only | `4–30s` (`5`) | `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9` *(forbidden w/ `images`)* | `images` max `2`. `ref_img` 1–10 · `ref_vid` 1–5 · `ref_aud` 1–5. `seed` (`0..2147483647`). `generate_audio` (def `true`). | **$0.08/s** (every mode, with or without audio) |
| `muse-video-2` | `text`, `reference`, `edit`, `extend` | **`720p`** only | `4–30s` (`10`) | `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | **Cheapest model.** **No `images`**. Total refs ≤ `20` (`img` 1–20, `vid` 1–5, `aud` 1–5). `generate_audio` (def `true`), `audio_prompt` (1–2000 chars, requires audio on), `task_type` (`auto\|reference\|edit\|extend`). Supports **`scenes`** (1–10 items `{ prompt ≤2000, duration 4–30 }`, total ≤ `300s`) **OR** **`keyframes`** (1–20 items `{ timestamp 0–30, prompt ≤2000 }`, not with `extend`) — cannot combine both. | **$0.01/s** (sum of scene durations if `scenes` used) |

---

## 8. Environment Variables, Bindings & Deployment

### Cloudflare Worker (`worker/index.ts`)
| Name | Type | Required | Notes |
|---|---|---|---|
| `SUPABASE_URL` | `plain_text` | Yes | Project REST/Auth URL |
| `SERVICE_KEY` | `secret_text` | Yes | Supabase `service_role` key |
| `SITE_URL` | `secret_text` / `plain_text` | Yes | Exact allowed CORS origin & VerifyTaka `/wallet` redirect base |
| `BEATAPI_KEY` | `secret_text` | Yes | BeatAPI bearer token |
| `PIAPI_KEY` | `secret_text` | For PiAPI 480p | Required for `kling-v4.5-preview` 480p non-draft |
| `VT_SECRET_KEY` | `secret_text` | Yes | VerifyTaka API key |
| `VT_WEBHOOK_SECRET` | `secret_text` | Yes | VerifyTaka HMAC webhook secret |
| `VIDEOS` | `r2_bucket` | Yes | Bound to R2 bucket (`balance` on Worker `e`) |
| `INPUT_SIGNING_SECRET` | `secret_text` | Recommended | Distinct secret for `/inputs/*` signed URLs (falls back to `VT_WEBHOOK_SECRET`) |
| `REQUIRE_WEBHOOK_TIMESTAMP` | `plain_text` | Recommended | Set `"true"` to reject webhooks older than 5 min |
| `API_BASE_URL` | `plain_text` | Recommended | Origin used in signed input URLs (defaults to `https://video.boooqd.com`) |
| `BEATAPI_BASE_URL` | `plain_text` | Optional | `https://api.beatapi.io/v1` (default) or `https://api-asia.beatapi.io/v1` |
| `ALLOWED_VIDEO_HOSTS` | `plain_text` | Optional | Comma-separated host/suffix allowlist override |
| `USE_FAIL_ORDER_RPC` | `plain_text` | Optional | `"true"` to invoke `fail_order` on VerifyTaka errors |

### Deploy Tooling & CLI (`scripts/deploy-worker.ts`)
Required env vars for deploying (or in GitHub repo secrets for `.github/workflows/deploy-worker.yml`):
- `CLOUDFLARE_ACCOUNT_ID` (32-char hex)
- `CLOUDFLARE_API_TOKEN` *(or `CLOUDFLARE_API_KEY` + `CLOUDFLARE_EMAIL`)*
- `CLOUDFLARE_WORKER_NAME` (e.g., `e`)
- `CLOUDFLARE_CRON_SCHEDULE` *(optional, e.g., `*/1 * * * *`)*
- `DEPLOY_ADMIN_KEY` *(for `server.ts` `/api/admin/deploy*` routes only)*

```bash
npm run lint                                    # TypeScript check
npm run build:worker                            # Bundle worker/index.ts -> dist/worker.js
npm run deploy:worker -- --dry-run              # Validate & bundle without touching Cloudflare
npm run deploy:worker                           # Atomic replace (preserves all secrets, vars, R2, crons)
npm run deploy:worker -- --sync-secrets         # Replace + push available env secrets
npm run deploy:worker -- --hard-delete          # Delete old script first (Cloudflare wipes secrets on DELETE!)
```

---

## 9. Required Supabase Tables & RPCs

Your Worker expects these Supabase REST tables and RPC functions to exist:

- **Tables:**
  - `jobs`: `id`, `user_id`, `prompt`, `seconds`, `resolution`, `mode`, `aspect_ratio`, `start_image_key`, `end_image_key`, `generate_audio`, `provider_task_id`, `status`, `status_at`, `video_key`, `cost`, `review_reason`, `last_checked_at`, `created_at` *(plus recommended: `model`, `provider`, `params_json`)*
  - `payment_reviews`: `order_id`, `trx_id`, `amount`, `reason` (unique constraint on `(trx_id, reason)`)
- **RPC Functions:**
  - `hit_job_create(p_user)` → `boolean`
  - `create_job(p_user, p_key, p_prompt, p_seconds, p_res, p_mode, p_aspect_ratio, p_start_image_key, p_end_image_key, p_generate_audio)` → `uuid` *(errors may include `no_balance` or `key_reused`)*
  - `claim_job(p_job)` → `boolean`
  - `set_task(p_job, p_task)` → `void`
  - `fail_job(p_job)` → `void`
  - `finish_job(p_job, p_video_key)` → `void`
  - `claim_running_batch(p_limit)` → `JobRow[]`
  - `hit_topup(p_user)` → `boolean`
  - `create_order(p_user, p_bdt)` → `uuid`
  - `settle_order(p_order, p_trx, p_bdt)` → `void`
  - `fail_order(p_order, p_reason)` → `void` *(optional; called when `USE_FAIL_ORDER_RPC="true"`)*

---

## 10. Current Code Caveats to Know Before Scaling

1. **`create_job` RPC & `poll()` SELECT do not yet persist/reload `model`, `provider`, or `params_json`:** Immediate dispatch (`POST /jobs` → `sendJob`) sends the full normalized model spec, but if a job is delayed in `queued` or retried from `sending` by `poll()`, `sendJob` falls back to `kling-v4.5-preview`. Update both your Supabase schema/RPC and `poll()` SELECTs before enabling high-cost models in production.
2. **Default `API_BASE_URL` is `https://video.boooqd.com`:** Set `API_BASE_URL` on Worker `e` if your Worker serves from a different domain, otherwise signed input frame URLs will point to the wrong host.
3. **Separate secrets & webhook age check:** Set a dedicated `INPUT_SIGNING_SECRET` and `REQUIRE_WEBHOOK_TIMESTAMP="true"` in production.
4. **No browser `<video>` auth header:** Because native `<video src="...">` cannot attach `Authorization: Bearer`, fetch `GET /videos/:id` in JS and bind a Blob URL (or serve via a short-lived signed URL route if you need progressive streaming).
5. **`server.ts` is for local testing/admin deploy:** It uses an in-memory R2 stub and does not run `poll()`. Always deploy `worker/index.ts` to Cloudflare Workers for persistent R2 storage and automated cron polling.
