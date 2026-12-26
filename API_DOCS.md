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
  - `Access-Control-Allow-Methods: GET, POST, DELETE, HEAD, OPTIONS`
  - `Access-Control-Allow-Headers: Authorization, Content-Type, Range, Idempotency-Key, X-Deploy-Key`
  - `Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges`
  - `Vary: Origin`
  - Note: Admin routes (`/api/admin/deploy*`) on `server.ts` do **not** emit CORS headers.
- **UUID format (`STRICT_UUID_RE`):** `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$` (case-insensitive).
- **Idempotency key (`IDEMPOTENCY_KEY_RE`):** `^[A-Za-z0-9_-]{8,64}$` (8–64 chars, letters/digits/`_`/`-`).
- **BeatAPI task ID (`BEATAPI_TASK_ID_RE`):** `^task_[0-9A-Za-z]{32}$`.
- **R2 input key (`INPUT_KEY_RE`):** `^inputs/<user-uuid>/<file-uuid>.(jpg|png|webp|mp4|mov|webm|mp3|wav|ogg|m4a)$`.
- **Public URL validation (`isPublicHttpsUrl`):** External URLs passed in `images`, `reference_images`, `reference_videos`, `reference_audios`, and `elements[].*` **must** be `https://`, contain no username/password, and must not resolve to private/loopback/internal hosts (`localhost`, `0.0.0.0`, `::`, `::1`, `*.localhost`, `*.internal`, `*.local`, `metadata.google.internal`, `127.*`, `10.*`, `169.254.*`, `192.168.*`, `172.16–31.*`, `fc*`, `fd*`, `fe80*`). User-owned typed R2 keys (`inputs/<uid>/<uuid>.<ext>`) are also accepted and signed automatically at send time.
- **Upload media limits:** Image `10 MB` (`jpg|png|webp`), Video `25 MB` (`mp4|mov|webm`), Audio `15 MB` (`mp3|wav|ogg|m4a`). Express raw body parser limit is `28 MB`.
- **Generated video limit:** `100 MB` (`Content-Length` known, overridable via `MAX_VIDEO_MB` between `10` and `500`) or `32 MB` (chunked/unknown `Content-Length`).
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
| `GET /catalog` | None (Public) | — (live BeatAPI catalog, 5-min cache) |
| `POST /jobs/:id/cancel` | Supabase User JWT | `Authorization: Bearer <access_token>` (owner only, BeatAPI queued only) |
| `POST /uploads?target=beatapi` | Deploy Admin Key | `Authorization: Bearer <DEPLOY_ADMIN_KEY>` or `X-Deploy-Key` (relays validated media to BeatAPI `/v1/files`) |
| `POST /webhook/beatapi` | HMAC Header Signature | `x-beatapi-timestamp` + `x-beatapi-signature` (`BEATAPI_WEBHOOK_SECRET`) |
| `GET\|POST\|DELETE /admin/beatapi/*` | Deploy Admin Key | `Authorization: Bearer <DEPLOY_ADMIN_KEY>` or `X-Deploy-Key` |
| `POST /ai/text` (`*-free` models) | Supabase User JWT or Admin Key | Free models open to JWT users (rate-limited); paid models require Admin Key |
| `POST\|GET\|DELETE /ai/*` | Deploy Admin Key | Non-admin callers fail closed (`403 extras_disabled` when flag off, `403 billing_required` when flag on without per-endpoint billing & owner checks) |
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
      "enabled": true,
      "providers": ["beatapi", "piapi"],
      "default_provider": "beatapi",
      "input_modes": ["text", "image", "frames", "draft_final"],
      "requires_topup": true,
      "pricing_note": "BeatAPI: $0.049/s (480p draft), $0.1576/s (1080p). PiAPI: $0.0333/s (480p std).",
      "capabilities": {
        "max_images": 2,
        "draft": true,
        "audio_toggle": true
      }
    }
  ]
}
```

---

### 4.2 `POST /uploads`
Uploads an input image, reference video, or reference audio file to R2 (`inputs/<uid>/<uuid>.<ext>`).

- **Auth:** Supabase Bearer JWT.
- **Accepted Content-Types:**
  1. `multipart/form-data` with field name **`file`**
  2. Raw binary media body (any other `Content-Type`)
- **Format detection:** Verified by **magic bytes** (not filename or MIME header):
  - **Images (`kind: "image"`, max `10 MB`):** JPEG (`FF D8 FF` → `.jpg`, `image/jpeg`), PNG (`89 50 4E 47 0D 0A 1A 0A` → `.png`, `image/png`), WebP (`RIFF....WEBP` → `.webp`, `image/webp`)
  - **Videos (`kind: "video"`, max `25 MB`):** MP4 (`ftyp` → `.mp4`, `video/mp4`), QuickTime MOV (`ftypqt  ` → `.mov`, `video/quicktime`), WebM (`1A 45 DF A3` → `.webm`, `video/webm`)
  - **Audio (`kind: "audio"`, max `15 MB`):** MP3 (`ID3` or MPEG sync → `.mp3`, `audio/mpeg`), WAV (`RIFF....WAVE` → `.wav`, `audio/wav`), OGG (`OggS` → `.ogg`, `audio/ogg`), M4A (`ftypm4a`/`ftypm4b` → `.m4a`, `audio/mp4`)
- **Size limits:** `1` byte up to the per-kind cap above (multipart `Content-Length` rejected above `25 MB + 128 KB`).
- **Per-user rate limit:** Max `20` uploads/minute and `100` uploads/hour per user (in-isolate sliding window).

**Response `200 OK`:**
```json
{
  "key": "inputs/11111111-1111-1111-1111-111111111111/22222222-2222-2222-2222-222222222222.png",
  "url": "https://video.boooqd.com/inputs/1111.../2222....png?exp=1766680000&sig=<64-hex>",
  "mime": "image/png",
  "kind": "image",
  "size": 482910
}
```
> Pass **`key`** in `images`, `start_image_key`, `end_image_key`, `reference_images`, `reference_videos`, `reference_audios`, or `elements[]` when calling `POST /jobs`. (Using `key` keeps ownership verified and lets the Worker re-sign deterministically on retry.)

**Errors:** `401 login`, `429 rate_limited`, `400 missing_file`, `400 empty_file`, `400 unsupported_media_type`, `413 image_too_large` (images > 10 MB), `413 media_too_large` (video > 25 MB, audio > 15 MB, or oversized request).

---

### 4.3 `GET /inputs/:userId/:file` and `HEAD /inputs/:userId/:file`
Serves an uploaded input image, video, or audio file to upstream providers (BeatAPI / PiAPI) using a short-lived HMAC signature.

- **Query parameters:**
  - `exp` *(required)*: Unix timestamp in seconds (`^\d+$`, must be `>= current_time`).
  - `sig` *(required)*: 64-char hex HMAC-SHA256 over `"frame-url:v1:inputs/<uid>/<file>:<exp>"` signed with `INPUT_SIGNING_SECRET` (fallback: `VT_WEBHOOK_SECRET`).
- **Byte-range support:** Single `Range: bytes=...` requests return `206 Partial Content` (or `416 Range Not Satisfiable` with `Content-Range: bytes */<total>`).
- **Response `200 OK`:** Raw media bytes with typed `Content-Type`, `Content-Length`, `Accept-Ranges: bytes`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`.
- **Errors:** `403 expired`, `403 forbidden`, `404 not_found`, `416`.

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
| `aspect_ratio` | `string` | No | Model-dependent enum. **Forbidden** on `minimax-h3-max`, `minimax-h3-max-turbo`, when `images` are sent on `kling-v4`, `kling-v4-flash`, `magi-2`, `grok-imagine-video-1.5`, and `"adaptive"` in text mode on `minimax-h3`/`minimax-h3-fast`. |
| `images` | `string[]` | No | Array of user-owned image R2 keys (`inputs/<uid>/<file>.(jpg\|png\|webp)`) existing in R2, or public `https://` URLs. Cannot be combined with `reference_*` (or `elements` on `kling-v4`). |
| `start_image_key` | `string` | No | Legacy alias for 1st frame R2 key (ignored if `images` is provided). |
| `end_image_key` | `string` | No | Legacy alias for 2nd frame R2 key. **Requires** `start_image_key`. |
| `reference_images` | `string[]` | No | Public `https://` URLs or user-owned image R2 keys (signed at send time). Limits vary by model. On `seedance-2`, `1080p` is forbidden with `reference_images`. |
| `reference_videos` | `string[]` | No | Public `https://` URLs or user-owned video R2 keys (`mp4\|mov\|webm`). Limits vary by model. |
| `reference_audios` | `string[]` | No | Public `https://` URLs or user-owned audio R2 keys (`mp3\|wav\|ogg\|m4a`). Audio-only is rejected on `minimax-h3`/`-fast`, `pixverse-v7`, `happywan*`, `seedance-2`, `seedance-2-fast`, `seedance-2-mini`, `seedance-2.5-flash`, `seedance-2.6-flash`, and all `seedance-*-beta`. |
| `reference_video_seconds` | `number` | No | **Ignored for billing estimates** (adapters enforce conservative max-duration caps for anti-spoofing). |
| `generate_audio` | `boolean` | No | Audio toggle on supported models. Alias on `kling-v3`: `sound`. |
| `seed` | `integer` | No | Only on models supporting seeds (see Section 7). |
| `task_type` | `string` | No | `"auto" \| "reference" \| "edit" \| "extend"` on supported models. `edit` forbids explicit `duration` (except `-1` on `happywan*`) and fixed `aspect_ratio`; `edit`/`extend` require `reference_videos` (and forbid `scenes` on `muse-video-2`); `reference` on `seedance-2.5`/`2.6`/`2.6-flash` requires matching `reference_*` inputs. |
| `draft` | `boolean` | No | Only `kling-v4.5-preview` and `seedance-2.5` (requires `resolution: "480p"`). On `seedance-2.5`, `draft: true` forbids `task_type: "edit" \| "extend"`. |
| `draft_task_id` | `string` | No | Only `kling-v4.5-preview` and `seedance-2.5` (matches `^task_[0-9A-Za-z]{32}$`). Must reference a completed draft owned by the same user and model, created within **7 days**. |
| `elements` | `object[]` | No | Only `kling-v4` and `kling-v3` (different schemas — see Section 7.1). Element URL arrays accept public `https://` URLs or user-owned typed R2 keys. |
| `multi_shots` / `multi_prompt` | `boolean` / `object[]` | No | Only `kling-v3`. |
| `keep_original_sound` | `boolean` | No | Only `kling-v4` (requires `reference_videos` — rejected even when `false` if no `reference_videos`). |
| `quality` / `enable_translation` / `watermark` | `string` / `boolean` / `string` | No | Only `veo-3.1`. |
| `return_last_frame` / `output_format` | `boolean` / `"mp4" \| "mov"` | No | Only supported `seedance-*` models (`output_format` on `seedance-2.5` and `seedance-2.5-flash` only). |
| `scenes` / `keyframes` / `audio_prompt` | `object[]` / `object[]` / `string` | No | Only `muse-video-2`. |

> **R2 Keys & Legacy Columns:** `p_start_image_key` / `p_end_image_key` passed to `create_job` store **image** R2 keys only (never video/audio keys). Video/audio keys are resolved and HMAC-signed from `params_json` at send time.

**Response `200 OK`:**
```json
{
  "id": "33333333-3333-3333-3333-333333333333",
  "model": "kling-v4.5-preview",
  "provider": "beatapi",
  "estimated_usd": 0.788,
  "cost": 100
}
```
> `cost` is included when `ENABLE_MULTI_MODEL_RPC === "true"` (computed as `ceil(estimated_usd * CREDITS_PER_USD)`).

**Errors:** `401 login`, `429 rate_limited`, `400 input`, `400 unsupported_model`, `403 model_disabled`, `400 invalid_draft`, `400 invalid_image_key`, `400 image_not_found`, `400 no_balance`, `400 key_reused`, `400 invalid_cost`, `500 pricing_config`, `500 provider_config`, `500 server`.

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
  "review": false,
  "model": "seedance-2.5",
  "provider": "beatapi",
  "draft_task_id": null,
  "last_frame_key": "inputs/11111111-1111-1111-1111-111111111111/33333333-3333-3333-3333-333333333333.jpg"
}
```
- `review: true` means `review_reason` is non-null in the database (internal reason string is intentionally hidden from end users).
- When `ENABLE_MULTI_MODEL_RPC === "true"`, the response also includes `model`, `provider`, `draft_task_id` (populated only when the job is a completed draft), and `last_frame_key` (only when `return_last_frame: true` was requested; populated once saved from BeatAPI `output.media[]`).
- **Possible `status` values:** `queued`, `sending`, `running`, `done`, `failed` *(exact labels depend on your Supabase RPCs).*

**Errors:** `400 invalid_id`, `401 login`, `404 not_found`.

---

### 4.6 `GET /videos/:id` and `HEAD /videos/:id`
Streams the finished MP4 (or MOV when `output_format: "mov"` was requested) from R2 for the authenticated owner.

- Requires `job.status === "done"` and `job.video_key` starting with `<uid>/`.
- Supports **single byte-range** requests (`Range: bytes=start-end`, `bytes=start-`, `bytes=-suffix`).
  - Returns **`206 Partial Content`** with `Content-Range: bytes <start>-<end>/<total>`.
  - Returns **`416 Range Not Satisfiable`** with `Content-Range: bytes */<total>` for invalid ranges.
- **Response Headers:** `Content-Type: video/mp4` (or `video/quicktime` for `.mov`), `Cache-Control: private, no-store`, `Accept-Ranges: bytes`, `Content-Disposition: inline; filename="video.mp4"` (or `"video.mov"`), `X-Content-Type-Options: nosniff`, `Content-Length`.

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

### 4.10 Additional BeatAPI Platform & Extra API Routes

- **`GET /models?live=true`:** Merges live BeatAPI `availability`, `availability_checked_at`, `contract_version`, `requires_topup`, and `live_pricing[]` (5-min cache; graceful fallback if upstream is unreachable). Default `GET /models` remains unchanged and instant.
- **`GET /catalog`:** Public read-only BeatAPI catalog (`media_type=video|image|audio`, or full summary of video, image, audio, workflows, text models incl. `-free`, effects; add `?pricing=true` to include live pricing groups).
- **`POST /webhook/beatapi`:** Verifies `x-beatapi-signature` (64-char hex HMAC-SHA256 over `${x-beatapi-timestamp}.${rawBody}` with `BEATAPI_WEBHOOK_SECRET`), rejects timestamps outside 300s, deduplicates settled event `id`s, logs BeatAPI `usage.*` (`credits_reserved`, `credits_charged`, `credits_settled`, `credits_refunded`, `billable_duration_seconds`), streams video/MOV + optional last frame to R2, and calls `finish_job`/`fail_job`. Configure `BEATAPI_CALLBACK_URL` to auto-attach `callback_url` to BeatAPI tasks only (never PiAPI).
- **`POST /jobs/:id/cancel`:** Cancels a queued BeatAPI task owned by the caller via `POST /v1/tasks/{task_id}/cancel`. Returns `200` + calls `fail_job` (refund path) on success, `409 task_not_queued` if already running/finished, `404 not_found` for wrong owner, or `400 cancel_unsupported` for PiAPI jobs.
- **`POST /uploads?target=beatapi`:** Admin-only (`DEPLOY_ADMIN_KEY`; `503 admin_disabled` if unset) relay to BeatAPI `POST /v1/files` (checks `Content-Length` upfront, requires recognized media magic bytes; video up to `100 MB`, other media up to `50 MB`, retained ≥72h; Express wrapper raw limit is `28 MB` locally).
- **`/admin/beatapi/*` (`DEPLOY_ADMIN_KEY` required; `503 admin_disabled` if unset):**
  - `GET /admin/beatapi/usage?period=24h|7d|30d|all`
  - `GET /admin/beatapi/account`
  - `GET /admin/beatapi/tasks` (`status`, `model`, `created_after`, `created_before`, `cursor`, `limit` 1–100)
  - `GET /admin/beatapi/tasks/:taskId`
  - `POST /admin/beatapi/tasks/:taskId/cancel`
  - `GET /admin/beatapi/webhooks/secret`
  - `GET /admin/beatapi/webhooks`, `POST /admin/beatapi/webhooks` (`url` public HTTPS ≤2048 chars), `DELETE /admin/beatapi/webhooks/:id`
- **`/ai/*` (admin-only `DEPLOY_ADMIN_KEY` for paid routes and realtime sessions; `*-free` text models open to JWT users with rate limiting; non-admin callers get `403 extras_disabled` when flag off or `403 billing_required` when flag on without billing & ownership checks):**
  - `POST /ai/moderations` → `/v1/moderations` (string or array with ≤4 public HTTPS `image_url` items)
  - `POST /ai/decisions` → `/v1/decisions` (`jev-1.14` / `jev-1.13` only; blocks retired `*-free`; question types `noul|choice|score|box`; optional `images` 1–10 HTTPS URLs)
  - `POST /ai/text` → `/v1/chat/completions` (non-admin allowlist: `glm-5.3-flash-free`, `deepseek-v4.1-flash-free`, `hy4.1-flash-free`, `kimi-k3.2-flash-free`; `stream=true` blocked)
  - `POST /ai/images/tasks` → `/v1/images/tasks` (forwards `Idempotency-Key`, attaches `callback_url` if unset)
  - `POST /ai/audios/tasks` → `/v1/audios/tasks` (forwards `Idempotency-Key`, attaches `callback_url` if unset)
  - `POST /ai/workflows/ecommerce-video/tasks` (`images` 1–7 HTTPS URLs, `duration` int `10..60`)
  - `POST /ai/workflows/music-video/tasks` (`audio_url` HTTPS URL, optional `images` 1–20)
  - `POST /ai/workflows/video-analysis/tasks` (`video_url` HTTPS URL, `prompt` non-empty)
  - `POST /ai/effects/tasks` → `/v1/effects/tasks`
  - `POST /ai/realtime/sessions` (`max_duration_seconds`: `15|60|300`, `allowed_origins`: 1–10 exact origins)
  - `GET|DELETE /ai/realtime/sessions/:id`

---

## 5. Complete Error Code Reference

Every error response uses JSON: `{ "error": "<code>" }` (and validation errors on `POST /jobs` include `"message": "<detail>"`).

| HTTP | `error` | Where | Meaning |
|---|---|---|---|
| `400` | `input` | `POST /jobs` | Validation failed — read `message` for the exact field/rule. |
| `400` | `unsupported_model` | `POST /jobs` | Unknown `model` ID. |
| `400` | `invalid_draft` | `POST /jobs` | `draft_task_id` is not a completed draft owned by the same user/model, or is older than 7 days. |
| `400` | `invalid_image_key` | `POST /jobs` | R2 key does not belong to the authenticated user. |
| `400` | `image_not_found` | `POST /jobs` | R2 key does not exist in `VIDEOS` bucket. |
| `400` | `no_balance` | `POST /jobs` | Insufficient user credit balance (`create_job` RPC). |
| `400` | `key_reused` | `POST /jobs` | Idempotency `key` was already used (`create_job` RPC). |
| `400` | `invalid_cost` | `POST /jobs` | Invalid credit cost rejected by `create_job` RPC. |
| `400` | `invalid_id` | `GET /jobs/:id`, `/videos/:id` | `:id` is not a valid UUID. |
| `400` | `missing_file` / `empty_file` / `unsupported_media_type` | `POST /uploads` | Missing, empty, or unsupported image/video/audio format. |
| `400` | `amount` | `POST /topup` | Not an integer between `50` and `50000`. |
| `400` | `invalid_json` / `invalid_payload` / `invalid_fields` | `POST /webhook/verifytaka` | Malformed webhook body or invalid order/trx/amount. |
| `401` | `login` | Auth routes | Missing, malformed, or invalid Supabase JWT. |
| `401` | `signature` / `missing_timestamp` / `stale_timestamp` | `POST /webhook/verifytaka` | Webhook HMAC or timestamp check failed. |
| `401` | `unauthorized` | `/api/admin/deploy*` | Missing or invalid `DEPLOY_ADMIN_KEY`. |
| `403` | `model_disabled` | `POST /jobs` | Model requires `ENABLE_MULTI_MODEL_RPC=true` & `ALLOW_ALL_MODELS=true`. |
| `403` | `expired` / `forbidden` | `GET /inputs/:uid/:file` | Signed media URL expired or HMAC mismatch. |
| `404` | `not_found` | Any | Unknown route, missing job, or missing input file. |
| `404` | `not_ready` | `GET /videos/:id` | Job not `done` or video missing in R2. |
| `413` | `image_too_large` / `media_too_large` | `POST /uploads` | Image > `10 MB`, video > `25 MB`, audio > `15 MB`, or request exceeds cap. |
| `416` | *(empty body)* | `GET /inputs/:uid/:file`, `/videos/:id` | Invalid byte `Range` header. |
| `429` | `rate_limited` | `POST /jobs`, `POST /topup` | Per-user RPC rate limit exceeded. |
| `500` | `pricing_config` / `provider_config` | `POST /jobs` | Missing/invalid `CREDITS_PER_USD`, `PIAPI_KEY`, or `BEATAPI_KEY`. |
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
   │        - Success ──► stream to R2 (<uid>/<job-id>.mp4 or .mov)
   │                    ──► if return_last_frame & BeatAPI output.media[] has type:"image", save to inputs/<uid>/<job-id>.(jpg|png|webp)
   │                    ──► finish_job RPC (status="done")
   ├─ sending + BeatAPI-only (provider=eq.beatapi when ENABLE_MULTI_MODEL_RPC=true; else resolution=eq.1080p) + 2m..23m old
   │    ──► retry 1 job with sendJob(retry=true) (safe via Idempotency-Key; never retries PiAPI)
   └─ queued > 2m old ──► dispatch 1 job with sendJob(retry=false) (reloads model,provider,params_json when ENABLE_MULTI_MODEL_RPC=true)
```

- **Allowed video/last-frame download hosts (default):** `.piapi.ai`, `.theapi.app`, `.beatapi.io`, `.klingai.com`, `.cloudfront.net`, `.amazonaws.com`, `.r2.cloudflarestorage.com`, `.storage.googleapis.com` (overridable via `ALLOWED_VIDEO_HOSTS`).
- **User cancellation:** Queued BeatAPI tasks can be cancelled via `POST /jobs/:id/cancel` (which calls `fail_job` to refund on `200`). Once a BeatAPI task leaves the queue (`409 task_not_queued`), or for PiAPI jobs (`400 cancel_unsupported`), it runs to completion even if the user closes the tab. If the **provider** returns `cancelled`/`canceled`, the worker calls `fail_job`.

---

## 7. Complete Model Reference (All 34 Live Models)

> All `estimated_usd` values come directly from each adapter's live BeatAPI/PiAPI pricing formula (rounded to 4 decimals). Multiply or convert to your app's own credit currency in your database/UI.
>
> **Retired models excluded (`410 model_retired`):** `kling-2.6-motion-control`, `kling-3-motion-control`, `happyhorse-1.0`, `happyhorse-1.1`, and `magi-2-beta` are intentionally excluded per BeatAPI's live official documentation.
>
> **Strict BeatAPI doc parity:** Undocumented parameters (`negative_prompt`, `camera_control`, `prompt_optimizer`, `shot_type`, `style`, and `seed` on Veo/Gemini Omni/PixVerse) are not accepted or forwarded. `callback_url` is managed server-side (polling via Worker cron).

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
  - `keep_original_sound`: boolean, requires `reference_videos` (rejected even when `false` if `reference_videos` is absent). Audio is always on (`generateAudio: true`).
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
- **`seedance-2.5` Draft → Final:** `draft: true` requires `resolution: "480p"` and forbids `task_type: "edit" | "extend"`. Passing `draft_task_id` only allows `resolution` (`"1080p"` default or `"4K"`), `output_format` (`"mp4" | "mov"`), and `return_last_frame` (last frame image extracted from BeatAPI `output.media[]` where `type === "image"`). Drafts must be completed within **7 days**.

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

- `images`: max `2` · `reference_images`: 1–3 URLs/keys (cannot combine with `images`). `aspect_ratio: "auto"` is rejected when `reference_images` is present (use `"16:9"` or `"9:16"`).
- Optional fields: `enable_translation` (`boolean`), `watermark` (`string`). No `duration` or `seed`.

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
| `gemini-omni-1.2-flash` | `720p`, `1080p`, `4K` | `3–15s` | `16:9`, `9:16` | Always on *(rejects `generate_audio` & `reference_audios`)* | `720p`: **$0.021/s** · `1080p`: **$0.0312/s** · `4K`: **$0.0627/s** |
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
| `muse-video-2` | `text`, `reference`, `edit`, `extend` | **`720p`** only | `4–30s` (`10`) | `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16` | **Cheapest model.** **No `images`**. Total refs ≤ `20` (`img` 1–20, `vid` 1–5, `aud` 1–5). `generate_audio` (def `true`), `audio_prompt` (1–2000 chars, requires audio on), `task_type` (`auto\|reference\|edit\|extend`). Supports **`scenes`** (1–10 items `{ prompt ≤2000, duration 4–30 }`, total ≤ `300s`) **OR** **`keyframes`** (1–20 items `{ timestamp 0..duration, prompt ≤2000 }`, not with `extend`) — cannot combine both. | **$0.01/s** (sum of scene durations if `scenes` used) |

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
| `ENABLE_MULTI_MODEL_RPC` | `plain_text` | For 34 models | `"true"` after applying `supabase/migrations/20261224_multi_model_billing.sql` to persist/reload `model`, `provider`, `params_json`, `cost`, and `last_frame_key` |
| `ALLOW_ALL_MODELS` | `plain_text` | For 34 models | `"true"` (together with `ENABLE_MULTI_MODEL_RPC="true"`) to unlock all 34 live models instead of `kling-v4.5-preview` only |
| `CREDITS_PER_USD` | `plain_text` | With multi-model RPC | Number between `120000` and `500000` used to compute `cost = ceil(estimated_usd * CREDITS_PER_USD)` |
| `MAX_VIDEO_MB` | `plain_text` | Optional | Overrides known-`Content-Length` generated video cap (`10`–`500` MB; default `100` MB) |
| `BEATAPI_WEBHOOK_SECRET` | `secret_text` | For webhooks | HMAC-SHA256 secret used to verify `POST /webhook/beatapi` |
| `BEATAPI_CALLBACK_URL` | `plain_text` | For webhooks | Public HTTPS URL attached as `callback_url` on BeatAPI tasks only (never PiAPI) |
| `ENABLE_BEATAPI_EXTRAS` | `plain_text` | Optional | `"true"` to unlock paid `/ai/*` BeatAPI routes for authenticated users (default fail-closed) |
| `DEPLOY_ADMIN_KEY` | `secret_text` | For admin ops | Protects `/admin/beatapi/*`, paid `/ai/*` bypass, and `server.ts` `/api/admin/deploy*` |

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

The complete baseline PostgreSQL/Supabase schema and payment-safe RPC definitions live in **`supabase/schema.sql`** (tested on real PostgreSQL via `npm run test:db`). Compare live databases against `supabase/schema.sql` before applying `supabase/migrations/20261224_multi_model_billing.sql` (follow `supabase/CUTOVER.md`).

- **Tables:**
  - `wallets`: `user_id`, `balance`, `updated_at`
  - `orders`: `id`, `user_id`, `bdt`, `credits`, `status`, `trx_id` (unique), `failure_reason`, `created_at`, `settled_at`
  - `payment_reviews`: `id`, `order_id`, `trx_id`, `amount`, `reason`, `created_at` (unique constraint on `(trx_id, reason)`)
  - `jobs`: `id`, `user_id`, `idem_key`, `prompt`, `seconds`, `resolution`, `mode`, `aspect_ratio`, `start_image_key`, `end_image_key`, `generate_audio`, `provider_task_id`, `status`, `status_at`, `video_key`, `cost`, `review_reason`, `last_checked_at`, `created_at`, `model`, `provider`, `params_json`, `estimated_usd`
  - `ledger`: `id`, `user_id`, `job_id`, `order_id`, `amount`, `reason`, `created_at` (partial unique indexes guarantee one `topup`/order, one `job_debit`/job, one `job_refund`/job)
  - `rate_limits`: `user_id`, `bucket`, `window_start`, `hits`
  - `realtime_sessions`: `session_id`, `user_id`, `max_duration_seconds`, `created_at` (owner-binding table for future per-user realtime session access)
- **RPC Functions (`service_role` only, `SECURITY DEFINER`, fixed `search_path`):**
  - `hit_job_create(p_user)` → `boolean`
  - `hit_topup(p_user)` → `boolean`
  - `create_order(p_user, p_bdt)` → `uuid`
  - `settle_order(p_order, p_trx, p_bdt)` → `boolean`
  - `fail_order(p_order, p_reason)` → `boolean`
  - `create_job(...)` → `uuid` (15-arg multi-model signature)
  - `claim_job(p_job)` → `boolean`
  - `set_task(p_job, p_task)` → `boolean`
  - `claim_running_batch(p_limit)` → `JobRow[]`
  - `fail_job(p_job)` → `boolean`
  - `finish_job(p_job, p_video_key)` → `boolean`

---

## 10. Current Code Caveats to Know Before Scaling

1. **Multi-model persistence requires `ENABLE_MULTI_MODEL_RPC="true"`:** Keep it off until your live Supabase DB schema supports multi-model RPCs and `CREDITS_PER_USD` is set within `120000..500000`. Do **not** run `supabase/schema.sql` or `supabase/migrations/20261224_multi_model_billing.sql` against the live DB that already has `flag_double_payment_and_harden_grants`.
2. **Default `API_BASE_URL` is `https://video.boooqd.com`:** Set `API_BASE_URL` on Worker `e` if your Worker serves from a different domain, otherwise signed input frame URLs will point to the wrong host.
3. **Separate secrets & webhook age check:** Set a dedicated `INPUT_SIGNING_SECRET` and `REQUIRE_WEBHOOK_TIMESTAMP="true"` in production.
4. **No browser `<video>` auth header:** Because native `<video src="...">` cannot attach `Authorization: Bearer`, fetch `GET /videos/:id` in JS and bind a Blob URL (or serve via a short-lived signed URL route if you need progressive streaming).
5. **`server.ts` is blocked in production:** It uses an in-memory R2 stub and does not run `poll()`, and refuses to boot when `NODE_ENV=production` (unless `ALLOW_IN_MEMORY_STORAGE=true` is explicitly set for non-persistent testing). Always deploy `worker/index.ts` to Cloudflare Workers for persistent R2 storage and automated cron polling.

---

## 11. Reusable Developer API Platform (`/v1/*`), OpenAPI 3.1 & TypeScript SDK

Every core capability is also exposed under `/v1/*` with `X-Request-Id` correlation, `X-API-Version: 2026-12-25`, bounded pagination, strict query allowlists, and `Idempotency-Key` header support. All legacy unversioned paths remain 100% compatible.

### New `/v1/*` Endpoints
| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /v1/health` *(alias: `/health`)* | Public | Liveness, model count (`34`), families, and non-secret feature flags |
| `GET /v1/openapi.json` *(alias: `/openapi.json`)* | Public | Dynamic **OpenAPI 3.1** JSON specification generated directly from the model registry |
| `GET /v1/docs` *(alias: `/v1`)* | Public | Structured JSON route directory & auth quickstart |
| `GET /v1/models/:id` | Public | Single-model metadata, modes, capabilities, providers, optional `?live=true` |
| `GET /v1/showcase` | Public | Paginated public showcase videos (`limit`, `offset`) |
| `POST /v1/jobs/estimate` | Public *(JWT optional for draft lookup)* | Dry-run validation & cost quote (`estimated_usd`, `cost_credits`, `estimated_bdt`) — **zero debit, zero DB write** |
| `GET /v1/me` | Supabase JWT | Current user bootstrap (`user_id` + wallet summary) |
| `GET /v1/wallet` | Supabase JWT | Current user credit balance (`1 BDT = 1,000 credits`) |
| `GET /v1/ledger` | Supabase JWT | Paginated wallet ledger (`limit`, `offset`, `reason`: `topup\|job\|refund\|admin\|usage_refund`) |
| `GET /v1/orders` | Supabase JWT | Paginated top-up orders (`limit`, `offset`, `status`: `pending\|paid\|failed`) |
| `GET /v1/jobs` | Supabase JWT | Paginated user jobs (`limit`, `offset`, `status`, `model`) including reconciliation fields |
| `POST /v1/jobs` | Supabase JWT | Accepts `Idempotency-Key` HTTP header **or** `body.key` |

All other routes (`/models`, `/catalog`, `/topup`, `/uploads`, `/jobs/:id`, `/jobs/:id/cancel`, `/videos/:id`, `/admin/beatapi/*`, `/ai/*`) also work under `/v1/*`.

### Zero-Dependency TypeScript SDK (`sdk/client.ts`)
```ts
import { createVideoApiClient, VideoApiError } from './sdk/client.ts';

const api = createVideoApiClient({
  baseUrl: 'https://e.pasamaraooo49.workers.dev',
  getToken: () => supabaseSession?.access_token,
});

// Dry-run validate & quote before debiting
const quote = await api.estimateJob({
  model: 'kling-v4',
  prompt: 'Aerial sunrise over tea gardens',
  duration: 5,
  resolution: '720p',
});

// Create with automatic Idempotency-Key header & poll until ready
const created = await api.createJob({
  model: 'kling-v4',
  prompt: 'Aerial sunrise over tea gardens',
  duration: 5,
  resolution: '720p',
});
const done = await api.waitForJob(created.id, { intervalMs: 5000 });
```

---

## 12. Unified Dynamic Engine (Image, Audio, Text) & Developer API Keys

This additive layer expands the platform from 34 video models to all **140+ live models** using BeatAPI's live JSON Schemas (`input_schema`) and live USD pricing — with zero manual adapter duplication — plus scoped, revocable developer API keys (`vk_live_...`).

### Feature Flags (Fail-Closed by Default)
1. Run `supabase/migrations/20261226_dynamic_platform.sql` on your Supabase database (strictly additive; preserves all existing tables, data, and RPCs).
2. Set in environment variables:
   - `ENABLE_DYNAMIC_GENERATIONS="true"` — enables billed `image`, `audio`, and paid `text` on `/v1/generations` (and `/v1/assets/:id`).
   - `ENABLE_API_KEYS="true"` — enables `/v1/keys` and `X-API-Key: vk_live_...` / `Authorization: Bearer vk_live_...` authentication.
   - `MIN_TOPUP_BDT="200"` *(optional; defaults to `50`)* — raises minimum new checkout amount while keeping in-flight pending orders valid on webhook settlement.

### New Endpoints
| Method & Path | Auth | Purpose |
|---|---|---|
| `GET /v1/catalog/all` | Public | Unified catalog across Video (`34`), Image (`35`), Audio (`8`), Text (`63`), and Workflows (`3`). Supports `?category=` & `?include_schema=true`. |
| `GET /v1/catalog/:category/:id` | Public | Live JSON Schema & BDT/credit pricing specs for any model in `video\|image\|audio\|text`. |
| `POST /v1/generations/estimate` | Public *(JWT optional)* | Unified dry-run validator & cost quote across all 4 categories (zero debit). |
| `POST /v1/generations` | JWT or API key (`generate`) | Billed `image`, `audio`, or `text` generation with atomic reserve, exact usage refund, and `Idempotency-Key` support. `*-free` text models run at `0` credits. |
| `GET /v1/generations` | JWT or API key (`read`) | Paginated user generations (`?category=&status=`). |
| `GET /v1/generations/:id` | JWT or API key (`read`) | Status & output (refreshes running async BeatAPI tasks with an 8s cooldown). |
| `POST /v1/generations/:id/cancel` | JWT or API key (`generate`) | Cancel a queued async image/audio generation & refund 100%. |
| `GET /v1/assets/:id` | JWT or API key (`read`) | Owner-only image/audio output stream (R2 primary, allowlisted CDN fallback). |
| `POST /v1/keys` | **JWT session only** | Create a scoped `vk_live_...` key (`generate`, `read`, `billing`; raw key shown once). |
| `GET /v1/keys` | **JWT session only** | List API key metadata (hashes & raw secrets are never returned). |
| `DELETE /v1/keys/:id` | **JWT session only** | Revoke an API key immediately. |

