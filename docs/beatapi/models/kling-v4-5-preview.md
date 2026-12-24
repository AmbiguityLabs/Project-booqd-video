<!-- Source: https://beatapi.io/docs/api-reference/video-api/kling-v4-5-preview | Downloaded: 2026-12-24T15:46:30.575Z -->

API Reference

# Kling 4.5 Preview

Copy page

POST`/v1/videos/tasks`Try it

`https://api.beatapi.io`

Text to videocURLPythonJavaScriptTypeScript

```
curl --request POST 'https://api.beatapi.io/v1/videos/tasks' \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header "Content-Type: application/json" \
  --data '{
  "model": "kling-v4.5-preview",
  "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
  "duration": 5,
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
    "capability_id": "kling-v4.5-preview",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4.5-preview",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.788,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.788,
      "billable_duration_seconds": 5
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

Generate 4–45 second 1080p videos with sound from text, a first frame or a first and last frame, and try ideas first as cheaper 480p drafts that turn into the 1080p final.

- Asynchronous: the create call returns a task ID; the video arrives when the task succeeds.

- Three ways in: text only, a first frame, or a first and a last frame. There are no reference images, videos or audio.

- Finals are 1080p, 4 to 45 seconds long, in one of six aspect ratios.

- Drafts: draft: true makes a 480p trial; within 7 days draft_task_id turns it into one 1080p final with the same prompt, frames, length, ratio and sound.

- Billed per second of output: $0.049 for a 480p draft, $0.1576 at 1080p. Sound does not change the price, and a failed task costs nothing.

Info: Kling 4.5 Preview is a preview model: its fields, limits and output may still change before a stable release. Pin the model ID `kling-v4.5-preview` and check this page when you upgrade.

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

| Text to video | model , prompt | Send no images . |

| First frame | model , prompt , images (1 link) | The video starts from the image. |

| First and last frame | model , prompt , images (2 links) | images[0] is the first frame, images[1] the last. |

| Final from a draft | model , draft_task_id | No prompt and no images : the final keeps what the draft was made from. Only resolution ( 1080p ) may be sent with it. |

## Request parameters#

### model#

`string` · Required

The model to run.

Value: `kling-v4.5-preview`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

### prompt#

`string` · Optional

What happens in the video: subject, action, camera movement, style and sound.

Length: 1–5000 characters

- Required, except with draft_task_id : a final keeps its draft’s prompt and refuses a new one.

- Length is counted in characters (a CJK character counts as one).

If the value is wrong

- Missing (unless draft_task_id is sent): "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

### images#

`string[]` · Optional

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- There are no reference images: every image is a frame.

- Not sent with draft_task_id : the final keeps the draft’s frames.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Not an https:// link: "images[0]" must be a public HTTPS URL

### duration#

`integer` · Optional · Default: `5`

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–45

- If you leave it out, 5 is sent.

- The price is based on the seconds of video delivered, at the resolution’s per-second price.

- Not sent with draft_task_id : the final has the draft’s length.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

### aspect_ratio#

`string` · Optional · Default: `16:9`

Shape of the video as width:height.

Allowed values: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`

Default: `16:9`

- Defaults to 16:9 . There is no adaptive or auto : choose one of the six ratios, also with frames.

- Not sent with draft_task_id : the final keeps the draft’s ratio.

If the value is wrong

- A value not in the list, such as adaptive : "aspect_ratio" must be one of: [16:9 9:16 1:1 4:3 3:4 21:9]

### resolution#

`string` · Optional · Default: `1080p`

Output resolution: `1080p` for a video, `480p` for a draft.

Allowed values: `480p`, `1080p`

Default: `1080p`

- Leave it out: a video is 1080p , a draft ( draft: true ) 480p , and a final from a draft 1080p .

- 480p is only for drafts. There is no 720p or 4K.

If the value is wrong

- 480p without draft: true : Kling 4.5 Preview renders 1080p; 480p is only for a draft: send "draft": true

- A draft with a resolution other than 480p: a draft is 480p only; leave resolution out or send "480p"

- A final from a draft with a resolution other than 1080p: a final video from a draft is 1080p; leave resolution out or send "1080p"

- A value not in the list (for example 720p ): "resolution" must be one of: [480p 1080p]

### generate_audio#

`boolean` · Optional · Default: `true`

Whether the video has a generated soundtrack. On by default; the price is the same either way.

Default: `true`

- Not sent with draft_task_id : the final keeps the draft’s audio setting.

If the value is wrong

- Not true or false: "generate_audio" must be a boolean

### draft#

`boolean` · Optional

Make a 480p draft: a cheaper trial of the video that you can later turn into a 1080p final with `draft_task_id`.

- A draft is 480p only: leave resolution out or send 480p . It takes text or frames, 4 to 45 seconds, like any other request.

- A draft is a task of its own, billed at the 480p price. Keep its task ID: it can be turned into a final within 7 days.

- Do not send it together with draft_task_id .

If the value is wrong

- Sent with draft_task_id : send either draft or draft_task_id, not both

- A draft with a resolution other than 480p: a draft is 480p only; leave resolution out or send "480p"

### draft_task_id#

`string` · Optional

The task ID of your own finished draft (`task_` followed by 32 letters or digits): makes the 1080p final from it.

- Besides draft_task_id you may send only resolution , and only 1080p (the default).

- The final keeps the draft’s prompt, frames, length, aspect ratio and audio setting; prompt is not needed and is refused.

- The draft must have succeeded and be no older than 7 days. Each draft can be turned into a final once.

- The final is billed as a separate task, at the 1080p price for the seconds it delivers.

If the value is wrong

- Any other field, such as prompt or duration : prompt cannot be sent with draft_task_id: the final video keeps what the draft was made from

- Not a draft of yours: draft_task_id does not name a draft of yours

- Not a task ID: "draft_task_id" must be the task id of an earlier draft: "task_" followed by 32 letters or digits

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

- prompt is required except with draft_task_id

- images are frames: one is the first frame, two the first and last frame in that order; there are no reference inputs

- the video is 1080p; draft makes a 480p draft instead, and draft_task_id, the id of your own finished draft of the last 7 days, makes one 1080p final from it and takes only resolution beside it

- billed per output second at the resolution's rate, the same with or without generate_audio; a draft and its final are billed separately

## Input media limits#

Before creating the task, the gateway checks the inputs it can read against these limits and refuses one outside them with a `400 bad_request` that names the input; nothing is charged. Not every input is read in advance: some models check an input only when the task runs, and an input whose host does not answer in time is usually let through. Such an input can fail the task later, and the failed task is refunded.

- Frames must be public HTTPS links that answer without a login. Use JPEG, PNG or WebP; an image the model cannot read fails the task after submission, and the task is refunded.

- Have a local file? Upload it with POST /v1/files and pass the returned data.url .

## Drafts and finals#

A draft is a cheap 480p trial. When you like it, make the final from its task ID; nothing else needs to be sent again.

|  | Draft | Final from a draft |

| Request | draft: true with the usual fields | draft_task_id , with at most resolution: "1080p" |

| resolution | 480p only | 1080p only |

| prompt , images , duration , aspect_ratio , generate_audio | As for any video | Not sent; the final keeps the draft’s |

| Billing | A task of its own, at the 480p price per second | A separate task, at the 1080p price per second |

- A draft can be turned into a final within 7 days, and only once. A draft does not have to be turned into a final.

- A final is made from your own drafts of this model only, and only once the draft has succeeded.

## Fields this model does not accept#

Sending one of these is refused before anything is charged, instead of being ignored:

- reference_images , reference_videos , reference_audios , task_type or seed → field "reference_images" is not supported by model kling-v4.5-preview (with the field you sent).

- A name no BeatAPI video model uses → unknown field: <name> .

## Request examples#

cURL

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4.5-preview",
  "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
  "duration": 5,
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
      "model": "kling-v4.5-preview",
      "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
      "duration": 5,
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
    "model": "kling-v4.5-preview",
    "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
    "duration": 5,
    "aspect_ratio": "16:9"
  }),
});
const body = await response.json();
if (!response.ok) throw new Error(`${response.status} ${body.error.code}: ${body.error.message}`);
console.log(body.data.id, body.data.status);
```

### Text to video#

A 5-second 1080p landscape clip with sound.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4.5-preview",
  "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
  "duration": 5,
  "aspect_ratio": "16:9"
}'
```

### First and last frame#

The video moves from the first image to the second.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4.5-preview",
  "prompt": "The camera pushes in from the bottle on the table to the singer on a neon stage in one continuous move",
  "images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png",
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "duration": 8
}'
```

### Make a draft#

A 480p trial. Keep the task ID from the response to make the final.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4.5-preview",
  "prompt": "A product film: a glass bottle turns on a pedestal, soft studio light, slow orbiting camera",
  "duration": 10,
  "aspect_ratio": "9:16",
  "draft": true
}'
```

### Final from a draft#

Replace the task ID with that of your own finished draft. Send nothing else besides it.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4.5-preview",
  "draft_task_id": "task_7Qm2Xc9LpR4vT8sKa1Nf6YbH3eWdJ0uZ"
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
    "capability_id": "kling-v4.5-preview",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4.5-preview",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.788,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.788,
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
    "capability_id": "kling-v4.5-preview",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4.5-preview",
    "status": "succeeded",
    "stage": "succeeded",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": {
      "media": [
        {
          "type": "video",
          "url": "https://media.beatapi.io/outputs/task_9Rk4Vd2MsQ7wY1xLb3Pg8ZcJ5fTeH6nA/0.mp4",
          "mime_type": "video/mp4"
        }
      ],
      "url": "https://media.beatapi.io/outputs/task_9Rk4Vd2MsQ7wY1xLb3Pg8ZcJ5fTeH6nA/0.mp4",
      "r2_url": "https://media.beatapi.io/outputs/task_9Rk4Vd2MsQ7wY1xLb3Pg8ZcJ5fTeH6nA/0.mp4"
    },
    "usage": {
      "credits_reserved": 0.788,
      "credits_settled": 0.788,
      "credits_refunded": 0,
      "credits_charged": 0.788,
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
    "capability_id": "kling-v4.5-preview",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4.5-preview",
    "status": "failed",
    "stage": "failed",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": null,
    "usage": {
      "credits_reserved": 0.788,
      "credits_settled": 0,
      "credits_refunded": 0.788,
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
  "model": "kling-v4.5-preview",
  "prompt": "Waves crash against a basalt cliff at dusk, white spray in warm golden light, the camera slowly pushes in",
  "duration": 5,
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

- The price is the seconds of video delivered times the per-second price of the resolution: $0.049 a second for a 480p draft and $0.1576 a second at 1080p. aspect_ratio , sound and the number of frames do not change it.

- A draft and the final made from it are two tasks, each billed at its own resolution: a 10-second draft costs $0.49 and its 1080p final $1.576.

- The table below lists the price of an 8-second clip; the 480p row is the draft price.

- The price for the requested duration (5 if you leave it out; for a final, the draft’s length) is reserved when the task is created and settled on the seconds delivered; data.usage.billable_duration_seconds shows the seconds it is based on.

- A failed task, including one refused by moderation after submission, is refunded in full.

Current list prices, the same as on Pricing (/pricing). An account with a negotiated discount pays less; `data.usage` on the task always shows the amount actually charged.

| Option | List price (USD) |

| 8 sec · 480p | $0.392 |

| 8 sec · 1080p | $1.2608 |

## Common errors#

| Error or symptom | Cause | Fix |

| 400 Kling 4.5 Preview renders 1080p; 480p is only for a draft: send "draft": true | resolution: "480p" on an ordinary request. | Send draft: true for a 480p draft, or leave resolution out for 1080p. |

| 400 "aspect_ratio" must be one of: [16:9 9:16 1:1 4:3 3:4 21:9] | adaptive , auto or another ratio. | Choose one of the six ratios, or leave it out for 16:9 . |

| 400 prompt cannot be sent with draft_task_id: the final video keeps what the draft was made from | A final from a draft carries a field the draft fixed (here prompt ). | Send only model and draft_task_id , and at most resolution: "1080p" . |

| The final from a draft is refused or fails | The draft has not succeeded yet, failed, is older than 7 days, was already turned into a final, or is not a Kling 4.5 Preview draft. | Wait until the draft succeeds and make one final from it within 7 days; otherwise make a new draft. Nothing is charged. |

| Task failed with content_policy_violation | The prompt, a frame or the result was refused by moderation (real people, public figures, copyrighted characters). | Change the input. Retrying unchanged fails again; nothing is charged. |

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

Shape of the video as width:height.

Allowed values: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`

Default: `16:9`

- Defaults to 16:9 . There is no adaptive or auto : choose one of the six ratios, also with frames.

- Not sent with draft_task_id : the final keeps the draft’s ratio.

If the value is wrong

- A value not in the list, such as adaptive : "aspect_ratio" must be one of: [16:9 9:16 1:1 4:3 3:4 21:9]

Allowed values:`16:9``9:16``1:1``4:3``3:4``21:9`

`draft`booleanOptional

Make a 480p draft: a cheaper trial of the video that you can later turn into a 1080p final with `draft_task_id`.

- A draft is 480p only: leave resolution out or send 480p . It takes text or frames, 4 to 45 seconds, like any other request.

- A draft is a task of its own, billed at the 480p price. Keep its task ID: it can be turned into a final within 7 days.

- Do not send it together with draft_task_id .

If the value is wrong

- Sent with draft_task_id : send either draft or draft_task_id, not both

- A draft with a resolution other than 480p: a draft is 480p only; leave resolution out or send "480p"

`draft_task_id`stringOptionalformat: task-id

The task ID of your own finished draft (`task_` followed by 32 letters or digits): makes the 1080p final from it.

- Besides draft_task_id you may send only resolution , and only 1080p (the default).

- The final keeps the draft’s prompt, frames, length, aspect ratio and audio setting; prompt is not needed and is refused.

- The draft must have succeeded and be no older than 7 days. Each draft can be turned into a final once.

- The final is billed as a separate task, at the 1080p price for the seconds it delivers.

If the value is wrong

- Any other field, such as prompt or duration : prompt cannot be sent with draft_task_id: the final video keeps what the draft was made from

- Not a draft of yours: draft_task_id does not name a draft of yours

- Not a task ID: "draft_task_id" must be the task id of an earlier draft: "task_" followed by 32 letters or digits

`duration`integerOptionalDefault: 5min: 4max: 45

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–45

- If you leave it out, 5 is sent.

- The price is based on the seconds of video delivered, at the resolution’s per-second price.

- Not sent with draft_task_id : the final has the draft’s length.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

`generate_audio`booleanOptionalDefault: true

Whether the video has a generated soundtrack. On by default; the price is the same either way.

Default: `true`

- Not sent with draft_task_id : the final keeps the draft’s audio setting.

If the value is wrong

- Not true or false: "generate_audio" must be a boolean

`images`string[]OptionalminItems: 1maxItems: 2

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- There are no reference images: every image is a frame.

- Not sent with draft_task_id : the final keeps the draft’s frames.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Not an https:// link: "images[0]" must be a public HTTPS URL

`model`stringRequired

The model to run.

Value: `kling-v4.5-preview`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

Allowed values:`kling-v4.5-preview`

`prompt`stringOptionalminLength: 1maxLength: 5000

What happens in the video: subject, action, camera movement, style and sound.

Length: 1–5000 characters

- Required, except with draft_task_id : a final keeps its draft’s prompt and refuses a new one.

- Length is counted in characters (a CJK character counts as one).

If the value is wrong

- Missing (unless draft_task_id is sent): "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

`resolution`stringOptionalDefault: "1080p"

Output resolution: `1080p` for a video, `480p` for a draft.

Allowed values: `480p`, `1080p`

Default: `1080p`

- Leave it out: a video is 1080p , a draft ( draft: true ) 480p , and a final from a draft 1080p .

- 480p is only for drafts. There is no 720p or 4K.

If the value is wrong

- 480p without draft: true : Kling 4.5 Preview renders 1080p; 480p is only for a draft: send "draft": true

- A draft with a resolution other than 480p: a draft is 480p only; leave resolution out or send "480p"

- A final from a draft with a resolution other than 1080p: a final video from a draft is 1080p; leave resolution out or send "1080p"

- A value not in the list (for example 720p ): "resolution" must be one of: [480p 1080p]

Allowed values:`480p``1080p`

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

PreviousKling V4 Flash (/docs/api-reference/video-api/kling-v4-flash)NextKling 2.6 Motion Control (/docs/api-reference/video-api/kling-2-6-motion-control)
