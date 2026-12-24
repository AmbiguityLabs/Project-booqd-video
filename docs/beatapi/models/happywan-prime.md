<!-- Source: https://beatapi.io/docs/api-reference/video-api/happywan-prime | Downloaded: 2026-12-24T15:46:30.501Z -->

API Reference

# HappyWan Prime

Copy page

POST`/v1/videos/tasks`Try it

`https://api.beatapi.io`

Text to videocURLPythonJavaScriptTypeScript

```
curl --request POST 'https://api.beatapi.io/v1/videos/tasks' \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header "Content-Type: application/json" \
  --data '{
  "model": "happywan-prime",
  "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "720p"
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
    "capability_id": "happywan-prime",
    "capability_version": 1,
    "media_type": "video",
    "model": "happywan-prime",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.5295,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.5295,
      "billable_duration_seconds": 5
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

The faster version of HappyWan. Generate 4–45 second videos at 480p, 720p or 1080p from text, a first frame with an optional last frame, or up to 50 reference images, 10 reference videos and 10 audio clips; edit or extend a reference video.

- The faster version of HappyWan: tasks finish sooner, with the same fields, limits and output. Send happywan-prime instead of happywan .

- Asynchronous: the create call returns a task ID; the video arrives when the task succeeds.

- Clips of 4 to 45 seconds in one request; duration is a whole number of seconds.

- Three ways in: text only, a first frame with an optional last frame, or references: images, videos and audio.

- task_type turns a reference video into a video to edit or a video to extend.

- Billed per output second at the resolution’s rate; reference video seconds are billed at their own, lower rate. A failed task costs nothing.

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

| Text to video | model , prompt | Send no media arrays. |

| First frame | model , prompt , images (1 link) | The video starts from the image. |

| First and last frame | model , prompt , images (2 links) | images[0] is the first frame, images[1] the last. |

| References | model , prompt , and at least one of reference_images , reference_videos , reference_audios | Up to 50 images, 10 videos and 10 audio clips; audio needs an image or a video beside it. Cannot be combined with images . Use task_type to edit or extend a reference video. |

## Request parameters#

### model#

`string` · Required

The model to run.

Value: `happywan-prime`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

### prompt#

`string` · Required

What happens in the video: subject, action, camera movement, style and sound. With references, say what each input is for.

Length: 1–20000 characters

- Length is counted in characters (a CJK character counts as one).

- Refer to references the official way, numbered in order within each kind: Image 1 , Video 1 and Audio 1 . A Chinese prompt uses the Chinese words for image, video and audio with the same numbers. Image 1 is the first item in reference_images , Video 1 the first in reference_videos , Audio 1 the first in reference_audios .

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

### images#

`string[]` · Optional

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- For pictures that guide the video without being frames, use reference_images instead.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Not an https:// link: "images[0]" must be a public HTTPS URL

### reference_images#

`string[]` · Optional

Pictures that guide the content, characters, products or style of the video.

Items: 1–50

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Images are used in list order; refer to them in the prompt as Image 1 , Image 2 and so on.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 50 items

- Combined with images : Cannot combine "images" with reference inputs in one task

### reference_videos#

`string[]` · Optional

Videos to take motion, camera work or content from, or the video to edit or extend (see `task_type`).

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Send MP4 or MOV files at public HTTPS links: each 2–45 seconds and at most 200 MB, all of them together at most 45 seconds.

- Refer to them in the prompt as Video 1 , Video 2 and so on.

- Their seconds are billed: see Billing.

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 10 items

### reference_audios#

`string[]` · Optional

Music, voice or sound to follow.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Send at least one reference image or reference video with them; audio alone is not accepted.

- WAV or MP3 only: each 2–45 seconds and at most 15 MB, all of them together at most 45 seconds.

- Refer to them in the prompt as Audio 1 , Audio 2 and so on.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 10 items

- Sent without a reference image or video: HappyWan "reference_audios" need at least one reference image or reference video

### duration#

`integer` · Optional · Default: `5`

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–45

- If you leave it out, 5 is used and billed, except for an edit.

- Seconds are billed (see Billing), so this is the main lever on the price.

- With task_type: "edit" , leave it out or send -1 : the output follows the length of the source video.

- With task_type: "extend" it is the length of the new segment only, 4–45 seconds.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

- With task_type: "edit" , any value other than -1 : an edit keeps the source video's length: omit duration or send -1

### aspect_ratio#

`string` · Optional

Shape of the video as width:height.

Allowed values: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `adaptive`

- If you leave it out: with a reference video, the video follows the reference video ( adaptive ); with a first frame, it takes the standard ratio nearest to that image ( 21:9 , 16:9 , 4:3 , 1:1 , 3:4 or 9:16 ); with text only, 16:9 .

- adaptive follows the reference video and is accepted only with at least one entry in reference_videos .

- With task_type edit or extend , leave it out or send adaptive ; any other value is refused with a 400.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [16:9 9:16 1:1 4:3 3:4 21:9 adaptive]

- Sent as adaptive without a reference video: HappyWan aspect_ratio "adaptive" follows a reference video: send one in "reference_videos" or choose a ratio

- A ratio other than adaptive with task_type edit or extend : task_type "edit" keeps the reference video's aspect ratio: omit aspect_ratio or send "adaptive"

### resolution#

`string` · Optional · Default: `720p`

Output resolution. Higher resolution costs more per second.

Allowed values: `480p`, `720p`, `1080p`

Default: `720p`

If the value is wrong

- A value not in the list (for example 4K ): "resolution" must be one of: [480p 720p 1080p]

### generate_audio#

`boolean` · Optional · Default: `true`

Whether the video has a generated soundtrack. On by default; the price is the same either way.

Default: `true`

If the value is wrong

- Not true or false: "generate_audio" must be a boolean

### seed#

`integer` · Optional

An optional number for the random generator; leave it out for a random seed.

Range: 0–2147483647

- It is accepted, but results are not guaranteed to be reproducible, even with the same seed and request.

If the value is wrong

- Outside the range: "seed" is outside its supported range

### task_type#

`string` · Optional

What `reference_videos` are for: material for a new video (`reference`), a video to edit (`edit`), or a video to extend (`extend`). Leave it out (`auto`) to let the model decide from the prompt.

Allowed values: `auto`, `reference`, `edit`, `extend`

- edit and extend need the source video in reference_videos . See Editing a video and Extending a video below.

If the value is wrong

- A value not in the list: "task_type" must be one of: [auto reference edit extend]

- edit or extend without a reference video: task_type "edit" needs a video in "reference_videos"

- reference without any reference input: task_type "reference" needs reference inputs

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

- images are frames: one is the first frame, two the first and last frame in that order

- reference videos are public MP4 or MOV links of 2-45 seconds each; reference_audios need at least one reference image or reference video

- reference videos run 45 seconds at most together; reference audio clips are WAV or MP3 of 2-45 seconds each, up to 15 MB each and 45 seconds together

- aspect_ratio adaptive follows the reference video and needs reference_videos; without aspect_ratio the video takes the reference video's frame, with images the standard ratio nearest the first frame, otherwise 16:9

- task_type edit changes a reference video and keeps its length and frame: omit duration (or send -1) and aspect_ratio (or send adaptive)

- task_type extend continues a reference video at its frame, duration being the length of the new part: omit aspect_ratio or send adaptive

- the prompt names inputs by kind and order: Image 1, Video 1, Audio 1 (a Chinese prompt uses the Chinese words for image, video and audio with the same numbers)

- billed per second: the output seconds at the resolution's rate, the same with or without references, plus the reference videos' total seconds at the resolution's lower reference-video rate, each rounded up

## Input media limits#

Before creating the task, the gateway checks the inputs it can read against these limits and refuses one outside them with a `400 bad_request` that names the input; nothing is charged. Not every input is read in advance: some models check an input only when the task runs, and an input whose host does not answer in time is usually let through. Such an input can fail the task later, and the failed task is refunded.

| Media | Limits checked before the task is created |

| Images | width and height 240–8000 px; at most 30 MB each |

| Videos | each 2–45 s; 45 s in total; at most 200 MB each |

| Audio | each 2–45 s; 45 s in total; at most 15 MB each |

- Reference images: at most 50. Reference videos: at most 10, MP4 or MOV, each 2–45 seconds, together at most 45 seconds. Reference audio: at most 10, WAV or MP3 only, each 2–45 seconds and at most 15 MB, together at most 45 seconds, and only beside a reference image or video.

- First and last frames ( images , at most 2) cannot be combined with any reference.

- A request over these counts, lengths or sizes is refused before anything is charged. The audio format is not checked beforehand: a file that is not WAV or MP3 can fail the task, which is then refunded.

- Reference videos must be public MP4 or MOV links that can be read without signing in: their length is read before the task is created and is billed (see Billing). A file the model cannot use fails the task after submission with bad_request , and the task is refunded.

- Have a local file? Upload it with POST /v1/files and pass the returned data.url .

## HappyWan Prime and HappyWan#

HappyWan Prime is Alibaba’s faster version of HappyWan: tasks finish sooner, and the request fields, limits and output are the same. It costs more per output second, and the seconds of a reference video are billed at a lower rate of their own. Choose `happywan` for the lowest price, `happywan-prime` when turnaround matters.

| Resolution | Prime: output, per second | Prime: reference video, per second | HappyWan: per second (output and reference) |

| 480p | $0.0529 | $0.0357 | $0.0353 |

| 720p | $0.1059 | $0.0715 | $0.0706 |

| 1080p | $0.2118 | $0.1429 | $0.1412 |

## Writing the prompt#

Describe the shot: subject, action, camera movement, style and sound. With references, say what each one is for and name it the official way, numbered in order within each kind: `Image 1`, `Video 1` and `Audio 1`; a Chinese prompt uses the Chinese words for image, video and audio with the same numbers. `Image 2` is the second item in `reference_images`, and so on. First and last frames are simply the `images` field and need no name in the prompt.

## Editing and extending a video#

| task_type | What it does | Needs |

| auto (or left out) | The model decides from the prompt and the inputs. | — |

| reference | A new video that uses the references as material. | At least one reference input |

| edit | Changes a reference video: clothes, background, light or style, keeping its motion. | reference_videos |

| extend | Continues a reference video after its end; the result is the new segment only. | reference_videos |

## Editing a video#

Send `task_type: "edit"` with the source video in `reference_videos`, and say in the prompt what to change.

- duration : leave it out or send -1 . The output follows the length of the source video.

- aspect_ratio : leave it out or send adaptive . Any other value is refused with a 400.

- Billing: the output seconds (about the source length) at the output rate, plus the source video seconds at the reference video rate. A 10-second source at 720p: 10 × $0.1059 + 10 × $0.0715 = $1.77.

## Extending a video#

Send `task_type: "extend"` with the source video in `reference_videos`. The new segment continues after the end of the source.

- duration : the seconds of the new segment, 4–45. The result contains only the new segment.

- aspect_ratio : leave it out or send adaptive . Any other value is refused with a 400.

- Billing: the new seconds at the output rate plus the source video seconds at the reference video rate, each rounded up. An 8-second source extended by 5 seconds at 720p: 5 × $0.1059 + 8 × $0.0715 = $1.10.

## How billed seconds are computed#

Output seconds and reference video seconds are each rounded up and billed at their own rate for the resolution: output $0.0529 at 480p, $0.1059 at 720p and $0.2118 at 1080p; reference video $0.0357, $0.0715 and $0.1429.

| Request at 720p | Billed seconds | Price |

| Text only, 5 seconds | 5 output | 5 × $0.1059 = $0.5295 |

| 5 seconds with a 10-second reference video | 5 output + 10 reference | 5 × $0.1059 + 10 × $0.0715 = $1.2445 |

| Extend an 8-second video by 5 seconds | 5 output + 8 reference | 5 × $0.1059 + 8 × $0.0715 = $1.1015 |

- The default resolution is 720p , a balance of cost and speed: draft at 480p , and render finals at 1080p .

## Request examples#

cURL

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "happywan-prime",
  "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "720p"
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
      "model": "happywan-prime",
      "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
      "duration": 5,
      "aspect_ratio": "16:9",
      "resolution": "720p"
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
    "model": "happywan-prime",
    "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
    "duration": 5,
    "aspect_ratio": "16:9",
    "resolution": "720p"
  }),
});
const body = await response.json();
if (!response.ok) throw new Error(`${response.status} ${body.error.code}: ${body.error.message}`);
console.log(body.data.id, body.data.status);
```

### Text to video#

A 5-second 720p landscape clip.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "happywan-prime",
  "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "720p"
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
  "model": "happywan-prime",
  "prompt": "The camera pushes in from the bottle on the table to the singer on a neon stage in one continuous move",
  "images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png",
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "duration": 8,
  "resolution": "1080p"
}'
```

### Image and audio references#

A performance that follows a character image and a music clip.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "happywan-prime",
  "prompt": "The singer from Image 1 performs on stage in time with Audio 1, warm spotlights, slow orbiting camera",
  "reference_images": [
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "reference_audios": [
    "https://cdn.beatapi.io/samples/neon-singer-preview.mp3"
  ],
  "duration": 10,
  "aspect_ratio": "9:16"
}'
```

### Edit a video#

Replace the video link with your own MP4 or MOV. No `duration` or `aspect_ratio`: the result keeps the length and frame of the source.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "happywan-prime",
  "prompt": "In Video 1, change the red dress of the dancer to a white suit; keep the motion, camera and lighting",
  "reference_videos": [
    "https://your-cdn.example.com/clips/source.mp4"
  ],
  "task_type": "edit"
}'
```

### Extend a video#

Replace the video link with your own MP4 or MOV. Six new seconds that continue the clip; billed as 6 seconds plus the source seconds.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "happywan-prime",
  "prompt": "Continue Video 1: the dancer turns toward the window as the camera slowly pulls back",
  "reference_videos": [
    "https://your-cdn.example.com/clips/source.mp4"
  ],
  "task_type": "extend",
  "duration": 6,
  "aspect_ratio": "adaptive"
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
    "capability_id": "happywan-prime",
    "capability_version": 1,
    "media_type": "video",
    "model": "happywan-prime",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.5295,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.5295,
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
    "capability_id": "happywan-prime",
    "capability_version": 1,
    "media_type": "video",
    "model": "happywan-prime",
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
      "credits_reserved": 0.5295,
      "credits_settled": 0.5295,
      "credits_refunded": 0,
      "credits_charged": 0.5295,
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
    "capability_id": "happywan-prime",
    "capability_version": 1,
    "media_type": "video",
    "model": "happywan-prime",
    "status": "failed",
    "stage": "failed",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": null,
    "usage": {
      "credits_reserved": 0.5295,
      "credits_settled": 0,
      "credits_refunded": 0.5295,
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
  "model": "happywan-prime",
  "prompt": "A slow tracking shot through a rain-lit night market, neon reflections on wet stone, steam rising from food stalls",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "720p"
})
print("created", task["id"])
task = wait_for_task(task["id"])
if task["status"] == "failed":
    raise SystemExit(f"{task['error_code']}: {task['error_message']}")
for item in task["output"]["media"]:
    print(item["url"])
```

## Billing#

- The price follows the resolution and the number of seconds you request ( duration , 5 if you leave it out; for an edit, the source length). 1080p costs more per second than 720p. aspect_ratio , sound, seed , images, reference images and reference audio do not change it.

- With a reference video, its seconds (rounded up) are added at the lower reference video rate: a 3.2-second reference with a 5-second output at 720p bills 5 × $0.1059 + 4 × $0.0715 = $0.8155.

- The table below shows 8-second clips without a reference video; other lengths are priced per second at the same rate for their resolution.

- The price is reserved when the task is created; data.usage.billable_duration_seconds shows the seconds it is based on.

- A failed task, including one refused by moderation after submission, is refunded in full.

Current list prices, the same as on Pricing (/pricing). An account with a negotiated discount pays less; `data.usage` on the task always shows the amount actually charged.

| Option | List price (USD) |

| 8 sec · 480p | $0.4232 |

| 8 sec · 720p | $0.8472 |

| 8 sec · 1080p | $1.6944 |

## Common errors#

| Error or symptom | Cause | Fix |

| 400 "resolution" must be one of: [480p 720p 1080p] | 4K or 540p . | Send 480p , 720p or 1080p . |

| 400 "duration" is outside its supported range | Below 4, above 45, a decimal, or a string; or -1 without task_type: "edit" . | Send an integer from 4 to 45, such as 8 . For an edit, leave duration out. |

| 400 an edit keeps the source video's length: omit duration or send -1 | duration other than -1 with task_type: "edit" . | Leave duration out, or send -1 . |

| 400 task_type "edit" keeps the reference video's aspect ratio: omit aspect_ratio or send "adaptive" | A fixed aspect_ratio such as 16:9 with task_type edit (or extend ). | Leave aspect_ratio out or send adaptive . |

| 400 bad_request naming a reference input | Reference videos or reference audio longer than 45 seconds together, or a file outside the limits above. | Trim or drop references to fit the limits. Nothing was charged. |

| 400 Cannot combine "images" with reference inputs in one task | Frames and reference_* in the same request. | Use frames or references. For several pictures, put them all in reference_images . |

| 400 HappyWan aspect_ratio "adaptive" follows a reference video: send one in "reference_videos" or choose a ratio | aspect_ratio: "adaptive" without a reference video. | Send a video in reference_videos , or choose a ratio such as 16:9 . |

| 400 task_type "extend" needs a video in "reference_videos" | task_type: "extend" without a reference video. | Add the video to continue in reference_videos . |

| Task failed with bad_request | An image, video or audio link the model could not fetch or use (a private or expired link, a file that is not media). | Use a public HTTPS link to a real media file, or upload it with POST /v1/files . The failed task was refunded. |

| Task failed with content_policy_violation | The prompt, an input or the result was refused by moderation. | Change the prompt or the input. Retrying unchanged fails again; nothing is charged. |

| 402 insufficient_credits | The balance is below the price reserved for the request; long clips and long reference videos at 1080p cost the most. | Top up, shorten duration or the reference video, or use 720p . |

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

Shape of the video as width:height.

Allowed values: `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, `21:9`, `adaptive`

- If you leave it out: with a reference video, the video follows the reference video ( adaptive ); with a first frame, it takes the standard ratio nearest to that image ( 21:9 , 16:9 , 4:3 , 1:1 , 3:4 or 9:16 ); with text only, 16:9 .

- adaptive follows the reference video and is accepted only with at least one entry in reference_videos .

- With task_type edit or extend , leave it out or send adaptive ; any other value is refused with a 400.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [16:9 9:16 1:1 4:3 3:4 21:9 adaptive]

- Sent as adaptive without a reference video: HappyWan aspect_ratio "adaptive" follows a reference video: send one in "reference_videos" or choose a ratio

- A ratio other than adaptive with task_type edit or extend : task_type "edit" keeps the reference video's aspect ratio: omit aspect_ratio or send "adaptive"

Allowed values:`16:9``9:16``1:1``4:3``3:4``21:9``adaptive`

`duration`integerOptionalDefault: 5min: 4max: 45

Length of the video in seconds, a whole number.

Default: `5`

Range: 4–45

- If you leave it out, 5 is used and billed, except for an edit.

- Seconds are billed (see Billing), so this is the main lever on the price.

- With task_type: "edit" , leave it out or send -1 : the output follows the length of the source video.

- With task_type: "extend" it is the length of the new segment only, 4–45 seconds.

If the value is wrong

- Outside the range or not a whole number: "duration" is outside its supported range

- With task_type: "edit" , any value other than -1 : an edit keeps the source video's length: omit duration or send -1

`generate_audio`booleanOptionalDefault: true

Whether the video has a generated soundtrack. On by default; the price is the same either way.

Default: `true`

If the value is wrong

- Not true or false: "generate_audio" must be a boolean

`images`string[]OptionalminItems: 1maxItems: 2

A first frame, or a first and a last frame.

Items: 1–2

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- One link: the video starts from this image. Two links: images[0] is the first frame and images[1] the last.

- For pictures that guide the video without being frames, use reference_images instead.

If the value is wrong

- More than two links: "images" accepts at most 2 items

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Not an https:// link: "images[0]" must be a public HTTPS URL

`model`stringRequired

The model to run.

Value: `happywan-prime`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

Allowed values:`happywan-prime`

`prompt`stringRequiredminLength: 1maxLength: 20000

What happens in the video: subject, action, camera movement, style and sound. With references, say what each input is for.

Length: 1–20000 characters

- Length is counted in characters (a CJK character counts as one).

- Refer to references the official way, numbered in order within each kind: Image 1 , Video 1 and Audio 1 . A Chinese prompt uses the Chinese words for image, video and audio with the same numbers. Image 1 is the first item in reference_images , Video 1 the first in reference_videos , Audio 1 the first in reference_audios .

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

`reference_audios`string[]OptionalminItems: 1maxItems: 10

Music, voice or sound to follow.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Send at least one reference image or reference video with them; audio alone is not accepted.

- WAV or MP3 only: each 2–45 seconds and at most 15 MB, all of them together at most 45 seconds.

- Refer to them in the prompt as Audio 1 , Audio 2 and so on.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 10 items

- Sent without a reference image or video: HappyWan "reference_audios" need at least one reference image or reference video

`reference_images`string[]OptionalminItems: 1maxItems: 50

Pictures that guide the content, characters, products or style of the video.

Items: 1–50

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Images are used in list order; refer to them in the prompt as Image 1 , Image 2 and so on.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 50 items

- Combined with images : Cannot combine "images" with reference inputs in one task

`reference_videos`string[]OptionalminItems: 1maxItems: 10

Videos to take motion, camera work or content from, or the video to edit or extend (see `task_type`).

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Send MP4 or MOV files at public HTTPS links: each 2–45 seconds and at most 200 MB, all of them together at most 45 seconds.

- Refer to them in the prompt as Video 1 , Video 2 and so on.

- Their seconds are billed: see Billing.

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 10 items

`resolution`stringOptionalDefault: "720p"

Output resolution. Higher resolution costs more per second.

Allowed values: `480p`, `720p`, `1080p`

Default: `720p`

If the value is wrong

- A value not in the list (for example 4K ): "resolution" must be one of: [480p 720p 1080p]

Allowed values:`480p``720p``1080p`

`seed`integerOptionalmin: 0max: 2147483647

An optional number for the random generator; leave it out for a random seed.

Range: 0–2147483647

- It is accepted, but results are not guaranteed to be reproducible, even with the same seed and request.

If the value is wrong

- Outside the range: "seed" is outside its supported range

`task_type`stringOptional

What `reference_videos` are for: material for a new video (`reference`), a video to edit (`edit`), or a video to extend (`extend`). Leave it out (`auto`) to let the model decide from the prompt.

Allowed values: `auto`, `reference`, `edit`, `extend`

- edit and extend need the source video in reference_videos . See Editing a video and Extending a video below.

If the value is wrong

- A value not in the list: "task_type" must be one of: [auto reference edit extend]

- edit or extend without a reference video: task_type "edit" needs a video in "reference_videos"

- reference without any reference input: task_type "reference" needs reference inputs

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

PreviousHappyWan (/docs/api-reference/video-api/happywan)NextHappyWan Beta (/docs/api-reference/video-api/happywan-beta)
