import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const MIGRATION_PATH = resolve(process.cwd(), 'supabase/migrations/20261224_multi_model_billing.sql');
const MIGRATION_SQL = readFileSync(MIGRATION_PATH, 'utf8');

const USER_1 = '11111111-1111-4111-8111-111111111111';
const LEGACY_1080_JOB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LEGACY_480_JOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const OLD_SCHEMA_SQL = `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
      CREATE ROLE anon NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
      CREATE ROLE authenticated NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
      CREATE ROLE service_role NOLOGIN;
    END IF;
  END
  $$;

  CREATE TABLE public.wallets (
    user_id uuid PRIMARY KEY,
    balance integer NOT NULL CHECK (balance >= 0)
  );

  CREATE TABLE public.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    idem_key text NOT NULL,
    prompt text NOT NULL DEFAULT '',
    seconds integer NOT NULL CHECK (seconds BETWEEN 3 AND 45),
    resolution text NOT NULL CHECK (resolution IN ('480p', '1080p')),
    mode text CHECK (mode IN ('t2v', 'i2v', 'first_last')),
    aspect_ratio text NOT NULL CHECK (aspect_ratio IN ('16:9', '9:16', '1:1')),
    start_image_key text,
    end_image_key text,
    generate_audio boolean,
    cost integer,
    status text NOT NULL CHECK (status IN ('queued', 'sending', 'running', 'done', 'failed')),
    status_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz,
    provider_task_id text,
    video_key text,
    review_reason text,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (user_id, idem_key),
    -- Unrelated constraint mentioning provider_task_id: MUST NOT be dropped by \\yprovider\\y
    CONSTRAINT jobs_provider_task_id_nonempty CHECK (provider_task_id IS NULL OR length(provider_task_id) > 0)
  );

  CREATE TABLE public.ledger (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    job_id uuid REFERENCES public.jobs(id),
    amount integer NOT NULL,
    reason text NOT NULL CHECK (reason IN ('topup', 'job_debit', 'job_refund')),
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE OR REPLACE FUNCTION public.create_job(
    p_user uuid,
    p_key text,
    p_prompt text,
    p_seconds integer,
    p_res text,
    p_mode text,
    p_aspect_ratio text,
    p_start_image_key text,
    p_end_image_key text,
    p_generate_audio boolean
  )
  RETURNS uuid
  LANGUAGE plpgsql
  AS $$
  DECLARE
    v_id uuid;
    v_cost integer := CASE WHEN p_res = '1080p' THEN p_seconds * 16 ELSE p_seconds * 4 END;
  BEGIN
    UPDATE public.wallets SET balance = balance - v_cost WHERE user_id = p_user AND balance >= v_cost;
    IF NOT FOUND THEN RAISE EXCEPTION 'no_balance'; END IF;
    INSERT INTO public.jobs (user_id, idem_key, prompt, seconds, resolution, mode, aspect_ratio, start_image_key, end_image_key, generate_audio, cost, status)
    VALUES (p_user, p_key, p_prompt, p_seconds, p_res, p_mode, p_aspect_ratio, p_start_image_key, p_end_image_key, p_generate_audio, v_cost, 'queued')
    RETURNING id INTO v_id;
    INSERT INTO public.ledger (user_id, job_id, amount, reason) VALUES (p_user, v_id, -v_cost, 'job_debit');
    RETURN v_id;
  END;
  $$;

  CREATE OR REPLACE FUNCTION public.claim_running_batch(p_limit integer DEFAULT 4)
  RETURNS TABLE (id uuid, user_id uuid, resolution text, provider_task_id text)
  LANGUAGE sql
  AS $$
    SELECT id, user_id, resolution, provider_task_id FROM public.jobs WHERE status = 'running' LIMIT p_limit;
  $$;

  CREATE OR REPLACE FUNCTION public.fail_job(p_job uuid)
  RETURNS void
  LANGUAGE plpgsql
  AS $$
  BEGIN
    UPDATE public.jobs SET status = 'failed' WHERE id = p_job;
  END;
  $$;

  CREATE OR REPLACE FUNCTION public.finish_job(p_job uuid, p_video_key text)
  RETURNS void
  LANGUAGE plpgsql
  AS $$
  BEGIN
    UPDATE public.jobs SET status = 'done', video_key = p_video_key WHERE id = p_job;
  END;
  $$;

  INSERT INTO public.wallets (user_id, balance) VALUES ('${USER_1}', 2000);

  INSERT INTO public.jobs (id, user_id, idem_key, prompt, seconds, resolution, mode, aspect_ratio, cost, status)
  VALUES
    ('${LEGACY_1080_JOB}', '${USER_1}', 'legacy_1080_key', 'Legacy HD', 5, '1080p', 't2v', '16:9', 80, 'done'),
    ('${LEGACY_480_JOB}',  '${USER_1}', 'legacy_480_key',  'Legacy SD', 5, '480p',  't2v', '16:9', 20, 'done');
`;

test('migration applies cleanly on real Postgres and create_job, claim_running_batch, fail_job, finish_job behave correctly', async () => {
  const db = new PGlite();
  try {
    await db.exec(OLD_SCHEMA_SQL);
    await db.exec(MIGRATION_SQL);

    // 1. Only the new 15-arg create_job overload exists
    const overloads = await db.query<{ args: string }>(
      `SELECT pg_get_function_identity_arguments(p.oid) AS args
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.proname = 'create_job'`,
    );
    assert.equal(overloads.rows.length, 1, 'Expected exactly one create_job overload');
    assert.ok(overloads.rows[0].args.includes('p_cost integer'));
    assert.ok(overloads.rows[0].args.includes('p_model text'));
    assert.ok(overloads.rows[0].args.includes('p_provider text'));
    assert.ok(overloads.rows[0].args.includes('p_params_json jsonb'));

    // 2. Permissions: service_role only on all 5 RPCs
    for (const fn of [
      'public.create_job(uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric)',
      'public.claim_running_batch(integer)',
      'public.fail_job(uuid)',
      'public.finish_job(uuid, text)',
      'public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean)',
    ]) {
      const perms = await db.query<{ svc: boolean; anon: boolean; auth: boolean }>(
        `SELECT
           has_function_privilege('service_role', $1, 'EXECUTE') AS svc,
           has_function_privilege('anon', $1, 'EXECUTE') AS anon,
           has_function_privilege('authenticated', $1, 'EXECUTE') AS auth`,
        [fn],
      );
      assert.equal(perms.rows[0].svc, true, `service_role must execute ${fn}`);
      assert.equal(perms.rows[0].anon, false, `anon must NOT execute ${fn}`);
      assert.equal(perms.rows[0].auth, false, `authenticated must NOT execute ${fn}`);
    }

    // 3. \y regex dropped restrictive legacy constraints while preserving provider_task_id constraint
    const constraints = await db.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'public.jobs'::regclass AND contype = 'c'`,
    );
    const conNames = new Set(constraints.rows.map((r) => r.conname));
    assert.ok(conNames.has('jobs_provider_task_id_nonempty'), '\\yprovider\\y must NOT drop provider_task_id constraint');
    assert.ok(conNames.has('jobs_mode_check'));
    assert.ok(conNames.has('jobs_resolution_check'));
    assert.ok(conNames.has('jobs_aspect_ratio_check'));
    assert.ok(conNames.has('jobs_provider_check'));
    assert.ok(conNames.has('jobs_seconds_check'));

    // 4. Legacy row backfill
    const backfilled = await db.query<{ id: string; model: string; provider: string }>(
      `SELECT id, model, provider FROM public.jobs ORDER BY idem_key`,
    );
    const byId = new Map(backfilled.rows.map((r) => [r.id, r]));
    assert.equal(byId.get(LEGACY_1080_JOB)?.model, 'kling-v4.5-preview');
    assert.equal(byId.get(LEGACY_1080_JOB)?.provider, 'beatapi');
    assert.equal(byId.get(LEGACY_480_JOB)?.model, 'kling-v4.5-preview');
    assert.equal(byId.get(LEGACY_480_JOB)?.provider, 'piapi');

    // 5. Reject NULL and <= 0 cost without debit or ledger entry
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job($1, 'bad_cost_null', 'hi', 5, '720p', 't2v', '16:9', NULL, NULL, true, NULL, 'muse-video-2', 'beatapi', '{}'::jsonb, 0.05)`,
          [USER_1],
        ),
      /invalid_cost/,
    );
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job($1, 'bad_cost_zero', 'hi', 5, '720p', 't2v', '16:9', NULL, NULL, true, 0, 'muse-video-2', 'beatapi', '{}'::jsonb, 0.05)`,
          [USER_1],
        ),
      /invalid_cost/,
    );
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job($1, 'bad_cost_neg', 'hi', 5, '720p', 't2v', '16:9', NULL, NULL, true, -10, 'muse-video-2', 'beatapi', '{}'::jsonb, 0.05)`,
          [USER_1],
        ),
      /invalid_cost/,
    );

    // 6. Valid create_job with aspect_ratio='adaptive', resolution='4K', saves params & writes debit ledger row
    const created1 = await db.query<{ id: string }>(
      `SELECT public.create_job(
         $1, 'idem_seed_adaptive', 'Ocean', 10, '4K', 't2v', 'adaptive',
         NULL, NULL, true, 782, 'seedance-2.6', 'beatapi', '{"seed":42}'::jsonb, 7.8165
       ) AS id`,
      [USER_1],
    );
    const job1Id = created1.rows[0].id;
    assert.ok(job1Id);

    const bal1 = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(bal1.rows[0].balance, 2000 - 782);

    const ledger1 = await db.query<{ amount: number; reason: string; job_id: string }>(
      `SELECT amount, reason, job_id FROM public.ledger WHERE job_id = $1 ORDER BY created_at`,
      [job1Id],
    );
    assert.deepEqual(ledger1.rows, [{ amount: -782, reason: 'job_debit', job_id: job1Id }]);

    // 7. Exact duplicate idem_key returns same job id with NO double debit or duplicate ledger row
    const dup = await db.query<{ id: string }>(
      `SELECT public.create_job(
         $1, 'idem_seed_adaptive', 'Ocean', 10, '4K', 't2v', 'adaptive',
         NULL, NULL, true, 782, 'seedance-2.6', 'beatapi', '{"seed":42}'::jsonb, 7.8165
       ) AS id`,
      [USER_1],
    );
    assert.equal(dup.rows[0].id, job1Id);
    const balDup = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(balDup.rows[0].balance, 2000 - 782);
    const ledgerDup = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.ledger WHERE job_id = $1`, [job1Id]);
    assert.equal(ledgerDup.rows[0].cnt, 1);

    // 8. Reusing idem_key with different model or params fails with key_reused
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job(
             $1, 'idem_seed_adaptive', 'Ocean', 10, '4K', 't2v', 'adaptive',
             NULL, NULL, true, 782, 'muse-video-2', 'beatapi', '{"seed":42}'::jsonb, 7.8165
           )`,
          [USER_1],
        ),
      /key_reused/,
    );
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job(
             $1, 'idem_seed_adaptive', 'Ocean', 10, '4K', 't2v', 'adaptive',
             NULL, NULL, true, 782, 'seedance-2.6', 'beatapi', '{"seed":99}'::jsonb, 7.8165
           )`,
          [USER_1],
        ),
      /key_reused/,
    );

    // 9. Valid create_job for draft_final with NULL aspect_ratio & 480p draft saved for claim_running_batch
    const created2 = await db.query<{ id: string }>(
      `SELECT public.create_job(
         $1, 'idem_draft_final', '', 12, '1080p', 'draft_final', NULL,
         NULL, NULL, NULL, 190, 'kling-v4.5-preview', 'beatapi', '{"draft_task_id":"task_abc"}'::jsonb, 1.8912
       ) AS id`,
      [USER_1],
    );
    const job2Id = created2.rows[0].id;

    // 10. Insufficient balance throws no_balance with no job/ledger side effects
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.create_job(
             $1, 'idem_too_expensive', 'Big', 300, '720p', 'scenes', '16:9',
             NULL, NULL, true, 9999, 'muse-video-2', 'beatapi', '{}'::jsonb, 99.99
           )`,
          [USER_1],
        ),
      /no_balance/,
    );
    const missingExp = await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.jobs WHERE idem_key = 'idem_too_expensive'`,
    );
    assert.equal(missingExp.rows[0].cnt, 0);

    // 11. claim_running_batch returns model, provider, params_json
    await db.query(
      `UPDATE public.jobs SET status = 'running', provider_task_id = 'task_run_1', params_json = '{"draft":true}'::jsonb WHERE id = $1`,
      [job1Id],
    );
    await db.query(
      `UPDATE public.jobs SET status = 'running', provider_task_id = 'task_run_2' WHERE id = $1`,
      [job2Id],
    );
    const batch = await db.query<{
      id: string;
      model: string;
      provider: string;
      params_json: Record<string, unknown>;
      cost: number;
      estimated_usd: string;
    }>(
      `SELECT id, model, provider, params_json, cost, estimated_usd::text FROM public.claim_running_batch(10)`,
    );
    const batchMap = new Map(batch.rows.map((r) => [r.id, r]));
    assert.equal(batchMap.get(job1Id)?.model, 'seedance-2.6');
    assert.equal(batchMap.get(job1Id)?.provider, 'beatapi');
    assert.deepEqual(batchMap.get(job1Id)?.params_json, { draft: true });
    assert.equal(batchMap.get(job1Id)?.cost, 782);
    assert.equal(batchMap.get(job1Id)?.estimated_usd, '7.8165');
    assert.equal(batchMap.get(job2Id)?.model, 'kling-v4.5-preview');
    assert.deepEqual(batchMap.get(job2Id)?.params_json, { draft_task_id: 'task_abc' });
    assert.equal(batchMap.get(job2Id)?.cost, 190);
    assert.equal(batchMap.get(job2Id)?.estimated_usd, '1.8912');

    // 12. fail_job refunds once & writes refund ledger row; repeat call & finish_job are no-ops
    const fail1 = await db.query<{ ok: boolean }>(`SELECT public.fail_job($1) AS ok`, [job1Id]);
    assert.equal(fail1.rows[0].ok, true);
    const fail2 = await db.query<{ ok: boolean }>(`SELECT public.fail_job($1) AS ok`, [job1Id]);
    assert.equal(fail2.rows[0].ok, false);
    const finishAfterFail = await db.query<{ ok: boolean }>(
      `SELECT public.finish_job($1, 'u/video.mp4') AS ok`,
      [job1Id],
    );
    assert.equal(finishAfterFail.rows[0].ok, false);

    const balAfterFail = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(balAfterFail.rows[0].balance, 2000 - 190); // job1 refunded, job2 still active

    const job1Ledger = await db.query<{ amount: number; reason: string }>(
      `SELECT amount, reason FROM public.ledger WHERE job_id = $1 ORDER BY amount`,
      [job1Id],
    );
    assert.deepEqual(job1Ledger.rows, [
      { amount: -782, reason: 'job_debit' },
      { amount: 782, reason: 'job_refund' },
    ]);

    // 13. finish_job transitions running -> done once; repeat finish_job & fail_job after done are no-ops
    const fin1 = await db.query<{ ok: boolean }>(
      `SELECT public.finish_job($1, '${USER_1}/${job2Id}.mp4') AS ok`,
      [job2Id],
    );
    assert.equal(fin1.rows[0].ok, true);
    const fin2 = await db.query<{ ok: boolean }>(
      `SELECT public.finish_job($1, 'other.mp4') AS ok`,
      [job2Id],
    );
    assert.equal(fin2.rows[0].ok, false);
    const failAfterDone = await db.query<{ ok: boolean }>(`SELECT public.fail_job($1) AS ok`, [job2Id]);
    assert.equal(failAfterDone.rows[0].ok, false);

    const job2Row = await db.query<{ status: string; video_key: string }>(
      `SELECT status, video_key FROM public.jobs WHERE id = $1`,
      [job2Id],
    );
    assert.equal(job2Row.rows[0].status, 'done');
    assert.equal(job2Row.rows[0].video_key, `${USER_1}/${job2Id}.mp4`);

    const balFinal = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(balFinal.rows[0].balance, 2000 - 190); // NO refund for completed job2

    const job2Ledger = await db.query<{ amount: number; reason: string }>(
      `SELECT amount, reason FROM public.ledger WHERE job_id = $1`,
      [job2Id],
    );
    assert.deepEqual(job2Ledger.rows, [{ amount: -190, reason: 'job_debit' }]);

    // 13b. reconcile_job_usage applies single partial refund, preserves cost >= 1, and rejects duplicate refund
    const recApplied1 = await db.query<{ applied: number }>(
      `SELECT public.reconcile_job_usage($1, 1.5, 9.5, 40, false) AS applied`,
      [job2Id],
    );
    assert.equal(recApplied1.rows[0].applied, 40);
    const recApplied2 = await db.query<{ applied: number }>(
      `SELECT public.reconcile_job_usage($1, 1.5, 9.5, 40, false) AS applied`,
      [job2Id],
    );
    assert.equal(recApplied2.rows[0].applied, 0);
    const balAfterRec = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(balAfterRec.rows[0].balance, 2000 - 190 + 40);
    const job2LedgerAfterRec = await db.query<{ amount: number; reason: string }>(
      `SELECT amount, reason FROM public.ledger WHERE job_id = $1 ORDER BY amount`,
      [job2Id],
    );
    assert.deepEqual(job2LedgerAfterRec.rows, [
      { amount: -190, reason: 'job_debit' },
      { amount: 40, reason: 'job_usage_refund' },
    ]);

    // 14. CHECK constraints accept edge adapter values and reject invalid ones
    await db.query(
      `INSERT INTO public.jobs (user_id, idem_key, seconds, resolution, mode, aspect_ratio, provider, cost, status, params_json)
       VALUES ($1, 'edge_ok', 300, 'std', 'scenes', 'auto', 'beatapi', 1, 'queued', '{}'::jsonb)`,
      [USER_1],
    );
    await assert.rejects(() =>
      db.query(
        `INSERT INTO public.jobs (user_id, idem_key, seconds, resolution, mode, aspect_ratio, provider, cost, status)
         VALUES ($1, 'bad_mode', 5, '720p', 'bogus_mode', '16:9', 'beatapi', 1, 'queued')`,
        [USER_1],
      ),
    );
    await assert.rejects(() =>
      db.query(
        `INSERT INTO public.jobs (user_id, idem_key, seconds, resolution, mode, aspect_ratio, provider, cost, status)
         VALUES ($1, 'bad_sec', 301, '720p', 't2v', '16:9', 'beatapi', 1, 'queued')`,
        [USER_1],
      ),
    );
    await assert.rejects(() =>
      db.query(
        `INSERT INTO public.jobs (user_id, idem_key, seconds, resolution, mode, aspect_ratio, provider, cost, status, params_json)
         VALUES ($1, 'bad_params', 5, '720p', 't2v', '16:9', 'beatapi', 1, 'queued', '[]'::jsonb)`,
        [USER_1],
      ),
    );
  } finally {
    await db.close();
  }
});

test('migration pre-flight guard aborts cleanly if live idem_key column is missing', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE public.wallets (user_id uuid PRIMARY KEY, balance integer NOT NULL);
      CREATE TABLE public.ledger (id uuid PRIMARY KEY, user_id uuid NOT NULL, job_id uuid, amount integer NOT NULL, reason text NOT NULL);
      CREATE TABLE public.jobs (id uuid PRIMARY KEY, user_id uuid NOT NULL, idempotency_key text NOT NULL, cost integer);
    `);
    await assert.rejects(() => db.exec(MIGRATION_SQL), /Pre-flight failed: public\.jobs\.idem_key does not exist/);
  } finally {
    await db.close();
  }
});
