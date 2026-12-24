<!-- Source: https://beatapi.io/docs/api-reference/video-api/muse-video-2 | Downloaded: 2026-12-24T15:46:31.864Z -->

API Reference

# Muse Video 2

Copy page

POST`/v1/videos/tasks`Try it

`https://api.beatapi.io`

Text to videocURLPythonJavaScriptTypeScript

```
curl --request POST 'https://api.beatapi.io/v1/videos/tasks' \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header "Content-Type: application/json" \
  --data '{
  "model": "muse-video-2",
  "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
  "duration": 10,
  "aspect_ratio": "16:9"
}'
```

Response201400401402403409410429500503

Text to video

```
{
  "data": {
    "id": "task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ",
    "object": "task",
    "task_kind": "video",
    "capability_id": "muse-video-2",
    "capability_version": 1,
    "media_type": "video",
    "model": "muse-video-2",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.1,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.1,
      "billable_duration_seconds": 10
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

Generate 720p videos with Meta's Muse Video 2: text or multimodal references (images, video, audio), edit/extend, silent output, timeline keyframes, or stitched multi-scene videos up to 300 seconds, billed per second.

- Asynchronous: the create call returns a task ID; the video arrives when the task succeeds.

- Text to video, or multimodal references with up to 20 reference_images , 5 reference_videos , and 5 reference_audios (20 references total, each up to 50 MB). Reference assets in prompt as @Image1 , @Video1 , @Audio1 .

- Single clips of 4 to 30 whole seconds, or scenes with up to 10 scenes totaling 300 seconds stitched automatically into one 720p MP4 across six aspect ratios ( 21:9 , 16:9 , 4:3 , 1:1 , 3:4 , 9:16 ).

- Supports generate_audio: false for silent output, audio_prompt for sound/dialogue guidance, task_type ( edit / extend ) on reference videos, and timestamped keyframes .

- Billed per second: $0.01 a second, so the default 10-second clip costs $0.10. A failed task costs nothing.

Opens this model in the API Explorer. Enter your BeatAPI API key to create a task: the call is real and is billed to your own balance.

## Endpoint and authentication#

`POST https://api.beatapi.io/v1/videos/tasks`

### Authorization#

`string` · Required

Your BeatAPI API key, sent as `Bearer <BEATAPI_API_KEY>`. Create keys in the Dashboard (/dashboard). Keep keys on your server; never ship them in a browser or mobile app.

Send the body as JSON with `Content-Type: application/json`. `Idempotency-Key` is optional: send a unique value (at most 255 characters) per logical request and reuse it only to retry that exact body. The key is matched against the raw bytes of the body, so a change in whitespace or field order counts as a different body. Within 24 hours a retry with the same key and body returns the first response again with `Idempotent-Replayed: true`; the same key with a different body returns `409 idempotency_conflict`. Responses other than 2xx are not stored, so a retry after a 400 or 402 runs again.

## How a request works#

- Create the task POST the parameters below to the endpoint. A 201 means the task was accepted and its price reserved from your balance; the work runs in the background. Save data.id .

- Wait for it to finish Call GET /v1/tasks/{task_id} and wait data.poll_after_seconds between calls (5 s for images, 8 s for videos) until status is succeeded or failed . Or register a webhook for task.succeeded and task.failed , and keep a slow poll as the fallback: a delivery gives up after three failed attempts, or at once on a 4xx answer other than 429 , and in rare cases no event is sent.

- Save the result On succeeded , download every data.output.media[].url and store the files you need: result files are kept for at least 72 hours after the task finishes. On failed , read data.error_code and data.error_message : the reserved amount was returned to your balance (the one exception is under Failed task below), and data.retryable says whether sending the same request again can succeed.

## Input modes#

| Mode | Required inputs | Notes |

| Text to video | model , prompt | Omit reference fields. |

| Multimodal references | model , prompt , and at least one reference_* field | Up to 20 total across reference_images (≤20), reference_videos (≤5), and reference_audios (≤5), each up to 50 MB. |

| Video edit / extend | model , prompt , task_type ( edit or extend ), reference_videos | edit modifies reference_videos[0] ; extend continues seamlessly from its end. |

| Multi-scene stitching | model , scenes | 1 to 10 scenes (each 4–30 seconds, total ≤300 seconds) rendered and stitched into one continuous video. |

## Request parameters#

### model#

`string` · Required

The model to run.

Value: `muse-video-2`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" muse-image-2 is served by POST /v1/images/tasks, not this endpoint

### prompt#

`string` · Required

What happens in the video: subject, action, setting, camera movement, style and sound. Required unless `scenes` is provided. With references, refer to them as `@Image1`, `@Video1`, `@Audio1`.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

If the value is wrong

- Missing without scenes : "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

- Not a string: "prompt" must be a string

### reference_images#

`string[]` · Optional

Pictures that guide the characters, products, setting or style of the video. Up to 20 public HTTPS links (shared 20-item cap with video and audio references).

Items: 1–20

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Public https:// links to image files, each up to 50 MB. File size is checked before the task is created.

- Positions in error messages are 0-based: reference_images[0] is the first link.

- They do not change the price.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 20 items

- An empty array: "reference_images" requires at least 1 item

- Not an https:// link: "reference_images[0]" must be a public HTTPS URL

- A file over 50 MB (here 52.3 MB): reference_images[0] is 52.3 MB; this model takes reference images up to 50 MB.

Example

JSON

```
"reference_images": [
  "https://cdn.beatapi.io/samples/smart-bottle.png"
]
```

### reference_videos#

`string[]` · Optional

Reference video clips (MP4 or MOV) for motion, style, or as the source video for `task_type: edit` or `extend`. Up to 5 public HTTPS links.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Each video must be at most 50 MB and 120 seconds long.

- Required when task_type is edit or extend ( reference_videos[0] is the source clip).

- They do not add extra per-second charges.

If the value is wrong

- More than 5 videos: "reference_videos" accepts at most 5 items

- Missing for edit or extend : task_type "edit" needs a video in "reference_videos"

### reference_audios#

`string[]` · Optional

Reference audio clips (MP3, WAV, OGG, FLAC, M4A) that guide voice, music or ambience. Up to 5 public HTTPS links, each up to 50 MB.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Counted toward the 20-item combined reference limit. They do not change the price.

If the value is wrong

- More than 5 audio clips: "reference_audios" accepts at most 5 items

### duration#

`integer` · Optional · Default: `10`

Length of the video in whole seconds.

Default: `10`

Range: 4–30

- Single-clip generation accepts 4 to 30 seconds ( 10 if omitted).

- With scenes , leave duration out to sum the scene durations automatically, or pass the exact sum (up to 300 ).

- Seconds are billed (see Billing), so this is the lever on the price.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

- Does not match scenes sum: Muse Video 2 "duration" must equal the sum of "scenes" durations (14)

### aspect_ratio#

`string` · Optional · Default: `16:9`

Shape of the video as width:height: `21:9`, `16:9` (landscape, the default), `4:3`, `1:1` (square), `3:4` or `9:16` (portrait).

Allowed values: `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`

Default: `16:9`

If the value is wrong

- A value not in the list, such as 2:3 : "aspect_ratio" must be one of: [21:9 16:9 4:3 1:1 3:4 9:16]

### resolution#

`string` · Optional · Default: `720p`

Output resolution. `720p` is the only value, and the default; you can leave the field out.

Value: `720p`

Default: `720p`

If the value is wrong

- Any other value (for example 1080p ): "resolution" must be one of: [720p]

### generate_audio#

`boolean` · Optional · Default: `true`

Whether the output includes synchronized audio. Defaults to `true`; pass `false` for a silent MP4.

Default: `true`

- The per-second price is the same with or without audio.

If the value is wrong

- Not a boolean: "generate_audio" must be a boolean

### audio_prompt#

`string` · Optional

Optional guidance for sound effects, background music, ambience or dialogue.

Length: 1–2000 characters

- Cannot be sent together with generate_audio: false .

If the value is wrong

- Sent with generate_audio: false : "audio_prompt" cannot be used when "generate_audio" is false

### task_type#

`string` · Optional

Operation mode: `auto` (default), `reference`, `edit` (modify `reference_videos[0]`), or `extend` (continue from the end of `reference_videos[0]`).

Allowed values: `auto`, `reference`, `edit`, `extend`

- edit and extend require at least one clip in reference_videos and cannot be combined with scenes .

If the value is wrong

- Invalid value: "task_type" must be one of: [auto reference edit extend]

- edit / extend without video: task_type "edit" needs a video in "reference_videos"

### keyframes#

`object[]` · Optional

Ordered timeline storyboard checkpoints (`timestamp` in seconds + `prompt`). Up to 20 items.

Items: 1–20

- keyframes[].timestamp (number, required): checkpoint timestamp in seconds, between 0 and duration .

- keyframes[].prompt (string, required): visual and camera description at this timestamp, 1 to 2000 characters.

- Cannot be combined with scenes or task_type: extend .

If the value is wrong

- Combined with scenes : "keyframes" cannot be combined with "scenes"

- Combined with extend : "keyframes" cannot be used with task_type "extend"

- Timestamp past duration : Muse Video 2 keyframe timestamp 12 exceeds duration 10

### scenes#

`object[]` · Optional

Multi-scene storyboard of 1 to 10 scenes (`prompt` + integer `duration` 4–30s each, total ≤300s), automatically rendered and stitched into one MP4.

Items: 1–10

- scenes[].prompt (string, required): scene description, 1 to 2000 characters.

- scenes[].duration (integer, required): scene length in whole seconds, 4 to 30.

- Available in generate mode only (cannot be combined with task_type: edit , extend , or keyframes ).

- Top-level prompt is optional when scenes is provided and acts as shared style/theme guidance.

If the value is wrong

- Combined with edit or extend : "scenes" cannot be used with task_type "edit"

- Total exceeds 300 seconds: Muse Video 2 "scenes" total duration cannot exceed 300 seconds

### callback_url#

`string` · Optional

An address to notify when this task succeeds or fails: a public HTTPS URL. The delivery is signed with the callback secret of your API key, from `GET /v1/webhooks/default/secret`.

Length: ≤ 2048 characters

- No endpoint has to be registered. BeatAPI sends task.succeeded or task.failed with the same body, headers and retries as an account webhook; account webhook endpoints that receive the task and subscribe to the event receive it too.

- Answer with any 2xx within 10 seconds. A delivery that fails with a network error, a timeout, or a 3xx , 429 or 5xx answer is tried again about 1 minute and then 5 minutes later, three attempts in all; any other 4xx answer ends it at once. A retry keeps the same event id , so deduplicate on it. Verify x-beatapi-signature before you act on the event.

- Until your key’s callback secret has been fetched, an address on the host of one of your enabled webhook endpoints is signed with that endpoint’s secret , as before. The callback stops when the key is deleted, or when that endpoint is deleted, disabled, moved to another host or bound to another key.

If the value is wrong

- The value is not a string: "callback_url" must be a string.

- The address is longer than 2048 characters: "callback_url" must be at most 2048 characters.

- It is not a URL, or has no host or no http or https scheme: "callback_url" must be a valid https URL.

- It uses http , or points to a private or otherwise non-public address: "callback_url" must be a public HTTPS URL.

- The request was not made with an API key: "callback_url" needs an API key to sign it; send the request with one.

The gateway also checks these combinations before creating the task:

- images cannot be combined with reference inputs

- text or multimodal references: up to 20 reference_images, 5 reference_videos and 5 reference_audios, at most 20 references together; no first or last frames

- the video is 720p at 21:9, 16:9, 4:3, 1:1, 3:4 or 9:16; single clips run 4-30 seconds, or up to 10 scenes totaling 300 seconds stitched automatically

- generate_audio defaults to true and may be set to false for a silent video; audio_prompt guides sound/dialogue and cannot be combined with generate_audio false

- task_type edit or extend operates on reference_videos; keyframes specify timestamped storyboards (not with scenes or extend); scenes work in generate mode only

- billed per second of the duration asked for (or the sum of scene durations); where a line can read the delivered clip's length and it is shorter, only its seconds are charged

## Input media limits#

Before creating the task, the gateway checks the inputs it can read against these limits and refuses one outside them with a `400 bad_request` that names the input; nothing is charged. Not every input is read in advance: some models check an input only when the task runs, and an input whose host does not answer in time is usually let through. Such an input can fail the task later, and the failed task is refunded.

| Media | Limits checked before the task is created |

| Images | at most 50 MB each |

| Videos | each at most 120 s; at most 50 MB each |

| Audio | at most 50 MB each |

- Multimodal references: up to 20 reference_images , 5 reference_videos (≤120s each), and 5 reference_audios , at most 20 total across all three; each file up to 50 MB.

- The gateway checks the size and duration of linked files before it creates the task. A file over the limit is refused with a 400 that names it, and nothing is charged.

- A link whose host answers with a 4xx error, or that points to an empty file, is refused the same way: <field>[<n>] could not be downloaded: <reason>.

- Have a local file? Upload it with POST /v1/files and pass the returned data.url .

## Fields this model does not accept#

Sending one of these is refused before anything is charged, instead of being ignored:

- images (first or last frames) or seed → field "images" is not supported by model muse-video-2 (with the field you sent).

- A name no BeatAPI video model uses → unknown field: <name> .

## Request examples#

cURL

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "muse-video-2",
  "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
  "duration": 10,
  "aspect_ratio": "16:9"
}'
```

Python

```
import os
import requests

response = requests.post(
    "https://api.beatapi.io/v1/videos/tasks",
    headers={"Authorization": f"Bearer {os.environ['BEATAPI_API_KEY']}"},
    json={
      "model": "muse-video-2",
      "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
      "duration": 10,
      "aspect_ratio": "16:9"
    },
    timeout=60,
)
body = response.json()
if not response.ok:
    raise RuntimeError(f"{response.status_code} {body['error']['code']}: {body['error']['message']}")
task = body["data"]
print(task["id"], task["status"])
```

JavaScript

```
const response = await fetch('https://api.beatapi.io/v1/videos/tasks', {
  method: 'POST',
  headers: {
    Authorization: `Bearer ${process.env.BEATAPI_API_KEY}`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    "model": "muse-video-2",
    "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
    "duration": 10,
    "aspect_ratio": "16:9"
  }),
});
const body = await response.json();
if (!response.ok) throw new Error(`${response.status} ${body.error.code}: ${body.error.message}`);
console.log(body.data.id, body.data.status);
```

### Text to video#

A 10-second landscape clip from a prompt.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "muse-video-2",
  "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
  "duration": 10,
  "aspect_ratio": "16:9"
}'
```

### Reference image#

An 8-second portrait clip built around one product picture.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "muse-video-2",
  "prompt": "The glass bottle from the reference image turns slowly on a stone pedestal, soft studio light, the camera orbits it",
  "reference_images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png"
  ],
  "duration": 8,
  "aspect_ratio": "9:16"
}'
```

### Multi-scene silent widescreen video#

Two scenes stitched into a single 14-second 21:9 silent MP4.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "muse-video-2",
  "prompt": "Minimalist cinematic travel film, natural golden hour color grading",
  "aspect_ratio": "21:9",
  "generate_audio": false,
  "scenes": [
    {
      "prompt": "Calm turquoise ocean waves rolling onto sand at sunrise",
      "duration": 6
    },
    {
      "prompt": "A red passenger train crossing a misty mountain bridge",
      "duration": 8
    }
  ]
}'
```

## Responses#

### Create a task (201)#

The task object. `output` is `null` until the task succeeds. Fields marked “while running” disappear once the task finishes. Amounts in `data.usage` are US dollars with up to six decimal places.

JSON

```
{
  "data": {
    "id": "task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ",
    "object": "task",
    "task_kind": "video",
    "capability_id": "muse-video-2",
    "capability_version": 1,
    "media_type": "video",
    "model": "muse-video-2",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.1,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.1,
      "billable_duration_seconds": 10
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

| Field | Type | Description |

| data.id | string | Task ID: task_ followed by 32 letters and digits. Use it to poll and to match webhook events. |

| data.object | string | Always task . |

| data.task_kind | string | image or video . |

| data.capability_id | string | The model ID you sent. |

| data.capability_version | integer | Contract version of the model, currently 1 . |

| data.media_type | string | image or video . |

| data.model | string | The model ID you sent (same as capability_id ). |

| data.status | string | queued , processing , succeeded or failed . Only the last two are final. |

| data.stage | string | Repeats status ; kept for older clients. |

| data.created_at | integer | When the task was created, Unix seconds. |

| data.updated_at | integer | Last change, Unix seconds. |

| data.completed_at | integer | null | When the task finished, Unix seconds; null while it runs. |

| data.poll_after_seconds | integer | While running: how long to wait before the next poll (5 for images, 8 for videos). |

| data.typical_seconds | object | While running, when enough recent tasks exist: p50 and p90 completion times in seconds over the last window , from samples tasks. |

| data.queue | object | Only on GET /v1/tasks/{task_id} , while the task waits for its model’s capacity: position (1 is next), ahead , queued_at and deadline (Unix seconds). A task still waiting at deadline fails with processing_unavailable and is refunded. Cancel a waiting task with POST /v1/tasks/{task_id}/cancel . |

| data.output | object | null | The result; null until status is succeeded . See the output fields below. |

| data.usage.credits_reserved | number | USD the task currently holds from your balance: the price reserved when the task was created until it settles, then the amount actually charged. To reconcile against the original reservation, save the value from the 201 response. |

| data.usage.credits_charged | number | USD this task costs; 0 on a failed task that was refunded. |

| data.usage.credits_settled | number | USD finally taken: set when the task succeeds, or when a failed task keeps a moderation charge (see Failed task); otherwise 0 . |

| data.usage.credits_refunded | number | USD returned to your balance; equals the reservation on a failed task once the refund is recorded. |

| data.usage.billable_duration_seconds | integer | Video only: the output seconds the price is based on. Reference-video seconds that a model also bills are not included. Absent when the model reports no duration. |

| data.request_id | string | Request ID. Include it when you contact support. |

| data.error_code | string | null | Failure code; null unless the task failed. |

| data.error_message | string | null | What went wrong and what to change; null unless the task failed. |

### Finished task#

`GET /v1/tasks/{task_id}` returns HTTP 200 with `status: "succeeded"` and the result in `data.output`.

JSON

```
{
  "data": {
    "id": "task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ",
    "object": "task",
    "task_kind": "video",
    "capability_id": "muse-video-2",
    "capability_version": 1,
    "media_type": "video",
    "model": "muse-video-2",
    "status": "succeeded",
    "stage": "succeeded",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": {
      "media": [
        {
          "type": "video",
          "url": "https://media.beatapi.io/outputs/task_8Rk3Vn6QwT1yHc5Lp9Xm2BdJ7sZf4eGa/0.mp4",
          "mime_type": "video/mp4"
        }
      ],
      "url": "https://media.beatapi.io/outputs/task_8Rk3Vn6QwT1yHc5Lp9Xm2BdJ7sZf4eGa/0.mp4",
      "r2_url": "https://media.beatapi.io/outputs/task_8Rk3Vn6QwT1yHc5Lp9Xm2BdJ7sZf4eGa/0.mp4"
    },
    "usage": {
      "credits_reserved": 0.1,
      "credits_settled": 0.1,
      "credits_refunded": 0,
      "credits_charged": 0.1,
      "billable_duration_seconds": 10
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

#### Output fields#

| Field | Type | Description |

| output.media | object[] | The generated files; one video for this model. |

| output.media[].type | string | Always video . |

| output.media[].url | string | HTTPS link to the stored video. Download and keep it; no retention period is promised. |

| output.media[].mime_type | string | video/mp4 . |

| output.url | string | The primary asset: the video link. Read output.url for the result; media[] lists every output. |

| output.r2_url | string | The old name of output.url , with the same value; output.url is the one to read. |

### Failed task#

A failed task is still HTTP 200 on `GET /v1/tasks/{task_id}`: the failure is in the body. The reservation is returned in full, so nothing is charged, with one exception: when moderation blocks an image model billed by tokens after the model has read the request, the input tokens it used are charged. That task fails with `content_policy_violation`, its message says `The input tokens it used were charged; output was not.`, and `data.usage` shows the charge.

JSON

```
{
  "data": {
    "id": "task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ",
    "object": "task",
    "task_kind": "video",
    "capability_id": "muse-video-2",
    "capability_version": 1,
    "media_type": "video",
    "model": "muse-video-2",
    "status": "failed",
    "stage": "failed",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": null,
    "usage": {
      "credits_reserved": 0.1,
      "credits_settled": 0,
      "credits_refunded": 0.1,
      "credits_charged": 0,
      "billable_duration_seconds": 10
    },
    "retryable": true,
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": "processing_failed",
    "error_message": "The task failed during processing on our side. Retry; a failed task is refunded.",
    "error": {
      "code": "processing_failed",
      "message": "The task failed during processing on our side. Retry; a failed task is refunded.",
      "retryable": true
    }
  }
}
```

| Field | Type | Description |

| data.error_code | string | One of bad_request and content_policy_violation (change the request), processing_unavailable , processing_timeout , processing_failed and result_transfer_failed (try again later), or task_cancelled (you cancelled the task while it was queued; create a new one if you still want the result). See Errors . |

| data.error_message | string | A sentence that names the problem and the fix. |

| data.retryable | boolean | Present only on a failed task: true when the same request can succeed if you send it again. |

| data.error | object | Present only on a failed task: code , message and retryable in one object, the same values as data.error_code , data.error_message and data.retryable . |

| data.usage | object | Once the refund is recorded (normally at the moment the task fails): credits_charged and credits_settled are 0 , and credits_refunded equals credits_reserved . A task that keeps a moderation charge shows it in credits_charged and credits_settled instead. |

## Complete example#

Create a task, wait for it with the server’s polling hint, and print the result URLs. Set `BEATAPI_API_KEY` in your environment and install `requests`.

PYTHON

```
import os
import time
import uuid

import requests

API = "https://api.beatapi.io"
HEADERS = {"Authorization": f"Bearer {os.environ['BEATAPI_API_KEY']}"}

def create_task(body: dict) -> dict:
    # One Idempotency-Key per logical request: a retry with the same key cannot create a second task.
    headers = {**HEADERS, "Idempotency-Key": str(uuid.uuid4())}
    for attempt in range(3):
        response = requests.post(f"{API}/v1/videos/tasks", headers=headers, json=body, timeout=60)
        if response.status_code in (429, 503) and attempt &#x3C; 2:
            time.sleep(int(response.headers.get("Retry-After", 10)))
            continue
        break
    try:
        payload = response.json()
    except ValueError:  # an edge error page is not JSON
        response.raise_for_status()
        raise
    if not response.ok:
        error = payload["error"]
        raise RuntimeError(f"{response.status_code} {error['code']}: {error['message']} (request_id={error.get('request_id')})")
    return payload["data"]

def wait_for_task(task_id: str, timeout_seconds: int = 1800) -> dict:
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() &#x3C; deadline:
        response = requests.get(f"{API}/v1/tasks/{task_id}", headers=HEADERS, timeout=30)
        if response.status_code == 429 or response.status_code >= 500:
            time.sleep(int(response.headers.get("Retry-After", 10)))
            continue
        response.raise_for_status()
        task = response.json()["data"]
        if task["status"] in ("succeeded", "failed"):
            return task
        time.sleep(task.get("poll_after_seconds", 5))
    raise TimeoutError(f"task {task_id} is still running; keep polling later")

task = create_task({
  "model": "muse-video-2",
  "prompt": "A red vintage tram climbs a steep hillside street at sunrise, the camera follows it from the side, bells ringing and seagulls calling",
  "duration": 10,
  "aspect_ratio": "16:9"
})
print("created", task["id"])
task = wait_for_task(task["id"])
if task["status"] == "failed":
    raise SystemExit(f"{task['error_code']}: {task['error_message']}")
for item in task["output"]["media"]:
    print(item["url"])
```

## Billing#

- The price is $0.01 per second of video. aspect_ratio , references, and generate_audio do not change it.

- The price for the requested duration (10 seconds if omitted, or the sum of scenes durations) is reserved when the task is created; data.usage.billable_duration_seconds shows the seconds it is based on.

- You never pay for more than the requested seconds. If the delivered clip is shorter and its length can be read, only its seconds are charged and the rest of the reservation is returned; credits_charged shows what was charged.

- A failed task, including one refused by moderation after submission, is refunded in full.

Current list prices, the same as on Pricing (/pricing). An account with a negotiated discount pays less; `data.usage` on the task always shows the amount actually charged.

| Option | List price (USD) |

| 8 sec · 720p | $0.08 |

## Common errors#

| Error or symptom | Cause | Fix |

| 400 field "images" is not supported by model muse-video-2 | A first or last frame in images . | Put the picture in reference_images instead. |

| 400 "audio_prompt" cannot be used when "generate_audio" is false | Both generate_audio: false and audio_prompt were sent. | Remove audio_prompt for a silent video, or set generate_audio: true . |

| 400 "duration" is outside its supported range | Below 4, above 30 (without scenes ), a decimal, or a string. | Send an integer from 4 to 30, or use scenes for stitched clips up to 300 seconds. |

| 400 "resolution" must be one of: [720p] | 1080p , 4K or another tier. | Leave resolution out or send 720p . |

| 400 "aspect_ratio" must be one of: [21:9 16:9 4:3 1:1 3:4 9:16] | A ratio outside the six, such as 2:3 , 9:21 or auto . | Send one of 21:9 , 16:9 , 4:3 , 1:1 , 3:4 or 9:16 . |

| 400 reference_images[0] is 52.3 MB; this model takes reference images up to 50 MB. | A reference file larger than 50 MB. | Compress or resize the file, then send it again. Nothing was charged. |

| Task failed with content_policy_violation | The prompt, a reference asset or the result was refused by moderation. | Change the prompt or the reference. Retrying unchanged fails again; nothing is charged. |

| 402 insufficient_credits | The balance is below the price reserved for the requested seconds. | Top up, or shorten duration / scenes . |

## HTTP errors at a glance#

Errors before a task exists arrive as a non-2xx response, and nothing is charged. Branch on `error.code` or `error.retryable`; `message` names the problem. The full list and retry policy are on Errors (/docs/errors).

JSON

```
{
  "error": {
    "code": "bad_request",
    "message": "\"prompt\" is required",
    "retryable": false,
    "request_id": "202611260732156684925978268d9d6yOLdMCKV"
  }
}
```

| HTTP status | error.code | What to do |

| 400 | bad_request , content_policy_violation | Fix the request; the message names the field. Do not retry unchanged. |

| 401 | missing_api_key , invalid_api_key (older clients may see unauthorized ) | Send a valid key as Authorization: Bearer <key> . |

| 402 | insufficient_credits | Top up, or raise the key’s quota, then send it again. |

| 403 | forbidden | The key or account may not use this model (for example, free credit only covers some models). Do not retry unchanged. |

| 404 | not_found | On GET /v1/tasks/{task_id} : the task does not exist for this key’s account. Check the ID. |

| 405 | method_not_allowed | The path exists but not under this method; the Allow header lists the methods it accepts. Do not retry unchanged. |

| 409 | idempotency_conflict | Still being processed: wait, then retry with the same key; a new key creates and charges a second task. Used with a different body (any byte differs, even whitespace or field order): send the original body again, or use a new key only for a genuinely new request. |

| 410 | model_retired | The model was retired; the message says when, and what to call instead. Change model . |

| 429 | rate_limit_exceeded | Wait Retry-After seconds (also error.retry_after_seconds ), then retry. |

| 500 | internal_error | Retry with backoff; contact support with request_id if it continues. |

| 503 | processing_unavailable , processing_timeout , processing_failed | Nothing was charged. Retry with exponential backoff. |

## Authentication

`Authorization: Bearer <BEATAPI_API_KEY>`

## Parameters

`Idempotency-Key`headerstring

Send the body as JSON with `Content-Type: application/json`. `Idempotency-Key` is optional: send a unique value (at most 255 characters) per logical request and reuse it only to retry that exact body. The key is matched against the raw bytes of the body, so a change in whitespace or field order counts as a different body. Within 24 hours a retry with the same key and body returns the first response again with `Idempotent-Replayed: true`; the same key with a different body returns `409 idempotency_conflict`. Responses other than 2xx are not stored, so a retry after a 400 or 402 runs again.

## Request Body

`aspect_ratio`stringOptionalDefault: "16:9"

Shape of the video as width:height: `21:9`, `16:9` (landscape, the default), `4:3`, `1:1` (square), `3:4` or `9:16` (portrait).

Allowed values: `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`

Default: `16:9`

If the value is wrong

- A value not in the list, such as 2:3 : "aspect_ratio" must be one of: [21:9 16:9 4:3 1:1 3:4 9:16]

Allowed values:`21:9``16:9``4:3``1:1``3:4``9:16`

`audio_prompt`stringOptionalminLength: 1maxLength: 2000

Optional guidance for sound effects, background music, ambience or dialogue.

Length: 1–2000 characters

- Cannot be sent together with generate_audio: false .

If the value is wrong

- Sent with generate_audio: false : "audio_prompt" cannot be used when "generate_audio" is false

`duration`integerOptionalDefault: 10min: 4max: 30

Length of the video in whole seconds.

Default: `10`

Range: 4–30

- Single-clip generation accepts 4 to 30 seconds ( 10 if omitted).

- With scenes , leave duration out to sum the scene durations automatically, or pass the exact sum (up to 300 ).

- Seconds are billed (see Billing), so this is the lever on the price.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

- Does not match scenes sum: Muse Video 2 "duration" must equal the sum of "scenes" durations (14)

`generate_audio`booleanOptionalDefault: true

Whether the output includes synchronized audio. Defaults to `true`; pass `false` for a silent MP4.

Default: `true`

- The per-second price is the same with or without audio.

If the value is wrong

- Not a boolean: "generate_audio" must be a boolean

`keyframes`object[]OptionalminItems: 1maxItems: 20

Ordered timeline storyboard checkpoints (`timestamp` in seconds + `prompt`). Up to 20 items.

Items: 1–20

- keyframes[].timestamp (number, required): checkpoint timestamp in seconds, between 0 and duration .

- keyframes[].prompt (string, required): visual and camera description at this timestamp, 1 to 2000 characters.

- Cannot be combined with scenes or task_type: extend .

If the value is wrong

- Combined with scenes : "keyframes" cannot be combined with "scenes"

- Combined with extend : "keyframes" cannot be used with task_type "extend"

- Timestamp past duration : Muse Video 2 keyframe timestamp 12 exceeds duration 10

Show propertiesHide properties (2)`prompt`stringRequiredminLength: 1maxLength: 2000

`keyframes[].prompt` (string, required): visual and camera description at this timestamp, 1 to 2000 characters.

Length: 1–2000 characters

`timestamp`numberRequiredmin: 0max: 30

`keyframes[].timestamp` (number, required): checkpoint timestamp in seconds, between `0` and `duration`.

Range: 0–30

`model`stringRequired

The model to run.

Value: `muse-video-2`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" muse-image-2 is served by POST /v1/images/tasks, not this endpoint

Allowed values:`muse-video-2`

`prompt`stringRequiredminLength: 1maxLength: 5000

What happens in the video: subject, action, setting, camera movement, style and sound. Required unless `scenes` is provided. With references, refer to them as `@Image1`, `@Video1`, `@Audio1`.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

If the value is wrong

- Missing without scenes : "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

- Not a string: "prompt" must be a string

`reference_audios`string[]OptionalminItems: 1maxItems: 5

Reference audio clips (MP3, WAV, OGG, FLAC, M4A) that guide voice, music or ambience. Up to 5 public HTTPS links, each up to 50 MB.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Counted toward the 20-item combined reference limit. They do not change the price.

If the value is wrong

- More than 5 audio clips: "reference_audios" accepts at most 5 items

`reference_images`string[]OptionalminItems: 1maxItems: 20

Pictures that guide the characters, products, setting or style of the video. Up to 20 public HTTPS links (shared 20-item cap with video and audio references).

Items: 1–20

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Public https:// links to image files, each up to 50 MB. File size is checked before the task is created.

- Positions in error messages are 0-based: reference_images[0] is the first link.

- They do not change the price.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 20 items

- An empty array: "reference_images" requires at least 1 item

- Not an https:// link: "reference_images[0]" must be a public HTTPS URL

- A file over 50 MB (here 52.3 MB): reference_images[0] is 52.3 MB; this model takes reference images up to 50 MB.

Example

```
"reference_images": [
  "https://cdn.beatapi.io/samples/smart-bottle.png"
]
```

`reference_videos`string[]OptionalminItems: 1maxItems: 5

Reference video clips (MP4 or MOV) for motion, style, or as the source video for `task_type: edit` or `extend`. Up to 5 public HTTPS links.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Each video must be at most 50 MB and 120 seconds long.

- Required when task_type is edit or extend ( reference_videos[0] is the source clip).

- They do not add extra per-second charges.

If the value is wrong

- More than 5 videos: "reference_videos" accepts at most 5 items

- Missing for edit or extend : task_type "edit" needs a video in "reference_videos"

`resolution`stringOptionalDefault: "720p"

Output resolution. `720p` is the only value, and the default; you can leave the field out.

Value: `720p`

Default: `720p`

If the value is wrong

- Any other value (for example 1080p ): "resolution" must be one of: [720p]

Allowed values:`720p`

`scenes`object[]OptionalminItems: 1maxItems: 10

Multi-scene storyboard of 1 to 10 scenes (`prompt` + integer `duration` 4–30s each, total ≤300s), automatically rendered and stitched into one MP4.

Items: 1–10

- scenes[].prompt (string, required): scene description, 1 to 2000 characters.

- scenes[].duration (integer, required): scene length in whole seconds, 4 to 30.

- Available in generate mode only (cannot be combined with task_type: edit , extend , or keyframes ).

- Top-level prompt is optional when scenes is provided and acts as shared style/theme guidance.

If the value is wrong

- Combined with edit or extend : "scenes" cannot be used with task_type "edit"

- Total exceeds 300 seconds: Muse Video 2 "scenes" total duration cannot exceed 300 seconds

Show propertiesHide properties (2)`duration`integerRequiredmin: 4max: 30

`scenes[].duration` (integer, required): scene length in whole seconds, 4 to 30.

Range: 4–30

`prompt`stringRequiredminLength: 1maxLength: 2000

`scenes[].prompt` (string, required): scene description, 1 to 2000 characters.

Length: 1–2000 characters

`task_type`stringOptional

Operation mode: `auto` (default), `reference`, `edit` (modify `reference_videos[0]`), or `extend` (continue from the end of `reference_videos[0]`).

Allowed values: `auto`, `reference`, `edit`, `extend`

- edit and extend require at least one clip in reference_videos and cannot be combined with scenes .

If the value is wrong

- Invalid value: "task_type" must be one of: [auto reference edit extend]

- edit / extend without video: task_type "edit" needs a video in "reference_videos"

Allowed values:`auto``reference``edit``extend`

`callback_url`stringOptionalmaxLength: 2048

An address to notify when this task succeeds or fails: a public HTTPS URL. The delivery is signed with the callback secret of your API key, from `GET /v1/webhooks/default/secret`.

Length: ≤ 2048 characters

- No endpoint has to be registered. BeatAPI sends task.succeeded or task.failed with the same body, headers and retries as an account webhook; account webhook endpoints that receive the task and subscribe to the event receive it too.

- Answer with any 2xx within 10 seconds. A delivery that fails with a network error, a timeout, or a 3xx , 429 or 5xx answer is tried again about 1 minute and then 5 minutes later, three attempts in all; any other 4xx answer ends it at once. A retry keeps the same event id , so deduplicate on it. Verify x-beatapi-signature before you act on the event.

- Until your key’s callback secret has been fetched, an address on the host of one of your enabled webhook endpoints is signed with that endpoint’s secret , as before. The callback stops when the key is deleted, or when that endpoint is deleted, disabled, moved to another host or bound to another key.

If the value is wrong

- The value is not a string: "callback_url" must be a string.

- The address is longer than 2048 characters: "callback_url" must be at most 2048 characters.

- It is not a URL, or has no host or no http or https scheme: "callback_url" must be a valid https URL.

- It uses http , or points to a private or otherwise non-public address: "callback_url" must be a public HTTPS URL.

- The request was not made with an API key: "callback_url" needs an API key to sign it; send the request with one.

## Responses

201The task object. `output` is `null` until the task succeeds. Fields marked “while running” disappear once the task finishes. Amounts in `data.usage` are US dollars with up to six decimal places.

`application/json``data`objectRequired

Accepted or current BeatAPI task state.

Show propertiesHide properties (26)`id`stringRequired

Stable BeatAPI task ID used for polling and support.

`object`stringRequired

Object discriminator; always `task`.

Allowed values:`task`

`task_kind`stringRequired

Public task family that determines which capability fields are present. `data` is a data capability run as a task (`data:web.research`), polled through `POST /v1/capabilities/run`.

Allowed values:`workflow``effect``image``video``audio``data`

`capability_id`stringRequired

Stable BeatAPI workflow, Effect, generation model, or data capability ID (such as `web.research`) selected when the task was accepted.

`capability_version`integerRequired

Always `1`.

`workflow`stringOptional

Present for workflow tasks; identifies the selected BeatAPI workflow.

Allowed values:`music-video``ecommerce-video``video-analysis`

`effect_id`stringOptional

Present for Effect tasks; stable selected Effect ID.

`effect_version`integerOptional

Present for Effect tasks; immutable Effect version used for processing.

`media_type`stringOptional

Present when task_kind is image or video.

Allowed values:`image``video``audio`

`model`stringOptional

Stable BeatAPI model alias. It is independent from internal execution routing.

`status`stringRequired

Current task lifecycle status. Stop polling at `succeeded` or `failed`; Music Video can also require manual action.

Allowed values:`queued``processing``storyboard_ready``requires_action``editing``composing``succeeded``failed`

`stage`stringRequired

Always repeats `status`. Kept for compatibility; read `status`.

Allowed values:`queued``processing``storyboard_ready``requires_action``editing``composing``succeeded``failed`

`storyboard`objectOptional

Music Video storyboard metadata when available.

Show propertiesHide properties (1)`shots`object[]Required

Ordered Music Video storyboard shots. The array may be empty before storyboard generation completes.

Show propertiesHide properties (9)`id`stringRequired

BeatAPI shot id. Use this id for media retrieval, edit, and compose operations.

`index`integerRequired

Zero-based shot order in the storyboard.

`status`stringRequired

Current lifecycle state for this storyboard shot.

Allowed values:`queued``processing``storyboard_ready``requires_action``editing``composing``succeeded``failed`

`duration_seconds`integerOptional

Planned or generated shot duration in seconds.

`prompt`stringOptional

Creative instruction used to generate this shot.

`lyric_text`stringOptional

Lyric segment aligned with this shot when available.

`media`objectOptional

Present only after the shot media has been materialized or after a shot edit finishes.

Show propertiesHide properties (3)`type`stringOptional

Hosted media type for the materialized shot.

`url`stringOptionalformat: uri

BeatAPI-hosted HTTPS URL for the materialized shot.

`mime_type`stringOptional

MIME type of the hosted shot media.

`created_at`integerRequired

Unix timestamp when the shot record was created.

`updated_at`integerRequired

Unix timestamp when the shot record last changed.

`created_at`integerRequired

Unix timestamp when BeatAPI accepted the task.

`updated_at`integerRequired

Unix timestamp of the latest task update.

`completed_at`integer | nullRequired

Terminal Unix timestamp, or null while work is in progress.

`poll_after_seconds`integerOptional

Present while the task is running: how long to wait before the next status call (5 for images, 8 for video and Effects, 10 for workflows and data tasks). Follow it instead of a fixed interval. Absent on a terminal task.

`typical_seconds`objectOptional

Present while the task is running, when enough recent finishes exist: how long this task's model recently took from accepted to succeeded, measured on this gateway. Past `p90` with no change the task is running long; there is no ETA beyond that.

Show propertiesHide properties (4)`p50`integerRequired

Median seconds.

`p90`integerRequired

Ninetieth-percentile seconds.

`samples`integerRequired

Finished tasks the figures rest on.

`window`stringRequired

The window measured, such as `7d`.

`queue`objectOptional

Present only while the task waits for its model's capacity (read by id, not in the task list). A task still waiting at `deadline` fails with `processing_unavailable` and is refunded. Cancel it with `POST /v1/tasks/{task_id}/cancel`.

Show propertiesHide properties (4)`position`integerRequired

Place in the queue; 1 is next.

`ahead`integerRequired

Tasks of the same model ahead of this one.

`queued_at`integerRequired

Unix seconds when the task was queued.

`deadline`integerRequired

Unix seconds after which the task stops waiting.

`output`object | nullRequired

Output is null until the task succeeds.

Show propertiesHide properties (3)`oneOf [2]`objectOptional

Show propertiesHide properties (5)`media`object[]Required

BeatAPI-hosted result assets.

Show propertiesHide properties (3)`type`stringRequired

Result asset type.

Allowed values:`image``video``audio`

`url`stringRequiredformat: uri

BeatAPI-hosted HTTPS result URL.

`mime_type`stringRequired

Result asset MIME type.

`url`stringRequiredformat: uri

The primary asset's URL, the one to read when you want a single file (the first video, else the first image). The same value as `r2_url`.

`r2_url`stringRequiredformat: uri

Deprecated — read `url`. The same value as `url`, kept only for clients that already read it.

`tracks`object[]Optional

Audio tasks only. One entry for each song or stem the call made, beside the files in `media`.

Show propertiesHide properties (8)`id`stringRequired

The id a follow-up sends as `audio_id`.

`title`stringOptional

Song title.

`name`stringOptional

Stem name on a split result.

`tags`stringOptional

Style tags.

`lyrics`stringOptional

Lyrics of the song.

`duration`numberOptional

Length in seconds.

`audio_url`stringOptionalformat: uri

The song or stem file.

`image_url`stringOptionalformat: uri

Cover art.

`data`anyOptional

What a task returns that is not a file. Audio tasks: lyrics, aligned lyrics, a boosted style, a persona id or MIDI notes. Midjourney: the follow-ups the result accepts. Seedream 5.5 with `layers: true`: `layers`, one entry per item of `media` in the same order, with `index`, `z_index`, `background`, `name`, `description`, `size` and `bounding_box`.

`oneOf [3]`objectOptional

Show propertiesHide properties (3)`text`stringRequired

Completed video analysis text.

`usage`objectRequired

Measured token usage used for final USD settlement.

Show propertiesHide properties (3)`input_tokens`integerRequiredmin: 0

Tokens consumed by the prompt and video input.

`output_tokens`integerRequiredmin: 0

Tokens consumed by visible output and model reasoning.

`total_tokens`integerRequiredmin: 0

Total measured input and output tokens.

`finish_reason`string | nullRequired

Why the model stopped generating.

`oneOf [4]`objectOptional

A data task's result: the capability's own result object, such as `web.research` with `research_notes` and `sources` (in a view: `items`).

Show propertiesHide properties (8)`object`stringRequired

The result type, such as `web.research`.

`request_id`stringOptional

The ID of the task that produced the result.

`query`stringOptional

The question that was researched.

`status`stringOptional

`partial` when part of the research could not be finished; `partial_reasons` says why.

Allowed values:`complete``partial`

`research_notes`stringOptional

The research notes.

`sources`object[]Optional

The sources behind the notes.

`partial_reasons`string[]Optional

Present when `status` is `partial`.

`x_search`objectOptional

How much X was searched, when the run searched X at all.

`usage`objectOptional

USD reservation, settlement, refund, and optional billable duration for this task.

Show propertiesHide properties (5)`credits_reserved`numberRequiredformat: double

USD amount held for this task, up to six decimal places. At create it is the amount reserved; once the charge is settled it equals the amount actually charged, so keep the `201` response if you need the original hold. The compatibility field name is retained; 1 Credit equals $1 USD.

`credits_charged`numberRequiredformat: double

USD amount charged, up to six decimal places. `0` on a failed task, because the reserved amount was returned. The exception is a token-billed image task blocked by content moderation: it fails but is charged for its input tokens, so `credits_charged` and `credits_settled` are that amount and `credits_refunded` is `0`.

`billable_duration_seconds`integerOptional

Server-detected or request-declared billable duration used for USD calculation.

`credits_settled`numberRequiredformat: double

USD amount settled, up to six decimal places: the final charge of a succeeded task, or the input-token charge of a token-billed image task blocked by content moderation.

`credits_refunded`numberRequiredformat: double

USD amount returned after a failed task, up to six decimal places. On a refunded failed task `credits_reserved` is the amount held at create, `credits_charged` and `credits_settled` are `0`, and `credits_refunded` is the amount returned. A token-billed image task blocked by content moderation is not refunded; see `credits_charged`.

`request_id`stringRequired

Correlation ID to retain for logs and BeatAPI support.

`error_code`string | nullRequired

Machine-readable terminal failure code, or null when no task failure is recorded. `task_cancelled` marks a task you cancelled while it waited in its model's queue.

`error_message`string | nullRequired

Human-readable terminal failure detail, or null when no task failure is recorded.

`error`objectOptional

Present on a failed task: the terminal failure as one object. Its values are the same as the flat `error_code`, `error_message` and `retryable`, which stay.

Show propertiesHide properties (3)`code`stringRequired

Machine-readable failure code, the same value as `error_code`.

`message`stringRequired

English sentence that states the cause, the same value as `error_message`.

`retryable`booleanOptional

Whether resubmitting could succeed, the same value as `retryable`. Absent when `retryable` is absent.

`retryable`booleanOptional

Present on a failed task: whether resubmitting could succeed. True when the task failed on our side or timed out (a failed task is not charged); false when it was refused for content or bad input. Same code-to-retryable rule as the error envelope.

400`bad_request`, `content_policy_violation`

Fix the request; the message names the field. Do not retry unchanged.

`application/json`

401`missing_api_key`, `invalid_api_key` (older clients may see `unauthorized`)

Send a valid key as `Authorization: Bearer <key>`.

`application/json`

402`insufficient_credits`

Top up, or raise the key’s quota, then send it again.

`application/json`

403`forbidden`

The key or account may not use this model (for example, free credit only covers some models). Do not retry unchanged.

`application/json`

409`idempotency_conflict`

Still being processed: wait, then retry with the same key; a new key creates and charges a second task. Used with a different body (any byte differs, even whitespace or field order): send the original body again, or use a new key only for a genuinely new request.

`application/json`

410`model_retired`

The model was retired; the message says when, and what to call instead. Change `model`.

`application/json`

429`rate_limit_exceeded`

Wait `Retry-After` seconds (also `error.retry_after_seconds`), then retry.

`application/json`

500`internal_error`

Retry with backoff; contact support with `request_id` if it continues.

`application/json`

503`processing_unavailable`, `processing_timeout`, `processing_failed`

Nothing was charged. Retry with exponential backoff.

`application/json`

PreviousPixVerse V7 (/docs/api-reference/video-api/pixverse-v7)NextImage API (/docs/image-api)
