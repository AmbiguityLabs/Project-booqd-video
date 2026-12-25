import { BEATAPI_TASK_ID_RE, getBeatApiBaseUrl } from '../core/config.ts';
import type {
  BuiltProviderRequest,
  Env,
  JobRow,
  ModelAdapter,
  RawJobInput,
  SendContext,
} from '../types.ts';
import {
  beatHeaders,
  extractImageRefs,
  readNegativePrompt,
  readPrompt,
  readSeconds,
  resolveRefField,
  resolveRefs,
  roundUsd,
  validateUrlArray,
} from './shared.ts';

/**
 * Verified directly from downloaded BeatAPI docs & live API contract (2026-12-24):
 * - docs/beatapi/models/kling-v4-5-preview.md
 * - docs/beatapi/models/kling-v4.md
 * - docs/beatapi/models/kling-v4-flash.md
 * - docs/beatapi/models/kling-v3.md
 * - kling-3-motion-control (active on BeatAPI; kling-2.6-motion-control retired 2026-12-23 with HTTP 410)
 *
 * NOTE: PiAPI routing is intentionally kept ONLY on kling-v4.5-preview 480p non-draft (cheapest lane).
 * PiAPI omits enable_audio and rejects negative_prompt to avoid error 10003.
 */

const V3_ASPECTS = new Set(['16:9', '9:16', '1:1']);
const V4_ASPECTS = new Set(['16:9', '9:16', '1:1', '21:9']);
const V45_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
const V4_ELEMENT_TAGS = new Set(['character', 'animal', 'prop', 'costume', 'scene', 'effect', 'others']);
const V4_RESERVED_NAMES = /^(image_\d+|video_\d+|voice_\d+|keyframe_\d+|object_\d+|audio_\d+|first_frame|last_frame)$/i;
const V4_ELEMENT_NAME_RE = /^[\p{L}\p{N}_]{1,20}$/u;
const CAMERA_CONTROL_TYPES = new Set([
  'simple',
  'down_back',
  'forward_up',
  'right_turn_forward',
  'left_turn_forward',
]);
const CAMERA_AXES = ['horizontal', 'vertical', 'pan', 'tilt', 'roll', 'zoom'] as const;
const MOTION_ORIENTATIONS = new Set(['image', 'video']);
const MOTION_BG_SOURCES = new Set(['image', 'video']);

function validateCameraControl(
  raw: unknown,
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false; message: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'camera_control must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.type !== 'string' || !CAMERA_CONTROL_TYPES.has(obj.type)) {
    return { ok: false, message: 'camera_control.type is invalid' };
  }
  const out: Record<string, unknown> = { type: obj.type };
  if (obj.config !== undefined) {
    if (!obj.config || typeof obj.config !== 'object' || Array.isArray(obj.config)) {
      return { ok: false, message: 'camera_control.config must be an object' };
    }
    const cfg = obj.config as Record<string, unknown>;
    const normalizedCfg: Record<string, number> = {};
    for (const axis of CAMERA_AXES) {
      if (cfg[axis] !== undefined) {
        if (typeof cfg[axis] !== 'number' || !Number.isFinite(cfg[axis]) || cfg[axis] < -10 || cfg[axis] > 10) {
          return { ok: false, message: `camera_control.config.${axis} must be a number between -10 and 10` };
        }
        normalizedCfg[axis] = cfg[axis] as number;
      }
    }
    out.config = normalizedCfg;
  }
  return { ok: true, value: out };
}

async function resolveElements(value: unknown, ctx: SendContext): Promise<Record<string, unknown>[] | undefined> {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const resolved: Record<string, unknown>[] = [];
  for (const el of value) {
    const obj = el as Record<string, unknown>;
    const copy: Record<string, unknown> = { ...obj };
    if (Array.isArray(obj.element_input_urls)) {
      copy.element_input_urls = await resolveRefs(obj.element_input_urls as string[], ctx);
    }
    if (Array.isArray(obj.element_input_video_urls)) {
      copy.element_input_video_urls = await resolveRefs(obj.element_input_video_urls as string[], ctx);
    }
    if (Array.isArray(obj.element_input_audio_urls)) {
      copy.element_input_audio_urls = await resolveRefs(obj.element_input_audio_urls as string[], ctx);
    }
    resolved.push(copy);
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// 1) Kling 4.5 Preview (BeatAPI 1080p / 480p-draft / draft_task_id + PiAPI 480p)
// ---------------------------------------------------------------------------
const klingV45Preview: ModelAdapter = {
  id: 'kling-v4.5-preview',
  family: 'kling',
  displayName: 'Kling 4.5 Preview',
  providers: ['beatapi', 'piapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'frames', 'draft_final'],
  requiresTopup: true,
  pricingNote: 'BeatAPI: $0.049/s (480p draft), $0.1576/s (1080p). PiAPI: $0.0333/s (480p std).',
  capabilities: {
    negative_prompt: true,
    draft_final: true,
  },

  validate(input) {
    const hasDraftTask = input.draft_task_id !== undefined && input.draft_task_id !== null && input.draft_task_id !== '';
    const isDraft = input.draft === true;

    if (hasDraftTask && isDraft) {
      return { ok: false, error: 'input', message: 'Send either draft or draft_task_id, not both' };
    }

    // Final from a finished 480p draft (BeatAPI only)
    if (hasDraftTask) {
      if (typeof input.draft_task_id !== 'string' || !BEATAPI_TASK_ID_RE.test(input.draft_task_id)) {
        return { ok: false, error: 'input', message: 'draft_task_id must match ^task_[0-9A-Za-z]{32}$' };
      }
      if (input.prompt !== undefined || input.images !== undefined || input.start_image_key !== undefined || input.end_image_key !== undefined || input.duration !== undefined || input.seconds !== undefined || input.aspect_ratio !== undefined || input.generate_audio !== undefined) {
        return { ok: false, error: 'input', message: 'draft_task_id only allows resolution="1080p" beside it' };
      }
      const res = input.resolution === undefined ? '1080p' : input.resolution;
      if (res !== '1080p') {
        return { ok: false, error: 'input', message: 'Final from a draft must use resolution="1080p"' };
      }
      return {
        ok: true,
        spec: {
          model: 'kling-v4.5-preview',
          family: 'kling',
          provider: 'beatapi',
          mode: 'draft_final',
          prompt: null,
          seconds: 5, // billed by draft's actual seconds upon completion
          resolution: '1080p',
          aspectRatio: null,
          generateAudio: null,
          inputImageKeys: [],
          params: { draft_task_id: input.draft_task_id },
          estimatedUsd: roundUsd(5 * 0.1576),
        },
      };
    }

    const prompt = readPrompt(input);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    const res = input.resolution === undefined ? '1080p' : input.resolution;
    if (res !== '480p' && res !== '1080p') {
      return { ok: false, error: 'input', message: 'resolution must be 480p or 1080p' };
    }

    // Explicit provider selection: default hybrid (480p -> PiAPI if not BeatAPI draft, 1080p -> BeatAPI)
    const provider =
      res === '480p'
        ? isDraft || input.provider === 'beatapi'
          ? 'beatapi'
          : 'piapi'
        : 'beatapi';

    if (provider === 'beatapi' && res === '480p' && !isDraft) {
      return { ok: false, error: 'input', message: 'BeatAPI 480p requires draft: true (or use provider: "piapi")' };
    }

    const minSec = provider === 'piapi' ? 3 : 4;
    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < minSec || seconds > 45) {
      return { ok: false, error: 'input', message: `duration must be integer ${minSec}-45` };
    }

    const aspectRatio = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof aspectRatio !== 'string' || !V45_ASPECTS.has(aspectRatio)) {
      return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9, 9:16, 1:1, 4:3, 3:4, or 21:9' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 2) {
      return { ok: false, error: 'input', message: 'images accepts at most 2 items' };
    }

    const generateAudio = input.generate_audio === undefined ? true : input.generate_audio;
    if (typeof generateAudio !== 'boolean') {
      return { ok: false, error: 'input', message: 'generate_audio must be boolean' };
    }

    const negCheck = readNegativePrompt(input, 2500);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value && provider === 'piapi') {
      return { ok: false, error: 'input', message: 'negative_prompt is supported on BeatAPI routes only (use draft: true or 1080p)' };
    }

    const mode = imgCheck.refs.length === 2 ? 'first_last' : imgCheck.refs.length === 1 ? 'i2v' : 't2v';
    const rate = provider === 'piapi' ? 0.0333 : res === '480p' ? 0.049 : 0.1576;

    return {
      ok: true,
      spec: {
        model: 'kling-v4.5-preview',
        family: 'kling',
        provider,
        mode,
        prompt,
        seconds,
        resolution: res,
        aspectRatio,
        generateAudio: provider === 'beatapi' ? generateAudio : null,
        inputImageKeys: imgCheck.r2Keys,
        params: {
          image_refs: imgCheck.refs,
          ...(isDraft ? { draft: true } : {}),
          ...(negCheck.value ? { negative_prompt: negCheck.value } : {}),
        },
        estimatedUsd: roundUsd(seconds * rate),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const params = (job.params_json || {}) as {
      image_refs?: string[];
      draft?: boolean;
      draft_task_id?: string;
    };

    const legacyRefs = [job.start_image_key, job.end_image_key].filter(Boolean) as string[];
    const refs = Array.isArray(params.image_refs) ? params.image_refs : legacyRefs;
    const resolvedImages = await resolveRefs(refs, ctx);

    // BeatAPI Draft -> Final
    if (typeof params.draft_task_id === 'string' && params.draft_task_id) {
      return {
        provider: 'beatapi',
        url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
        headers: beatHeaders(env, job.id),
        body: {
          model: 'kling-v4.5-preview',
          draft_task_id: params.draft_task_id,
          resolution: '1080p',
        },
      };
    }

    // PiAPI hybrid 480p route (preserves expiring PiAPI credits; omits enable_audio/negative_prompt to avoid 10003)
    if (job.provider === 'piapi' || (!job.provider && job.resolution === '480p' && !params.draft)) {
      if (!env.PIAPI_KEY) throw new Error('missing_piapi_key');
      const piInput: Record<string, unknown> = {
        version: '4.5-preview',
        prompt: job.prompt || '',
        duration: job.seconds,
        mode: 'std',
        aspect_ratio: job.aspect_ratio || '16:9',
      };
      if (resolvedImages[0]) piInput.image_url = resolvedImages[0];
      if (resolvedImages[1]) piInput.image_tail_url = resolvedImages[1];

      return {
        provider: 'piapi',
        url: 'https://api.piapi.ai/api/v1/task',
        headers: {
          'X-API-Key': env.PIAPI_KEY,
          'Content-Type': 'application/json',
        },
        body: {
          model: 'kling',
          task_type: resolvedImages[0] ? 'image_to_video' : 'text_to_video',
          input: piInput,
          config: { service_mode: 'public' },
        },
      };
    }

    // BeatAPI 1080p or 480p draft
    const beatBody: Record<string, unknown> = {
      model: 'kling-v4.5-preview',
      prompt: job.prompt || '',
      duration: job.seconds,
      aspect_ratio: job.aspect_ratio || '16:9',
      resolution: job.resolution === '480p' ? '480p' : '1080p',
      generate_audio: job.generate_audio !== false,
    };
    if (params.draft) beatBody.draft = true;
    if (typeof (params as Record<string, unknown>).negative_prompt === 'string') {
      beatBody.negative_prompt = (params as Record<string, unknown>).negative_prompt;
    }
    if (resolvedImages.length > 0) beatBody.images = resolvedImages;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body: beatBody,
    };
  },
};

// ---------------------------------------------------------------------------
// 2) Kling V4 (BeatAPI: 720p/1080p, 3-30s, up to 10 keyframes, refs, elements)
// ---------------------------------------------------------------------------
const klingV4: ModelAdapter = {
  id: 'kling-v4',
  family: 'kling',
  displayName: 'Kling V4',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'frames', 'reference'],
  requiresTopup: true,
  pricingNote: '720p: $0.15/s (v2v $1.44 incl 8s ref + $0.09/s + $0.72/video element). 1080p: $0.23/s (v2v $2.24 + $0.14/s + $1.12/video element).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    elements: true,
    keep_original_sound: true,
  },

  validate(input) {
    const prompt = readPrompt(input);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    const res = input.resolution === undefined ? '720p' : input.resolution;
    if (res !== '720p' && res !== '1080p') {
      return { ok: false, error: 'input', message: 'resolution must be 720p or 1080p' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 3 || seconds > 30) {
      return { ok: false, error: 'input', message: 'duration must be integer 3-30' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    const hasImages = imgCheck.refs.length > 0;

    if (hasImages && imgCheck.refs.length > Math.min(10, seconds + 1)) {
      return { ok: false, error: 'input', message: `kling-v4 accepts at most ${Math.min(10, seconds + 1)} images for ${seconds}s` };
    }

    const params: Record<string, unknown> = {};
    let refImagesCount = 0;
    let refVideosCount = 0;
    let refAudiosCount = 0;
    let elementsCount = 0;
    let videoElementsCount = 0;

    const allR2Keys: string[] = [...imgCheck.r2Keys];
    const negCheck = readNegativePrompt(input, 2500);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 10, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refImagesCount = c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 5, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refVideosCount = c.urls.length;
    }
    if (input.reference_audios !== undefined) {
      const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 3, 'audio');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_audios = c.urls;
      allR2Keys.push(...c.r2Keys);
      refAudiosCount = c.urls.length;
    }

    if (input.elements !== undefined) {
      if (!Array.isArray(input.elements) || input.elements.length > 7) {
        return { ok: false, error: 'input', message: 'elements accepts at most 7 items' };
      }
      const seenNames = new Set<string>();
      const normalizedElements: Record<string, unknown>[] = [];
      for (const el of input.elements) {
        if (!el || typeof el !== 'object' || Array.isArray(el)) {
          return { ok: false, error: 'input', message: 'each element must be an object' };
        }
        const obj = el as Record<string, unknown>;
        if (typeof obj.name !== 'string' || !V4_ELEMENT_NAME_RE.test(obj.name) || V4_RESERVED_NAMES.test(obj.name)) {
          return { ok: false, error: 'input', message: 'invalid or reserved element name' };
        }
        const lowerName = obj.name.toLowerCase();
        if (seenNames.has(lowerName)) return { ok: false, error: 'input', message: 'element names must be unique' };
        seenNames.add(lowerName);

        const outEl: Record<string, unknown> = { name: obj.name };
        if (obj.description !== undefined) {
          if (typeof obj.description !== 'string' || obj.description.length > 100) {
            return { ok: false, error: 'input', message: 'element description max 100 chars' };
          }
          outEl.description = obj.description;
        }
        if (obj.tag !== undefined) {
          if (typeof obj.tag !== 'string' || !V4_ELEMENT_TAGS.has(obj.tag)) {
            return { ok: false, error: 'input', message: 'invalid element tag' };
          }
          outEl.tag = obj.tag;
        }
        const hasElImages = obj.element_input_urls !== undefined;
        const hasElVideo = obj.element_input_video_urls !== undefined;
        if (hasElImages === hasElVideo) {
          return { ok: false, error: 'input', message: 'element needs either element_input_urls (2-4) or element_input_video_urls (1)' };
        }
        if (hasElImages) {
          const c = validateUrlArray(obj.element_input_urls, 'element_input_urls', 2, 4, 'image');
          if (!c.ok) return { ok: false, error: 'input', message: c.message };
          outEl.element_input_urls = c.urls;
          allR2Keys.push(...c.r2Keys);
        }
        if (hasElVideo) {
          const c = validateUrlArray(obj.element_input_video_urls, 'element_input_video_urls', 1, 1, 'video');
          if (!c.ok) return { ok: false, error: 'input', message: c.message };
          outEl.element_input_video_urls = c.urls;
          allR2Keys.push(...c.r2Keys);
          videoElementsCount++;
        }
        if (obj.element_input_audio_urls !== undefined) {
          const c = validateUrlArray(obj.element_input_audio_urls, 'element_input_audio_urls', 1, 1, 'audio');
          if (!c.ok) return { ok: false, error: 'input', message: c.message };
          outEl.element_input_audio_urls = c.urls;
          allR2Keys.push(...c.r2Keys);
        }
        normalizedElements.push(outEl);
      }
      params.elements = normalizedElements;
      elementsCount = normalizedElements.length;
    }

    const hasRefs = refImagesCount + refVideosCount + refAudiosCount > 0;
    if (hasImages && (hasRefs || elementsCount > 0)) {
      return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs or elements' };
    }
    if (videoElementsCount > 3 || refVideosCount + videoElementsCount > 5) {
      return { ok: false, error: 'input', message: 'video elements max 3, and reference_videos + video elements max 5' };
    }
    if (refImagesCount + refVideosCount + refAudiosCount + elementsCount > 15) {
      return { ok: false, error: 'input', message: 'total references and elements cannot exceed 15' };
    }

    let aspectRatio: string | null = null;
    if (hasImages) {
      if (input.aspect_ratio !== undefined) {
        return { ok: false, error: 'input', message: 'aspect_ratio cannot be sent with images on kling-v4' };
      }
    } else {
      const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
      if (typeof ar !== 'string' || !V4_ASPECTS.has(ar)) {
        return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9, 9:16, 1:1, or 21:9' };
      }
      aspectRatio = ar;
    }

    if (input.keep_original_sound !== undefined) {
      if (typeof input.keep_original_sound !== 'boolean') {
        return { ok: false, error: 'input', message: 'keep_original_sound must be boolean' };
      }
      if (input.keep_original_sound && refVideosCount === 0) {
        return { ok: false, error: 'input', message: 'keep_original_sound requires reference_videos' };
      }
      params.keep_original_sound = input.keep_original_sound;
    }

    if (hasImages) params.image_refs = imgCheck.refs;

    // Verified non-linear pricing from _live_video_pricing.json
    const hasVideoInput = refVideosCount > 0 || videoElementsCount > 0;
    // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
    const refVideoSec = 30;
    const extraRefSec = Math.max(0, refVideoSec - 8);
    let estimatedUsd: number;
    if (!hasVideoInput) {
      estimatedUsd = seconds * (res === '1080p' ? 0.23 : 0.15);
    } else {
      const basePer8s = res === '1080p' ? 2.24 : 1.44;
      const refRate = res === '1080p' ? 0.14 : 0.09;
      const elVidFee = res === '1080p' ? 1.12 : 0.72;
      estimatedUsd = (basePer8s / 8) * seconds + extraRefSec * refRate + videoElementsCount * elVidFee;
    }

    const mode = hasRefs || elementsCount > 0 ? 'reference' : imgCheck.refs.length > 1 ? 'frames' : imgCheck.refs.length === 1 ? 'i2v' : 't2v';

    return {
      ok: true,
      spec: {
        model: 'kling-v4',
        family: 'kling',
        provider: 'beatapi',
        mode,
        prompt,
        seconds,
        resolution: res,
        aspectRatio,
        generateAudio: true,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd(estimatedUsd),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'kling-v4',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: job.resolution === '1080p' ? '1080p' : '720p',
    };

    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) {
      body.images = await resolveRefs(imageRefs, ctx);
    } else if (job.aspect_ratio) {
      body.aspect_ratio = job.aspect_ratio;
    }

    const refImages = await resolveRefField(p.reference_images, ctx);
    const refVideos = await resolveRefField(p.reference_videos, ctx);
    const refAudios = await resolveRefField(p.reference_audios, ctx);
    const elements = await resolveElements(p.elements, ctx);
    if (refImages) body.reference_images = refImages;
    if (refVideos) body.reference_videos = refVideos;
    if (refAudios) body.reference_audios = refAudios;
    if (elements) body.elements = elements;
    if (typeof p.keep_original_sound === 'boolean') body.keep_original_sound = p.keep_original_sound;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

// ---------------------------------------------------------------------------
// 3) Kling V4 Flash (BeatAPI: 720p only, 3-20s, max 1 frame OR ref images/videos)
// ---------------------------------------------------------------------------
const klingV4Flash: ModelAdapter = {
  id: 'kling-v4-flash',
  family: 'kling',
  displayName: 'Kling V4 Flash',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'reference'],
  requiresTopup: true,
  pricingNote: '720p only: $0.0799/s (v2v $0.8568 incl 8s ref + $0.05355/s above 8s).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
  },

  validate(input) {
    const prompt = readPrompt(input);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    if (input.resolution !== undefined && input.resolution !== '720p') {
      return { ok: false, error: 'input', message: 'kling-v4-flash supports resolution="720p" only' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 3 || seconds > 20) {
      return { ok: false, error: 'input', message: 'duration must be integer 3-20' };
    }

    if (input.reference_audios !== undefined || input.elements !== undefined) {
      return { ok: false, error: 'input', message: 'kling-v4-flash does not support reference_audios or elements' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 1) {
      return { ok: false, error: 'input', message: 'kling-v4-flash accepts at most 1 frame (no last frame)' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [...imgCheck.r2Keys];
    const negCheck = readNegativePrompt(input, 2500);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    let refCount = 0;
    let refVideosCount = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 10, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refCount += c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 5, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refVideosCount = c.urls.length;
      refCount += c.urls.length;
    }

    const hasImages = imgCheck.refs.length > 0;
    if (hasImages && refCount > 0) {
      return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
    }

    let aspectRatio: string | null = null;
    if (hasImages) {
      if (input.aspect_ratio !== undefined) {
        return { ok: false, error: 'input', message: 'aspect_ratio cannot be sent with images on kling-v4-flash' };
      }
      params.image_refs = imgCheck.refs;
    } else {
      const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
      if (typeof ar !== 'string' || !V4_ASPECTS.has(ar)) {
        return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9, 9:16, 1:1, or 21:9' };
      }
      aspectRatio = ar;
    }

    // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
    const refVideoSec = 20;
    const estimatedUsd =
      refVideosCount > 0
        ? (0.8568 / 8) * seconds + Math.max(0, refVideoSec - 8) * 0.05355
        : seconds * 0.0799;

    return {
      ok: true,
      spec: {
        model: 'kling-v4-flash',
        family: 'kling',
        provider: 'beatapi',
        mode: refCount > 0 ? 'reference' : hasImages ? 'i2v' : 't2v',
        prompt,
        seconds,
        resolution: '720p',
        aspectRatio,
        generateAudio: true,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd(estimatedUsd),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'kling-v4-flash',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: '720p',
    };
    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) {
      body.images = await resolveRefs(imageRefs, ctx);
    } else if (job.aspect_ratio) {
      body.aspect_ratio = job.aspect_ratio;
    }
    const refImages = await resolveRefField(p.reference_images, ctx);
    const refVideos = await resolveRefField(p.reference_videos, ctx);
    if (refImages) body.reference_images = refImages;
    if (refVideos) body.reference_videos = refVideos;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

// ---------------------------------------------------------------------------
// 4) Kling V3 (BeatAPI: std/pro, 3-15s, multi_shots + elements + sound)
// ---------------------------------------------------------------------------
const klingV3: ModelAdapter = {
  id: 'kling-v3',
  family: 'kling',
  displayName: 'Kling V3',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'frames', 'multi_shots'],
  requiresTopup: true,
  pricingNote: 'std (720p): $0.11/s ($0.88/8s). pro (1080p): $0.13/s ($1.04/8s).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    multi_shots: true,
    elements: true,
    camera_control: true,
  },

  validate(input) {
    const prompt = readPrompt(input);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    // Accept std/pro directly or friendly 720p/1080p aliases
    const rawRes = input.resolution === undefined ? 'pro' : input.resolution;
    const res = rawRes === '720p' ? 'std' : rawRes === '1080p' ? 'pro' : rawRes;
    if (res !== 'std' && res !== 'pro') {
      return { ok: false, error: 'input', message: 'kling-v3 resolution must be std (720p) or pro (1080p)' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 3 || seconds > 15) {
      return { ok: false, error: 'input', message: 'duration must be integer 3-15' };
    }

    const aspectRatio = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof aspectRatio !== 'string' || !V3_ASPECTS.has(aspectRatio)) {
      return { ok: false, error: 'input', message: 'kling-v3 aspect_ratio must be 16:9, 9:16, or 1:1' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 2) {
      return { ok: false, error: 'input', message: 'images accepts at most 2 items' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [...imgCheck.r2Keys];
    if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

    const negCheck = readNegativePrompt(input, 2500);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    const camCheck = validateCameraControl(input.camera_control);
    if (!camCheck.ok) return { ok: false, error: 'input', message: camCheck.message };
    if (camCheck.value) params.camera_control = camCheck.value;

    const multiShots = input.multi_shots === true;
    if (input.multi_shots !== undefined && typeof input.multi_shots !== 'boolean') {
      return { ok: false, error: 'input', message: 'multi_shots must be boolean' };
    }
    if (multiShots) {
      if (imgCheck.refs.length !== 1) {
        return { ok: false, error: 'input', message: 'Kling V3 multi-shot mode requires exactly one image' };
      }
      if (!Array.isArray(input.multi_prompt) || input.multi_prompt.length < 1 || input.multi_prompt.length > 5) {
        return { ok: false, error: 'input', message: 'multi_prompt must have 1-5 shots' };
      }
      let sum = 0;
      const shots: { prompt: string; duration: number }[] = [];
      for (const shot of input.multi_prompt) {
        if (!shot || typeof shot !== 'object' || Array.isArray(shot)) {
          return { ok: false, error: 'input', message: 'each shot must be an object' };
        }
        const s = shot as { prompt?: unknown; duration?: unknown };
        if (typeof s.prompt !== 'string' || !s.prompt.trim() || s.prompt.length > 500) {
          return { ok: false, error: 'input', message: 'shot prompt must be 1-500 characters' };
        }
        if (typeof s.duration !== 'number' || !Number.isInteger(s.duration) || s.duration < 1 || s.duration > 12) {
          return { ok: false, error: 'input', message: 'shot duration must be integer 1-12' };
        }
        sum += s.duration;
        shots.push({ prompt: s.prompt.trim(), duration: s.duration });
      }
      if (sum !== seconds) {
        return { ok: false, error: 'input', message: `multi_prompt shot durations (${sum}s) must sum to duration (${seconds}s)` };
      }
      params.multi_shots = true;
      params.multi_prompt = shots;
    } else if (input.multi_prompt !== undefined) {
      return { ok: false, error: 'input', message: 'multi_prompt requires multi_shots: true' };
    }

    if (input.elements !== undefined) {
      if (!Array.isArray(input.elements) || input.elements.length > 3) {
        return { ok: false, error: 'input', message: 'kling-v3 elements accepts at most 3 items' };
      }
      const elements: Record<string, unknown>[] = [];
      for (const el of input.elements) {
        if (!el || typeof el !== 'object' || Array.isArray(el)) {
          return { ok: false, error: 'input', message: 'each element must be an object' };
        }
        const obj = el as Record<string, unknown>;
        if (typeof obj.name !== 'string' || !obj.name.trim()) {
          return { ok: false, error: 'input', message: 'element name is required' };
        }
        const urlsCheck = validateUrlArray(obj.element_input_urls, 'element_input_urls', 1, 4, 'image');
        if (!urlsCheck.ok) return { ok: false, error: 'input', message: urlsCheck.message };
        allR2Keys.push(...urlsCheck.r2Keys);
        const outEl: Record<string, unknown> = {
          name: obj.name.trim(),
          element_input_urls: urlsCheck.urls,
        };
        if (typeof obj.description === 'string') outEl.description = obj.description;
        if (obj.element_input_audio_urls !== undefined) {
          const aud = validateUrlArray(obj.element_input_audio_urls, 'element_input_audio_urls', 1, 1, 'audio');
          if (!aud.ok) return { ok: false, error: 'input', message: aud.message };
          outEl.element_input_audio_urls = aud.urls;
          allR2Keys.push(...aud.r2Keys);
        }
        if (obj.start_time !== undefined || obj.end_time !== undefined) {
          if (
            typeof obj.start_time !== 'number' ||
            typeof obj.end_time !== 'number' ||
            !Number.isInteger(obj.start_time) ||
            !Number.isInteger(obj.end_time) ||
            obj.start_time < 0 ||
            obj.end_time > 30_000 ||
            obj.end_time - obj.start_time < 3000 ||
            obj.end_time - obj.start_time > 8000
          ) {
            return { ok: false, error: 'input', message: 'start_time & end_time must be sent together and span 3000-8000ms' };
          }
          outEl.start_time = obj.start_time;
          outEl.end_time = obj.end_time;
        }
        elements.push(outEl);
      }
      params.elements = elements;
    } else if (prompt.includes('@')) {
      return { ok: false, error: 'input', message: 'Without elements, kling-v3 prompt must not contain @ mentions' };
    }

    const soundRaw = input.sound !== undefined ? input.sound : input.generate_audio;
    if (soundRaw !== undefined && typeof soundRaw !== 'boolean') {
      return { ok: false, error: 'input', message: 'sound must be boolean' };
    }
    if (typeof soundRaw === 'boolean') params.sound = soundRaw;

    const rate = res === 'pro' ? 0.13 : 0.11;
    const mode = multiShots ? 'multi_shots' : imgCheck.refs.length === 2 ? 'first_last' : imgCheck.refs.length === 1 ? 'i2v' : 't2v';

    return {
      ok: true,
      spec: {
        model: 'kling-v3',
        family: 'kling',
        provider: 'beatapi',
        mode,
        prompt,
        seconds,
        resolution: res,
        aspectRatio,
        generateAudio: typeof soundRaw === 'boolean' ? soundRaw : multiShots,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd(seconds * rate),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'kling-v3',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: job.resolution === 'std' ? 'std' : 'pro',
      aspect_ratio: job.aspect_ratio || '16:9',
    };
    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
    if (p.multi_shots === true) {
      body.multi_shots = true;
      body.multi_prompt = p.multi_prompt;
    }
    const elements = await resolveElements(p.elements, ctx);
    if (elements) body.elements = elements;
    if (p.camera_control) body.camera_control = p.camera_control;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (typeof p.sound === 'boolean') body.sound = p.sound;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

// ---------------------------------------------------------------------------
// 5) Kling 3 Motion Control (BeatAPI active; kling-2.6-motion-control retired)
// ---------------------------------------------------------------------------
const kling3MotionControl: ModelAdapter = {
  id: 'kling-3-motion-control',
  family: 'kling',
  displayName: 'Kling 3 Motion Control',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['image', 'reference', 'motion_control'],
  requiresTopup: true,
  pricingNote: '720p $0.11/s, 1080p $0.16/s (image orientation max 10s, video orientation max 30s).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    motion_control: true,
    keep_original_sound: true,
  },

  validate(input: RawJobInput) {
    const res = input.resolution === undefined ? '720p' : input.resolution;
    if (res !== '720p' && res !== '1080p') {
      return { ok: false, error: 'input', message: 'kling-3-motion-control resolution must be 720p or 1080p' };
    }

    const orientation = input.character_orientation === undefined ? 'image' : input.character_orientation;
    if (typeof orientation !== 'string' || !MOTION_ORIENTATIONS.has(orientation)) {
      return { ok: false, error: 'input', message: 'character_orientation must be "image" or "video"' };
    }

    const maxSec = orientation === 'video' ? 30 : 10;
    const seconds = readSeconds(input, Math.min(10, maxSec));
    if (seconds === null || seconds < 3 || seconds > maxSec) {
      return { ok: false, error: 'input', message: `duration must be integer 3-${maxSec} for character_orientation="${orientation}"` };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length !== 1) {
      return { ok: false, error: 'input', message: 'kling-3-motion-control requires exactly 1 character image in images' };
    }

    const vidCheck = validateUrlArray(input.reference_videos, 'reference_videos', 1, 1, 'video');
    if (!vidCheck.ok) return { ok: false, error: 'input', message: vidCheck.message };

    let prompt: string | null = null;
    if (input.prompt !== undefined) {
      const p = readPrompt(input, 5000);
      if (!p) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };
      prompt = p;
    }

    const negCheck = readNegativePrompt(input, 2500);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };

    const params: Record<string, unknown> = {
      image_refs: imgCheck.refs,
      reference_videos: vidCheck.urls,
      character_orientation: orientation,
    };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    if (input.background_source !== undefined) {
      if (typeof input.background_source !== 'string' || !MOTION_BG_SOURCES.has(input.background_source)) {
        return { ok: false, error: 'input', message: 'background_source must be "image" or "video"' };
      }
      params.background_source = input.background_source;
    }
    if (input.keep_original_sound !== undefined) {
      if (typeof input.keep_original_sound !== 'boolean') {
        return { ok: false, error: 'input', message: 'keep_original_sound must be boolean' };
      }
      params.keep_original_sound = input.keep_original_sound;
    }

    const rate = res === '1080p' ? 0.16 : 0.11;
    const allR2Keys = Array.from(new Set([...imgCheck.r2Keys, ...vidCheck.r2Keys]));

    return {
      ok: true,
      spec: {
        model: 'kling-3-motion-control',
        family: 'kling',
        provider: 'beatapi',
        mode: 'reference',
        prompt,
        seconds,
        resolution: res,
        aspectRatio: null,
        generateAudio: typeof input.keep_original_sound === 'boolean' ? input.keep_original_sound : true,
        inputImageKeys: allR2Keys,
        params,
        estimatedUsd: roundUsd(seconds * rate),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'kling-3-motion-control',
      resolution: job.resolution === '1080p' ? '1080p' : '720p',
      character_orientation: p.character_orientation === 'video' ? 'video' : 'image',
    };
    if (job.prompt) body.prompt = job.prompt;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (typeof p.background_source === 'string') body.background_source = p.background_source;
    if (typeof p.keep_original_sound === 'boolean') body.keep_original_sound = p.keep_original_sound;

    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
    const refVideos = await resolveRefField(p.reference_videos, ctx);
    if (refVideos) body.reference_videos = refVideos;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

export const klingAdapters: ModelAdapter[] = [
  klingV45Preview,
  klingV4,
  klingV4Flash,
  klingV3,
  kling3MotionControl,
];
