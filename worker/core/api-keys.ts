import type { Env } from '../types.ts';
import { API_KEY_PREFIX, API_KEY_RE, MAX_ACTIVE_API_KEYS_PER_USER, STRICT_UUID_RE, isApiKeysEnabled } from './config.ts';
import { apiError, apiJson } from './api.ts';
import { db } from './db.ts';

export type ApiKeyScope = 'generate' | 'read' | 'billing';

export const ALLOWED_API_KEY_SCOPES = new Set<ApiKeyScope>(['generate', 'read', 'billing']);

const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export interface ApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: string | null;
  revoked_at: string | null;
  expires_at: string | null;
  created_at: string;
}

export async function sha256Hex(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function generateApiKey(): { rawKey: string; prefix: string } {
  const bytes = new Uint8Array(40);
  crypto.getRandomValues(bytes);
  let randomPart = '';
  for (let i = 0; i < bytes.length; i++) {
    randomPart += BASE62[bytes[i] % BASE62.length];
  }
  const rawKey = `${API_KEY_PREFIX}${randomPart}`;
  return { rawKey, prefix: rawKey.slice(0, API_KEY_PREFIX.length + 8) };
}

export function extractRawApiKey(req: Request): string | null {
  const headerKey = req.headers.get('X-API-Key')?.trim() || '';
  if (headerKey) {
    return API_KEY_RE.test(headerKey) ? headerKey : null;
  }
  const auth = req.headers.get('Authorization')?.trim() || '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith(API_KEY_PREFIX)) {
      return API_KEY_RE.test(token) ? token : null;
    }
  }
  return null;
}

export async function resolveApiKeyAuth(
  req: Request,
  env: Env,
  waitUntil?: (p: Promise<unknown>) => void,
): Promise<{ userId: string; keyId: string; scopes: ApiKeyScope[] } | null> {
  if (!isApiKeysEnabled(env)) return null;
  const rawKey = extractRawApiKey(req);
  if (!rawKey) return null;

  const keyHash = await sha256Hex(rawKey);
  const rows = await db<ApiKeyRow[]>(
    env,
    `api_keys?key_hash=eq.${encodeURIComponent(keyHash)}&revoked_at=is.null&select=id,user_id,scopes,expires_at&limit=1`,
  ).catch(() => []);
  const row = rows?.[0];
  if (!row || !STRICT_UUID_RE.test(row.user_id)) return null;
  if (row.expires_at) {
    const expMs = Date.parse(row.expires_at);
    if (Number.isFinite(expMs) && expMs <= Date.now()) return null;
  }

  const scopes = (Array.isArray(row.scopes) ? row.scopes : []).filter((s): s is ApiKeyScope =>
    ALLOWED_API_KEY_SCOPES.has(s as ApiKeyScope),
  );

  // Best-effort last_used_at stamp scheduled via waitUntil so edge isolates do not drop it mid-flight
  const touchPromise = db(
    env,
    `api_keys?id=eq.${row.id}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ last_used_at: new Date().toISOString() }),
    },
  ).catch(() => {});
  if (waitUntil) {
    try {
      waitUntil(touchPromise);
    } catch {
      void touchPromise;
    }
  } else {
    void touchPromise;
  }

  return { userId: row.user_id, keyId: row.id, scopes };
}

/**
 * Resolves a Supabase JWT strictly (rejects vk_live_... API keys).
 * Used for sensitive account/key management endpoints so a leaked API key cannot mint or revoke keys.
 */
export async function requireJwtUserId(req: Request, env: Env): Promise<string | null> {
  const auth = req.headers.get('Authorization')?.trim() || '';
  if (!auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token || token.startsWith(API_KEY_PREFIX)) return null;

  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
  return typeof data?.id === 'string' && STRICT_UUID_RE.test(data.id) ? data.id : null;
}

export async function handleCreateApiKey(req: Request, env: Env, requestId: string): Promise<Response> {
  if (!isApiKeysEnabled(env)) {
    return apiError(env, requestId, 'api_keys_disabled', 'API key management is currently disabled.', 403);
  }
  const uid = await requireJwtUserId(req, env);
  if (!uid) {
    return apiError(
      env,
      requestId,
      'login',
      'Please sign in with your account session to create an API key.',
      401,
    );
  }

  const body = (await req.json().catch(() => null)) as {
    name?: unknown;
    scopes?: unknown;
    expires_in_days?: unknown;
  } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(env, requestId, 'input', 'Request body must be a JSON object.', 400);
  }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 64) {
    return apiError(env, requestId, 'input', 'name must be between 1 and 64 characters.', 400);
  }

  let scopes: ApiKeyScope[] = ['generate', 'read'];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
      return apiError(env, requestId, 'input', 'scopes must be a non-empty array.', 400);
    }
    const clean = new Set<ApiKeyScope>();
    for (const s of body.scopes) {
      if (typeof s !== 'string' || !ALLOWED_API_KEY_SCOPES.has(s as ApiKeyScope)) {
        return apiError(
          env,
          requestId,
          'input',
          `Each scope must be one of: ${Array.from(ALLOWED_API_KEY_SCOPES).join(', ')}.`,
          400,
        );
      }
      clean.add(s as ApiKeyScope);
    }
    scopes = Array.from(clean);
  }

  let expiresAt: string | null = null;
  if (body.expires_in_days !== undefined && body.expires_in_days !== null) {
    if (
      typeof body.expires_in_days !== 'number' ||
      !Number.isInteger(body.expires_in_days) ||
      body.expires_in_days < 1 ||
      body.expires_in_days > 365
    ) {
      return apiError(env, requestId, 'input', 'expires_in_days must be an integer between 1 and 365.', 400);
    }
    expiresAt = new Date(Date.now() + body.expires_in_days * 86_400_000).toISOString();
  }

  const existing = await db<{ id: string }[]>(
    env,
    `api_keys?user_id=eq.${uid}&revoked_at=is.null&select=id&limit=${MAX_ACTIVE_API_KEYS_PER_USER + 1}`,
  );
  if ((existing || []).length >= MAX_ACTIVE_API_KEYS_PER_USER) {
    return apiError(
      env,
      requestId,
      'key_limit',
      `You can have at most ${MAX_ACTIVE_API_KEYS_PER_USER} active API keys. Please revoke an unused key first.`,
      400,
    );
  }

  const { rawKey, prefix } = generateApiKey();
  const keyHash = await sha256Hex(rawKey);

  const inserted = await db<ApiKeyRow[]>(env, 'api_keys?select=id,name,key_prefix,scopes,expires_at,created_at', {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify({
      user_id: uid,
      name,
      key_prefix: prefix,
      key_hash: keyHash,
      scopes,
      expires_at: expiresAt,
    }),
  });
  const created = inserted?.[0];
  if (!created) {
    return apiError(env, requestId, 'server', 'Unable to create API key. Please try again.', 500);
  }

  return apiJson(
    env,
    {
      data: {
        id: created.id,
        name: created.name,
        key: rawKey,
        key_prefix: created.key_prefix,
        scopes: created.scopes,
        expires_at: created.expires_at,
        created_at: created.created_at,
      },
      notice: 'Store this API key securely now. For your security, it will not be shown again.',
    },
    requestId,
    201,
    { 'Cache-Control': 'private, no-store' },
  );
}

export async function handleListApiKeys(req: Request, env: Env, requestId: string): Promise<Response> {
  if (!isApiKeysEnabled(env)) {
    return apiError(env, requestId, 'api_keys_disabled', 'API key management is currently disabled.', 403);
  }
  const uid = await requireJwtUserId(req, env);
  if (!uid) {
    return apiError(env, requestId, 'login', 'Please sign in with your account session to view API keys.', 401);
  }

  const rows = await db<ApiKeyRow[]>(
    env,
    `api_keys?user_id=eq.${uid}&select=id,name,key_prefix,scopes,last_used_at,revoked_at,expires_at,created_at&order=created_at.desc&limit=50`,
  );

  return apiJson(
    env,
    {
      data: (rows || []).map((k) => ({
        id: k.id,
        name: k.name,
        key_prefix: k.key_prefix,
        scopes: k.scopes,
        active: k.revoked_at === null && (!k.expires_at || Date.parse(k.expires_at) > Date.now()),
        last_used_at: k.last_used_at,
        revoked_at: k.revoked_at,
        expires_at: k.expires_at,
        created_at: k.created_at,
      })),
    },
    requestId,
    200,
    { 'Cache-Control': 'private, no-store' },
  );
}

export async function handleRevokeApiKey(
  req: Request,
  env: Env,
  requestId: string,
  keyId: string,
): Promise<Response> {
  if (!isApiKeysEnabled(env)) {
    return apiError(env, requestId, 'api_keys_disabled', 'API key management is currently disabled.', 403);
  }
  if (!STRICT_UUID_RE.test(keyId)) {
    return apiError(env, requestId, 'invalid_id', 'Invalid API key ID.', 400);
  }
  const uid = await requireJwtUserId(req, env);
  if (!uid) {
    return apiError(env, requestId, 'login', 'Please sign in with your account session to revoke an API key.', 401);
  }

  const updated = await db<{ id: string; revoked_at: string }[]>(
    env,
    `api_keys?id=eq.${keyId}&user_id=eq.${uid}&revoked_at=is.null&select=id,revoked_at`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify({ revoked_at: new Date().toISOString() }),
    },
  );
  if (!updated?.length) {
    return apiError(env, requestId, 'not_found', 'API key not found or already revoked.', 404);
  }

  return apiJson(
    env,
    {
      ok: true,
      id: updated[0].id,
      revoked_at: updated[0].revoked_at,
    },
    requestId,
    200,
    { 'Cache-Control': 'private, no-store' },
  );
}
