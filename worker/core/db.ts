import type { Env, SubrequestBudget } from '../types.ts';
import { BEARER_RE, MAX_POLL_SUBREQUESTS, STRICT_UUID_RE } from './config.ts';

export function createSubrequestBudget(limit = MAX_POLL_SUBREQUESTS): SubrequestBudget {
  let count = 0;
  return {
    get count() {
      return count;
    },
    hasBudget(needed = 1) {
      return count + needed <= limit;
    },
    take(n = 1) {
      count += n;
    },
  };
}

export async function db<T = unknown>(
  env: Env,
  path: string,
  init: RequestInit = {},
  budget: SubrequestBudget | null = null,
): Promise<T> {
  if (budget) budget.take(1);
  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SERVICE_KEY,
      Authorization: `Bearer ${env.SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...(init.headers as Record<string, string> | undefined),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    const route = path.split('?')[0];
    throw new Error(`${route}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

export const rpc = <T = unknown>(
  env: Env,
  fn: string,
  args: Record<string, unknown>,
  budget: SubrequestBudget | null = null,
): Promise<T> => db<T>(env, `rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) }, budget);

export const patchJobs = <T = unknown>(
  env: Env,
  filter: string,
  body: Record<string, unknown>,
  budget: SubrequestBudget | null = null,
): Promise<T> =>
  db<T>(
    env,
    `jobs?${filter}`,
    {
      method: 'PATCH',
      headers: { Prefer: 'return=representation' },
      body: JSON.stringify(body),
    },
    budget,
  );

export type AuthScope = 'generate' | 'read' | 'billing';

export interface AuthPrincipal {
  userId: string;
  method: 'jwt' | 'api_key';
  scopes: AuthScope[];
  keyId?: string;
}

export type AuthCheckResult =
  | { ok: true; principal: AuthPrincipal }
  | { ok: false; status: 401; code: 'login'; message: string }
  | { ok: false; status: 403; code: 'insufficient_scope'; message: string };

const WAIT_UNTIL_MAP = new WeakMap<Request, (p: Promise<unknown>) => void>();

export function registerWaitUntil(req: Request, waitUntil?: (p: Promise<unknown>) => void): void {
  if (typeof waitUntil === 'function') {
    WAIT_UNTIL_MAP.set(req, waitUntil);
  }
}

export async function requireAuth(
  req: Request,
  env: Env,
  requiredScope?: AuthScope,
): Promise<AuthCheckResult> {
  const headerKey = req.headers.get('X-API-Key')?.trim() || '';
  const authHeader = req.headers.get('Authorization')?.trim() || '';
  const hasApiKey = Boolean(headerKey) || authHeader.startsWith('Bearer vk_live_');

  if (hasApiKey) {
    if (env.ENABLE_API_KEYS !== 'true') {
      return { ok: false, status: 401, code: 'login', message: 'Authentication required. Please sign in and try again.' };
    }
    const { resolveApiKeyAuth } = await import('./api-keys.ts');
    const resolved = await resolveApiKeyAuth(req, env, WAIT_UNTIL_MAP.get(req));
    if (!resolved) {
      return { ok: false, status: 401, code: 'login', message: 'Invalid or expired API key.' };
    }
    if (requiredScope && !resolved.scopes.includes(requiredScope)) {
      return {
        ok: false,
        status: 403,
        code: 'insufficient_scope',
        message: `This API key is missing the required "${requiredScope}" scope.`,
      };
    }
    return {
      ok: true,
      principal: {
        userId: resolved.userId,
        method: 'api_key',
        scopes: resolved.scopes,
        keyId: resolved.keyId,
      },
    };
  }

  if (!BEARER_RE.test(authHeader)) {
    return { ok: false, status: 401, code: 'login', message: 'Authentication required. Please sign in and try again.' };
  }
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SERVICE_KEY, Authorization: authHeader },
  });
  if (!res.ok) {
    return { ok: false, status: 401, code: 'login', message: 'Authentication required. Please sign in and try again.' };
  }
  const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
  if (typeof data?.id !== 'string' || !STRICT_UUID_RE.test(data.id)) {
    return { ok: false, status: 401, code: 'login', message: 'Authentication required. Please sign in and try again.' };
  }
  return {
    ok: true,
    principal: { userId: data.id, method: 'jwt', scopes: ['generate', 'read', 'billing'] },
  };
}

export async function resolveAuth(
  req: Request,
  env: Env,
  requiredScope?: AuthScope,
): Promise<AuthPrincipal | null> {
  const result = await requireAuth(req, env, requiredScope);
  return result.ok ? result.principal : null;
}

export async function authenticatedUserId(
  req: Request,
  env: Env,
  requiredScope?: AuthScope,
): Promise<string | null> {
  const principal = await resolveAuth(req, env, requiredScope);
  return principal ? principal.userId : null;
}

