import type { Env } from '../types.ts';
import { IDEMPOTENCY_KEY_RE } from './config.ts';
import { jsonResponse } from './http.ts';

export const API_VERSION = '2026-12-25';
export const CREDITS_PER_BDT = 1000;

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

export function resolveRequestId(req: Request): string {
  const incoming = req.headers.get('X-Request-Id')?.trim() || '';
  if (incoming && SAFE_REQUEST_ID_RE.test(incoming)) return incoming;
  return crypto.randomUUID();
}

export function apiHeaders(requestId: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Request-Id': requestId,
    'X-API-Version': API_VERSION,
    ...extra,
  };
}

export function apiJson(
  env: Env,
  data: unknown,
  requestId: string,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return jsonResponse(env, data, status, apiHeaders(requestId, extraHeaders));
}

export function apiError(
  env: Env,
  requestId: string,
  code: string,
  message: string,
  status: number,
  details?: Record<string, unknown>,
): Response {
  return jsonResponse(
    env,
    {
      error: {
        code,
        message,
        request_id: requestId,
        ...(details ? { details } : {}),
      },
    },
    status,
    apiHeaders(requestId),
  );
}

export interface PaginationParams {
  limit: number;
  offset: number;
}

export function parsePagination(
  searchParams: URLSearchParams,
  defaultLimit = 20,
  maxLimit = 100,
): { ok: true; value: PaginationParams } | { ok: false; message: string } {
  const rawLimit = searchParams.get('limit');
  const rawOffset = searchParams.get('offset');

  let limit = defaultLimit;
  if (rawLimit !== null && rawLimit.trim() !== '') {
    if (!/^\d+$/.test(rawLimit.trim())) {
      return { ok: false, message: 'limit must be a positive integer.' };
    }
    const parsed = Number(rawLimit.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      return { ok: false, message: 'limit must be at least 1.' };
    }
    limit = Math.min(parsed, maxLimit);
  }

  let offset = 0;
  if (rawOffset !== null && rawOffset.trim() !== '') {
    if (!/^\d+$/.test(rawOffset.trim())) {
      return { ok: false, message: 'offset must be a non-negative integer.' };
    }
    const parsed = Number(rawOffset.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 100_000) {
      return { ok: false, message: 'offset must be between 0 and 100000.' };
    }
    offset = parsed;
  }

  return { ok: true, value: { limit, offset } };
}

export function validateEnumParam(
  raw: string | null,
  allowed: ReadonlySet<string>,
  paramName: string,
): { ok: true; value: string | null } | { ok: false; message: string } {
  if (raw === null || raw.trim() === '') return { ok: true, value: null };
  const normalized = raw.trim().toLowerCase();
  if (!allowed.has(normalized)) {
    return {
      ok: false,
      message: `${paramName} must be one of: ${Array.from(allowed).join(', ')}.`,
    };
  }
  return { ok: true, value: normalized };
}

export function readIdempotencyKey(req: Request, bodyKey: unknown): string | null {
  const headerKey = req.headers.get('Idempotency-Key')?.trim() || '';
  if (headerKey) {
    return IDEMPOTENCY_KEY_RE.test(headerKey) ? headerKey : null;
  }
  if (typeof bodyKey === 'string' && IDEMPOTENCY_KEY_RE.test(bodyKey.trim())) {
    return bodyKey.trim();
  }
  return null;
}
