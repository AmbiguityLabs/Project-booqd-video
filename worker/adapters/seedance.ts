import { BEATAPI_TASK_ID_RE, getBeatApiBaseUrl } from '../core/config.ts';
import type { BuiltProviderRequest, Env, JobRow, ModelAdapter, RawJobInput, SendContext } from '../types.ts';
import {
  beatHeaders,
  extractImageRefs,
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
 * Covers ALL 13 live Seedance models (7 pay-per-second + 6 fixed-price beta).
 */

const ASPECTS = new Set(['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
const TASK_TYPES = new Set(['auto', 'reference', 'edit', 'extend']);
const OUTPUT_FORMATS = new Set(['mp4', 'mov']);

interface PriceSpec {
  base8s: number; // for per-sec models: quoted 8s USD; for fixed models: fixed USD per video
  v2v8s?: number;
  refPerSec?: number;
}

interface SeedanceModelConfig {
  id: string;
  displayName: string;
  resolutions: string[];
  defaultRes: string;
  defaultAspect: string;
  minDur: number;
  maxDur: number;
  maxImages: number; // 0 for beta (no first/last frames)
  maxRefImages: number;
  maxRefVideos: number;
  maxRefAudios: number;
  audioMode: 'optional' | 'always_on' | 'none';
  audioNeedsVisualRef: boolean;
  allowSeed: boolean;
  allowReturnLastFrame: boolean;
  allowOutputFormat: boolean;
  allowTaskType: boolean;
  allowDraft: boolean;
  fixedPerVideo: boolean;
  pricing: Record<string, PriceSpec>;
  pricingNote: string;
}

const SEEDANCE_CONFIGS: SeedanceModelConfig[] = [
  {
    id: 'seedance-2.6',
    displayName: 'Seedance 2.6',
    resolutions: ['720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 30,
    maxImages: 2,
    maxRefImages: 30,
    maxRefVideos: 10,
    maxRefAudios: 10,
    audioMode: 'optional',
    audioNeedsVisualRef: false,
    allowSeed: true,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: true,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '720p': { base8s: 1.570248, v2v8s: 1.88496, refPerSec: 0.117504 },
      '1080p': { base8s: 3.876984, v2v8s: 4.61538, refPerSec: 0.287712 },
      '4K': { base8s: 6.2532, v2v8s: 7.73388, refPerSec: 0.482112 },
    },
    pricingNote: '720p $0.1963/s, 1080p $0.4846/s, 4K $0.7817/s (v2v surcharges apply).',
  },
  {
    id: 'seedance-2.6-flash',
    displayName: 'Seedance 2.6 Flash',
    resolutions: ['480p', '720p', '1080p'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 30,
    maxImages: 2,
    maxRefImages: 10,
    maxRefVideos: 5,
    maxRefAudios: 5,
    audioMode: 'optional',
    audioNeedsVisualRef: true,
    allowSeed: true,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: true,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.315005, v2v8s: 0.386694, refPerSec: 0.024106 },
      '720p': { base8s: 0.653112, v2v8s: 0.77616, refPerSec: 0.048384 },
      '1080p': { base8s: 1.313172, v2v8s: 1.55925, refPerSec: 0.0972 },
    },
    pricingNote: '480p $0.0394/s, 720p $0.0816/s, 1080p $0.1641/s.',
  },
  {
    id: 'seedance-2.5',
    displayName: 'Seedance 2.5',
    resolutions: ['480p', '720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 30,
    maxImages: 2,
    maxRefImages: 30,
    maxRefVideos: 10,
    maxRefAudios: 10,
    audioMode: 'optional',
    audioNeedsVisualRef: false,
    allowSeed: true,
    allowReturnLastFrame: true,
    allowOutputFormat: true,
    allowTaskType: true,
    allowDraft: true,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.774512, v2v8s: 0.927006, refPerSec: 0.057787 },
      '720p': { base8s: 1.5633, v2v8s: 1.8711, refPerSec: 0.11664 },
      '1080p': { base8s: 3.869168, v2v8s: 4.610925, refPerSec: 0.287434 },
      '4K': { base8s: 6.612759, v2v8s: 8.139285, refPerSec: 0.507384 },
    },
    pricingNote: '480p $0.0968/s (drafts), 720p $0.1954/s, 1080p $0.4836/s, 4K $0.8266/s.',
  },
  {
    id: 'seedance-2.5-flash',
    displayName: 'Seedance 2.5 Flash',
    resolutions: ['480p', '720p'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 30,
    maxImages: 2,
    maxRefImages: 10,
    maxRefVideos: 5,
    maxRefAudios: 5,
    audioMode: 'optional',
    audioNeedsVisualRef: true,
    allowSeed: true,
    allowReturnLastFrame: true,
    allowOutputFormat: true,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.4777, v2v8s: 0.580041, refPerSec: 0.036158 },
      '720p': { base8s: 1.027311, v2v8s: 1.2474, refPerSec: 0.07776 },
    },
    pricingNote: '480p $0.0597/s, 720p $0.1284/s.',
  },
  {
    id: 'seedance-2',
    displayName: 'Seedance 2.0',
    resolutions: ['480p', '720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 15,
    maxImages: 2,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    audioMode: 'optional',
    audioNeedsVisualRef: true,
    allowSeed: true,
    allowReturnLastFrame: true,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.508965, v2v8s: 0.618004, refPerSec: 0.038525 },
      '720p': { base8s: 1.027311, v2v8s: 1.2474, refPerSec: 0.07776 },
      '1080p': { base8s: 2.562695, v2v8s: 3.107363, refPerSec: 0.193706 },
      '4K': { base8s: 5.225889, v2v8s: 6.4152, refPerSec: 0.399909 },
    },
    pricingNote: '480p $0.0636/s, 720p $0.1284/s, 1080p $0.3203/s, 4K $0.6532/s.',
  },
  {
    id: 'seedance-2-fast',
    displayName: 'Seedance 2.0 Fast',
    resolutions: ['480p', '720p'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 15,
    maxImages: 2,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    audioMode: 'optional',
    audioNeedsVisualRef: true,
    allowSeed: true,
    allowReturnLastFrame: true,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.409385, v2v8s: 0.485575, refPerSec: 0.03027 },
      '720p': { base8s: 0.826316, v2v8s: 0.9801, refPerSec: 0.061097 },
    },
    pricingNote: '480p $0.0512/s, 720p $0.1033/s.',
  },
  {
    id: 'seedance-2-mini',
    displayName: 'Seedance 2.0 Mini',
    resolutions: ['480p', '720p'],
    defaultRes: '720p',
    defaultAspect: 'adaptive',
    minDur: 4,
    maxDur: 15,
    maxImages: 2,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    audioMode: 'none', // schema has NO generate_audio field
    audioNeedsVisualRef: true,
    allowSeed: true,
    allowReturnLastFrame: true,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: false,
    pricing: {
      '480p': { base8s: 0.135995, v2v8s: 0.171991, refPerSec: 0.010721 },
      '720p': { base8s: 0.28799, v2v8s: 0.360013, refPerSec: 0.022442 },
    },
    pricingNote: '480p $0.0170/s, 720p $0.0360/s (no generate_audio field).',
  },
  // --- Fixed-price Beta models (no first/last frames, always with audio, default 16:9) ---
  {
    id: 'seedance-2.6-beta',
    displayName: 'Seedance 2.6 Beta',
    resolutions: ['720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 30,
    maxImages: 0,
    maxRefImages: 30,
    maxRefVideos: 10,
    maxRefAudios: 10,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '720p': { base8s: 4.4 },
      '1080p': { base8s: 10.86 },
      '4K': { base8s: 17.52 },
    },
    pricingNote: 'Fixed per video (any duration): 720p $4.40, 1080p $10.86, 4K $17.52.',
  },
  {
    id: 'seedance-2.6-flash-beta',
    displayName: 'Seedance 2.6 Flash Beta',
    resolutions: ['480p', '720p', '1080p'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 30,
    maxImages: 0,
    maxRefImages: 10,
    maxRefVideos: 5,
    maxRefAudios: 5,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '480p': { base8s: 0.86 },
      '720p': { base8s: 1.68 },
      '1080p': { base8s: 3.37 },
    },
    pricingNote: 'Fixed per video: 480p $0.86, 720p $1.68, 1080p $3.37.',
  },
  {
    id: 'seedance-2.5-beta',
    displayName: 'Seedance 2.5 Beta',
    resolutions: ['480p', '720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 30,
    maxImages: 0,
    maxRefImages: 30,
    maxRefVideos: 10,
    maxRefAudios: 10,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '480p': { base8s: 1.45 },
      '720p': { base8s: 2.93 },
      '1080p': { base8s: 7.25 },
      '4K': { base8s: 12.4 },
    },
    pricingNote: 'Fixed per video: 480p $1.45, 720p $2.93, 1080p $7.25, 4K $12.40.',
  },
  {
    id: 'seedance-2.5-flash-beta',
    displayName: 'Seedance 2.5 Flash Beta',
    resolutions: ['480p', '720p'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 30,
    maxImages: 0,
    maxRefImages: 10,
    maxRefVideos: 5,
    maxRefAudios: 5,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '480p': { base8s: 1.16 },
      '720p': { base8s: 1.93 },
    },
    pricingNote: 'Fixed per video: 480p $1.16, 720p $1.93.',
  },
  {
    id: 'seedance-2-beta',
    displayName: 'Seedance 2.0 Beta',
    resolutions: ['480p', '720p', '1080p', '4K'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 15,
    maxImages: 0,
    maxRefImages: 9,
    maxRefVideos: 0, // NO reference_videos on seedance-2-beta!
    maxRefAudios: 3,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '480p': { base8s: 0.74 },
      '720p': { base8s: 1.03 },
      '1080p': { base8s: 2.4 },
      '4K': { base8s: 4.9 },
    },
    pricingNote: 'Fixed per video: 480p $0.74, 720p $1.03, 1080p $2.40, 4K $4.90 (no reference_videos).',
  },
  {
    id: 'seedance-2-fast-beta',
    displayName: 'Seedance 2.0 Fast Beta',
    resolutions: ['480p', '720p'],
    defaultRes: '720p',
    defaultAspect: '16:9',
    minDur: 4,
    maxDur: 15,
    maxImages: 0,
    maxRefImages: 9,
    maxRefVideos: 3,
    maxRefAudios: 3,
    audioMode: 'always_on',
    audioNeedsVisualRef: true,
    allowSeed: false,
    allowReturnLastFrame: false,
    allowOutputFormat: false,
    allowTaskType: false,
    allowDraft: false,
    fixedPerVideo: true,
    pricing: {
      '480p': { base8s: 0.38 },
      '720p': { base8s: 0.78 },
    },
    pricingNote: 'Fixed per video: 480p $0.38, 720p $0.78.',
  },
];

function createSeedanceAdapter(cfg: SeedanceModelConfig): ModelAdapter {
  const inputModes = ['text', ...(cfg.maxImages > 0 ? ['image', 'frames'] : []), 'reference'];
  if (cfg.allowDraft) inputModes.push('draft_final');

  return {
    id: cfg.id,
    family: 'seedance',
    displayName: cfg.displayName,
    providers: ['beatapi'],
    defaultProvider: 'beatapi',
    inputModes,
    requiresTopup: true,
    pricingNote: cfg.pricingNote,
    capabilities: {
      r2_references: true,
      seed: cfg.allowSeed,
      return_last_frame: cfg.allowReturnLastFrame,
      ...(cfg.allowOutputFormat ? { output_formats: ['mp4', 'mov'] } : { output_formats: ['mp4'] }),
      draft_final: cfg.allowDraft,
      edit: cfg.allowTaskType,
      extend: cfg.allowTaskType,
    },

    validate(input: RawJobInput) {
      const extra = input as unknown as Record<string, unknown>;
      const hasDraftTask =
        input.draft_task_id !== undefined && input.draft_task_id !== null && input.draft_task_id !== '';
      const isDraft = input.draft === true;

      if ((hasDraftTask || isDraft) && !cfg.allowDraft) {
        return { ok: false, error: 'input', message: `${cfg.id} does not support draft/draft_task_id` };
      }

      if (hasDraftTask) {
        if (isDraft) return { ok: false, error: 'input', message: 'Send either draft or draft_task_id, not both' };
        if (typeof input.draft_task_id !== 'string' || !BEATAPI_TASK_ID_RE.test(input.draft_task_id)) {
          return { ok: false, error: 'input', message: 'draft_task_id must match ^task_[0-9A-Za-z]{32}$' };
        }
        if (
          input.prompt !== undefined ||
          input.images !== undefined ||
          input.start_image_key !== undefined ||
          input.end_image_key !== undefined ||
          input.duration !== undefined ||
          input.seconds !== undefined ||
          input.aspect_ratio !== undefined
        ) {
          return { ok: false, error: 'input', message: 'draft_task_id only allows resolution, output_format, and return_last_frame beside it' };
        }
        const finalRes = input.resolution === undefined ? '1080p' : input.resolution;
        if (finalRes !== '1080p' && finalRes !== '4K') {
          return { ok: false, error: 'input', message: 'seedance-2.5 draft final resolution must be 1080p or 4K' };
        }
        const params: Record<string, unknown> = { draft_task_id: input.draft_task_id };
        if (extra.output_format !== undefined) {
          if (typeof extra.output_format !== 'string' || !OUTPUT_FORMATS.has(extra.output_format)) {
            return { ok: false, error: 'input', message: 'output_format must be mp4 or mov' };
          }
          params.output_format = extra.output_format;
        }
        if (extra.return_last_frame !== undefined) {
          if (typeof extra.return_last_frame !== 'boolean') {
            return { ok: false, error: 'input', message: 'return_last_frame must be boolean' };
          }
          params.return_last_frame = extra.return_last_frame;
        }
        const pSpec = cfg.pricing[finalRes];
        return {
          ok: true,
          spec: {
            model: cfg.id,
            family: 'seedance',
            provider: 'beatapi',
            mode: 'draft_final',
            prompt: null,
            seconds: 5,
            resolution: finalRes,
            aspectRatio: null,
            generateAudio: null,
            inputImageKeys: [],
            params,
            estimatedUsd: roundUsd((pSpec.base8s / 8) * 5),
          },
        };
      }

      const prompt = readPrompt(input, 5000);
      if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

      const res = input.resolution === undefined ? cfg.defaultRes : input.resolution;
      if (typeof res !== 'string' || !cfg.resolutions.includes(res)) {
        return { ok: false, error: 'input', message: `resolution must be one of ${cfg.resolutions.join(', ')}` };
      }
      if (isDraft && res !== '480p') {
        return { ok: false, error: 'input', message: 'draft requires resolution="480p"' };
      }

      const rawDur = input.duration !== undefined ? input.duration : input.seconds;
      const taskTypePre = typeof input.task_type === 'string' ? input.task_type : undefined;
      let seconds = 5;
      let omitDuration = false;
      if (cfg.allowTaskType && taskTypePre === 'edit') {
        if (rawDur !== undefined) {
          return { ok: false, error: 'input', message: 'task_type "edit" keeps the reference video length: leave duration out' };
        }
        omitDuration = true;
        seconds = cfg.maxDur;
      } else {
        const parsedSeconds = readSeconds(input, 5);
        if (parsedSeconds === null || parsedSeconds < cfg.minDur || parsedSeconds > cfg.maxDur) {
          return { ok: false, error: 'input', message: `duration must be integer ${cfg.minDur}-${cfg.maxDur}` };
        }
        seconds = parsedSeconds;
      }

      let ar: string | null = cfg.defaultAspect;
      if (input.aspect_ratio !== undefined) {
        if (typeof input.aspect_ratio !== 'string' || !ASPECTS.has(input.aspect_ratio)) {
          return { ok: false, error: 'input', message: 'aspect_ratio must be adaptive, 21:9, 16:9, 4:3, 1:1, 3:4, or 9:16' };
        }
        ar = input.aspect_ratio;
      } else if (cfg.allowTaskType && (taskTypePre === 'edit' || taskTypePre === 'extend')) {
        ar = null;
      }

      const imgCheck = extractImageRefs(input);
      if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
      if (cfg.maxImages === 0 && imgCheck.refs.length > 0) {
        return { ok: false, error: 'input', message: `${cfg.id} does not accept first/last frame images` };
      }
      if (imgCheck.refs.length > cfg.maxImages) {
        return { ok: false, error: 'input', message: `images accepts at most ${cfg.maxImages} items` };
      }

      const params: Record<string, unknown> = {};
      const allR2Keys: string[] = [...imgCheck.r2Keys];

      let refImgCount = 0;
      let refVidCount = 0;
      let refAudCount = 0;

      if (input.reference_images !== undefined) {
        const c = validateUrlArray(input.reference_images, 'reference_images', 1, cfg.maxRefImages, 'image');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_images = c.urls;
        allR2Keys.push(...c.r2Keys);
        refImgCount = c.urls.length;
      }
      if (input.reference_videos !== undefined) {
        if (cfg.maxRefVideos === 0) {
          return { ok: false, error: 'input', message: `${cfg.id} does not accept reference_videos` };
        }
        const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, cfg.maxRefVideos, 'video');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_videos = c.urls;
        allR2Keys.push(...c.r2Keys);
        refVidCount = c.urls.length;
      }
      if (input.reference_audios !== undefined) {
        const c = validateUrlArray(input.reference_audios, 'reference_audios', 1, cfg.maxRefAudios, 'audio');
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_audios = c.urls;
        allR2Keys.push(...c.r2Keys);
        refAudCount = c.urls.length;
      }

      if (imgCheck.refs.length > 0 && refImgCount + refVidCount + refAudCount > 0) {
        return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
      }
      if (cfg.id === 'seedance-2' && res === '1080p' && refImgCount > 0) {
        return { ok: false, error: 'input', message: 'Seedance 2.0 does not support 1080p with reference_images' };
      }
      if (cfg.audioNeedsVisualRef && refAudCount > 0 && refImgCount + refVidCount === 0) {
        return { ok: false, error: 'input', message: 'reference_audios requires at least one reference_images or reference_videos' };
      }

      let generateAudio: boolean | null = null;
      if (cfg.audioMode === 'none') {
        if (input.generate_audio !== undefined) {
          return { ok: false, error: 'input', message: `${cfg.id} has no generate_audio field` };
        }
      } else if (cfg.audioMode === 'always_on') {
        if (input.generate_audio === false) {
          return { ok: false, error: 'input', message: `${cfg.id} always generates audio; false is not accepted` };
        }
        generateAudio = true;
      } else {
        const ga = input.generate_audio === undefined ? true : input.generate_audio;
        if (typeof ga !== 'boolean') return { ok: false, error: 'input', message: 'generate_audio must be boolean' };
        generateAudio = ga;
      }

      if (input.seed !== undefined) {
        if (!cfg.allowSeed) return { ok: false, error: 'input', message: `${cfg.id} does not accept seed` };
        const sc = validateSeed(input.seed);
        if (!sc.ok) return { ok: false, error: 'input', message: sc.message };
        params.seed = sc.seed;
      }
      if (extra.return_last_frame !== undefined) {
        if (!cfg.allowReturnLastFrame || typeof extra.return_last_frame !== 'boolean') {
          return { ok: false, error: 'input', message: `${cfg.id} does not accept return_last_frame` };
        }
        params.return_last_frame = extra.return_last_frame;
      }
      if (extra.output_format !== undefined) {
        if (!cfg.allowOutputFormat || typeof extra.output_format !== 'string' || !OUTPUT_FORMATS.has(extra.output_format)) {
          return { ok: false, error: 'input', message: 'invalid output_format' };
        }
        params.output_format = extra.output_format;
      }
      if (input.task_type !== undefined) {
        if (!cfg.allowTaskType || typeof input.task_type !== 'string' || !TASK_TYPES.has(input.task_type)) {
          return { ok: false, error: 'input', message: `${cfg.id} task_type invalid or unsupported` };
        }
        if (isDraft && (input.task_type === 'edit' || input.task_type === 'extend')) {
          return { ok: false, error: 'input', message: 'draft cannot edit or extend a video; task_type must be auto or reference' };
        }
        if (input.task_type === 'reference') {
          const requiredCount = cfg.audioNeedsVisualRef ? refImgCount + refVidCount : refImgCount + refVidCount + refAudCount;
          if (requiredCount === 0) {
            return {
              ok: false,
              error: 'input',
              message: cfg.audioNeedsVisualRef
                ? `task_type "reference" on ${cfg.id} requires at least one reference_images or reference_videos`
                : `task_type "reference" on ${cfg.id} requires at least one reference_* input`,
            };
          }
        }
        if (input.task_type === 'edit' || input.task_type === 'extend') {
          if (refVidCount === 0) {
            return { ok: false, error: 'input', message: `task_type "${input.task_type}" requires reference_videos` };
          }
          if (ar !== null && ar !== 'adaptive') {
            return { ok: false, error: 'input', message: `task_type "${input.task_type}" keeps the reference video aspect ratio: omit aspect_ratio or send "adaptive"` };
          }
        }
        params.task_type = input.task_type;
      }

      if (omitDuration) params.omit_duration = true;
      if (isDraft) params.draft = true;
      if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

      const pSpec = cfg.pricing[res];
      let estimatedUsd: number;
      if (cfg.fixedPerVideo) {
        estimatedUsd = pSpec.base8s;
      } else if (refVidCount > 0 && pSpec.v2v8s && pSpec.refPerSec) {
        // Never trust client-supplied reference_video_seconds for billing estimates; use conservative cap.
        const refSec = cfg.maxDur;
        estimatedUsd = (pSpec.v2v8s / 8) * seconds + Math.max(0, refSec - 8) * pSpec.refPerSec;
      } else {
        estimatedUsd = (pSpec.base8s / 8) * seconds;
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
          family: 'seedance',
          provider: 'beatapi',
          mode,
          prompt,
          seconds,
          resolution: res,
          aspectRatio: ar,
          generateAudio,
          inputImageKeys: Array.from(new Set(allR2Keys)),
          params,
          estimatedUsd: roundUsd(estimatedUsd),
        },
      };
    },

    async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
      const p = (job.params_json || {}) as Record<string, unknown>;
      if (typeof p.draft_task_id === 'string' && p.draft_task_id) {
        const body: Record<string, unknown> = {
          model: cfg.id,
          draft_task_id: p.draft_task_id,
          resolution: job.resolution,
        };
        if (p.output_format) body.output_format = p.output_format;
        if (typeof p.return_last_frame === 'boolean') body.return_last_frame = p.return_last_frame;
        return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
      }

      const body: Record<string, unknown> = {
        model: cfg.id,
        prompt: job.prompt || '',
        resolution: job.resolution,
      };
      if (!p.omit_duration) body.duration = job.seconds;
      if (job.aspect_ratio) {
        body.aspect_ratio = job.aspect_ratio;
      } else if (p.task_type !== 'edit' && p.task_type !== 'extend') {
        body.aspect_ratio = cfg.defaultAspect;
      }
      if (cfg.audioMode !== 'none') {
        body.generate_audio = cfg.audioMode === 'always_on' ? true : job.generate_audio !== false;
      }
      if (p.draft) body.draft = true;

      const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
      if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
      const refImages = await resolveRefField(p.reference_images, ctx);
      const refVideos = await resolveRefField(p.reference_videos, ctx);
      const refAudios = await resolveRefField(p.reference_audios, ctx);
      if (refImages) body.reference_images = refImages;
      if (refVideos) body.reference_videos = refVideos;
      if (refAudios) body.reference_audios = refAudios;
      if (p.seed !== undefined) body.seed = p.seed;
      if (p.output_format) body.output_format = p.output_format;
      if (typeof p.return_last_frame === 'boolean') body.return_last_frame = p.return_last_frame;
      if (p.task_type) body.task_type = p.task_type;

      return { provider: 'beatapi', url: `${getBeatApiBaseUrl(env)}/videos/tasks`, headers: beatHeaders(env, job.id), body };
    },
  };
}

export const seedanceAdapters: ModelAdapter[] = SEEDANCE_CONFIGS.map(createSeedanceAdapter);
