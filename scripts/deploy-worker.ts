import 'dotenv/config';
import esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';
const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const WORKER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CRON_RE = /^[0-9*/,\- ]{9,64}$/;

const WORKER_SECRET_ENV_KEYS = [
  'SUPABASE_URL',
  'SERVICE_KEY',
  'VT_SECRET_KEY',
  'VT_WEBHOOK_SECRET',
  'SITE_URL',
  'BEATAPI_KEY',
  'BEATAPI_WEBHOOK_SECRET',
  'BEATAPI_CALLBACK_URL',
  'PIAPI_KEY',
  'INPUT_SIGNING_SECRET',
  'API_BASE_URL',
  'BEATAPI_BASE_URL',
  'ALLOWED_VIDEO_HOSTS',
  'REQUIRE_WEBHOOK_TIMESTAMP',
  'USE_FAIL_ORDER_RPC',
  'ENABLE_MULTI_MODEL_RPC',
  'ENABLE_USAGE_RECONCILIATION',
  'ENABLE_BEATAPI_EXTRAS',
  'ENABLE_DYNAMIC_GENERATIONS',
  'ENABLE_API_KEYS',
  'PAUSE_NEW_GENERATIONS',
  'ALLOW_ALL_MODELS',
  'CREDITS_PER_USD',
  'MIN_TOPUP_BDT',
  'MAX_VIDEO_MB',
  'DEPLOY_ADMIN_KEY',
] as const;

const SECRET_BINDING_TYPES = new Set(['secret_text', 'secret_key']);

export interface CfBinding {
  type: string;
  name: string;
  [key: string]: unknown;
}

interface CfScriptSettings {
  bindings?: CfBinding[];
  compatibility_date?: string;
  compatibility_flags?: string[];
  usage_model?: string;
  placement?: Record<string, unknown>;
  logpush?: boolean;
  observability?: Record<string, unknown>;
}

interface CfSchedule {
  cron: string;
}

interface CfApiEnvelope<T> {
  success: boolean;
  errors?: { code?: number; message?: string }[];
  messages?: { code?: number; message?: string }[];
  result: T;
}

export interface DeployWorkerOptions {
  mode?: 'replace' | 'hard-delete';
  dryRun?: boolean;
  syncSecretsFromEnv?: boolean;
  cronSchedule?: string;
  workerEntry?: string;
}

export interface DeployWorkerResult {
  ok: true;
  mode: 'replace' | 'hard-delete';
  dryRun: boolean;
  workerName: string;
  existedBefore: boolean;
  deletedPreviousScript: boolean;
  bundleBytes: number;
  compatibilityDate: string;
  preservedBindingNames: string[];
  preservedSecretNames: string[];
  syncedSecretNames: string[];
  missingSecretsToSetManually: string[];
  cronSchedules: string[];
  note: string;
}

interface CfAuthConfig {
  accountId: string;
  workerName: string;
  headers: Record<string, string>;
}

export function getDeployConfigStatus(): {
  hasAccountId: boolean;
  hasWorkerName: boolean;
  hasAuth: boolean;
  authMode: 'token' | 'global_key' | 'missing';
  workerName: string | null;
  cronSchedule: string | null;
  availableWorkerSecretKeys: string[];
} {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const workerName = process.env.CLOUDFLARE_WORKER_NAME?.trim() || '';
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim() || '';
  const apiKey = process.env.CLOUDFLARE_API_KEY?.trim() || '';
  const email = process.env.CLOUDFLARE_EMAIL?.trim() || '';

  const authMode: 'token' | 'global_key' | 'missing' = apiToken
    ? 'token'
    : apiKey && email
      ? 'global_key'
      : 'missing';

  return {
    hasAccountId: ACCOUNT_ID_RE.test(accountId),
    hasWorkerName: WORKER_NAME_RE.test(workerName),
    hasAuth: authMode !== 'missing',
    authMode,
    workerName: WORKER_NAME_RE.test(workerName) ? workerName : null,
    cronSchedule: process.env.CLOUDFLARE_CRON_SCHEDULE?.trim() || null,
    availableWorkerSecretKeys: WORKER_SECRET_ENV_KEYS.filter((k) => Boolean(process.env[k]?.trim())),
  };
}

function readCloudflareAuth(): CfAuthConfig {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '';
  const workerName = process.env.CLOUDFLARE_WORKER_NAME?.trim() || '';
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim() || '';
  const apiKey = process.env.CLOUDFLARE_API_KEY?.trim() || '';
  const email = process.env.CLOUDFLARE_EMAIL?.trim() || '';

  if (!ACCOUNT_ID_RE.test(accountId)) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID is missing or invalid (expected 32-character hex ID).');
  }
  if (!WORKER_NAME_RE.test(workerName)) {
    throw new Error('CLOUDFLARE_WORKER_NAME is missing or invalid (use lowercase letters, numbers, and hyphens).');
  }

  let headers: Record<string, string>;
  if (apiToken) {
    headers = { Authorization: `Bearer ${apiToken}` };
  } else if (apiKey && email) {
    headers = { 'X-Auth-Key': apiKey, 'X-Auth-Email': email };
  } else {
    throw new Error(
      'Missing Cloudflare credentials. Set CLOUDFLARE_API_TOKEN (recommended) or CLOUDFLARE_API_KEY + CLOUDFLARE_EMAIL.',
    );
  }

  return { accountId, workerName, headers };
}

async function cfRequest<T>(
  auth: CfAuthConfig,
  endpointPath: string,
  init: RequestInit = {},
): Promise<{ status: number; data: CfApiEnvelope<T> | null }> {
  const res = await fetch(`${CLOUDFLARE_API_BASE}${endpointPath}`, {
    ...init,
    headers: {
      ...auth.headers,
      ...(init.headers as Record<string, string> | undefined),
    },
  });

  const data = (await res.json().catch(() => null)) as CfApiEnvelope<T> | null;
  if (res.status === 404) {
    return { status: 404, data };
  }
  if (!res.ok || !data?.success) {
    const errDetail = data?.errors?.map((e) => `${e.code ?? ''}: ${e.message ?? ''}`).join('; ') || `HTTP ${res.status}`;
    throw new Error(`Cloudflare API error on ${endpointPath}: ${errDetail}`);
  }
  return { status: res.status, data };
}

async function bundleWorkerEntry(entryPath: string): Promise<string> {
  const resolved = path.resolve(process.cwd(), entryPath);
  const projectRoot = path.resolve(process.cwd());
  if (!resolved.startsWith(projectRoot + path.sep)) {
    throw new Error('Worker entry path must stay inside the project directory.');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Worker entry file not found: ${entryPath}`);
  }

  const build = await esbuild.build({
    entryPoints: [resolved],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    mainFields: ['module', 'main'],
    logLevel: 'silent',
  });

  const output = build.outputFiles[0];
  if (!output?.text) {
    throw new Error('esbuild produced empty worker bundle.');
  }
  return output.text;
}

function collectSecretsFromEnv(): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const key of WORKER_SECRET_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (val) secrets[key] = val;
  }
  return secrets;
}

export async function deployWorker(options: DeployWorkerOptions = {}): Promise<DeployWorkerResult> {
  const mode = options.mode ?? 'replace';
  const dryRun = Boolean(options.dryRun);
  const syncSecretsFromEnv = Boolean(options.syncSecretsFromEnv);
  const entry = options.workerEntry ?? 'worker/index.ts';
  const requestedCron = options.cronSchedule?.trim() || process.env.CLOUDFLARE_CRON_SCHEDULE?.trim() || '';

  if (requestedCron && !CRON_RE.test(requestedCron)) {
    throw new Error('Invalid cron schedule expression.');
  }

  const code = await bundleWorkerEntry(entry);
  const bundleBytes = Buffer.byteLength(code, 'utf8');
  const envSecrets = syncSecretsFromEnv || mode === 'hard-delete' ? collectSecretsFromEnv() : {};

  if (dryRun) {
    const status = getDeployConfigStatus();
    return {
      ok: true,
      mode,
      dryRun: true,
      workerName: status.workerName || '(unset)',
      existedBefore: false,
      deletedPreviousScript: false,
      bundleBytes,
      compatibilityDate: '2025-01-01',
      preservedBindingNames: [],
      preservedSecretNames: [],
      syncedSecretNames: Object.keys(envSecrets),
      missingSecretsToSetManually: [],
      cronSchedules: requestedCron ? [requestedCron] : [],
      note: 'Dry run succeeded — worker bundled cleanly without calling Cloudflare API.',
    };
  }

  const auth = readCloudflareAuth();
  const scriptBase = `/accounts/${auth.accountId}/workers/scripts/${encodeURIComponent(auth.workerName)}`;

  // 1. Snapshot existing settings, bindings, and cron triggers before changing anything.
  const settingsRes = await cfRequest<CfScriptSettings>(auth, `${scriptBase}/settings`);
  const existedBefore = settingsRes.status !== 404 && Boolean(settingsRes.data?.result);
  const existingSettings = existedBefore ? settingsRes.data!.result : {};
  const existingBindings = Array.isArray(existingSettings.bindings) ? existingSettings.bindings : [];

  const nonSecretBindings = existingBindings.filter((b) => !SECRET_BINDING_TYPES.has(b.type));
  const secretBindingNames = existingBindings
    .filter((b) => SECRET_BINDING_TYPES.has(b.type))
    .map((b) => b.name);

  let existingCrons: string[] = [];
  if (existedBefore) {
    const schedRes = await cfRequest<{ schedules?: CfSchedule[] }>(auth, `${scriptBase}/schedules`);
    if (schedRes.status !== 404 && Array.isArray(schedRes.data?.result?.schedules)) {
      existingCrons = schedRes.data!.result.schedules.map((s) => s.cron).filter(Boolean);
    }
  }

  const compatibilityDate = existingSettings.compatibility_date || '2025-01-01';
  const compatibilityFlags = existingSettings.compatibility_flags;

  // 2. If hard-delete mode was explicitly requested, delete the previous script first.
  //    Cloudflare permanently deletes secrets on DELETE and never returns secret values via API,
  //    so only non-secret bindings + secrets present in local process.env can be re-applied.
  let deletedPreviousScript = false;
  if (mode === 'hard-delete' && existedBefore) {
    await cfRequest<unknown>(auth, scriptBase, { method: 'DELETE' });
    deletedPreviousScript = true;
  }

  // 3. Upload the freshly bundled ES module worker.
  const metadata: Record<string, unknown> = {
    main_module: 'index.js',
    compatibility_date: compatibilityDate,
  };
  if (Array.isArray(compatibilityFlags) && compatibilityFlags.length > 0) {
    metadata.compatibility_flags = compatibilityFlags;
  }
  if (existingSettings.placement) metadata.placement = existingSettings.placement;
  if (typeof existingSettings.logpush === 'boolean') metadata.logpush = existingSettings.logpush;
  if (existingSettings.observability) metadata.observability = existingSettings.observability;
  if (mode === 'replace' && existedBefore) {
    // Let Cloudflare preserve every existing secret, plain-text var, R2 bucket, and binding verbatim.
    metadata.keep_bindings = Array.from(
      new Set([
        'secret_text',
        'secret_key',
        'plain_text',
        'json',
        'r2_bucket',
        'kv_namespace',
        'd1',
        ...existingBindings.map((b) => b.type),
      ]),
    );
  } else if (nonSecretBindings.length > 0) {
    metadata.bindings = nonSecretBindings;
  }

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');
  form.append('index.js', new Blob([code], { type: 'application/javascript+module' }), 'index.js');

  await cfRequest<unknown>(auth, scriptBase, {
    method: 'PUT',
    body: form,
  });

  // 4. Push any worker secrets present in process.env (when explicitly syncing or after hard-delete).
  const syncedSecretNames: string[] = [];
  for (const [name, text] of Object.entries(envSecrets)) {
    await cfRequest<unknown>(auth, `${scriptBase}/secrets`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, text, type: 'secret_text' }),
    });
    syncedSecretNames.push(name);
  }

  // 5. Restore or update cron triggers.
  const targetCrons = requestedCron ? [requestedCron] : existingCrons;
  if (targetCrons.length > 0) {
    await cfRequest<unknown>(auth, `${scriptBase}/schedules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(targetCrons.map((cron) => ({ cron }))),
    });
  }

  const preservedSecretNames = mode === 'replace' ? secretBindingNames : [];
  const missingSecretsToSetManually =
    mode === 'hard-delete'
      ? secretBindingNames.filter((name) => !syncedSecretNames.includes(name))
      : [];

  const note =
    mode === 'hard-delete'
      ? missingSecretsToSetManually.length > 0
        ? `Previous script deleted and redeployed. Set these secret values in Cloudflare Dashboard: ${missingSecretsToSetManually.join(', ')}.`
        : 'Previous script deleted and redeployed with all bindings and available secrets restored.'
      : existedBefore
        ? 'Previous script replaced atomically with all existing secrets, env vars, bindings, and cron triggers preserved.'
        : 'New Cloudflare Worker deployed successfully. Set required secret tokens in Cloudflare Dashboard (or enable syncSecretsFromEnv).';

  return {
    ok: true,
    mode,
    dryRun: false,
    workerName: auth.workerName,
    existedBefore,
    deletedPreviousScript,
    bundleBytes,
    compatibilityDate,
    preservedBindingNames: nonSecretBindings.map((b) => b.name),
    preservedSecretNames,
    syncedSecretNames,
    missingSecretsToSetManually,
    cronSchedules: targetCrons,
    note,
  };
}

// Allow direct CLI usage: tsx scripts/deploy-worker.ts [--dry-run] [--hard-delete] [--sync-secrets] [--cron="*/1 * * * *"]
const isDirectRun =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const hardDelete = args.includes('--hard-delete');
  const syncSecretsFromEnv = args.includes('--sync-secrets');
  const cronArg = args.find((a) => a.startsWith('--cron='))?.slice('--cron='.length);

  deployWorker({
    mode: hardDelete ? 'hard-delete' : 'replace',
    dryRun,
    syncSecretsFromEnv,
    cronSchedule: cronArg,
  })
    .then((result) => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch((err) => {
      console.error('Worker deploy failed:', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
