import { geminiOmniAdapters } from '../adapters/gemini-omni.ts';
import { klingAdapters } from '../adapters/kling.ts';
import { minimaxAdapters } from '../adapters/minimax.ts';
import { otherAdapters } from '../adapters/others.ts';
import { seedanceAdapters } from '../adapters/seedance.ts';
import { veoAdapters } from '../adapters/veo.ts';
import { wanAdapters } from '../adapters/wan.ts';
import type { ModelAdapter } from '../types.ts';

/**
 * Central plug-in registry — ALL 35 live BeatAPI video models (including active
 * kling-3-motion-control; retired kling-2.6-motion-control excluded), plus
 * PiAPI 480p cheap lane ONLY on kling-v4.5-preview.
 */
const ALL_ADAPTERS: ModelAdapter[] = [
  ...klingAdapters,      // 5 models (incl. kling-3-motion-control)
  ...seedanceAdapters,   // 13 models (7 pay-per-sec + 6 beta fixed)
  ...veoAdapters,        // 1 model (fast/lite; quality retired)
  ...minimaxAdapters,    // 5 models
  ...geminiOmniAdapters, // 2 models
  ...wanAdapters,        // 5 models (wan-3.0* + happywan*)
  ...otherAdapters,      // 4 models (grok, pixverse, magi, muse)
];

const ADAPTER_MAP = new Map<string, ModelAdapter>(ALL_ADAPTERS.map((a) => [a.id, a]));

export function getAdapter(modelId: string): ModelAdapter | null {
  return ADAPTER_MAP.get(modelId) ?? null;
}

export function listAdapters(): ModelAdapter[] {
  return ALL_ADAPTERS;
}
