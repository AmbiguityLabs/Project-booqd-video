# BeatAPI Video API

Copy page

On this pageChoose a model by task (#choose-a-model-by-task)Model names (#model-names)Retired models (#retired-models)Not available right now (#not-available-right-now)List available models (#list-available-models)Shared create contract (#shared-create-contract)Shared errors (#shared-errors)

Create one asynchronous video generation task with a stable BeatAPI model ID.

| Model | Input modes | Required fields | Main controls |

| minimax-h3 | Text, first/last frames, visual references; the standard lane | model , prompt | 4–30s (2K up to 15s); 480p/768p/1080p/2K; 16–30s bill at twice the per-second rate |

| minimax-h3-fast | The same model and inputs on the priority lane | model , prompt | Same limits as minimax-h3 , at twice its per-second rate |

| minimax-h3-normal | Slower, lower-priced text, frames, or visual references | model , prompt | 5–15s; 480p/768p/1080p; native audio, no audio input |

| grok-imagine-video-1.5 | Text, first frame, up to seven reference images | model , prompt | 1–15s, 480p/720p/1080p; 1080p accepts at most one image |

| seedance-2 | Text, first/last frames, multimodal references | model , prompt | 4–15s, up to 4K, generated audio |

| seedance-2-fast | Text, first/last frames, multimodal references | model , prompt | 4–15s, 480p/720p, generated audio |

| seedance-2-mini | Text, first/last frames, multimodal references | model , prompt | 4–15s, 480p/720p, no generate_audio field |

| veo-3.1 | Text, first/last frames, reference images | model , prompt | No duration field; quality fast (default) or lite; 720p/1080p/4K |

| seedance-2.5 | Text, first/last frames, larger multimodal reference sets | model , prompt (none with draft_task_id ) | 4–30s, 480p/720p/1080p/4K, generated audio and seed; 480p drafts that turn into a 1080p or 4K final |

| seedance-2.5-flash | Text, first/last frames, reference images, videos and audio; no editing or extending | model , prompt | 4–30s, 480p/720p, generated audio and seed |

| seedance-2.6 | Text, first/last frames, larger multimodal reference sets; edit or extend a video ( task_type ) | model , prompt | 4–30s, 720p/1080p/4K, generated audio and seed; limited-time 20% launch discount |

| seedance-2.6-flash | Text, first/last frames, reference images, videos and audio; edit or extend a video ( task_type ) | model , prompt | 4–30s, 480p/720p/1080p, generated audio and seed; limited-time launch discount up to 25% |

| kling-v3 | Text, first/last frames, multi-shot, reusable elements | model , prompt | 3–15s, std (720p) or pro (1080p), optional sound |

| kling-v4 | Text, frames in time order, reference images, videos and voices, named elements | model , prompt | 3–30s, 720p/1080p, audio always generated |

| kling-v4-flash | Text, a first frame, reference images and videos | model , prompt | 3–20s, 720p only, audio always generated |

| kling-v4.5-preview | Text, first/last frames; 480p drafts that turn into the 1080p final (preview model) | model , prompt (none with draft_task_id ) | 4–45s, 1080p (480p drafts), generated audio |

| happywan | Text, first/last frames, reference images, videos and audio; edit or extend a video | model , prompt | 4–45s, 480p/720p/1080p, generated audio and seed |

| happywan-prime | The faster version of HappyWan: same inputs and limits | model , prompt | 4–45s, 480p/720p/1080p, generated audio and seed |

| pixverse-v7 | Reference images, videos and audio only; no text-only video and no frames | model , prompt , one reference_* array | 4–60s, 480p/720p/1080p/2K, generated audio |

| muse-video-2 | Text or up to 10 reference images; no frames, reference videos or audio | model , prompt | 4–30s, 720p only, six aspect ratios (21:9 to 9:16), audio always generated |

| happywan-beta | The per-call HappyWan: text or references only, one fixed price per video, slower (5–30 minutes) | model , prompt | 4–45s, 480p/720p/1080p, always with sound |

| wan-3.0 | Text, first/last frames, reference videos and audio | model , prompt | 2–30s, 480p/720p/1080p |

| wan-3.0-prime | Same inputs as Wan 3.0 under its own model ID and price | model , prompt | 4–30s, 480p/720p/1080p |

| gemini-omni-1.1-flash | Text, first/last frames, reference images with optional reference videos | model , prompt | 3–10s, 720p/1080p/4K, sound always generated |

| gemini-omni-1.2-flash | Text, first/last frames, reference images with optional reference videos | model , prompt | 3–15s, 720p/1080p/4K, sound always generated |

| minimax-h3-max | Text, first frame, first and last frames | model , prompt | 5–15s, 480p/768p/1080p, seed |

| minimax-h3-max-turbo | Same contract as H3 Max | model , prompt | 5–15s, 480p/768p/1080p, half the per-second rate |

| magi-2 | Text, first and last frames, reference images, videos and audio | model , prompt | 4–30s, 1080p only, generated audio and seed |

| seedance-2-beta | Text, reference images and audio; one fixed price per video by resolution | model , prompt | 4–15s, 480p–4K, always with audio |

| seedance-2-fast-beta | Text, reference images, videos and audio; one fixed price per video by resolution | model , prompt | 4–15s, 480p/720p, always with audio |

| seedance-2.5-beta | Text, reference images, videos and audio; one fixed price per video by resolution | model , prompt | 4–30s, 480p–4K, always with audio |

| seedance-2.5-flash-beta | Text, reference images, videos and audio; one fixed price per video by resolution | model , prompt | 4–30s, 480p/720p, always with audio |

| seedance-2.6-beta | Text, reference images, videos and audio; one fixed price per video by resolution | model , prompt | 4–30s, 720p/1080p/4K, always with audio |

| seedance-2.6-flash-beta | Text, reference images, videos and audio; one fixed price per video by resolution | model , prompt | 4–30s, 480p/720p/1080p, always with audio |

Open the matching model page for every field, default, enum, combination rule, request example, response, and error behavior.

## Choose a model by task#

Find the task, send the fields in the second column, and pick one of the models in the third. The last column is the highest resolution and the longest clip among the models in that row; the table above gives each model's own limits.

| Task | Fields to send | Models | Highest resolution and longest clip |

| Text to video | model , prompt | All models above except pixverse-v7 | 4K, 45 s |

| First frame | model , prompt , images (1 link) | All models above except pixverse-v7 , muse-video-2 , happywan-beta , seedance-2-beta , seedance-2-fast-beta , seedance-2.5-beta , seedance-2.5-flash-beta , seedance-2.6-beta and seedance-2.6-flash-beta , which take no images | 4K, 45 s |

| First and last frame | model , prompt , images (2 links) | All models above except grok-imagine-video-1.5 , kling-v4-flash , pixverse-v7 , muse-video-2 , happywan-beta , seedance-2-beta , seedance-2-fast-beta , seedance-2.5-beta , seedance-2.5-flash-beta , seedance-2.6-beta and seedance-2.6-flash-beta | 4K, 45 s |

| Reference images | model , prompt , reference_images | minimax-h3 , minimax-h3-fast , minimax-h3-normal , grok-imagine-video-1.5 , seedance-2 , seedance-2-fast , seedance-2-mini , veo-3.1 , seedance-2.5 , seedance-2.5-flash , seedance-2.6 , seedance-2.6-flash , seedance-2-beta , seedance-2-fast-beta , seedance-2.5-beta , seedance-2.5-flash-beta , seedance-2.6-beta , seedance-2.6-flash-beta , kling-v4 , kling-v4-flash , gemini-omni-1.1-flash , gemini-omni-1.2-flash , magi-2 , happywan , happywan-prime , pixverse-v7 , happywan-beta , muse-video-2 | 4K, 60 s |

| Reference videos for motion, camera work or content | model , prompt , reference_videos ; on gemini-omni-1.1-flash and gemini-omni-1.2-flash also at least one reference_images | minimax-h3 , minimax-h3-fast , minimax-h3-normal , seedance-2 , seedance-2-fast , seedance-2-mini , seedance-2.5 , seedance-2.5-flash , seedance-2.6 , seedance-2.6-flash , seedance-2-fast-beta , seedance-2.5-beta , seedance-2.5-flash-beta , seedance-2.6-beta , seedance-2.6-flash-beta , kling-v4 , kling-v4-flash , wan-3.0 , wan-3.0-prime , gemini-omni-1.1-flash , gemini-omni-1.2-flash , magi-2 , happywan , happywan-prime , pixverse-v7 , happywan-beta | 4K, 60 s |

| Reference audio | model , prompt , reference_audios ; on seedance-2.5-flash , seedance-2.6-flash , the Seedance -beta models and the HappyWan models also a reference image or video; pixverse-v7 takes audio as its only reference too | minimax-h3 , minimax-h3-fast , seedance-2 , seedance-2-fast , seedance-2-mini , seedance-2.5 , seedance-2.5-flash , seedance-2.6 , seedance-2.6-flash , seedance-2-beta , seedance-2-fast-beta , seedance-2.5-beta , seedance-2.5-flash-beta , seedance-2.6-beta , seedance-2.6-flash-beta , kling-v4 , wan-3.0 , wan-3.0-prime , magi-2 , happywan , happywan-prime , pixverse-v7 , happywan-beta | 4K, 60 s |

| Edit or extend a video | model , prompt , reference_videos , task_type ( edit or extend ) | seedance-2.6 , seedance-2.6-flash , seedance-2.5 , happywan , happywan-prime | 4K, 45 s |

| Turn a 480p draft into the final video | model , draft_task_id (no prompt ; only resolution beside it, plus output_format and return_last_frame on seedance-2.5 ) | seedance-2.5 (1080p or 4K final), kling-v4.5-preview (1080p final) | 4K, 45 s |

| Named elements | model , prompt , elements | kling-v3 , kling-v4 | 1080p, 30 s |

| Several shots in one task | model , prompt , multi_shots: true , multi_prompt (each shot's prompt and duration ; the shot durations add up to duration ) and exactly one link in images | kling-v3 | 1080p, 15 s |

## Model names#

| Name | What it means | Examples |

| No suffix | The main line of a family. | minimax-h3 , seedance-2.5 , kling-v4 |

| -fast | minimax-h3-fast is the same model on the priority lane, at twice the minimax-h3 rate. seedance-2-fast is Seedance 2.0 at a lower price, at 480p and 720p only. | minimax-h3-fast , seedance-2-fast |

| -normal | A slower, lower-priced lane of the same model. | minimax-h3-normal |

| -mini , -flash | seedance-2-mini has the lowest list price in the Seedance family. seedance-2.5-flash is a faster, lower-cost sibling of Seedance 2.5. Each has its own ID and request contract. | seedance-2-mini , seedance-2.5-flash |

| -turbo | The same contract as minimax-h3-max at half its per-second rate. | minimax-h3-max-turbo |

| -prime | The Wan 3.0 contract under its own model ID and price. | wan-3.0-prime |

Most video models are billed by the seconds of video they produce, at the rate of the resolution you choose; `veo-3.1` is billed per 8-second video by `quality` and resolution. Models with a “with video input” price also bill the seconds of reference video. `GET /v1/pricing` lists every price, and a spec can carry `surcharges`: what each reference image, second of reference video or element adds to it. The model page explains its own billing.

## Retired models#

These models were withdrawn for good. A create request for them is answered with `410 model_retired` and nothing is charged; the `message` says when the model was retired and what to call instead.

| Model | Retired on | Use instead |

| happyhorse-1.0 | 2026-12-12 | happywan |

| happyhorse-1.1 | 2026-12-12 | happywan |

| magi-2-beta | 2026-12-16 | magi-2 |

## Not available right now#

These models have a page but are not on the live `GET /v1/media/models` list. A create request for them is answered with `503 processing_unavailable` and nothing is charged; an ID BeatAPI has never listed is `400 bad_request`. Check the list before you build on them.

| Model | Input modes | Required fields | Main controls |

| kling-2.6-motion-control | One uploaded character image and one uploaded motion video | model , images , reference_videos | 3–30s motion video, 720p/1080p, billed per second |

| kling-3-motion-control | Motion transfer with orientation and background controls | model , images , reference_videos | 3–30s motion video, 720p/1080p, billed per second |

## List available models#

`GET /v1/media/models`

| Parameter | Location | Type | Required | Allowed values |

| media_type | Query | string | No | image , video , audio |

This public endpoint does not require authentication.

BASH

```
curl "https://api.beatapi.io/v1/media/models?media_type=video"
```

JSON

```
{
  "data": {
    "object": "list",
    "data": [
      {
        "id": "minimax-h3",
        "object": "generation_model",
        "name": "MiniMax H3",
        "media_type": "video",
        "input_modes": ["text", "image", "frames", "reference"],
        "requires_topup": true
      }
    ]
  }
}
```

| Field | Type | Meaning |

| id | string | Stable public model alias |

| object | string | generation_model |

| name | string | Display name |

| media_type | string | image , video or audio |

| input_modes | string[] | Any of text , image , frames , reference |

| requires_topup | boolean | true : the model is refused with 403 forbidden until the account's first top-up. false : at least one tier is open before it, not every call |

Each entry also carries `contract_version`, `availability`, `availability_checked_at`, `input_schema` (the request contract of the model), `output_type`, `price_key`, `validation_state` and `validated_at`. Internal routing is not part of the public contract.

## Shared create contract#

`POST /v1/videos/tasks`

Note

Video tasks use `https://api.beatapi.io`. From Asia, if requests to it drop the connection or time out, use the Asia-optimized route `https://api-asia.beatapi.io`: same key, same paths, and it also serves file uploads (`/v1/files`) and task queries (`/v1/tasks`).

| Header | Type | Required | Rules |

| Authorization | string | Yes | Bearer <BEATAPI_API_KEY> |

| Content-Type | string | Yes | application/json |

| Idempotency-Key | string | No, recommended | Up to 255 characters; one key per logical create |

The body must match exactly one model schema. `model` is the discriminator; unknown fields are rejected.

BASH

```
curl https://api.beatapi.io/v1/videos/tasks \
  -X POST \
  -H "Authorization: Bearer $BEATAPI_API_KEY" \
  -H "Idempotency-Key: video-seedance-2-5-001" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "seedance-2.5",
    "prompt": "A cinematic tracking shot through a rain-lit night market.",
    "duration": 5,
    "aspect_ratio": "16:9",
    "resolution": "720p"
  }'
```

A valid request returns `201 Created` with `data.id`, `task_kind="video"`, the selected `model`, `status="queued"`, usage metrics, and `request_id`. Poll `GET /v1/tasks/{task_id}`, waiting `data.poll_after_seconds` between calls, until `succeeded` or `failed`; successful video is in `data.output.media[]` and `data.output.url`.

An exact idempotent replay returns the accepted task. Reusing a key with a different body returns `409 idempotency_conflict`.

## Shared errors#

| HTTP | Common code | Client action |

| 400 | bad_request | Fix fields, values, combinations, counts, or media URLs |

| 400 | content_policy_violation | Change the prompt or input; do not resend unchanged |

| 401 | missing_api_key / invalid_api_key | Send the Bearer key, or replace a wrong, expired, disabled, or exhausted one |

| 402 | insufficient_credits | Top up before creating a new task |

| 403 | forbidden | Not allowed for this key or account — for example a model not available on free credit |

| 409 | idempotency_conflict | Reuse the key only with the exact same body |

| 410 | model_retired | The model was retired; the message names what to call instead |

| 429 | rate_limit_exceeded | Honor Retry-After |

| 500 | internal_error | Retry once with backoff |

| 503 | processing_unavailable / processing_timeout / processing_failed / result_transfer_failed | Retry with backoff; nothing was charged |

Error responses include `error.code`, an English `error.message`, `error.retryable`, `error.request_id`, and `error.retry_after_seconds` on a `429`. A task that fails after it was accepted is still read with `200`: see `data.error_code` and Errors (/docs/errors) for every code and retry rule. The per-model pages below are the production request contracts.

PreviousVideo Analysis (/docs/workflow-api/video-analysis)NextMiniMax H3 (/docs/api-reference/video-api/minimax-h3)
