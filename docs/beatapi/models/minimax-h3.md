<!-- Source: https://beatapi.io/docs/api-reference/video-api/minimax-h3 | Downloaded: 2026-12-24T15:46:27.755Z -->

API Reference

# MiniMax H3

Copy page

POST`/v1/videos/tasks`Try it

`https://api.beatapi.io`

Text to videocURLPythonJavaScriptTypeScript

```
curl --request POST 'https://api.beatapi.io/v1/videos/tasks' \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header "Content-Type: application/json" \
  --data '{
  "model": "minimax-h3",
  "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "768p"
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
    "capability_id": "minimax-h3",
    "capability_version": 1,
    "media_type": "video",
    "model": "minimax-h3",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.15,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.15,
      "billable_duration_seconds": 5
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

Generate 4–30 second videos at 480p, 768p, 1080p or 2K (2K up to 15 seconds) from text, one or two frames, or up to 9 images, 3 videos and 3 audio clips as references, priced per second.

- Asynchronous: the create call returns a task ID; the video arrives when the task succeeds.

- Four ways in: text only, a first frame, a first and last frame, or reference images, videos and audio.

- Four resolutions: 480p, 768p (the default), 1080p and 2K. 2K runs at most 15 seconds.

- Billed per second of video at the rate of the chosen resolution. A failed task costs nothing.

Info: `minimax-h3` is the standard lane of this model. `minimax-h3-fast` is the same model and inputs on the priority lane for faster delivery, at twice the per-second rate.

Opens this model in the API Explorer. Enter your BeatAPI API key to create a task: the call is real and is billed to your own balance.

## Model IDs#

Five MiniMax H3 models share this endpoint but not the same inputs. The values below come straight from the gateway contract.

| Model ID | duration (s) | resolution | Ref images | Ref videos | Ref audio | Choose it when |

| minimax-h3 | 4–30 | 480p , 768p , 1080p , 2K | 9 | 3 | 3 | You want the standard lane at the lower rate; the inputs are the same as minimax-h3-fast . |

| minimax-h3-fast | 4–30 | 480p , 768p , 1080p , 2K | 9 | 3 | 3 | You want the priority lane for faster delivery, at twice the minimax-h3 rate; the inputs are the same. |

| minimax-h3-normal | 5–15 | 480p , 768p , 1080p | 4 | 1 | — | Price matters most and you can wait longer: it renders more slowly about a third below the minimax-h3 rate at 768p, adds a seed , and takes fewer references (no audio). |

| minimax-h3-max | 5–15 | 480p , 768p , 1080p | — | — | — | You start from text or one or two frames, want 480p, 768p or 1080p, and want a seed ; it takes no reference inputs and no aspect_ratio . |

| minimax-h3-max-turbo | 5–15 | 480p , 768p , 1080p | — | — | — | Same inputs and resolutions as minimax-h3-max at half its list price. |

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

## How long it takes#

Time from creating the task to `succeeded`, measured on tasks that finished on BeatAPI in the 30 days to 2026-12-06. A running task also reports the latest figures in `data.typical_seconds`.

| Model ID | Half of tasks finish within | 9 in 10 finish within | Tasks measured |

| minimax-h3 | 77 sec | 2 min | 1047 |

| minimax-h3-fast | 65 sec | 93 sec | 246 |

| minimax-h3-normal | 96 sec | 4 min | 567 |

| minimax-h3-max | 65 sec | 4 min | 43 |

Times change with load and with the request: longer videos, higher resolutions and more reference inputs take longer. Set your timeouts from the 9-in-10 figure, with room to spare.

## Input modes#

| Mode | Required inputs | Notes |

| Text to video | model , prompt | Send no media arrays. aspect_ratio adaptive is refused. |

| First frame | model , prompt , images (1 link) | The video starts from the image; the shape follows the image. |

| First and last frame | model , prompt , images (2 links) | images[0] is the first frame, images[1] the last. |

| References | model , prompt , at least one of reference_images , reference_videos , reference_audios | Any mix, except that audio needs at least one reference image or video. Cannot be combined with images . |

## Request parameters#

### model#

`string` · Required

The model to run.

Value: `minimax-h3`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

### prompt#

`string` · Required

What happens in the video: subject, action, camera movement and style. With references, say what each input is for.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

- Refer to inputs by their position, for example “the first reference image”.

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

### images#

`string[]` · Optional

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- With frames, the shape of the video follows the frames: aspect_ratio is not applied.

- For pictures that guide the video without being frames, use reference_images instead.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Not an https:// link: "images[0]" must be a public HTTPS URL

### reference_images#

`string[]` · Optional

Pictures that guide the content, characters, products or style of the video.

Items: 1–9

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Refer to them in the prompt by position.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 9 items

- Combined with images : Cannot combine "images" with reference inputs in one task

### reference_videos#

`string[]` · Optional

Videos to take motion, camera work or content from.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- The reference videos together may run at most 15 seconds, at 23.976 to 60 frames per second; see the limits below.

- Reference video is billed per second at the output rate of the chosen resolution and duration tier (see Billing).

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 3 items

- Together longer than the limit: The reference videos run 20 seconds in total; this model takes at most 15.

- Frame rate outside the limit: reference_videos[0] runs at 12 frames per second; this model takes 23.976 to 60.

### reference_audios#

`string[]` · Optional

Music, voice or sound to follow.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Audio needs company: send at least one reference image or one reference video with it.

- Each clip must run 2 to 15 seconds.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 3 items

- Audio without a reference image or video: minimax-h3 audio reference requires at least one reference image or video

- A clip outside 2 to 15 seconds: reference_audios[0] is 1.5 seconds long; this model takes reference audio of 2 to 15 seconds.

### duration#

`integer` · Optional · Default: `5`

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–30

- From 4 to 30 seconds; 2K runs at most 15.

- If you leave it out, 5 is used.

- Above 15 seconds every second bills at the 16–30 second rate (see Billing).

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

### aspect_ratio#

`string` · Optional

Shape of the video as width:height. `adaptive` lets the model choose from the inputs.

Allowed values: `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`

- Text to video: leave it out for 16:9 , or send a fixed ratio. adaptive is refused because there is nothing to adapt to.

- First frame or frames: not applied; the video follows the frame shape.

- References: leave it out for adaptive , or send a fixed ratio.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [adaptive 21:9 16:9 4:3 1:1 3:4 9:16]

- adaptive with text to video: MiniMax H3 text mode does not support aspect_ratio=adaptive

### resolution#

`string` · Optional · Default: `768p`

Output resolution. Higher tiers cost more per second.

Allowed values: `480p`, `768p`, `1080p`, `2K`

Default: `768p`

- 2K runs at most 15 seconds; a longer 2K request is refused before anything is charged. 4K is not offered.

If the value is wrong

- A value not in the list (for example 720p or 4K ): "resolution" must be one of: [480p 768p 1080p 2K]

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

- 480p, 768p and 1080p run 4-30 seconds and 2K up to 15; 16-30 second videos bill at twice the per-second rate; minimax-h3-fast is the same model on the priority lane at twice the minimax-h3 rate

## Input media limits#

Before creating the task, the gateway checks the inputs it can read against these limits and refuses one outside them with a `400 bad_request` that names the input; nothing is charged. Not every input is read in advance: some models check an input only when the task runs, and an input whose host does not answer in time is usually let through. Such an input can fail the task later, and the failed task is refunded.

| Media | Limits checked before the task is created |

| Images | width and height 256–5760 px; aspect ratio (width ÷ height) 0.4–2.5 |

| Videos | 15 s in total; 23.976–60 FPS |

| Audio | each 2–15 s |

- The limits apply to images and reference_images (images), reference_videos (videos) and reference_audios (audio).

- Inputs are checked one by one, in the order images , reference_images , reference_videos , reference_audios . For one input the order is length, sides, aspect ratio, frame rate; the total length of all reference videos is checked last. The message names the input by list and position, counting from 0 like the field errors: images[0] is 200x200 pixels; this model takes images 256 to 5760 pixels on each side.

- Lengths are measured with a 0.1-second tolerance. Sizes are checked only when the host reports them.

- A link is refused at create only when its host answers with an HTTP 4xx error or returns an empty file, for example reference_videos[0] could not be downloaded: the URL returned HTTP 404. ; other problems with an input surface after submission and fail the task (refunded).

- Have a local file? Upload it with POST /v1/files and pass the returned data.url .

## Fields this model does not accept#

Sending one of these is refused before anything is charged, instead of being ignored:

- seed , generate_audio , watermark , quality , sound and any other field from other video models → field "seed" is not supported by model minimax-h3 (with the field you sent).

- Any other unknown field → unknown field: <name> .

## Request examples#

cURL

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "768p"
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
      "model": "minimax-h3",
      "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
      "duration": 5,
      "aspect_ratio": "16:9",
      "resolution": "768p"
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
    "model": "minimax-h3",
    "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
    "duration": 5,
    "aspect_ratio": "16:9",
    "resolution": "768p"
  }),
});
const body = await response.json();
if (!response.ok) throw new Error(`${response.status} ${body.error.code}: ${body.error.message}`);
console.log(body.data.id, body.data.status);
```

### Text to video#

A 5-second 768p landscape clip.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "768p"
}'
```

### First frame#

The video starts from the image and follows its shape.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "The performer turns toward the camera as neon light sweeps across the stage",
  "images": [
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "duration": 5,
  "resolution": "768p"
}'
```

### First and last frame#

The video moves from the first image to the second, in 2K.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "The camera moves smoothly from the bottle on the table to the singer on a neon stage in one continuous shot",
  "images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png",
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "duration": 6,
  "resolution": "2K"
}'
```

### Image and audio references#

A performance that follows a character image and a music clip (the sample clip runs about 12 seconds).

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "The singer from the first reference image performs on stage in time with the reference music, warm spotlights, slow orbiting camera",
  "reference_images": [
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "reference_audios": [
    "https://cdn.beatapi.io/samples/neon-singer-preview.mp3"
  ],
  "duration": 8,
  "aspect_ratio": "16:9",
  "resolution": "768p"
}'
```

### Image and video references#

Replace the video link with your own MP4 or MOV of at most 15 seconds, at 23.976 to 60 frames per second.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "A product film: the bottle from the first reference image on a turntable, camera movement like the first reference video",
  "reference_images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png"
  ],
  "reference_videos": [
    "https://your-cdn.example.com/clips/source.mp4"
  ],
  "duration": 8,
  "resolution": "768p"
}'
```

### 2K for 15 seconds#

2K runs up to 15 seconds; 480p, 768p and 1080p run up to 30.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "An aerial shot gliding over terraced rice fields at sunrise, mist in the valleys",
  "duration": 15,
  "aspect_ratio": "16:9",
  "resolution": "2K"
}'
```

### Vertical clip for social#

A 10-second 9:16 clip at 1080p.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "minimax-h3",
  "prompt": "A dancer spins on a rooftop at night with city lights behind her while the camera circles around",
  "duration": 10,
  "aspect_ratio": "9:16",
  "resolution": "1080p"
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
    "capability_id": "minimax-h3",
    "capability_version": 1,
    "media_type": "video",
    "model": "minimax-h3",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.15,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.15,
      "billable_duration_seconds": 5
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
    "capability_id": "minimax-h3",
    "capability_version": 1,
    "media_type": "video",
    "model": "minimax-h3",
    "status": "succeeded",
    "stage": "succeeded",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": {
      "media": [
        {
          "type": "video",
          "url": "https://media.beatapi.io/outputs/task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ/0.mp4",
          "mime_type": "video/mp4"
        }
      ],
      "url": "https://media.beatapi.io/outputs/task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ/0.mp4",
      "r2_url": "https://media.beatapi.io/outputs/task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ/0.mp4"
    },
    "usage": {
      "credits_reserved": 0.15,
      "credits_settled": 0.15,
      "credits_refunded": 0,
      "credits_charged": 0.15,
      "billable_duration_seconds": 5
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

| output.media[].mime_type | string | The file type, for example video/mp4 . |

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
    "capability_id": "minimax-h3",
    "capability_version": 1,
    "media_type": "video",
    "model": "minimax-h3",
    "status": "failed",
    "stage": "failed",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": null,
    "usage": {
      "credits_reserved": 0.15,
      "credits_settled": 0,
      "credits_refunded": 0.15,
      "credits_charged": 0,
      "billable_duration_seconds": 5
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
  "model": "minimax-h3",
  "prompt": "A slow cinematic push through a misty mountain village at dawn, smoke rising from the chimneys",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "768p"
})
print("created", task["id"])
task = wait_for_task(task["id"])
if task["status"] == "failed":
    raise SystemExit(f"{task['error_code']}: {task['error_message']}")
for item in task["output"]["media"]:
    print(item["url"])
```

## Billing#

- Billed per second of video: the requested duration times the rate of the chosen resolution. Up to 15 seconds: $0.02 at 480p, $0.03 at 768p, $0.047 at 1080p and $0.05 at 2K per second; from 16 to 30 seconds every second bills at $0.04, $0.06 and $0.094 (480p, 768p, 1080p).

- Reference videos are billed per second of reference video at the output rate of the chosen resolution and duration tier: for example $0.03 per second at 768p, or $0.06 in the 16–30 second tier.

- The number of frames and reference images, reference audio and the aspect ratio do not change the price.

- The price is reserved when the task is created; usage.billable_duration_seconds on the task shows the seconds billed.

- A failed task, including one refused by moderation after submission, is refunded in full.

Current list prices, the same as on Pricing (/pricing). An account with a negotiated discount pays less; `data.usage` on the task always shows the amount actually charged.

| Option | List price (USD) |

| 8 sec · 480p | $0.16 |

| 8 sec · 768p | $0.24 |

| 8 sec · 1080p | $0.376 |

| 8 sec · 2K | $0.4 |

## Common errors#

| Error or symptom | Cause | Fix |

| 400 "resolution" must be one of: [480p 768p 1080p 2K] | 4K or another value outside the list. | Send 480p , 768p , 1080p or 2K . |

| 400 "duration" is outside its supported range | Not a whole number from 4 to 30 (at 2K, 4 to 15), or sent as a string. | Send an integer such as 5 . |

| 400 Cannot combine "images" with reference inputs in one task | Frames and reference_* in the same request. | Use frames or references. For several pictures, put them all in reference_images . |

| 400 MiniMax H3 text mode does not support aspect_ratio=adaptive | adaptive with no image or reference input. | Send a fixed ratio such as 16:9 , or leave aspect_ratio out. |

| 400 minimax-h3 audio reference requires at least one reference image or video | reference_audios on its own. | Add a reference image or video, or drop the audio. |

| 400 The reference videos run 20 seconds in total; this model takes at most 15. | The reference clips together are too long. | Trim or drop clips. |

| 400 field "seed" is not supported by model minimax-h3 | A field this model does not accept ( seed is only on minimax-h3-normal , minimax-h3-max and minimax-h3-max-turbo ). | Remove the field. |

| Task failed with content_policy_violation | The prompt, an input or the result was refused by moderation. | Change the prompt or the inputs. Retrying unchanged fails again; nothing is charged. |

| 402 insufficient_credits | The balance is below the price reserved for the request. | Top up, or lower duration or resolution . |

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

`aspect_ratio`stringOptional

Shape of the video as width:height. `adaptive` lets the model choose from the inputs.

Allowed values: `adaptive`, `21:9`, `16:9`, `4:3`, `1:1`, `3:4`, `9:16`

- Text to video: leave it out for 16:9 , or send a fixed ratio. adaptive is refused because there is nothing to adapt to.

- First frame or frames: not applied; the video follows the frame shape.

- References: leave it out for adaptive , or send a fixed ratio.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [adaptive 21:9 16:9 4:3 1:1 3:4 9:16]

- adaptive with text to video: MiniMax H3 text mode does not support aspect_ratio=adaptive

Allowed values:`adaptive``21:9``16:9``4:3``1:1``3:4``9:16`

`duration`integerOptionalDefault: 5min: 4max: 30

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–30

- From 4 to 30 seconds; 2K runs at most 15.

- If you leave it out, 5 is used.

- Above 15 seconds every second bills at the 16–30 second rate (see Billing).

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

`images`string[]OptionalminItems: 1maxItems: 2

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- With frames, the shape of the video follows the frames: aspect_ratio is not applied.

- For pictures that guide the video without being frames, use reference_images instead.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Not an https:// link: "images[0]" must be a public HTTPS URL

`model`stringRequired

The model to run.

Value: `minimax-h3`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

Allowed values:`minimax-h3`

`prompt`stringRequiredminLength: 1maxLength: 5000

What happens in the video: subject, action, camera movement and style. With references, say what each input is for.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

- Refer to inputs by their position, for example “the first reference image”.

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

`reference_audios`string[]OptionalminItems: 1maxItems: 3

Music, voice or sound to follow.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Audio needs company: send at least one reference image or one reference video with it.

- Each clip must run 2 to 15 seconds.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 3 items

- Audio without a reference image or video: minimax-h3 audio reference requires at least one reference image or video

- A clip outside 2 to 15 seconds: reference_audios[0] is 1.5 seconds long; this model takes reference audio of 2 to 15 seconds.

`reference_images`string[]OptionalminItems: 1maxItems: 9

Pictures that guide the content, characters, products or style of the video.

Items: 1–9

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Refer to them in the prompt by position.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 9 items

- Combined with images : Cannot combine "images" with reference inputs in one task

`reference_videos`string[]OptionalminItems: 1maxItems: 3

Videos to take motion, camera work or content from.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- The reference videos together may run at most 15 seconds, at 23.976 to 60 frames per second; see the limits below.

- Reference video is billed per second at the output rate of the chosen resolution and duration tier (see Billing).

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 3 items

- Together longer than the limit: The reference videos run 20 seconds in total; this model takes at most 15.

- Frame rate outside the limit: reference_videos[0] runs at 12 frames per second; this model takes 23.976 to 60.

`resolution`stringOptionalDefault: "768p"

Output resolution. Higher tiers cost more per second.

Allowed values: `480p`, `768p`, `1080p`, `2K`

Default: `768p`

- 2K runs at most 15 seconds; a longer 2K request is refused before anything is charged. 4K is not offered.

If the value is wrong

- A value not in the list (for example 720p or 4K ): "resolution" must be one of: [480p 768p 1080p 2K]

Allowed values:`480p``768p``1080p``2K`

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

PreviousVideo API (/docs/video-api)NextMiniMax H3 Fast (/docs/api-reference/video-api/minimax-h3-fast)
