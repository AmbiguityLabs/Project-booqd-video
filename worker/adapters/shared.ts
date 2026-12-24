import { INPUT_KEY_RE } from '../core/config.ts';
import { isPublicHttpsUrl } from '../core/http.ts';
import type { Env, RawJobInput, SendContext } from '../types.ts';

export const roundUsd = (n: number): number => Math.round(n * 10000) / 10000;

export function readPrompt(input: RawJobInput, maxLen = 5000): string | null {
  if (typeof input.prompt !== 'string') return null;
  const trimmed = input.prompt.trim();
  return trimmed.length >= 1 && trimmed.length <= maxLen ? trimmed : null;
}

export function readSeconds(input: RawJobInput, fallback = 5): number | null {
  const raw = input.duration !== undefined ? input.duration : input.seconds;
  if (raw === undefined) return fallback;
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
}

export function extractImageRefs(
  input: RawJobInput,
): { ok: true; refs: string[]; r2Keys: string[] } | { ok: false; message: string } {
  const refs: string[] = [];
  const r2Keys: string[] = [];

  if (input.images !== undefined) {
    if (!Array.isArray(input.images) || input.images.length === 0) {
      return { ok: false, message: 'images must be a non-empty array' };
    }
    for (const item of input.images) {
      if (typeof item !== 'string') return { ok: false, message: 'each image must be a string' };
      const trimmed = item.trim();
      if (INPUT_KEY_RE.test(trimmed)) {
        refs.push(trimmed);
        r2Keys.push(trimmed);
      } else if (isPublicHttpsUrl(trimmed)) {
        refs.push(trimmed);
      } else {
        return { ok: false, message: 'images items must be public https:// URLs or valid R2 input keys' };
      }
    }
    return { ok: true, refs, r2Keys };
  }

  const startKey =
    typeof input.start_image_key === 'string' && input.start_image_key.trim()
      ? input.start_image_key.trim()
      : null;
  const endKey =
    typeof input.end_image_key === 'string' && input.end_image_key.trim()
      ? input.end_image_key.trim()
      : null;

  if (endKey && !startKey) {
    return { ok: false, message: 'end_image_key requires start_image_key' };
  }
  for (const key of [startKey, endKey].filter(Boolean) as string[]) {
    if (!INPUT_KEY_RE.test(key)) return { ok: false, message: 'invalid R2 input image key' };
    refs.push(key);
    r2Keys.push(key);
  }
  return { ok: true, refs, r2Keys };
}

export function validateUrlArray(
  raw: unknown,
  field: string,
  min: number,
  max: number,
): { ok: true; urls: string[] } | { ok: false; message: string } {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) {
    return { ok: false, message: `${field} must have ${min}-${max} items` };
  }
  const urls: string[] = [];
  for (const item of raw) {
    if (!isPublicHttpsUrl(item)) {
      return { ok: false, message: `${field} items must be public https:// URLs` };
    }
    urls.push(item);
  }
  return { ok: true, urls };
}

export function validateSeed(raw: unknown, min = -1, max = 4294967295): { ok: true; seed: number } | { ok: false; message: string } {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min || raw > max) {
    return { ok: false, message: `seed must be integer ${min}..${max}` };
  }
  return { ok: true, seed: raw };
}

export async function resolveRefs(refs: string[], ctx: SendContext): Promise<string[]> {
  return Promise.all(refs.map((item) => (INPUT_KEY_RE.test(item) ? ctx.signKey(item) : Promise.resolve(item))));
}

export function beatHeaders(env: Env, jobId: string): Record<string, string> {
  return {
    Authorization: `Bearer ${env.BEATAPI_KEY}`,
    'Content-Type': 'application/json',
    'Idempotency-Key': jobId,
  };
}
