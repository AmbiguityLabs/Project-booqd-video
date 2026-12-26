import { INPUT_KEY_RE } from './config.ts';
import { isPublicHttpsUrl } from './http.ts';

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  enum?: unknown[];
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  format?: string;
  default?: unknown;
  'x-beatapi-rules'?: string[];
}

export interface PricingSurcharge {
  unit?: string;
  beatapiUsd?: number;
  spec?: string;
}

export interface PricingSpec {
  id: string;
  spec: string;
  beatapiUsd: number;
  official?: number | null;
  surcharges?: PricingSurcharge[];
}

export interface PricingGroup {
  model: string;
  category: string;
  specs?: PricingSpec[];
}

export interface TextModelMeta {
  id: string;
  family?: string;
  context_length?: number;
  max_output_tokens?: number;
  input_usd_per_million?: number;
  output_usd_per_million?: number;
  capabilities?: string[];
  modalities?: { input?: string[]; output?: string[] };
  description?: string;
}

export interface SchemaValidationResult {
  ok: true;
  value: Record<string, unknown>;
  r2Keys: string[];
}

export interface SchemaValidationError {
  ok: false;
  error: string;
  message: string;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_SCHEMA_DEPTH = 6;
const MAX_ARRAY_LENGTH = 50;
const MAX_OBJECT_KEYS = 60;
const URL_FIELD_RE = /(^|_)(url|urls|image|images|audio|audios|video|videos|frame|frames|mask)$/i;
const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isSafeRegex(pattern: string): boolean {
  // Reject very long patterns or nested quantifiers that could cause catastrophic backtracking
  if (pattern.length > 200) return false;
  if (/\([^)]*[+*][^)]*\)[+*]/.test(pattern)) return false;
  return true;
}

const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const ALLOWED_CHAT_ROLES = new Set(['system', 'user', 'assistant', 'tool']);
const MAX_CHAT_PAYLOAD_CHARS = 512 * 1024;

function sanitizeUnknownValue(
  value: unknown,
  path: string,
  depth: number,
  ownerUid: string | null,
  r2Keys: string[],
  fieldName: string,
): { ok: true; value: unknown } | SchemaValidationError {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, error: 'input', message: `${path} exceeds maximum nesting depth.` };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const looksLikeUrl = URL_FIELD_RE.test(fieldName);
    if (
      INPUT_KEY_RE.test(trimmed) ||
      (looksLikeUrl && (URI_SCHEME_RE.test(trimmed) || trimmed.startsWith('inputs/') || trimmed.startsWith('//')))
    ) {
      const urlErr = validateUrlOrR2Key(value, path, ownerUid, r2Keys);
      if (urlErr) return { ok: false, error: 'input', message: urlErr };
    }
    return { ok: true, value };
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LENGTH) {
      return { ok: false, error: 'input', message: `${path} must contain at most ${MAX_ARRAY_LENGTH} item(s).` };
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const res = sanitizeUnknownValue(value[i], `${path}[${i}]`, depth + 1, ownerUid, r2Keys, fieldName);
      if (!res.ok) return res;
      out.push(res.value);
    }
    return { ok: true, value: out };
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) {
      return { ok: false, error: 'input', message: `${path} contains too many fields.` };
    }
    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) {
        return { ok: false, error: 'input', message: `Field "${k}" is not allowed.` };
      }
      const v = value[k];
      if (v === undefined) continue;
      const res = sanitizeUnknownValue(v, `${path}.${k}`, depth + 1, ownerUid, r2Keys, k);
      if (!res.ok) return res;
      out[k] = res.value;
    }
    return { ok: true, value: out };
  }
  return { ok: true, value };
}

function validateUrlOrR2Key(
  raw: string,
  fieldPath: string,
  ownerUid: string | null,
  r2Keys: string[],
): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) {
    return `${fieldPath} must be a valid HTTPS URL (max 2048 characters).`;
  }
  const m = trimmed.match(INPUT_KEY_RE);
  if (m) {
    if (ownerUid && m[1].toLowerCase() !== ownerUid.toLowerCase()) {
      return `${fieldPath} references media owned by another account.`;
    }
    if (!r2Keys.includes(trimmed)) r2Keys.push(trimmed);
    return null;
  }
  if (!isPublicHttpsUrl(trimmed)) {
    return `${fieldPath} must be a public HTTPS URL or your own uploaded media key.`;
  }
  return null;
}

/**
 * Validates chat completion messages to prevent malformed payloads, prototype keys,
 * oversized non-string blobs, and SSRF via multimodal image_url parts.
 */
export function validateChatMessages(
  messages: unknown,
): { ok: true; value: Record<string, unknown>[] } | SchemaValidationError {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > 200) {
    return { ok: false, error: 'input', message: 'messages must be a non-empty array (max 200 items).' };
  }
  const out: Record<string, unknown>[] = [];
  let imageCount = 0;

  for (let i = 0; i < messages.length; i++) {
    const raw = messages[i];
    if (!isPlainObject(raw)) {
      return { ok: false, error: 'input', message: `messages[${i}] must be an object.` };
    }
    for (const k of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(k)) {
        return { ok: false, error: 'input', message: `Field "${k}" is not allowed in messages[${i}].` };
      }
    }
    const role = typeof raw.role === 'string' ? raw.role.trim() : '';
    if (!ALLOWED_CHAT_ROLES.has(role)) {
      return {
        ok: false,
        error: 'input',
        message: `messages[${i}].role must be one of: system, user, assistant, tool.`,
      };
    }

    const cleanMsg: Record<string, unknown> = { role };
    if (typeof raw.name === 'string' && raw.name.trim()) {
      cleanMsg.name = raw.name.trim().slice(0, 64);
    }
    if (typeof raw.tool_call_id === 'string' && raw.tool_call_id.trim()) {
      cleanMsg.tool_call_id = raw.tool_call_id.trim().slice(0, 128);
    }

    const content = raw.content;
    if (typeof content === 'string') {
      cleanMsg.content = content;
    } else if (content === null && role === 'assistant') {
      cleanMsg.content = null;
    } else if (Array.isArray(content)) {
      if (content.length > 40) {
        return { ok: false, error: 'input', message: `messages[${i}].content contains too many parts.` };
      }
      const cleanParts: Record<string, unknown>[] = [];
      for (let j = 0; j < content.length; j++) {
        const part = content[j];
        if (!isPlainObject(part)) {
          return { ok: false, error: 'input', message: `messages[${i}].content[${j}] must be an object.` };
        }
        const type = typeof part.type === 'string' ? part.type : '';
        if (type === 'text' && typeof part.text === 'string') {
          cleanParts.push({ type: 'text', text: part.text });
        } else if (type === 'image_url' && isPlainObject(part.image_url)) {
          const url = part.image_url.url;
          if (!isPublicHttpsUrl(url)) {
            return {
              ok: false,
              error: 'input',
              message: `messages[${i}].content[${j}].image_url.url must be a public HTTPS URL.`,
            };
          }
          imageCount++;
          if (imageCount > 12) {
            return { ok: false, error: 'input', message: 'At most 12 images are supported per text request.' };
          }
          const imgObj: Record<string, unknown> = { url };
          if (typeof part.image_url.detail === 'string' && ['auto', 'low', 'high'].includes(part.image_url.detail)) {
            imgObj.detail = part.image_url.detail;
          }
          cleanParts.push({ type: 'image_url', image_url: imgObj });
        } else {
          return {
            ok: false,
            error: 'input',
            message: `Unsupported content part type in messages[${i}].content[${j}].`,
          };
        }
      }
      cleanMsg.content = cleanParts;
    } else {
      return {
        ok: false,
        error: 'input',
        message: `messages[${i}].content must be a string or array of text/image_url parts.`,
      };
    }

    if (Array.isArray(raw.tool_calls) && role === 'assistant') {
      const tcRes = sanitizeUnknownValue(raw.tool_calls, `messages[${i}].tool_calls`, 2, null, [], 'tool_calls');
      if (!tcRes.ok) return tcRes;
      cleanMsg.tool_calls = tcRes.value;
    }
    out.push(cleanMsg);
  }

  let totalBytes = 0;
  try {
    totalBytes = JSON.stringify(out).length;
  } catch {
    return { ok: false, error: 'input', message: 'messages could not be serialized.' };
  }
  if (totalBytes > MAX_CHAT_PAYLOAD_CHARS) {
    return { ok: false, error: 'input', message: 'messages payload exceeds maximum allowed size (512 KB).' };
  }

  return { ok: true, value: out };
}

function validateValue(
  value: unknown,
  schema: JsonSchema,
  path: string,
  depth: number,
  ownerUid: string | null,
  r2Keys: string[],
  fieldName: string,
): { ok: true; value: unknown } | SchemaValidationError {
  if (depth > MAX_SCHEMA_DEPTH) {
    return { ok: false, error: 'input', message: `${path} exceeds maximum nesting depth.` };
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (!schema.enum.some((e) => Object.is(e, value))) {
      const preview = schema.enum.slice(0, 12).map((x) => JSON.stringify(x)).join(', ');
      return {
        ok: false,
        error: 'input',
        message: `${path} must be one of: ${preview}${schema.enum.length > 12 ? ', ...' : ''}.`,
      };
    }
  }

  const allowedTypes = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : null;
  const matchesType = (t: string): boolean => {
    if (t === 'string') return typeof value === 'string';
    if (t === 'boolean') return typeof value === 'boolean';
    if (t === 'integer') return typeof value === 'number' && Number.isInteger(value) && Number.isFinite(value);
    if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
    if (t === 'array') return Array.isArray(value);
    if (t === 'object') return isPlainObject(value);
    if (t === 'null') return value === null;
    return true;
  };

  if (allowedTypes && !allowedTypes.some(matchesType)) {
    return { ok: false, error: 'input', message: `${path} must be of type ${allowedTypes.join(' | ')}.` };
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return { ok: false, error: 'input', message: `${path} must be at least ${schema.minLength} characters.` };
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return { ok: false, error: 'input', message: `${path} must be at most ${schema.maxLength} characters.` };
    }
    if (typeof schema.pattern === 'string' && isSafeRegex(schema.pattern)) {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          return { ok: false, error: 'input', message: `${path} does not match the required format.` };
        }
      } catch {
        // Ignore malformed upstream regexes
      }
    }
    const trimmed = value.trim();
    const isR2Key = INPUT_KEY_RE.test(trimmed);
    const looksLikeUrl =
      schema.format === 'uri' ||
      schema.format === 'url' ||
      URL_FIELD_RE.test(fieldName) ||
      (trimmed.startsWith('http://') && !fieldName.toLowerCase().includes('prompt'));
    if (
      isR2Key ||
      (looksLikeUrl &&
        (schema.format === 'uri' ||
          schema.format === 'url' ||
          URI_SCHEME_RE.test(trimmed) ||
          trimmed.startsWith('inputs/') ||
          trimmed.startsWith('//')))
    ) {
      const urlErr = validateUrlOrR2Key(value, path, ownerUid, r2Keys);
      if (urlErr) return { ok: false, error: 'input', message: urlErr };
    }
    return { ok: true, value };
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return { ok: false, error: 'input', message: `${path} must be a finite number.` };
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { ok: false, error: 'input', message: `${path} must be at least ${schema.minimum}.` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { ok: false, error: 'input', message: `${path} must be at most ${schema.maximum}.` };
    }
    return { ok: true, value };
  }

  if (Array.isArray(value)) {
    const maxItems = typeof schema.maxItems === 'number' ? Math.min(schema.maxItems, MAX_ARRAY_LENGTH) : MAX_ARRAY_LENGTH;
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return { ok: false, error: 'input', message: `${path} must contain at least ${schema.minItems} item(s).` };
    }
    if (value.length > maxItems) {
      return { ok: false, error: 'input', message: `${path} must contain at most ${maxItems} item(s).` };
    }
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      if (schema.items) {
        const res = validateValue(value[i], schema.items, `${path}[${i}]`, depth + 1, ownerUid, r2Keys, fieldName);
        if (!res.ok) return res;
        out.push(res.value);
      } else {
        const res = sanitizeUnknownValue(value[i], `${path}[${i}]`, depth + 1, ownerUid, r2Keys, fieldName);
        if (!res.ok) return res;
        out.push(res.value);
      }
    }
    return { ok: true, value: out };
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_KEYS) {
      return { ok: false, error: 'input', message: `${path} contains too many fields.` };
    }
    const props = schema.properties || {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of required) {
      if (value[reqKey] === undefined || value[reqKey] === null || value[reqKey] === '') {
        return { ok: false, error: 'input', message: `${path === 'body' ? reqKey : `${path}.${reqKey}`} is required.` };
      }
    }

    const out: Record<string, unknown> = {};
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) {
        return { ok: false, error: 'input', message: `Field "${k}" is not allowed.` };
      }
      const v = value[k];
      if (v === undefined) continue;
      if (k in props) {
        const res = validateValue(v, props[k], path === 'body' ? k : `${path}.${k}`, depth + 1, ownerUid, r2Keys, k);
        if (!res.ok) return res;
        out[k] = res.value;
      } else if (schema.additionalProperties === false) {
        return { ok: false, error: 'input', message: `Field "${k}" is not supported for this model.` };
      } else if (isPlainObject(schema.additionalProperties)) {
        const res = validateValue(
          v,
          schema.additionalProperties as JsonSchema,
          path === 'body' ? k : `${path}.${k}`,
          depth + 1,
          ownerUid,
          r2Keys,
          k,
        );
        if (!res.ok) return res;
        out[k] = res.value;
      } else {
        const res = sanitizeUnknownValue(v, path === 'body' ? k : `${path}.${k}`, depth + 1, ownerUid, r2Keys, k);
        if (!res.ok) return res;
        out[k] = res.value;
      }
    }
    return { ok: true, value: out };
  }

  return { ok: true, value };
}

/**
 * Validates an untrusted JSON request body against a live upstream JSON Schema.
 * Never trusts callback_url from end users and collects any user-owned R2 media keys for signing.
 */
export function validateAgainstJsonSchema(
  input: unknown,
  schema: JsonSchema | undefined,
  options: { modelId: string; ownerUid?: string | null },
): SchemaValidationResult | SchemaValidationError {
  if (!isPlainObject(input)) {
    return { ok: false, error: 'input', message: 'Request body must be a JSON object.' };
  }
  if (!schema || !isPlainObject(schema)) {
    return { ok: false, error: 'schema_unavailable', message: 'Model schema is temporarily unavailable.' };
  }

  const sanitized: Record<string, unknown> = { ...input, model: options.modelId };
  // Never allow end-users to redirect upstream callbacks to arbitrary hosts.
  delete sanitized.callback_url;

  const r2Keys: string[] = [];
  const res = validateValue(sanitized, schema, 'body', 0, options.ownerUid ?? null, r2Keys, 'body');
  if (!res.ok) return res;

  return { ok: true, value: res.value as Record<string, unknown>, r2Keys };
}

function normToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9.]/g, '');
}

export function findPricingSpecsForModel(
  modelId: string,
  priceKey: string | undefined,
  category: 'image' | 'audio',
  groups: PricingGroup[],
  allModelIds: string[],
): PricingSpec[] {
  const catGroups = groups.filter((g) => g.category === category);
  const targetKey = (priceKey || modelId).toLowerCase();
  const targetNorm = normToken(targetKey);
  const longerIds = allModelIds.filter((other) => other !== modelId && other.startsWith(`${modelId}-`));

  // 1. Exact spec ID prefix match excluding longer sibling model IDs
  for (const g of catGroups) {
    const specs = g.specs || [];
    const exactMatch = specs.some(
      (s) =>
        s.id === targetKey ||
        (s.id.startsWith(`${targetKey}-`) && !longerIds.some((l) => s.id === l || s.id.startsWith(`${l}-`))),
    );
    if (exactMatch) return specs.filter((s) => typeof s.beatapiUsd === 'number' && Number.isFinite(s.beatapiUsd) && s.beatapiUsd > 0);
  }

  // 2. Normalized group model name fallback (e.g. "Nano Banana 3" vs "nano-banana-3")
  for (const g of catGroups) {
    const gNorm = normToken(g.model).replace(/standard/g, 'std').replace(/0(?=$|[^0-9])/g, '');
    const tNorm = targetNorm.replace(/standard/g, 'std').replace(/0(?=$|[^0-9])/g, '');
    if (gNorm === tNorm) {
      return (g.specs || []).filter((s) => typeof s.beatapiUsd === 'number' && Number.isFinite(s.beatapiUsd) && s.beatapiUsd > 0);
    }
  }

  return [];
}

export interface DynamicPriceEstimate {
  estimatedUsd: number;
  matchedSpecId: string | null;
  pricingBasis: 'matched_spec' | 'upper_bound_spec' | 'per_char' | 'per_minute_cap' | 'per_token_cap' | 'free';
}

function extractRefImageCount(payload: Record<string, unknown>): number {
  let count = 0;
  for (const k of ['reference_images', 'images', 'image_urls', 'input_images', 'elements']) {
    const v = payload[k];
    if (Array.isArray(v)) count += v.length;
    else if (typeof v === 'string' && v.trim()) count += 1;
  }
  return count;
}

export function validateOutputCount(
  payload: Record<string, unknown>,
): { ok: true; count: number } | SchemaValidationError {
  const present: { key: string; value: number }[] = [];
  for (const k of ['n', 'num_images', 'count']) {
    if (payload[k] === undefined || payload[k] === null) continue;
    const raw = payload[k];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 16) {
      return { ok: false, error: 'input', message: `${k} must be an integer between 1 and 16.` };
    }
    present.push({ key: k, value: raw });
  }
  if (present.length > 1) {
    return {
      ok: false,
      error: 'input',
      message: `Specify only one output count field (${present.map((p) => p.key).join(', ')}).`,
    };
  }
  return { ok: true, count: present.length === 1 ? present[0].value : 1 };
}

function getRefSurchargePerUnit(spec: PricingSpec): number {
  if (!Array.isArray(spec.surcharges)) return 0;
  let total = 0;
  for (const s of spec.surcharges) {
    if (
      s &&
      typeof s.beatapiUsd === 'number' &&
      Number.isFinite(s.beatapiUsd) &&
      s.beatapiUsd > 0 &&
      (s.unit === 'reference_image' || s.unit === 'element')
    ) {
      total = Math.max(total, s.beatapiUsd);
    }
  }
  return total;
}

function filterByTierToken(candidates: PricingSpec[], token: string): PricingSpec[] {
  const norm = token.trim().toLowerCase();
  if (!norm) return [];
  return candidates.filter((s) => s.id.toLowerCase().includes(norm) || s.spec.toLowerCase().includes(norm));
}

/**
 * Resolves a conservative upper-bound USD estimate for Image & Audio models from live `/v1/pricing`.
 * Always errs on the high side when ambiguous; actual BeatAPI usage refunds the difference atomically.
 */
export function estimateMediaUsd(
  category: 'image' | 'audio',
  modelId: string,
  priceKey: string | undefined,
  payload: Record<string, unknown>,
  groups: PricingGroup[],
  allModelIds: string[],
): DynamicPriceEstimate | null {
  const specs = findPricingSpecsForModel(modelId, priceKey, category, groups, allModelIds);
  if (specs.length === 0) return null;

  // Reject invalid or conflicting output count fields rather than silently defaulting to 1
  const outCountCheck = validateOutputCount(payload);
  if (!outCountCheck.ok) return null;
  const outputCount = outCountCheck.count;

  // Special case: Seed TTS character-based pricing
  if (modelId.startsWith('seed-tts')) {
    const text = typeof payload.text === 'string' ? payload.text : typeof payload.prompt === 'string' ? payload.prompt : '';
    const charCount = Math.max(100, text.length);
    const hasCjk = CJK_RE.test(text);
    const spec =
      specs.find((s) => (hasCjk ? s.id.includes('chinese') : s.id.includes('other'))) ||
      specs.reduce((max, cur) => (cur.beatapiUsd > max.beatapiUsd ? cur : max));
    const usd = Math.max(0.001, Math.ceil((charCount / 1_000_000) * spec.beatapiUsd * 10000) / 10000);
    return { estimatedUsd: usd, matchedSpecId: spec.id, pricingBasis: 'per_char' };
  }

  let candidates = [...specs];

  // Filter by action (Suno v6, Lyria 4, Seed Audio 1.5, etc.)
  const rawAction = typeof payload.action === 'string' && payload.action.trim() ? payload.action.trim().toLowerCase() : '';
  const effectiveAction = rawAction || (category === 'audio' ? 'generate' : '');
  if (effectiveAction) {
    const actionNorm = effectiveAction.replace(/_/g, '-');
    const actionMatches = candidates.filter((s) => s.id.includes(`-${actionNorm}`) || s.spec.toLowerCase().includes(effectiveAction));
    if (actionMatches.length > 0) candidates = actionMatches;
  }

  // Reference image / element surcharge handling:
  // When refCount === 0, exclude pre-baked -refN rows BEFORE comparing size/resolution tiers
  // so a 1K-ref4 row cannot out-score a 2K base row.
  const refCount = extractRefImageCount(payload);
  if (category === 'image' && refCount === 0) {
    const baseSpecs = candidates.filter((s) => !/-ref\d+/.test(s.id));
    if (baseSpecs.length > 0) candidates = baseSpecs;
  }

  // If both resolution and size/image_size are provided, evaluate each and pick the higher price tier.
  const tierTokens: string[] = [];
  for (const field of ['resolution', 'size', 'image_size']) {
    const v = payload[field];
    if (typeof v === 'string' && v.trim()) {
      const lower = v.trim().toLowerCase();
      if (!tierTokens.includes(lower)) tierTokens.push(lower);
    }
  }
  const effectiveTierMax = (list: PricingSpec[]): number => {
    if (category === 'image' && refCount > 0) {
      const baseWithSurcharge = list.filter((s) => !/-ref\d+/.test(s.id) && getRefSurchargePerUnit(s) > 0);
      if (baseWithSurcharge.length > 0) {
        return Math.max(...baseWithSurcharge.map((s) => s.beatapiUsd * outputCount + getRefSurchargePerUnit(s) * refCount));
      }
    }
    return Math.max(...list.map((s) => s.beatapiUsd));
  };
  if (tierTokens.length === 1) {
    const matches = filterByTierToken(candidates, tierTokens[0]);
    if (matches.length > 0) candidates = matches;
  } else if (tierTokens.length > 1) {
    let bestMatches: PricingSpec[] | null = null;
    let bestMax = -1;
    for (const token of tierTokens) {
      const matches = filterByTierToken(candidates, token);
      if (matches.length === 0) continue;
      const mMax = effectiveTierMax(matches);
      if (mMax > bestMax) {
        bestMax = mMax;
        bestMatches = matches;
      }
    }
    if (bestMatches) candidates = bestMatches;
  }

  // Filter by quality tier (e.g. fast, quality, standard, hd)
  const rawQuality = typeof payload.quality === 'string' ? payload.quality.trim().toLowerCase() : '';
  if (rawQuality) {
    const qMatches = candidates.filter((s) => s.id.toLowerCase().includes(rawQuality) || s.spec.toLowerCase().includes(rawQuality));
    if (qMatches.length > 0) candidates = qMatches;
  }

  // Prefer exact base spec × n + surcharge × (images + elements) when live surcharges exist,
  // avoiding double-charging pre-baked -refN rows.
  if (category === 'image' && refCount > 0) {
    const baseSpecs = candidates.filter((s) => !/-ref\d+/.test(s.id));
    const baseWithSurcharge = baseSpecs.filter((s) => getRefSurchargePerUnit(s) > 0);
    if (baseWithSurcharge.length > 0) {
      const pickedBase = baseWithSurcharge.reduce((max, cur) => (cur.beatapiUsd > max.beatapiUsd ? cur : max));
      const refUsd = getRefSurchargePerUnit(pickedBase);
      const usd = Math.round((pickedBase.beatapiUsd * outputCount + refUsd * refCount) * 10000) / 10000;
      return {
        estimatedUsd: usd,
        matchedSpecId: pickedBase.id,
        pricingBasis: baseWithSurcharge.length === 1 ? 'matched_spec' : 'upper_bound_spec',
      };
    }
    if (candidates.some((s) => /-ref\d+/.test(s.id))) {
      const refSpecs = candidates
        .map((s) => {
          const m = s.id.match(/-ref(\d+)/);
          return m ? { spec: s, cap: Number(m[1]) } : null;
        })
        .filter((x): x is { spec: PricingSpec; cap: number } => Boolean(x))
        .sort((a, b) => a.cap - b.cap);
      const pickedRef = refSpecs.find((x) => x.cap >= refCount) || refSpecs[refSpecs.length - 1];
      if (pickedRef) candidates = [pickedRef.spec];
    }
  }

  // Always pick the upper bound among remaining candidates so ambiguous specs never undercharge.
  const picked = candidates.reduce((max, cur) => (cur.beatapiUsd > max.beatapiUsd ? cur : max));

  // Audio per-minute pricing (e.g. Seed Audio 1.5)
  const isPerMinute = /\/\s*min|\b1\s*min\b/i.test(picked.spec);
  if (category === 'audio' && isPerMinute) {
    const rawDur = typeof payload.duration === 'number' && payload.duration > 0 ? payload.duration : 60;
    const minutes = Math.max(1, Math.ceil(rawDur / 60));
    const usd = Math.round(picked.beatapiUsd * minutes * 10000) / 10000;
    return { estimatedUsd: usd, matchedSpecId: picked.id, pricingBasis: 'per_minute_cap' };
  }

  const usd = Math.round((picked.beatapiUsd * outputCount) * 10000) / 10000;
  return {
    estimatedUsd: usd,
    matchedSpecId: picked.id,
    pricingBasis: candidates.length === 1 ? 'matched_spec' : 'upper_bound_spec',
  };
}

function countCharsAndNonAscii(str: string): { chars: number; nonAscii: number } {
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 127) nonAscii++;
  }
  return { chars: str.length, nonAscii };
}

/**
 * Estimates worst-case text input tokens safely (chars / 2 for ASCII, 1.2x for non-ASCII).
 * Counts full message structure including role, name, tool_call_id, content, and tool_calls;
 * keeps separate vision token allowance for image_url parts.
 */
export function estimateTextTokens(messages: unknown[]): number {
  let chars = 0;
  let nonAscii = 0;
  let visionAllowance = 0;

  for (const msg of messages) {
    if (!isPlainObject(msg)) continue;

    // Count full message fields (role, name, tool_call_id, tool_calls)
    for (const metaKey of ['role', 'name', 'tool_call_id']) {
      if (typeof msg[metaKey] === 'string') {
        const c = countCharsAndNonAscii(msg[metaKey] as string);
        chars += c.chars;
        nonAscii += c.nonAscii;
      }
    }
    if (msg.tool_calls !== undefined) {
      try {
        const serialized = JSON.stringify(msg.tool_calls);
        if (serialized) {
          const c = countCharsAndNonAscii(serialized);
          chars += c.chars;
          nonAscii += c.nonAscii;
        }
      } catch {
        // Ignore unserializable objects (already rejected by validateChatMessages)
      }
    }

    const content = msg.content;
    if (typeof content === 'string') {
      const c = countCharsAndNonAscii(content);
      chars += c.chars;
      nonAscii += c.nonAscii;
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (isPlainObject(part) && typeof part.text === 'string') {
          const c = countCharsAndNonAscii(part.text);
          chars += c.chars;
          nonAscii += c.nonAscii;
        } else if (isPlainObject(part) && part.type === 'image_url') {
          // Separate conservative vision token allowance per image (do not bill URL string length twice)
          visionAllowance += 2000;
        }
      }
    }
    chars += 24; // Framing overhead per message
  }
  const asciiChars = Math.max(0, chars - nonAscii);
  // Conservative chars / 2 so underestimated tokenizers never lose money; exact usage refunds surplus.
  return Math.max(16, Math.ceil(asciiChars / 2 + nonAscii * 1.2) + visionAllowance + 32);
}

export function estimateTextUsd(
  meta: TextModelMeta,
  inputTokensEst: number,
  maxOutputTokens: number,
): { estimatedUsd: number; isFree: boolean } | null {
  if (meta.id.endsWith('-free')) {
    return { estimatedUsd: 0, isFree: true };
  }
  const inRate = meta.input_usd_per_million;
  const outRate = meta.output_usd_per_million;
  if (typeof inRate !== 'number' || !Number.isFinite(inRate) || inRate < 0) return null;
  if (typeof outRate !== 'number' || !Number.isFinite(outRate) || outRate < 0) return null;
  const usd = (inputTokensEst / 1_000_000) * inRate + (maxOutputTokens / 1_000_000) * outRate;
  return { estimatedUsd: Math.max(0.0001, Math.round(usd * 10000) / 10000), isFree: false };
}

export function computeActualTextUsd(
  meta: TextModelMeta,
  promptTokens: number,
  completionTokens: number,
): number | null {
  if (meta.id.endsWith('-free')) return 0;
  const inRate = meta.input_usd_per_million;
  const outRate = meta.output_usd_per_million;
  if (typeof inRate !== 'number' || typeof outRate !== 'number') return null;
  const safeIn = Math.max(0, Math.floor(promptTokens));
  const safeOut = Math.max(0, Math.floor(completionTokens));
  return Math.max(0, Math.round(((safeIn / 1_000_000) * inRate + (safeOut / 1_000_000) * outRate) * 10000) / 10000);
}
