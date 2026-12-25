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
 * Covers ALL 5 live MiniMax H3 models:
 *   minimax-h3, minimax-h3-fast, minimax-h3-normal, minimax-h3-max, minimax-h3-max-turbo
 */

const H3_ASPECTS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
const NORMAL_ASPECTS = new Set(['16:9', '9:16', '1:1', '4:3', '3:4', '21:9']);

interface MinimaxConfig {
  id: string;
  displayName: string;
  resolutions: string[];
  defaultRes: string;
  minDur: number;
  maxDur: number;
  maxDur2K?: number;
  doubleRateAbove15s: boolean;
  aspectSet: Set<string> | null; // null = model takes NO aspect_ratio (max / max-turbo)
  defaultAspect: string | null;
  maxRefImages: number;
  maxRefVideos: number;
  maxRefAudios: number;
  allowSeed: boolean;
  rates8s: Record<string, { base8s: number; v2v8s?: number; refPerSec?: number }>;
  pricingNote: string;
}

const MINIMAX_CONFIGS: MinimaxConfig[] = [
  {
    id: 'minimax-h3',
    displayName: 'MiniMax H3',
    resolutions: ['480p', '768p', '1080p', '2K'],
    defaultRes: '768p',
    minDur: 4,
    maxDur: 30,
    maxDur2K: 15,
    doubleRateAbove15s: true,
    aspectSet: H3_ASPECTS,
    defaultAspect: null,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    allowSeed: false,
    rates8s: {
      '480p': { base8s: 0.16, v2v8s: 0.32, refPerSec: 0.02 },
      '768p': { base8s: 0.24, v2v8s: 0.48, refPerSec: 0.03 },
      '1080p': { base8s: 0.376, v2v8s: 0.752, refPerSec: 0.047 },
      '2K': { base8s: 0.4, v2v8s: 0.8, refPerSec: 0.05 },
    },
    pricingNote: '480p $0.02/s, 768p $0.03/s, 1080p $0.047/s, 2K $0.05/s (16-30s = 2x rate).',
  },
  {
    id: 'minimax-h3-fast',
    displayName: 'MiniMax H3 Fast',
    resolutions: ['480p', '768p', '1080p', '2K'],
    defaultRes: '768p',
    minDur: 4,
    maxDur: 30,
    maxDur2K: 15,
    doubleRateAbove15s: true,
    aspectSet: H3_ASPECTS,
    defaultAspect: null,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    allowSeed: false,
    rates8s: {
      '480p': { base8s: 0.32, v2v8s: 0.64, refPerSec: 0.04 },
      '768p': { base8s: 0.48, v2v8s: 0.96, refPerSec: 0.06 },
      '1080p': { base8s: 0.752, v2v8s: 1.504, refPerSec: 0.094 },
      '2K': { base8s: 0.8, v2v8s: 1.6, refPerSec: 0.1 },
    },
    pricingNote: '2x minimax-h3 priority lane: $0.04/$0.06/$0.094/$0.10 per sec (16-30s = 2x rate).',
  },
  {
    id: 'minimax-h3-normal',
    displayName: 'MiniMax H3 Normal',
    resolutions: ['480p', '768p', '1080p'],
    defaultRes: '768p',
    minDur: 5,
    maxDur: 15,
    doubleRateAbove15s: false,
    aspectSet: NORMAL_ASPECTS,
    defaultAspect: '16:9',
    maxRefImages: 4,
    maxRefVideos: 1,
    maxRefAudios: 0,
    allowSeed: true,
    rates8s: {
      '480p': { base8s: 0.14 },
      '768p': { base8s: 0.16 },
      '1080p': { base8s: 0.2 },
    },
    pricingNote: '480p $0.0175/s, 768p $0.02/s, 1080p $0.025/s (native audio, no ref audio).',
  },
  {
    id: 'minimax-h3-max',
    displayName: 'MiniMax H3 Max',
    resolutions: ['480p', '768p', '1080p'],
    defaultRes: '768p',
    minDur: 5,
    maxDur: 15,
    doubleRateAbove15s: false,
    aspectSet: null,
    defaultAspect: null,
    maxRefImages: 0,
    maxRefVideos: 0,
    maxRefAudios: 0,
    allowSeed: true,
    rates8s: {
      '480p': { base8s: 0.4 },
      '768p': { base8s: 0.64 },
      '1080p': { base8s: 1.28 },
    },
    pricingNote: '480p $0.05/s, 768p $0.08/s, 1080p $0.16/s.',
  },
  {
    id: 'minimax-h3-max-turbo',
    displayName: 'MiniMax H3 Max Turbo',
    resolutions: ['480p', '768p', '1080p'],
    defaultRes: '768p',
    minDur: 5,
    maxDur: 15,
    doubleRateAbove15s: false,
    aspectSet: null,
    defaultAspect: null,
    maxRefImages: 0,
    maxRefVideos: 0,
    maxRefAudios: 0,
    allowSeed: true,
    rates8s: {
      '480p': { base8s: 0.2 },
      '768p': { base8s: 0.32 },
      '1080p': { base8s: 0.64 },
    },
    pricingNote: 'Half H3 Max rate: 480p $0.025/s, 768p $0.04/s, 1080p $0.08/s.',
  },
];

function createMinimaxAdapter(cfg: MinimaxConfig): ModelAdapter {
  const hasRefsSupport = cfg.maxRefImages + cfg.maxRefVideos + cfg.maxRefAudios > 0;
  return {
    id: cfg.id,
    family: 'minimax',
    displayName: cfg.displayName,
    providers: ['beatapi'],
    defaultProvider: 'beatapi',
    inputModes: hasRefsSupport ? ['text', 'image', 'frames', 'reference'] : ['text', 'image', 'frames'],
    requiresTopup: true,
    pricingNote: cfg.pricingNote,
    capabilities: {
      negative_prompt: true,
      r2_references: hasRefsSupport,
      seed: cfg.allowSeed,
      prompt_optimizer: true,
    },

    validate(input: RawJobInput) {
      const prompt = readPrompt(input, 5000);
      if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

      const res = input.resolution === undefined ? cfg.defaultRes : input.resolution;
      if (typeof res !== 'string' || !cfg.resolutions.includes(res)) {
        return { ok: false, error: 'input', message: `resolution must be one of ${cfg.resolutions.join(', ')}` };
      }

      const maxDur = res === '2K' && cfg.maxDur2K ? cfg.maxDur2K : cfg.maxDur;
      const seconds = readSeconds(input, 5);
      if (seconds === null || seconds < cfg.minDur || seconds > maxDur) {
        return { ok: false, error: 'input', message: `duration must be integer ${cfg.minDur}-${maxDur} for ${res}` };
      }

      let aspectRatio: string | null = cfg.defaultAspect;
      if (cfg.aspectSet === null) {
        if (input.aspect_ratio !== undefined) {
          return { ok: false, error: 'input', message: `${cfg.id} does not accept aspect_ratio` };
        }
      } else if (input.aspect_ratio !== undefined) {
        if (typeof input.aspect_ratio !== 'string' || !cfg.aspectSet.has(input.aspect_ratio)) {
          return { ok: false, error: 'input', message: `invalid aspect_ratio for ${cfg.id}` };
        }
        aspectRatio = input.aspect_ratio;
      }

      const imgCheck = extractImageRefs(input);
      if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
      if (imgCheck.refs.length > 2) {
        return { ok: false, error: 'input', message: 'images accepts at most 2 items' };
      }

      const params: Record<string, unknown> = {};
      const allR2Keys: string[] = [...imgCheck.r2Keys];

      const negCheck = readNegativePrompt(input, 2000);
      if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
      if (negCheck.value) params.negative_prompt = negCheck.value;

      if (input.prompt_optimizer !== undefined) {
        if (typeof input.prompt_optimizer !== 'boolean') {
          return { ok: false, error: 'input', message: 'prompt_optimizer must be boolean' };
        }
        params.prompt_optimizer = input.prompt_optimizer;
      }

      let refImgCount = 0;
      let refVidCount = 0;
      let refAudCount = 0;

      if (input.reference_images !== undefined) {
        if (cfg.maxRefImages === 0) return { ok: false, error: 'input', message: `${cfg.id} does not accept reference_images` };
        const c = validateUrlArray(input.reference_images, 'reference_images', 1, cfg.maxRefImages, 'image');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_images = c.urls;
        allR2Keys.push(...c.r2Keys);
        refImgCount = c.urls.length;
      }
      if (input.reference_videos !== undefined) {
        if (cfg.maxRefVideos === 0) return { ok: false, error: 'input', message: `${cfg.id} does not accept reference_videos` };
        const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, cfg.maxRefVideos, 'video');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_videos = c.urls;
        allR2Keys.push(...c.r2Keys);
        refVidCount = c.urls.length;
      }
      if (input.reference_audios !== undefined) {
        if (cfg.maxRefAudios === 0) return { ok: false, error: 'input', message: `${cfg.id} does not accept reference_audios` };
        const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, cfg.maxRefAudios, 'audio');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_audios = c.urls;
        allR2Keys.push(...c.r2Keys);
        refAudCount = c.urls.length;
      }

      if (imgCheck.refs.length > 0 && refImgCount + refVidCount + refAudCount > 0) {
        return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
      }
      if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

      if (input.seed !== undefined) {
        if (!cfg.allowSeed) return { ok: false, error: 'input', message: `${cfg.id} does not accept seed` };
        const sc = validateSeed(input.seed, 0, 4294967295);
        if (!sc.ok) return { ok: false, error: 'input', message: sc.message };
        params.seed = sc.seed;
      }

      const rateSpec = cfg.rates8s[res];
      const multiplier = cfg.doubleRateAbove15s && seconds >= 16 ? 2 : 1;
      let estimatedUsd: number;
      if (refVidCount > 0 && rateSpec.v2v8s && rateSpec.refPerSec) {
        // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
        const refSec = cfg.maxDur;
        estimatedUsd = (rateSpec.v2v8s / 8) * seconds * multiplier + Math.max(0, refSec - 8) * rateSpec.refPerSec;
      } else {
        estimatedUsd = (rateSpec.base8s / 8) * seconds * multiplier;
      }

      const mode =
        refImgCount + refVidCount + refAudCount > 0
          ? 'reference'
          : imgCheck.refs.length === 2
            ? 'first_last'
            : imgCheck.refs.length === 1
              ? 'i2v'
              : 't2v';

      return {
        ok: true,
        spec: {
          model: cfg.id,
          family: 'minimax',
          provider: 'beatapi',
          mode,
          prompt,
          seconds,
          resolution: res,
          aspectRatio,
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
        model: cfg.id,
        prompt: job.prompt || '',
        duration: job.seconds,
        resolution: job.resolution,
      };
      if (cfg.aspectSet && job.aspect_ratio) body.aspect_ratio = job.aspect_ratio;
      const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
      if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
      const refImages = await resolveRefField(p.reference_images, ctx);
      const refVideos = await resolveRefField(p.reference_videos, ctx);
      const refAudios = await resolveRefField(p.reference_audios, ctx);
      if (refImages) body.reference_images = refImages;
      if (refVideos) body.reference_videos = refVideos;
      if (refAudios) body.reference_audios = refAudios;
      if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
      if (typeof p.prompt_optimizer === 'boolean') body.prompt_optimizer = p.prompt_optimizer;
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

export const minimaxAdapters: ModelAdapter[] = MINIMAX_CONFIGS.map(createMinimaxAdapter);
