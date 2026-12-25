import { getBeatApiBaseUrl } from '../core/config.ts';
import type { BuiltProviderRequest, Env, JobRow, ModelAdapter, RawJobInput, SendContext } from '../types.ts';
import {
  beatHeaders,
  extractImageRefs,
  readNegativePrompt,
  readPrompt,
  readSeconds,
  resolveRefField,
  resolveRefs,
  roundUsd,
  validateSeed,
  validateUrlArray,
} from './shared.ts';

/**
 * Verified directly from docs/beatapi/_live_models.json, _live_video_pricing.json, and model docs (2026-12-24).
 * Covers remaining 4 live families:
 *   - grok-imagine-video-1.5 (prompt max 4096, 1080p max 1 reference_images)
 *   - pixverse-v7 (references ONLY, no text-only / no frames, audio always on)
 *   - magi-2 (1080p only, aspect_ratio omitted when images sent)
 *   - muse-video-2 (720p only, $0.01/s, scenes/keyframes/audio_prompt)
 */

// ---------------------------------------------------------------------------
// 1) Grok Imagine Video 1.5
// ---------------------------------------------------------------------------
const GROK_ASPECTS = new Set(['1:1', '16:9', '9:16', '3:2', '2:3', 'auto']);
const GROK_RES = new Set(['480p', '720p', '1080p']);
const GROK_RATES_8S: Record<string, number> = { '480p': 0.2, '720p': 0.4, '1080p': 0.72 };

const grokImagine15: ModelAdapter = {
  id: 'grok-imagine-video-1.5',
  family: 'grok',
  displayName: 'Grok Imagine Video 1.5',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'reference'],
  requiresTopup: true,
  pricingNote: '480p $0.025/s, 720p $0.05/s, 1080p $0.09/s (max 1 ref image at 1080p).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
  },

  validate(input: RawJobInput) {
    // Verified: grok-imagine-video-1.5 prompt.maxLength = 4096
    const prompt = readPrompt(input, 4096);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-4096 characters' };

    const res = input.resolution === undefined ? '480p' : input.resolution;
    if (typeof res !== 'string' || !GROK_RES.has(res)) {
      return { ok: false, error: 'input', message: 'resolution must be 480p, 720p, or 1080p' };
    }

    const seconds = readSeconds(input, 8);
    if (seconds === null || seconds < 1 || seconds > 15) {
      return { ok: false, error: 'input', message: 'duration must be integer 1-15' };
    }

    const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof ar !== 'string' || !GROK_ASPECTS.has(ar)) {
      return { ok: false, error: 'input', message: 'aspect_ratio must be 1:1, 16:9, 9:16, 3:2, 2:3, or auto' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 1) {
      return { ok: false, error: 'input', message: 'grok-imagine-video-1.5 accepts at most 1 frame image' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [...imgCheck.r2Keys];

    const negCheck = readNegativePrompt(input, 2000);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    let refCount = 0;
    if (input.reference_images !== undefined) {
      const maxRefs = res === '1080p' ? 1 : 7;
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, maxRefs, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: res === '1080p' ? 'At 1080p, grok-imagine-video-1.5 accepts at most 1 reference_images' : c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refCount = c.urls.length;
    }

    if (imgCheck.refs.length > 0 && refCount > 0) {
      return { ok: false, error: 'input', message: 'images cannot be combined with reference_images' };
    }
    if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

    return {
      ok: true,
      spec: {
        model: 'grok-imagine-video-1.5',
        family: 'grok',
        provider: 'beatapi',
        mode: refCount > 0 ? 'reference' : imgCheck.refs.length > 0 ? 'i2v' : 't2v',
        prompt,
        seconds,
        resolution: res,
        aspectRatio: ar,
        generateAudio: null,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd((GROK_RATES_8S[res] / 8) * seconds),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'grok-imagine-video-1.5',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: job.resolution,
      aspect_ratio: job.aspect_ratio || '16:9',
    };
    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
    const refImages = await resolveRefField(p.reference_images, ctx);
    if (refImages) body.reference_images = refImages;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;

    return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
  },
};

// ---------------------------------------------------------------------------
// 2) PixVerse V7 (References ONLY — no text-only, no frames, always audio)
// ---------------------------------------------------------------------------
const PIX_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3']);
const PIX_RATES: Record<string, { base8s: number; ref8s: number; refPerSec: number }> = {
  '480p': { base8s: 0.269952, ref8s: 0.539904, refPerSec: 0.033744 },
  '720p': { base8s: 0.539904, ref8s: 1.079808, refPerSec: 0.067488 },
  '1080p': { base8s: 1.079808, ref8s: 2.159616, refPerSec: 0.134976 },
  '2K': { base8s: 2.02464, ref8s: 4.04928, refPerSec: 0.25308 },
};

const pixverseV7: ModelAdapter = {
  id: 'pixverse-v7',
  family: 'pixverse',
  displayName: 'PixVerse V7',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['reference'],
  requiresTopup: true,
  pricingNote: '480p $0.0337/s, 720p $0.0675/s, 1080p $0.135/s, 2K $0.2531/s (references only).',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    seed: true,
    style: true,
  },

  validate(input: RawJobInput) {
    const prompt = readPrompt(input, 5000);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    if (input.images !== undefined || input.start_image_key !== undefined || input.end_image_key !== undefined) {
      return { ok: false, error: 'input', message: 'pixverse-v7 accepts reference_* arrays only (no first/last frames)' };
    }
    if (input.generate_audio === false) {
      return { ok: false, error: 'input', message: 'pixverse-v7 always generates audio; false is not accepted' };
    }

    const res = input.resolution === undefined ? '720p' : input.resolution;
    if (typeof res !== 'string' || !PIX_RATES[res]) {
      return { ok: false, error: 'input', message: 'resolution must be 480p, 720p, 1080p, or 2K' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 4 || seconds > 60) {
      return { ok: false, error: 'input', message: 'duration must be integer 4-60' };
    }

    const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof ar !== 'string' || !PIX_ASPECTS.has(ar)) {
      return { ok: false, error: 'input', message: 'invalid aspect_ratio for pixverse-v7' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [];

    const negCheck = readNegativePrompt(input, 2000);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    if (input.seed !== undefined) {
      const sc = validateSeed(input.seed, 0, 2147483647);
      if (!sc.ok) return { ok: false, error: 'input', message: sc.message };
      params.seed = sc.seed;
    }
    if (input.style !== undefined) {
      if (typeof input.style !== 'string' || !input.style.trim() || input.style.trim().length > 64) {
        return { ok: false, error: 'input', message: 'style must be 1-64 characters' };
      }
      params.style = input.style.trim();
    }

    let refImgCount = 0;
    let refVidCount = 0;
    let refAudCount = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 30, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refImgCount = c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 5, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refVidCount = c.urls.length;
    }
    if (input.reference_audios !== undefined) {
      const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 5, 'audio');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_audios = c.urls;
      allR2Keys.push(...c.r2Keys);
      refAudCount = c.urls.length;
    }

    if (refImgCount + refVidCount + refAudCount === 0) {
      return { ok: false, error: 'input', message: 'pixverse-v7 requires at least one reference_images, reference_videos, or reference_audios' };
    }

    const pSpec = PIX_RATES[res];
    // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
    const refSec = 60;
    const estimatedUsd =
      refVidCount > 0
        ? (pSpec.ref8s / 8) * seconds + Math.max(0, refSec - 8) * pSpec.refPerSec
        : (pSpec.base8s / 8) * seconds;

    return {
      ok: true,
      spec: {
        model: 'pixverse-v7',
        family: 'pixverse',
        provider: 'beatapi',
        mode: 'reference',
        prompt,
        seconds,
        resolution: res,
        aspectRatio: ar,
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
      model: 'pixverse-v7',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: job.resolution,
      aspect_ratio: job.aspect_ratio || '16:9',
      generate_audio: true,
    };
    const refImages = await resolveRefField(p.reference_images, ctx);
    const refVideos = await resolveRefField(p.reference_videos, ctx);
    const refAudios = await resolveRefField(p.reference_audios, ctx);
    if (refImages) body.reference_images = refImages;
    if (refVideos) body.reference_videos = refVideos;
    if (refAudios) body.reference_audios = refAudios;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (p.seed !== undefined) body.seed = p.seed;
    if (typeof p.style === 'string') body.style = p.style;

    return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
  },
};

// ---------------------------------------------------------------------------
// 3) Magi 2 (1080p ONLY, aspect_ratio NOT accepted with images)
// ---------------------------------------------------------------------------
const MAGI_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);

const magi2: ModelAdapter = {
  id: 'magi-2',
  family: 'magi',
  displayName: 'Magi 2',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'frames', 'reference'],
  requiresTopup: true,
  pricingNote: '1080p only: $0.08/s ($0.64/8s) in every mode, with or without audio.',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    seed: true,
  },

  validate(input: RawJobInput) {
    const prompt = readPrompt(input, 5000);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    if (input.resolution !== undefined && input.resolution !== '1080p') {
      return { ok: false, error: 'input', message: 'magi-2 supports resolution="1080p" only' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 4 || seconds > 30) {
      return { ok: false, error: 'input', message: 'duration must be integer 4-30' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 2) return { ok: false, error: 'input', message: 'images accepts at most 2 items' };

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [...imgCheck.r2Keys];

    const negCheck = readNegativePrompt(input, 2000);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    let refTotal = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 10, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 5, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }
    if (input.reference_audios !== undefined) {
      const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 5, 'audio');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_audios = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }

    if (imgCheck.refs.length > 0 && refTotal > 0) {
      return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
    }

    let aspectRatio: string | null = null;
    if (imgCheck.refs.length > 0) {
      if (input.aspect_ratio !== undefined) {
        return { ok: false, error: 'input', message: 'aspect_ratio is not accepted with images on magi-2' };
      }
      params.image_refs = imgCheck.refs;
    } else {
      const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
      if (typeof ar !== 'string' || !MAGI_ASPECTS.has(ar)) {
        return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9, 9:16, 1:1, 4:3, 3:4, or 21:9' };
      }
      aspectRatio = ar;
    }

    if (input.seed !== undefined) {
      const sc = validateSeed(input.seed, 0, 2147483647);
      if (!sc.ok) return { ok: false, error: 'input', message: sc.message };
      params.seed = sc.seed;
    }

    const generateAudio = input.generate_audio === undefined ? true : input.generate_audio;
    if (typeof generateAudio !== 'boolean') {
      return { ok: false, error: 'input', message: 'generate_audio must be boolean' };
    }

    return {
      ok: true,
      spec: {
        model: 'magi-2',
        family: 'magi',
        provider: 'beatapi',
        mode: refTotal > 0 ? 'reference' : imgCheck.refs.length === 2 ? 'first_last' : imgCheck.refs.length === 1 ? 'i2v' : 't2v',
        prompt,
        seconds,
        resolution: '1080p',
        aspectRatio,
        generateAudio,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd(seconds * 0.08),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'magi-2',
      prompt: job.prompt || '',
      duration: job.seconds,
      resolution: '1080p',
      generate_audio: job.generate_audio !== false,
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
    if (refImages) body.reference_images = refImages;
    if (refVideos) body.reference_videos = refVideos;
    if (refAudios) body.reference_audios = refAudios;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (p.seed !== undefined) body.seed = p.seed;

    return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
  },
};

// ---------------------------------------------------------------------------
// 4) Muse Video 2 (720p ONLY, cheapest at $0.01/s, scenes/keyframes/audio_prompt)
// ---------------------------------------------------------------------------
const MUSE_ASPECTS = new Set(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
const MUSE_TASKS = new Set(['auto', 'reference', 'edit', 'extend']);

const museVideo2: ModelAdapter = {
  id: 'muse-video-2',
  family: 'muse',
  displayName: 'Muse Video 2',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'reference', 'edit', 'extend'],
  requiresTopup: true,
  pricingNote: '720p only: $0.01/s ($0.08/8s) — lowest-cost BeatAPI video model.',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    scenes: true,
    keyframes: true,
    audio_prompt: true,
    edit: true,
    extend: true,
  },

  validate(input: RawJobInput) {
    const extra = input as unknown as Record<string, unknown>;
    const prompt = readPrompt(input, 5000);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    if (input.resolution !== undefined && input.resolution !== '720p') {
      return { ok: false, error: 'input', message: 'muse-video-2 supports resolution="720p" only' };
    }
    if (input.images !== undefined || input.start_image_key !== undefined || input.end_image_key !== undefined) {
      return { ok: false, error: 'input', message: 'muse-video-2 does not accept first/last frame images (use reference_images)' };
    }

    const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof ar !== 'string' || !MUSE_ASPECTS.has(ar)) {
      return { ok: false, error: 'input', message: 'aspect_ratio must be 21:9, 16:9, 4:3, 1:1, 3:4, or 9:16' };
    }

    let seconds = readSeconds(input, 10);
    if (seconds === null || seconds < 4 || seconds > 30) {
      return { ok: false, error: 'input', message: 'duration must be integer 4-30' };
    }

    const generateAudio = input.generate_audio === undefined ? true : input.generate_audio;
    if (typeof generateAudio !== 'boolean') {
      return { ok: false, error: 'input', message: 'generate_audio must be boolean' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [];

    const negCheck = readNegativePrompt(input, 2000);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    if (extra.audio_prompt !== undefined) {
      if (!generateAudio) {
        return { ok: false, error: 'input', message: 'audio_prompt cannot be combined with generate_audio=false' };
      }
      if (typeof extra.audio_prompt !== 'string' || !extra.audio_prompt.trim() || extra.audio_prompt.length > 2000) {
        return { ok: false, error: 'input', message: 'audio_prompt must be 1-2000 characters' };
      }
      params.audio_prompt = extra.audio_prompt.trim();
    }

    let refTotal = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 20, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 5, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }
    if (input.reference_audios !== undefined) {
      const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 5, 'audio');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_audios = c.urls;
      allR2Keys.push(...c.r2Keys);
      refTotal += c.urls.length;
    }
    if (refTotal > 20) {
      return { ok: false, error: 'input', message: 'muse-video-2 accepts at most 20 references together' };
    }

    if (input.task_type !== undefined) {
      if (typeof input.task_type !== 'string' || !MUSE_TASKS.has(input.task_type)) {
        return { ok: false, error: 'input', message: 'task_type must be auto, reference, edit, or extend' };
      }
      params.task_type = input.task_type;
    }

    const hasScenes = extra.scenes !== undefined;
    const hasKeyframes = extra.keyframes !== undefined;
    if (hasScenes && hasKeyframes) {
      return { ok: false, error: 'input', message: 'keyframes cannot be combined with scenes' };
    }
    if (hasKeyframes && input.task_type === 'extend') {
      return { ok: false, error: 'input', message: 'keyframes cannot be used with task_type="extend"' };
    }
    if (hasScenes) {
      if (!Array.isArray(extra.scenes) || extra.scenes.length < 1 || extra.scenes.length > 10) {
        return { ok: false, error: 'input', message: 'scenes must have 1-10 items' };
      }
      let sum = 0;
      const scenes: { prompt: string; duration: number }[] = [];
      for (const s of extra.scenes) {
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          return { ok: false, error: 'input', message: 'each scene must be an object' };
        }
        const obj = s as { prompt?: unknown; duration?: unknown };
        if (typeof obj.prompt !== 'string' || !obj.prompt.trim() || obj.prompt.length > 2000) {
          return { ok: false, error: 'input', message: 'scene prompt must be 1-2000 chars' };
        }
        if (typeof obj.duration !== 'number' || !Number.isInteger(obj.duration) || obj.duration < 4 || obj.duration > 30) {
          return { ok: false, error: 'input', message: 'scene duration must be integer 4-30' };
        }
        sum += obj.duration;
        scenes.push({ prompt: obj.prompt.trim(), duration: obj.duration });
      }
      if (sum > 300) return { ok: false, error: 'input', message: 'total scene duration cannot exceed 300s' };
      params.scenes = scenes;
      seconds = sum;
    }
    if (hasKeyframes) {
      if (!Array.isArray(extra.keyframes) || extra.keyframes.length < 1 || extra.keyframes.length > 20) {
        return { ok: false, error: 'input', message: 'keyframes must have 1-20 items' };
      }
      const keyframes: { timestamp: number; prompt: string }[] = [];
      for (const k of extra.keyframes) {
        if (!k || typeof k !== 'object' || Array.isArray(k)) {
          return { ok: false, error: 'input', message: 'each keyframe must be an object' };
        }
        const obj = k as { timestamp?: unknown; prompt?: unknown };
        if (typeof obj.timestamp !== 'number' || obj.timestamp < 0 || obj.timestamp > 30) {
          return { ok: false, error: 'input', message: 'keyframe timestamp must be 0-30' };
        }
        if (typeof obj.prompt !== 'string' || !obj.prompt.trim() || obj.prompt.length > 2000) {
          return { ok: false, error: 'input', message: 'keyframe prompt must be 1-2000 chars' };
        }
        keyframes.push({ timestamp: obj.timestamp, prompt: obj.prompt.trim() });
      }
      params.keyframes = keyframes;
    }

    return {
      ok: true,
      spec: {
        model: 'muse-video-2',
        family: 'muse',
        provider: 'beatapi',
        mode: hasScenes ? 'scenes' : refTotal > 0 ? 'reference' : 't2v',
        prompt,
        seconds,
        resolution: '720p',
        aspectRatio: ar,
        generateAudio,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: roundUsd(seconds * 0.01),
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'muse-video-2',
      prompt: job.prompt || '',
      resolution: '720p',
      aspect_ratio: job.aspect_ratio || '16:9',
      generate_audio: job.generate_audio !== false,
    };
    if (!p.scenes) body.duration = job.seconds;
    if (p.scenes) body.scenes = p.scenes;
    if (p.keyframes) body.keyframes = p.keyframes;
    if (p.audio_prompt) body.audio_prompt = p.audio_prompt;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (p.task_type) body.task_type = p.task_type;
    const refImages = await resolveRefField(p.reference_images, ctx);
    const refVideos = await resolveRefField(p.reference_videos, ctx);
    const refAudios = await resolveRefField(p.reference_audios, ctx);
    if (refImages) body.reference_images = refImages;
    if (refVideos) body.reference_videos = refVideos;
    if (refAudios) body.reference_audios = refAudios;

    return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
  },
};

export const otherAdapters: ModelAdapter[] = [
  grokImagine15,
  pixverseV7,
  magi2,
  museVideo2,
];
