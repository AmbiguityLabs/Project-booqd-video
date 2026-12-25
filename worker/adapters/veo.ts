import { getBeatApiBaseUrl } from '../core/config.ts';
import type { BuiltProviderRequest, Env, JobRow, ModelAdapter, RawJobInput, SendContext } from '../types.ts';
import {
  beatHeaders,
  extractImageRefs,
  readNegativePrompt,
  readPrompt,
  resolveRefField,
  resolveRefs,
  validateSeed,
  validateUrlArray,
} from './shared.ts';

/**
 * Verified directly from docs/beatapi/models/veo-3-1.md & _live_models.json & _live_video_pricing.json (2026-12-24).
 * NOTE: quality="quality" was RETIRED on 2026-12-12 (HTTP 410). Only "fast" (default) and "lite" are accepted.
 * NOTE: veo-3.1 has NO duration field (fixed 8s video pricing).
 */

const VEO_ASPECTS = new Set(['16:9', '9:16', 'auto']);
const VEO_RESOLUTIONS = new Set(['720p', '1080p', '4K']);
const VEO_QUALITIES = new Set(['fast', 'lite']);

const VEO_FIXED_PRICE: Record<string, Record<string, number>> = {
  lite: { '720p': 0.15, '1080p': 0.25, '4K': 0.75 },
  fast: { '720p': 0.3, '1080p': 0.4, '4K': 0.9 },
};

const veo31: ModelAdapter = {
  id: 'veo-3.1',
  family: 'veo',
  displayName: 'Veo 3.1',
  providers: ['beatapi'],
  defaultProvider: 'beatapi',
  inputModes: ['text', 'image', 'frames', 'reference'],
  requiresTopup: true,
  pricingNote: 'Fixed 8s (with audio): Lite $0.15/$0.25/$0.75, Fast $0.30/$0.40/$0.90 (720p/1080p/4K). Quality tier retired.',
  capabilities: {
    negative_prompt: true,
    r2_references: true,
    seed: true,
    enable_translation: true,
    watermark: true,
  },

  validate(input: RawJobInput) {
    const extra = input as unknown as Record<string, unknown>;
    const prompt = readPrompt(input, 5000);
    if (!prompt) return { ok: false, error: 'input', message: 'prompt must be 1-5000 characters' };

    if (input.duration !== undefined || input.seconds !== undefined) {
      return { ok: false, error: 'input', message: 'veo-3.1 does not accept duration (always 8s)' };
    }

    const res = input.resolution === undefined ? '720p' : input.resolution;
    if (typeof res !== 'string' || !VEO_RESOLUTIONS.has(res)) {
      return { ok: false, error: 'input', message: 'veo-3.1 resolution must be 720p, 1080p, or 4K' };
    }

    const rawQuality = extra.quality === undefined ? 'fast' : extra.quality;
    if (rawQuality === 'quality') {
      return { ok: false, error: 'input', message: 'veo-3.1 quality tier "quality" was retired on 2026-12-12; use "fast" or "lite"' };
    }
    if (typeof rawQuality !== 'string' || !VEO_QUALITIES.has(rawQuality)) {
      return { ok: false, error: 'input', message: 'veo-3.1 quality must be fast or lite' };
    }

    const ar = input.aspect_ratio === undefined ? '16:9' : input.aspect_ratio;
    if (typeof ar !== 'string' || !VEO_ASPECTS.has(ar)) {
      return { ok: false, error: 'input', message: 'veo-3.1 aspect_ratio must be 16:9, 9:16, or auto' };
    }

    const imgCheck = extractImageRefs(input);
    if (!imgCheck.ok) return { ok: false, error: 'input', message: imgCheck.message };
    if (imgCheck.refs.length > 2) {
      return { ok: false, error: 'input', message: 'images accepts at most 2 items' };
    }

    const params: Record<string, unknown> = { quality: rawQuality };
    const allR2Keys: string[] = [...imgCheck.r2Keys];

    const negCheck = readNegativePrompt(input, 2000);
    if (!negCheck.ok) return { ok: false, error: 'input', message: negCheck.message };
    if (negCheck.value) params.negative_prompt = negCheck.value;

    if (input.seed !== undefined) {
      const sc = validateSeed(input.seed, 0, 4294967295);
      if (!sc.ok) return { ok: false, error: 'input', message: sc.message };
      params.seed = sc.seed;
    }

    let refImgCount = 0;
    if (input.reference_images !== undefined) {
      const c = validateUrlArray(input.reference_images, 'reference_images', 1, 3, 'image');
      if (!c.ok) return { ok: false, error: 'input', message: c.message };
      params.reference_images = c.urls;
      allR2Keys.push(...c.r2Keys);
      refImgCount = c.urls.length;
    }

    if (imgCheck.refs.length > 0 && refImgCount > 0) {
      return { ok: false, error: 'input', message: 'images cannot be combined with reference_images' };
    }
    if (imgCheck.refs.length > 0) params.image_refs = imgCheck.refs;

    if (extra.enable_translation !== undefined) {
      if (typeof extra.enable_translation !== 'boolean') {
        return { ok: false, error: 'input', message: 'enable_translation must be boolean' };
      }
      params.enable_translation = extra.enable_translation;
    }
    if (extra.watermark !== undefined) {
      if (typeof extra.watermark !== 'string') {
        return { ok: false, error: 'input', message: 'watermark must be string' };
      }
      params.watermark = extra.watermark;
    }

    const mode = refImgCount > 0 ? 'reference' : imgCheck.refs.length === 2 ? 'first_last' : imgCheck.refs.length === 1 ? 'i2v' : 't2v';

    return {
      ok: true,
      spec: {
        model: 'veo-3.1',
        family: 'veo',
        provider: 'beatapi',
        mode,
        prompt,
        seconds: 8,
        resolution: res,
        aspectRatio: ar,
        generateAudio: true,
        inputImageKeys: Array.from(new Set(allR2Keys)),
        params,
        estimatedUsd: VEO_FIXED_PRICE[rawQuality][res],
      },
    };
  },

  async buildRequest(job: JobRow, ctx: SendContext, env: Env): Promise<BuiltProviderRequest> {
    const p = (job.params_json || {}) as Record<string, unknown>;
    const body: Record<string, unknown> = {
      model: 'veo-3.1',
      prompt: job.prompt || '',
      resolution: job.resolution,
      aspect_ratio: job.aspect_ratio || '16:9',
      quality: p.quality || 'fast',
    };
    const imageRefs = Array.isArray(p.image_refs) ? (p.image_refs as string[]) : [];
    if (imageRefs.length > 0) body.images = await resolveRefs(imageRefs, ctx);
    const refImages = await resolveRefField(p.reference_images, ctx);
    if (refImages) body.reference_images = refImages;
    if (typeof p.negative_prompt === 'string') body.negative_prompt = p.negative_prompt;
    if (p.seed !== undefined) body.seed = p.seed;
    if (typeof p.enable_translation === 'boolean') body.enable_translation = p.enable_translation;
    if (typeof p.watermark === 'string') body.watermark = p.watermark;

    return {
      provider: 'beatapi',
      url: `${getBeatApiBaseUrl(env)}/videos/tasks`,
      headers: beatHeaders(env, job.id),
      body,
    };
  },
};

export const veoAdapters: ModelAdapter[] = [veo31];
