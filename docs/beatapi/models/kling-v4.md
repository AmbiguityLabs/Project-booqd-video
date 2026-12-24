<!-- Source: https://beatapi.io/docs/api-reference/video-api/kling-v4 | Downloaded: 2026-12-24T15:46:30.469Z -->

API Reference

# Kling 4.0

Copy page

POST`/v1/videos/tasks`Try it

`https://api.beatapi.io`

Text to videocURLPythonJavaScriptTypeScript

```
curl --request POST 'https://api.beatapi.io/v1/videos/tasks' \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header "Content-Type: application/json" \
  --data '{
  "model": "kling-v4",
  "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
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
    "capability_id": "kling-v4",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.75,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.75,
      "billable_duration_seconds": 5
    },
    "request_id": "202611260732156684925978268d9d6yOLdMCKV",
    "error_code": null,
    "error_message": null
  }
}
```

Generate 3–30 second videos at 720p or 1080p with generated audio, from text, frames in time order, or reference images, videos, voices and named elements; billed per second.

Pricing, interactive Playground, and overview: Kling V4 API (/kling-v4-api).

- Asynchronous: the create call returns a task ID; the video arrives when the task succeeds.

- Four ways in: text only, frames ( images in time order), reference images, videos and voices, and up to seven named elements . Frames cannot be combined with references or elements.

- Name every input in the prompt: @image_1 , @video_1 , @voice_1 , @ plus an element name, @first_frame , @keyframe_1 and @last_frame . Every @ must name an input of the same request.

- Audio is always generated. keep_original_sound keeps the reference videos’ own sound instead.

- duration runs from 3 to 30 seconds (5 by default) at 720p (the default) or 1080p . Billed per second at the resolution you choose; a failed task costs nothing.

Opens this model in the API Explorer. Enter your BeatAPI API key to create a task: the call is real and is billed to your own balance.

## Model IDs#

Two Kling generation models share this endpoint. The values below come straight from the gateway contract; only Kling 4.0 takes reference inputs, more than two frames and up to seven elements.

| Model ID | duration (s) | resolution | Max frames | Ref images | Max elements | Choose it when |

| kling-v4 | 3–30 | 720p , 1080p | 10 | 10 | 7 | You need up to 30 seconds, reference images, videos or voices, middle frames, or more than three elements. |

| kling-v3 | 3–15 | std , pro | 2 | — | 3 | You need multi-shot storyboards, a video without sound, or a lower price per second. |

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

| kling-v4 | 5 min | 8 min | 315 |

| kling-v3 | 3 min | 6 min | 47 |

Times change with load and with the request: longer videos, higher resolutions and more reference inputs take longer. Set your timeouts from the 9-in-10 figure, with room to spare.

## Input modes#

| Mode | Required inputs | Notes |

| Text to video | model , prompt | Send no media. Without aspect_ratio the video is 16:9. |

| First frame | model , prompt , images (1 link) | The video starts from the image and takes its shape. |

| First and last frame | model , prompt , images (2 links) | images[0] is the first frame, images[1] the last. |

| Frames | model , prompt , images (3 to 10 links) | First frame, middle frames and last frame in time order; at most one image more than the seconds of the video. |

| References and elements | model , prompt , and any of reference_images , reference_videos , reference_audios , elements | Any mix within the limits below. Cannot be combined with images . Name each input in the prompt. |

## Request parameters#

### model#

`string` · Required

The model to run.

Value: `kling-v4`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

### prompt#

`string` · Required

What happens in the video: subject, action, camera movement, style and sound, with each input named by its `@` mention.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

- Mentions: reference_images are @image_1 , @image_2 …, reference_videos are @video_1 …, reference_audios are @voice_1 …, and an element is @ followed by its name . Frames are @first_frame , @keyframe_1 , @keyframe_2 … and @last_frame .

- Every @ must name an input of the same request. A numbered or frame mention with nothing behind it, such as @image_3 with two reference images or @last_frame with one image, is refused when the task is created.

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

- A mention of an input the request does not send: the prompt names @image_3, which this request does not send

### images#

`string[]` · Optional

Frames in time order: one link is the first frame, two are the first and last frame, and more add middle frames between them.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- With three or more links, images[0] is the first frame and the last link the last frame; the links in between are middle frames, so images[1] is @keyframe_1 , images[2] is @keyframe_2 , and so on.

- A video takes at most one image more than its seconds ( duration + 1, counting 5 seconds when duration is left out), and never more than 10.

- Frames cannot be sent with reference_images , reference_videos , reference_audios , elements or aspect_ratio : the video takes the shape of the first frame.

If the value is wrong

- More than 10 links: "images" accepts at most 10 items

- More links than duration + 1 (here 7 links for a 5-second video): Kling V4 takes at most 6 images for a 5-second video

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Combined with elements : Kling V4 cannot combine elements with images

- Combined with aspect_ratio : Kling V4 takes the first frame's shape; do not send aspect_ratio with images

- Not an https:// link: "images[0]" must be a public HTTPS URL

### reference_images#

`string[]` · Optional

Pictures that guide the content, characters, products or style of the video. Name them in the prompt as `@image_1`, `@image_2` … in list order.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Cannot be combined with images .

- Count toward the limit of 15 reference inputs and elements together.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 10 items

- More than 15 reference inputs and elements together: Kling V4 takes at most 15 reference inputs and elements together

### reference_videos#

`string[]` · Optional

Videos to take motion, camera work or content from. Name them in the prompt as `@video_1`, `@video_2` … in list order.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Each clip runs 2 to 30 seconds, and all clips together at most 30 seconds. The gateway measures each clip before creating the task and refuses one outside these limits, naming it.

- Reference videos and video elements together are at most 5, and count toward the limit of 15 reference inputs and elements.

- The finished video has generated audio unless you send keep_original_sound: true , which keeps the reference videos’ own sound.

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 5 items

- A clip shorter than 2 or longer than 30 seconds: reference_videos[0] is 35 seconds long; this model takes reference video of 2 to 30 seconds.

- Clips that run longer than 30 seconds together: The reference videos run 36 seconds in total; this model takes at most 30.

- More than 5 reference videos and video elements together: Kling V4 takes at most 5 reference videos and video elements together

### reference_audios#

`string[]` · Optional

Voices for the video. Name them in the prompt as `@voice_1`, `@voice_2` … in list order.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Cannot be combined with images .

- Count toward the limit of 15 reference inputs and elements together.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 3 items

### elements#

`object[]` · Optional

Up to seven named subjects, such as a character, an animal, a prop, a costume, a scene or an effect, each defined once and named in the prompt as `@` followed by its `name`.

Items: ≤ 7

- An array of at most seven objects. Each object accepts these keys and no others:

- elements[].name (string, required): 1 to 20 letters, digits, underscores or Chinese characters, unique within the request ignoring case. It cannot be image_N , video_N , voice_N , keyframe_N , object_N , audio_N , first_frame or last_frame .

- elements[].element_input_urls (array of strings): 2 to 4 public HTTPS links to pictures of the element; the first is its main view.

- elements[].element_input_video_urls (array of strings): exactly one public HTTPS link to a 3 to 8 second single-shot video of a character. Send this or element_input_urls , not both.

- elements[].element_input_audio_urls (array of strings, optional): exactly one public HTTPS audio link, the voice of a character element.

- elements[].tag (string, optional): what the element is. A video element, or an element with a voice, must be a character: leave tag out or send character .

- elements[].description (string, optional): what the element is, at most 100 characters.

- Video elements are at most 3, and at most 5 together with reference_videos . Every element counts toward the limit of 15 reference inputs and elements.

- Elements cannot be sent with images .

If the value is wrong

- More than seven elements: "elements" accepts at most 7 items

- An element that is not an object: "elements[0]" must be an object

- An element without name : "name" is required in "elements[0]"

- A name that is empty or longer than 20: "elements[0].name" has an unsupported length

- A name with other characters, or a reserved name: elements[0].name "image_1" is not a name Kling V4 accepts

- The same name twice, ignoring case: elements[1].name "Hero" is used twice

- Both pictures and a video, or neither: elements[0] takes either element_input_urls or element_input_video_urls

- Fewer than two pictures: "elements[0].element_input_urls" requires at least 2 item

- More than four pictures: "elements[0].element_input_urls" accepts at most 4 items

- A video element whose tag is not character : elements[0] is a video element, which is always a character

- A voice on an element whose tag is not character : elements[0] has a voice, which only a character element takes

- A tag not in the list: "elements[0].tag" must be one of: [character animal prop costume scene effect others]

- A description longer than 100 characters: "elements[0].description" has an unsupported length

- A key that an element does not accept: field "start_time" is not supported in "elements[0]"

- More than three video elements: Kling V4 takes at most 3 video elements

- Combined with images : Kling V4 cannot combine elements with images

### duration#

`integer` · Optional · Default: `5`

Length of the video in seconds, a whole number. It is what you are billed for.

Default: `5`

Range: 3–30

- If you leave it out, 5 is used and billed.

- With frames it also caps the number of images: at most duration + 1, and never more than 10.

If the value is wrong

- Outside the range, not a whole number, or sent as a string: "duration" is outside its supported range

### aspect_ratio#

`string` · Optional · Default: `16:9`

Shape of the video as width:height.

Allowed values: `16:9`, `9:16`, `1:1`, `21:9`

Default: `16:9`

- If you leave it out, 16:9 is used.

- Do not send it with images : the video takes the shape of the first frame.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [16:9 9:16 1:1 21:9]

- Sent with images : Kling V4 takes the first frame's shape; do not send aspect_ratio with images

### resolution#

`string` · Optional · Default: `720p`

Output resolution. `1080p` costs more per second than `720p`.

Allowed values: `720p`, `1080p`

Default: `720p`

- If you leave it out, 720p is used and billed.

- 4K is not available on this model.

If the value is wrong

- A value not in the list (for example 4K or pro ): "resolution" must be one of: [720p 1080p]

### keep_original_sound#

`boolean` · Optional

Keeps the reference videos’ own sound in the finished video instead of generated audio.

- Only valid with reference_videos ; sending it without them, even as false , is refused.

- Without it the video comes with generated audio. There is no field that turns audio off.

If the value is wrong

- Not true or false: "keep_original_sound" must be a boolean

- Sent without reference_videos : "keep_original_sound" needs reference_videos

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

- images are frames in time order: one is the first frame, two the first and last, more add middle frames between them; the prompt names them @first_frame, @keyframe_1, @keyframe_2 … and @last_frame

- a video takes at most one image more than its seconds, and never more than 10

- the prompt names reference_images as @image_1, @image_2 …, reference_videos as @video_1 …, reference_audios as @voice_1 … and elements as @ followed by their name; every @ in the prompt must name an input of the same request

- reference videos run 2-30 seconds each and 30 seconds together; reference videos and video elements are at most 5 together, video elements at most 3; reference_images, reference_videos, reference_audios and elements are at most 15 together

- an element is 2-4 images in element_input_urls, the first its main view, or one 3-8 second single-shot character video in element_input_video_urls; element_input_audio_urls gives a character element its voice

- element names are 1-20 letters, digits, underscores or Chinese characters, unique ignoring case, and not image_N, video_N, voice_N, keyframe_N, object_N, audio_N, first_frame or last_frame

- elements and aspect_ratio cannot be sent with images: the output takes the first frame's shape; without images aspect_ratio defaults to 16:9

- keep_original_sound keeps the reference videos' own audio and needs reference_videos; otherwise the video comes with generated audio

## Input media limits#

Before creating the task, the gateway checks the inputs it can read against these limits and refuses one outside them with a `400 bad_request` that names the input; nothing is charged. Not every input is read in advance: some models check an input only when the task runs, and an input whose host does not answer in time is usually let through. Such an input can fail the task later, and the failed task is refunded.

| Media | Limits checked before the task is created |

| Images | width and height 300–65536 px; aspect ratio (width ÷ height) 0.4–2.5 |

| Videos | each 2–30 s; 30 s in total |

- The gateway measures images , reference_images and reference_videos before the task is created and refuses an input outside these limits with a message that names it by list and position, for example reference_videos[0] is 35 seconds long; this model takes reference video of 2 to 30 seconds. Nothing is charged.

- Element links and reference_audios are only checked for being public HTTPS links before the task is created. An element video must run 3 to 8 seconds.

- Have a local file? Upload it with POST /v1/files and pass the returned data.url .

## Prompt mentions#

Each kind of input has its own mention, numbered from 1 in list order:

| Mention | Names | Available when |

| @image_1 , @image_2 … | reference_images | At least that many reference images are sent |

| @video_1 , @video_2 … | reference_videos | At least that many reference videos are sent |

| @voice_1 , @voice_2 … | reference_audios | At least that many reference audio links are sent |

| @ + element name | The element with that name | The element is in elements |

| @first_frame | images[0] | At least one image is sent |

| @keyframe_1 , @keyframe_2 … | The middle frames, from images[1] | Three or more images are sent |

| @last_frame | The last link in images | Two or more images are sent |

- A numbered or frame mention with nothing behind it is refused when the task is created, for example the prompt names @last_frame, which this request does not send .

## Combination rules#

These are checked when the task is created; a request that breaks one is refused with `400 bad_request` and costs nothing.

| Rule | Message |

| images with any reference_* field | Cannot combine "images" with reference inputs in one task |

| images with elements | Kling V4 cannot combine elements with images |

| images with aspect_ratio | Kling V4 takes the first frame's shape; do not send aspect_ratio with images |

| More images than duration + 1 (here a 5-second video) | Kling V4 takes at most 6 images for a 5-second video |

| keep_original_sound without reference_videos | "keep_original_sound" needs reference_videos |

| More than 3 video elements | Kling V4 takes at most 3 video elements |

| More than 5 reference videos and video elements together | Kling V4 takes at most 5 reference videos and video elements together |

| More than 15 reference images, videos, audio links and elements together | Kling V4 takes at most 15 reference inputs and elements together |

## Fields this model does not accept#

Sending one of these is refused before anything is charged, instead of being ignored:

- sound , generate_audio , seed , multi_shots , multi_prompt , quality , watermark , task_type , output_format → field "sound" is not supported by model kling-v4 (with the field you sent).

- Any other unknown field → unknown field: <name> .

## Request examples#

cURL

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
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
      "model": "kling-v4",
      "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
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
    "model": "kling-v4",
    "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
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

A 5-second 16:9 clip at 720p with generated audio.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
  "duration": 5,
  "aspect_ratio": "16:9",
  "resolution": "720p"
}'
```

### First and last frame#

The video moves from the first image to the second at 1080p and takes the shape of the first frame.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "The camera moves from the bottle in @first_frame to the singer on a neon stage in @last_frame in one continuous shot",
  "images": [
    "https://cdn.beatapi.io/samples/smart-bottle.png",
    "https://cdn.beatapi.io/samples/neon-singer.png"
  ],
  "duration": 5,
  "resolution": "1080p"
}'
```

### Reference images and a voice#

Two reference images and one voice, each named in the prompt.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "The singer from @image_1 lifts the bottle from @image_2 toward the camera and says a short line in the voice of @voice_1",
  "reference_images": [
    "https://cdn.beatapi.io/samples/neon-singer.png",
    "https://cdn.beatapi.io/samples/smart-bottle.png"
  ],
  "reference_audios": [
    "https://cdn.beatapi.io/samples/neon-singer-preview.mp3"
  ],
  "duration": 8,
  "aspect_ratio": "9:16",
  "resolution": "720p"
}'
```

### Reference video with its own sound#

Replace the placeholder with a 2–30 second clip of your own; `keep_original_sound` keeps its sound instead of generated audio.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "Restyle @video_1 as a neon-lit night scene and keep its camera movement",
  "reference_videos": [
    "https://your-cdn.example.com/clips/source.mp4"
  ],
  "keep_original_sound": true,
  "duration": 10,
  "resolution": "720p"
}'
```

### Named elements#

A character and a prop, each defined from two pictures (the first is the main view). Replace the placeholder links with pictures of your own.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "@singer walks across a neon stage holding @bottle and smiles at the camera",
  "duration": 6,
  "aspect_ratio": "16:9",
  "resolution": "720p",
  "elements": [
    {
      "name": "singer",
      "tag": "character",
      "description": "A performer in a silver jacket",
      "element_input_urls": [
        "https://your-cdn.example.com/elements/singer-front.png",
        "https://your-cdn.example.com/elements/singer-side.png"
      ]
    },
    {
      "name": "bottle",
      "tag": "prop",
      "element_input_urls": [
        "https://your-cdn.example.com/elements/bottle-front.png",
        "https://your-cdn.example.com/elements/bottle-back.png"
      ]
    }
  ]
}'
```

### 15-second widescreen clip#

A 15-second 21:9 clip at 1080p with generated audio.

BASH

```
curl --request POST \
  --url https://api.beatapi.io/v1/videos/tasks \
  --header "Authorization: Bearer $BEATAPI_API_KEY" \
  --header 'Content-Type: application/json' \
  --data '{
  "model": "kling-v4",
  "prompt": "A lone sailboat crosses a calm bay at dusk while the camera slowly tracks alongside, gentle waves and distant gulls",
  "duration": 15,
  "aspect_ratio": "21:9",
  "resolution": "1080p"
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
  "model": "kling-v4",
  "prompt": "A barista pours latte art in slow motion, close-up, steam rising, warm cafe light",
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
    "capability_id": "kling-v4",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4",
    "status": "queued",
    "stage": "queued",
    "created_at": 1791993600,
    "updated_at": 1791993600,
    "completed_at": null,
    "poll_after_seconds": 8,
    "output": null,
    "usage": {
      "credits_reserved": 0.75,
      "credits_settled": 0,
      "credits_refunded": 0,
      "credits_charged": 0.75,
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
    "capability_id": "kling-v4",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4",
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
      "credits_reserved": 0.75,
      "credits_settled": 0.75,
      "credits_refunded": 0,
      "credits_charged": 0.75,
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

| output.media[].mime_type | string | The media type of the file, normally video/mp4 . |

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
    "capability_id": "kling-v4",
    "capability_version": 1,
    "media_type": "video",
    "model": "kling-v4",
    "status": "failed",
    "stage": "failed",
    "created_at": 1791993600,
    "updated_at": 1791993690,
    "completed_at": 1791993690,
    "output": null,
    "usage": {
      "credits_reserved": 0.75,
      "credits_settled": 0,
      "credits_refunded": 0.75,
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
  "model": "kling-v4",
  "prompt": "A dramatic product reveal of a glass water bottle, slow orbiting camera, soft studio reflections, a low ambient synth tone",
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

- The price is per second of video at the resolution you choose: $0.15 per second at 720p and $0.23 per second at 1080p . The list below shows 8-second clips.

- The number of seconds is duration , or 5 when you leave it out. usage.billable_duration_seconds on the task shows it.

- With video input — reference_videos or an element made from a video — the rate is $0.09 per second at 720p and $0.14 per second at 1080p , on the output seconds plus the input video seconds and never on fewer than twice the output seconds. Each video element counts as 8 seconds. keep_original_sound needs reference_videos , so it is always billed this way. The rows with video input below are an 8-second clip on an 8-second reference.

- Every video comes with audio, generated or kept from the reference videos, at no separate charge.

- The price is reserved when the task is created and settled when the video is ready. A failed task, including one refused by moderation after submission, is refunded in full.

Current list prices, the same as on Pricing (/pricing). An account with a negotiated discount pays less; `data.usage` on the task always shows the amount actually charged.

| Option | List price (USD) |

| 8 sec · 720p | $1.2 |

| 8 sec · 720p · with video input · 8 sec reference | $1.44 |

| 8 sec · 1080p | $1.84 |

| 8 sec · 1080p · with video input · 8 sec reference | $2.24 |

## Common errors#

| Error or symptom | Cause | Fix |

| 400 the prompt names @image_3, which this request does not send | A mention names an input the request does not carry, such as a third reference image when two are sent. | Match every @ to an input of the same request, numbered from 1 in list order. |

| 400 Cannot combine "images" with reference inputs in one task | Frames in images were sent with reference_images , reference_videos or reference_audios . | Use frames or references, not both. Pictures that should guide the video without being frames go in reference_images . |

| 400 Kling V4 cannot combine elements with images | elements were sent with frames. | Remove images , or remove elements . |

| 400 Kling V4 takes the first frame's shape; do not send aspect_ratio with images | aspect_ratio was sent with frames. | Remove aspect_ratio , and crop the first frame to the shape you want. |

| 400 Kling V4 takes at most 6 images for a 5-second video | More frames than duration + 1. | Send fewer frames, or a longer duration ; 10 frames is the most in any case. |

| 400 elements[0] takes either element_input_urls or element_input_video_urls | An element has both pictures and a video, or neither. | Give each element 2 to 4 pictures, or one character video. |

| 400 "elements[0].element_input_urls" requires at least 2 item | An element has only one picture. | Send 2 to 4 pictures of the element, the main view first. |

| 400 elements[0].name "image_1" is not a name Kling V4 accepts | The name has characters other than letters, digits, underscores and Chinese characters, or is a reserved name such as image_1 or first_frame . | Rename the element, for example singer or hero_bottle , and mention it by that name. |

| 400 "keep_original_sound" needs reference_videos | keep_original_sound was sent without reference_videos . | Remove it, or add the reference videos whose sound you want to keep. |

| 400 reference_videos[0] is 35 seconds long; this model takes reference video of 2 to 30 seconds. | A reference clip is shorter than 2 or longer than 30 seconds; all clips together may run at most 30. | Trim the clip to the part you need. |

| 400 field "sound" is not supported by model kling-v4 | Audio is always generated; there is no sound switch ( generate_audio , seed and multi_shots are refused too). | Remove the field. To keep a reference video’s own sound, send keep_original_sound: true . |

| 400 "resolution" must be one of: [720p 1080p] | 4K or a tier name such as pro was sent. | Send 720p or 1080p . |

| 400 "duration" is outside its supported range | Not a whole number from 3 to 30, or sent as a string. | Send an integer such as 5 . |

| Task failed with content_policy_violation | The prompt, an input or the result was refused by moderation. | Change the prompt or the inputs. Retrying unchanged fails again; nothing is charged. |

| 402 insufficient_credits | The balance is below the reservation for this length and resolution. | Top up, shorten duration , or use 720p . |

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

Allowed values: `16:9`, `9:16`, `1:1`, `21:9`

Default: `16:9`

- If you leave it out, 16:9 is used.

- Do not send it with images : the video takes the shape of the first frame.

If the value is wrong

- A value not in the list: "aspect_ratio" must be one of: [16:9 9:16 1:1 21:9]

- Sent with images : Kling V4 takes the first frame's shape; do not send aspect_ratio with images

Allowed values:`16:9``9:16``1:1``21:9`

`duration`integerOptionalDefault: 5min: 3max: 30

Length of the video in seconds, a whole number. It is what you are billed for.

Default: `5`

Range: 3–30

- If you leave it out, 5 is used and billed.

- With frames it also caps the number of images: at most duration + 1, and never more than 10.

If the value is wrong

- Outside the range, not a whole number, or sent as a string: "duration" is outside its supported range

`elements`object[]OptionalmaxItems: 7

Up to seven named subjects, such as a character, an animal, a prop, a costume, a scene or an effect, each defined once and named in the prompt as `@` followed by its `name`.

Items: ≤ 7

- An array of at most seven objects. Each object accepts these keys and no others:

- elements[].name (string, required): 1 to 20 letters, digits, underscores or Chinese characters, unique within the request ignoring case. It cannot be image_N , video_N , voice_N , keyframe_N , object_N , audio_N , first_frame or last_frame .

- elements[].element_input_urls (array of strings): 2 to 4 public HTTPS links to pictures of the element; the first is its main view.

- elements[].element_input_video_urls (array of strings): exactly one public HTTPS link to a 3 to 8 second single-shot video of a character. Send this or element_input_urls , not both.

- elements[].element_input_audio_urls (array of strings, optional): exactly one public HTTPS audio link, the voice of a character element.

- elements[].tag (string, optional): what the element is. A video element, or an element with a voice, must be a character: leave tag out or send character .

- elements[].description (string, optional): what the element is, at most 100 characters.

- Video elements are at most 3, and at most 5 together with reference_videos . Every element counts toward the limit of 15 reference inputs and elements.

- Elements cannot be sent with images .

If the value is wrong

- More than seven elements: "elements" accepts at most 7 items

- An element that is not an object: "elements[0]" must be an object

- An element without name : "name" is required in "elements[0]"

- A name that is empty or longer than 20: "elements[0].name" has an unsupported length

- A name with other characters, or a reserved name: elements[0].name "image_1" is not a name Kling V4 accepts

- The same name twice, ignoring case: elements[1].name "Hero" is used twice

- Both pictures and a video, or neither: elements[0] takes either element_input_urls or element_input_video_urls

- Fewer than two pictures: "elements[0].element_input_urls" requires at least 2 item

- More than four pictures: "elements[0].element_input_urls" accepts at most 4 items

- A video element whose tag is not character : elements[0] is a video element, which is always a character

- A voice on an element whose tag is not character : elements[0] has a voice, which only a character element takes

- A tag not in the list: "elements[0].tag" must be one of: [character animal prop costume scene effect others]

- A description longer than 100 characters: "elements[0].description" has an unsupported length

- A key that an element does not accept: field "start_time" is not supported in "elements[0]"

- More than three video elements: Kling V4 takes at most 3 video elements

- Combined with images : Kling V4 cannot combine elements with images

Show propertiesHide properties (6)`description`stringOptionalmaxLength: 100

`elements[].description` (string, optional): what the element is, at most 100 characters.

Length: ≤ 100 characters

`element_input_audio_urls`string[]OptionalminItems: 1maxItems: 1

`elements[].element_input_audio_urls` (array of strings, optional): exactly one public HTTPS audio link, the voice of a character element.

Items: 1–1

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

`element_input_urls`string[]OptionalminItems: 2maxItems: 4

`elements[].element_input_urls` (array of strings): 2 to 4 public HTTPS links to pictures of the element; the first is its main view.

Items: 2–4

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

`element_input_video_urls`string[]OptionalminItems: 1maxItems: 1

`elements[].element_input_video_urls` (array of strings): exactly one public HTTPS link to a 3 to 8 second single-shot video of a character. Send this or `element_input_urls`, not both.

Items: 1–1

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

`name`stringRequiredminLength: 1maxLength: 20

`elements[].name` (string, required): 1 to 20 letters, digits, underscores or Chinese characters, unique within the request ignoring case. It cannot be `image_N`, `video_N`, `voice_N`, `keyframe_N`, `object_N`, `audio_N`, `first_frame` or `last_frame`.

Length: 1–20 characters

`tag`stringOptional

`elements[].tag` (string, optional): what the element is. A video element, or an element with a voice, must be a character: leave `tag` out or send `character`.

Allowed values: `character`, `animal`, `prop`, `costume`, `scene`, `effect`, `others`

Allowed values:`character``animal``prop``costume``scene``effect``others`

`images`string[]OptionalminItems: 1maxItems: 10

Frames in time order: one link is the first frame, two are the first and last frame, and more add middle frames between them.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- With three or more links, images[0] is the first frame and the last link the last frame; the links in between are middle frames, so images[1] is @keyframe_1 , images[2] is @keyframe_2 , and so on.

- A video takes at most one image more than its seconds ( duration + 1, counting 5 seconds when duration is left out), and never more than 10.

- Frames cannot be sent with reference_images , reference_videos , reference_audios , elements or aspect_ratio : the video takes the shape of the first frame.

If the value is wrong

- More than 10 links: "images" accepts at most 10 items

- More links than duration + 1 (here 7 links for a 5-second video): Kling V4 takes at most 6 images for a 5-second video

- Combined with any reference_* field: Cannot combine "images" with reference inputs in one task

- Combined with elements : Kling V4 cannot combine elements with images

- Combined with aspect_ratio : Kling V4 takes the first frame's shape; do not send aspect_ratio with images

- Not an https:// link: "images[0]" must be a public HTTPS URL

`keep_original_sound`booleanOptional

Keeps the reference videos’ own sound in the finished video instead of generated audio.

- Only valid with reference_videos ; sending it without them, even as false , is refused.

- Without it the video comes with generated audio. There is no field that turns audio off.

If the value is wrong

- Not true or false: "keep_original_sound" must be a boolean

- Sent without reference_videos : "keep_original_sound" needs reference_videos

`model`stringRequired

The model to run.

Value: `kling-v4`

If the value is wrong

- Missing: "model" is required

- An image model sent to this endpoint: "model" nano-banana-2 is served by POST /v1/images/tasks, not this endpoint

Allowed values:`kling-v4`

`prompt`stringRequiredminLength: 1maxLength: 5000

What happens in the video: subject, action, camera movement, style and sound, with each input named by its `@` mention.

Length: 1–5000 characters

- Length is counted in characters (a CJK character counts as one).

- Mentions: reference_images are @image_1 , @image_2 …, reference_videos are @video_1 …, reference_audios are @voice_1 …, and an element is @ followed by its name . Frames are @first_frame , @keyframe_1 , @keyframe_2 … and @last_frame .

- Every @ must name an input of the same request. A numbered or frame mention with nothing behind it, such as @image_3 with two reference images or @last_frame with one image, is refused when the task is created.

If the value is wrong

- Missing: "prompt" is required

- Empty or longer than the limit: "prompt" has an unsupported length

- A mention of an input the request does not send: the prompt names @image_3, which this request does not send

`reference_audios`string[]OptionalminItems: 1maxItems: 3

Voices for the video. Name them in the prompt as `@voice_1`, `@voice_2` … in list order.

Items: 1–3

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Cannot be combined with images .

- Count toward the limit of 15 reference inputs and elements together.

If the value is wrong

- More than the maximum: "reference_audios" accepts at most 3 items

`reference_images`string[]OptionalminItems: 1maxItems: 10

Pictures that guide the content, characters, products or style of the video. Name them in the prompt as `@image_1`, `@image_2` … in list order.

Items: 1–10

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Cannot be combined with images .

- Count toward the limit of 15 reference inputs and elements together.

If the value is wrong

- More than the maximum: "reference_images" accepts at most 10 items

- More than 15 reference inputs and elements together: Kling V4 takes at most 15 reference inputs and elements together

`reference_videos`string[]OptionalminItems: 1maxItems: 5

Videos to take motion, camera work or content from. Name them in the prompt as `@video_1`, `@video_2` … in list order.

Items: 1–5

Each item is a public `https://` URL. For a local file, upload it first (/docs/quick-guide#upload-an-input-file) with `POST /v1/files` and pass the returned `data.url`.

- Each clip runs 2 to 30 seconds, and all clips together at most 30 seconds. The gateway measures each clip before creating the task and refuses one outside these limits, naming it.

- Reference videos and video elements together are at most 5, and count toward the limit of 15 reference inputs and elements.

- The finished video has generated audio unless you send keep_original_sound: true , which keeps the reference videos’ own sound.

If the value is wrong

- More than the maximum: "reference_videos" accepts at most 5 items

- A clip shorter than 2 or longer than 30 seconds: reference_videos[0] is 35 seconds long; this model takes reference video of 2 to 30 seconds.

- Clips that run longer than 30 seconds together: The reference videos run 36 seconds in total; this model takes at most 30.

- More than 5 reference videos and video elements together: Kling V4 takes at most 5 reference videos and video elements together

`resolution`stringOptionalDefault: "720p"

Output resolution. `1080p` costs more per second than `720p`.

Allowed values: `720p`, `1080p`

Default: `720p`

- If you leave it out, 720p is used and billed.

- 4K is not available on this model.

If the value is wrong

- A value not in the list (for example 4K or pro ): "resolution" must be one of: [720p 1080p]

Allowed values:`720p``1080p`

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

PreviousKling 3.0 (/docs/api-reference/video-api/kling-v3)NextKling V4 Flash (/docs/api-reference/video-api/kling-v4-flash)
