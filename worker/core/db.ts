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

export async function authenticatedUserId(req: Request, env: Env): Promise<string | null> {
  const auth = req.headers.get('Authorization')?.trim() || '';
  if (!BEARER_RE.test(auth)) return null;
  const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SERVICE_KEY, Authorization: auth },
  });
  if (!res.ok) return null;
  const data = (await res.json().catch(() => null)) as { id?: unknown } | null;
  return typeof data?.id === 'string' && STRICT_UUID_RE.test(data.id) ? data.id : null;
}
