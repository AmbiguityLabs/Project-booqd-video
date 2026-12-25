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
 * Verified directly from docs/beatapi/_live_models.json & _live_video_pricing.json (2026-12-24).
 * Covers ALL 5 live Wan & HappyWan models:
 *   wan-3.0, wan-3.0-prime, happywan, happywan-prime, happywan-beta
 */

const WAN_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4']);
const HW_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive']);
const HW_BETA_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);
const RES_3 = new Set(['480p', '720p', '1080p']);
const TASK_TYPES = new Set(['auto', 'reference', 'edit', 'extend']);
const SHOT_TYPES = new Set(['single', 'multi']);

function createWanAdapter(id: 'wan-3.0' | 'wan-3.0-prime'): ModelAdapter {
  const isPrime = id === 'wan-3.0-prime';
  const minDur = isPrime ? 4 : 2;
  const pricing: Record<string, { base8s: number; ref8s: number; refPerSec?: number }> = isPrime
    ? {
        '480p': { base8s: 0.4352, ref8s: 0.8704 },
        '720p': { base8s: 0.896, ref8s: 1.792 },
        '1080p': { base8s: 1.792, ref8s: 3.584 },
      }
    : {
        '480p': { base8s: 0.292, ref8s: 0.584, refPerSec: 0.0365 },
        '720p': { base8s: 0.584, ref8s: 1.168, refPerSec: 0.073 },
        '1080p': { base8s: 1.168, ref8s: 2.336, refPerSec: 0.146 },
      };

  return {
    id,
    family: 'wan',
    displayName: isPrime ? 'Wan 3.0 Prime' : 'Wan 3.0',
    providers: ['beatapi'],
    defaultProvider: 'beatapi',
    inputModes: ['text', 'image', 'frames', 'reference'],
    requiresTopup: true,
    pricingNote: isPrime
      ? '480p $0.0544/s, 720p $0.112/s, 1080p $0.224/s (2x with ref video).'
      : '480p $0.0365/s, 720p $0.073/s, 1080p $0.146/s (2x with ref video).',
    capabilities: {
      negative_prompt: true,
      r2_references: true,
      shot_type: true,
      watermark: true,
    },

    validate(input: RawJobInput) {
      const prompt = readPrompt(input, 5000);
      if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

      const res = input.resolution === undefined ? '720p' : input.resolution;
      if (typeof res !== 'string' || !RES_3.has(res)) {
        return { ok: false, error: 'input', message: 'resolution must be 480p, 720p, or 1080p' };
      }

      const seconds = readSeconds(input, 5);
      if (seconds === null || seconds < minDur || seconds > 30) {
        return { ok: false, error: 'input', message: `duration must be integer ${minDur}-30` };
      }

      const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
      if (typeof ar !== 'string' || !WAN_ASPECTS.has(ar)) {
        return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9, 9:16, 1:1, 4:3, or 3:4' };
      }

      const imgCheck = extractImageRefs(input);
      if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
      if (imgCheck.refs.length > 10) return { ok: false, error: 'input', message: 'images accepts at most 10 items' };

      const params: Record<string, unknown> = {};
      const allR2Keys: string[] = [...imgCheck.r2Keys];

      const negCheck = readNegativePrompt(input, 2000);
      if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
      if (negCheck.value) params.negative_prompt = negCheck.value;

      if (input.shot_type !== undefined) {
        if (typeof input.shot_type !== 'string' || !SHOT_TYPES.has(input.shot_type)) {
          return { ok: false, error: 'input', message: 'shot_type must be "single" or "multi"' };
        }
        params.shot_type = input.shot_type;
      }
      if (input.watermark !== undefined) {
        if (typeof input.watermark !== 'boolean') {
          return { ok: false, error: 'input', message: 'watermark must be boolean' };
        }
        params.watermark = input.watermark;
      }

      let refVidCount = 0;
      let refAudCount = 0;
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

      if (imgCheck.refs.length > 0 && refVidCount + refAudCount > 0) {
        return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
      }
      if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

      const pSpec = pricing[res];
      const estimatedUsd =
        refVidCount > 0
          ? (pSpec.ref8s / 8) * seconds + (pSpec.refPerSec ? Math.max(0, 30 - 8) * pSpec.refPerSec : 0)
          : (pSpec.base8s / 8) * seconds;

      const mode = refVidCount + refAudCount > 0 ? 'reference' : imgCheck.refs.length > 1 ? 'frames' : imgCheck.refs.length === 1 ? 'i2v' : 't2v';

      return {
        ok: true,
        spec: {
          model: id,
          family: 'wan',
          provider: 'beatapi',
          mode,
          prompt,
          seconds,
          resolution: res,
          aspectRatio: ar,
          generateAudio: null,
          inputImageKeys: Array.from(new Set(allR2Keys)),
          params,
          estimatedUsd: roundUsd(estimatedUsd),
        },
      };
    },

    async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
      const p = (job.params_json || {}) as Record<string, unknown>;
      const body: Record<string, unknown> = {
        model: id,
        prompt: job.prompt || '',
        duration: job.seconds,
        resolution: job.resolution,
        aspect_ratio: job.aspect_ratio || '16:9',
      };
      const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
      if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
      const refVideos = await resolveRefField(p.reference_videos, ctx);
      const refAudios = await resolveRefField(p.reference_audios, ctx);
      if (refVideos) body.reference_videos = refVideos;
      if (refAudios) body.reference_audios = refAudios;
      if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
      if (typeof p.shot_type === 'string') body.shot_type = p.shot_type;
      if (typeof p.watermark === 'boolean') body.watermark = p.watermark;

      return {
        provider: 'beatapi',
        url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
        headers: beatHeaders(env, job.id),
        body,
      };
    },
  };
}

function createHappyWanAdapter(id: 'happywan' | 'happywan-prime'): ModelAdapter {
  const isPrime = id === 'happywan-prime';
  const pricing: Record<string, { base8s: number; ref8s: number; refPerSec: number }> = isPrime
    ? {
        '480p': { base8s: 0.4232, ref8s: 0.7088, refPerSec: 0.0357 },
        '720p': { base8s: 0.8472, ref8s: 1.4192, refPerSec: 0.0715 },
        '1080p': { base8s: 1.6944, ref8s: 2.8376, refPerSec: 0.1429 },
      }
    : {
        '480p': { base8s: 0.2824, ref8s: 0.5648, refPerSec: 0.0353 },
        '720p': { base8s: 0.5648, ref8s: 1.1296, refPerSec: 0.0706 },
        '1080p': { base8s: 1.1296, ref8s: 2.2592, refPerSec: 0.1412 },
      };

  return {
    id,
    family: 'wan',
    displayName: isPrime ? 'HappyWan Prime' : 'HappyWan',
    providers: ['beatapi'],
    defaultProvider: 'beatapi',
    inputModes: ['text', 'image', 'frames', 'reference', 'edit', 'extend'],
    requiresTopup: true,
    pricingNote: isPrime
      ? '480p $0.0529/s, 720p $0.1059/s, 1080p $0.2118/s (lower ref video rate).'
      : '480p $0.0353/s, 720p $0.0706/s, 1080p $0.1412/s.',
    capabilities: {
      negative_prompt: true,
      r2_references: true,
      seed: true,
      edit: true,
      extend: true,
    },

    validate(input: RawJobInput) {
      // Verified: happywan prompt.maxLength = 20000
      const prompt = readPrompt(input, 20000);
      if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-20000 characters' };

      const res = input.resolution === undefined ? '720p' : input.resolution;
      if (typeof res !== 'string' || !RES_3.has(res)) {
        return { ok: false, error: 'input', message: 'resolution must be 480p, 720p, or 1080p' };
      }

      const taskType = typeof input.task_type === 'string' ? input.task_type : undefined;
      if (input.task_type !== undefined && (!taskType || !TASK_TYPES.has(taskType))) {
        return { ok: false, error: 'input', message: 'task_type must be auto, reference, edit, or extend' };
      }

      const rawDur = input.duration !== undefined ? input.duration : input.seconds;
      let seconds = 5;
      if (taskType === 'edit' && (rawDur === undefined || rawDur === -1)) {
        // Conservative upper bound (45s) when edit duration is omitted so billing never undercharges.
        seconds = 45;
      } else {
        const parsedDur = readSeconds(input, 5);
        if (parsedDur === null || parsedDur < 4 || parsedDur > 45) {
          return { ok: false, error: 'input', message: 'duration must be integer 4-45 (or omitted/-1 for edit)' };
        }
        seconds = parsedDur;
      }

      const imgCheck = extractImageRefs(input);
      if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
      if (imgCheck.refs.length > 2) return { ok: false, error: 'input', message: 'images accepts at most 2 items' };

      const params: Record<string, unknown> = {};
      const allR2Keys: string[] = [...imgCheck.r2Keys];
      if (taskType) params.task_type = taskType;
      if (taskType === 'edit' && (rawDur === undefined || rawDur === -1)) params.omit_duration = true;

      const negCheck = readNegativePrompt(input, 2000);
      if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
      if (negCheck.value) params.negative_prompt = negCheck.value;

      let refImgCount = 0;
      let refVidCount = 0;
      let refAudCount = 0;
      if (input.reference_images !== undefined) {
        const c = validateUrlArray(input.reference_images, 'reference_images', 1, 50, 'image');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_images = c.urls;
        allR2Keys.push(...c.r2Keys);
        refImgCount = c.urls.length;
      }
      if (input.reference_videos !== undefined) {
        const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 10, 'video');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_videos = c.urls;
        allR2Keys.push(...c.r2Keys);
        refVidCount = c.urls.length;
      }
      if (input.reference_audios !== undefined) {
        const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 10, 'audio');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_audios = c.urls;
        allR2Keys.push(...c.r2Keys);
        refAudCount = c.urls.length;
      }

      if (imgCheck.refs.length > 0 && refImgCount + refVidCount + refAudCount > 0) {
        return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
      }
      if (refAudCount > 0 && refImgCount + refVidCount === 0) {
        return { ok: false, error: 'input', message: 'reference_audios requires at least one reference_images or reference_videos' };
      }
      if ((taskType === 'edit' || taskType === 'extend') && refVidCount === 0) {
        return { ok: false, error: 'input', message: `task_type "${taskType}" requires reference_videos` };
      }

      let aspectRatio: string | null = null;
      if (input.aspect_ratio !== undefined) {
        if (typeof input.aspect_ratio !== 'string' || !HW_ASPECTS.has(input.aspect_ratio)) {
          return { ok: false, error: 'input', message: 'invalid aspect_ratio' };
        }
        if (input.aspect_ratio === 'adaptive' && refVidCount === 0) {
          return { ok: false, error: 'input', message: 'aspect_ratio="adaptive" requires reference_videos' };
        }
        aspectRatio = input.aspect_ratio;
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
      if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

      const pSpec = pricing[res];
      // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
      const refSec = 45;
      const estimatedUsd =
        refVidCount > 0
          ? (pSpec.ref8s / 8) * seconds + Math.max(0, refSec - 8) * pSpec.refPerSec
          : (pSpec.base8s / 8) * seconds;

      const mode =
        taskType === 'edit' || taskType === 'extend'
          ? taskType
          : refImgCount + refVidCount + refAudCount > 0
            ? 'reference'
            : imgCheck.refs.length === 2
              ? 'first_last'
              : imgCheck.refs.length === 1
                ? 'i2v'
                : 't2v';

      return {
        ok: true,
        spec: {
          model: id,
          family: 'wan',
          provider: 'beatapi',
          mode,
          prompt,
          seconds,
          resolution: res,
          aspectRatio,
          generateAudio,
          inputImageKeys: Array.from(new Set(allR2Keys)),
          params,
          estimatedUsd: roundUsd(estimatedUsd),
        },
      };
    },

    async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
      const p = (job.params_json || {}) as Record<string, unknown>;
      const body: Record<string, unknown> = {
        model: id,
        prompt: job.prompt || '',
        resolution: job.resolution,
        generate_audio: job.generate_audio !== false,
      };
      if (!p.omit_duration) body.duration = job.seconds;
      if (job.aspect_ratio) body.aspect_ratio = job.aspect_ratio;
      if (p.task_type) body.task_type = p.task_type;
      const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
      if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
      const refImages = await resolveRefField(p.reference_images, ctx);
      const refVideos = await resolveRefField(p.reference_videos, ctx);
      const refAudios = await resolveRefField(p.reference_audios, ctx);
      if (refImages) body.reference_images = refImages;
      if (refVideos) body.reference_videos = refVideos;
      if (refAudios) body.reference_audios = refAudios;
      if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
      if (p.seed !== undefined) body.seed = p.seed;

      return {
        provider: 'beatapi',
        url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
        headers: beatHeaders(env, job.id),
        body,
      };
    },
  };
}

const happywanBeta: ModelAdapter = {
  id: 'happywan-beta',
  family: 'wan',
  displayName: 'HappyWan Beta',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'reference'],
  requiresTopup: true,
  pricingNote: 'Fixed per video (any duration, slower 5-30m): 480p $0.95, 720p $1.95, 1080p $3.50.',
  capabilities: {
    r2_references: true,
  },

  validate(input: RawJobInput) {
    const prompt = readPrompt(input, 20000);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-20000 characters' };

    const res = input.resolution === undefined ? '720p' : input.resolution;
    if (typeof res !== 'string' || !RES_3.has(res)) {
      return { ok: false, error: 'input', message: 'resolution must be 480p, 720p, or 1080p' };
    }

    const seconds = readSeconds(input, 5);
    if (seconds === null || seconds < 4 || seconds > 45) {
      return { ok: false, error: 'input', message: 'duration must be integer 4-45' };
    }

    const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof ar !== 'string' || !HW_BETA_ASPECTS.has(ar)) {
      return { ok: false, error: 'input', message: 'invalid aspect_ratio for happywan-beta' };
    }

    if (input.generate_audio === false) {
      return { ok: false, error: 'input', message: 'happywan-beta always generates audio; false is not accepted' };
    }
    if (input.images !== undefined || input.start_image_key !== undefined || input.end_image_key !== undefined) {
      return { ok: false, error: 'input', message: 'happywan-beta does not accept first/last frame images' };
    }

    const params: Record<string, unknown> = {};
    const allR2Keys: string[] = [];
    let refImgCount = 0;
    let refVidCount = 0;
    let refAudCount = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 50, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refImgCount = c.urls.length;
    }
    if (input.reference_videos !== undefined) {
      const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 10, 'video');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_videos = c.urls;
      allR2Keys.push(...c.r2Keys);
      refVidCount = c.urls.length;
    }
    if (input.reference_audios !== undefined) {
      const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, 10, 'audio');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_audios = c.urls;
      allR2Keys.push(...c.r2Keys);
      refAudCount = c.urls.length;
    }

    if (refAudCount > 0 && refImgCount + refVidCount === 0) {
      return { ok: false, error: 'input', message: 'reference_audios requires at least one reference_images or reference_videos' };
    }
    // Verified rule: at 480p with reference_videos -> 5-45s and NO 21:9
    if (res === '480p' && refVidCount > 0 && (seconds < 5 || ar === '21:9')) {
      return { ok: false, error: 'input', message: 'At 480p with reference_videos, duration must be 5-45s and aspect_ratio cannot be 21:9' };
    }

    const fixedPrice = res === '1080p' ? 3.5 : res === '720p' ? 1.95 : 0.95;

    return {
      ok: true,
      spec: {
        model: 'happywan-beta',
        family: 'wan',
        provider: 'beatapi',
        mode: refImgCount + refVidCount + refAudCount > 0 ? 'reference' : 't2v',
        prompt,
        seconds,
        resolution: res,
        aspectRatio: ar,
        generateAudio: true,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: fixedPrice,
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'happywan-beta',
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

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

export const wanAdapters: ModelAdapter[] = [
  createWanAdapter('wan-3.0'),
  createWanAdapter('wan-3.0-prime'),
  createHappyWanAdapter('happywan'),
  createHappyWanAdapter('happywan-prime'),
  happywanBeta,
];
