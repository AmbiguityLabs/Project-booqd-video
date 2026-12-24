import { getBeatApiBaseUrl } from '../core/config.ts';
import type { BuiltProviderRequest, Env, JobRow, ModelAdapter, RawJobInput, SendContext } from '../types.ts';
import {
  beatHeaders,
  extractImageRefs,
  readPrompt,
  readSeconds,
  resolveRefs,
  roundUsd,
  validateUrlArray,
} from './shared.ts';

/**
 * Verified directly from docs/beatapi/_live_models.json & _live_video_pricing.json (2026-12-24).
 * Covers gemini-omni-1.2-flash (3-15s) and gemini-omni-1.1-flash (3-10s).
 */

const OMNI_ASPECTS = new Set(['16:9', '9:16']);
const OMNI_RES = new Set(['720p', '1080p', '4K']);

interface OmniConfig {
  id: string;
  displayName: string;
  maxDur: number;
  rates8s: Record<string, number>;
  pricingNote: string;
}

const OMNI_CONFIGS: OmniConfig[] = [
  {
    id: 'gemini-omni-1.2-flash',
    displayName: 'Gemini Omni 1.2 Flash',
    maxDur: 15,
    rates8s: { '720p': 0.392, '1080p': 0.5824, '4K': 1.1704 },
    pricingNote: '720p $0.049/s, 1080p $0.0728/s, 4K $0.1463/s (audio always on).',
  },
  {
    id: 'gemini-omni-1.1-flash',
    displayName: 'Gemini Omni 1.1 Flash',
    maxDur: 10,
    rates8s: { '720p': 0.48, '1080p': 0.72, '4K': 1.44 },
    pricingNote: '720p $0.06/s, 1080p $0.09/s, 4K $0.18/s (audio always on).',
  },
];

function createOmniAdapter(cfg: OmniConfig): ModelAdapter {
  return {
    id: cfg.id,
    family: 'gemini-omni',
    displayName: cfg.displayName,
    providers: ['beatapi'],
    defaultProvider: 'beatapi',
    inputModes: ['text', 'image', 'frames', 'reference'],
    requiresTopup: true,
    pricingNote: cfg.pricingNote,

    validate(input: RawJobInput) {
      const prompt = readPrompt(input, 5000);
      if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

      const res = input.resolution === undefined ? '720p' : input.resolution;
      if (typeof res !== 'string' || !OMNI_RES.has(res)) {
        return { ok: false, error: 'input', message: 'resolution must be 720p, 1080p, or 4K' };
      }

      const seconds = readSeconds(input, 5);
      if (seconds === null || seconds < 3 || seconds > cfg.maxDur) {
        return { ok: false, error: 'input', message: `duration must be integer 3-${cfg.maxDur}` };
      }

      const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
      if (typeof ar !== 'string' || !OMNI_ASPECTS.has(ar)) {
        return { ok: false, error: 'input', message: 'aspect_ratio must be 16:9 or 9:16' };
      }

      if (input.generate_audio !== undefined || input.reference_audios !== undefined) {
        return { ok: false, error: 'input', message: `${cfg.id} has no audio switch and does not accept reference_audios` };
      }

      const imgCheck = extractImageRefs(input);
      if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
      if (imgCheck.refs.length > 2) {
        return { ok: false, error: 'input', message: 'images accepts at most 2 items' };
      }

      const params: Record<string, unknown> = {};
      let refImgCount = 0;
      let refVidCount = 0;

      if (input.reference_images !== undefined) {
        const c = validateUrlArray(input.reference_images, 'reference_images', 1, 10);
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_images = c.urls;
        refImgCount = c.urls.length;
      }
      if (input.reference_videos !== undefined) {
        const c = validateUrlArray(input.reference_videos, 'reference_videos', 1, 3);
        if (!c.ok) return { ok: false, error: 'input', message: c.message };
        params.reference_videos = c.urls;
        refVidCount = c.urls.length;
      }

      if (imgCheck.refs.length > 0 && refImgCount + refVidCount > 0) {
        return { ok: false, error: 'input', message: 'images cannot be combined with reference inputs' };
      }
      if (refVidCount > 0 && refImgCount === 0) {
        return { ok: false, error: 'input', message: 'reference_videos requires at least one reference_images' };
      }
      if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

      const mode =
        refImgCount + refVidCount > 0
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
          family: 'gemini-omni',
          provider: 'beatapi',
          mode,
          prompt,
          seconds,
          resolution: res,
          aspectRatio: ar,
          generateAudio: true,
          inputImageKeys: imgCheck.r2Keys,
          params,
          estimatedUsd: roundUsd((cfg.rates8s[res] / 8) * seconds),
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
        aspect_ratio: job.aspect_ratio || '16:9',
      };
      const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
      if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
      if (p.reference_images) body.reference_images = p.reference_images;
      if (p.reference_videos) body.reference_videos = p.reference_videos;

      return {
        provider: 'beatapi',
        url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
        headers: beatHeaders(env, job.id),
        body,
      };
    },
  };
}

export const geminiOmniAdapters: ModelAdapter[] = OMNI_CONFIGS.map(createOmniAdapter);
