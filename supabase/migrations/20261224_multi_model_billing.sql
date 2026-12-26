-- =============================================================================
-- Migration: 20261224_multi_model_billing.sql
-- STATUS: TEMPLATE — DO NOT RUN ON THE EXISTING LIVE SUPABASE DATABASE.
--   The live DB already has its own schema (`job_hits`, `stamp_job_status`,
--   and migration `flag_double_payment_and_harden_grants`). Do NOT execute this
--   migration against that database.
--
-- MANDATORY PRE-FLIGHT CHECK (read live definitions BEFORE replacing anything):
--   Live Supabase credentials were not available in this environment.
--   Before executing ANY statement below, run the read-only queries at the
--   bottom of this header and verify the EXACT live definitions of:
--     1. public.wallets      (table name, PK/user column, balance column, triggers, constraints)
--     2. public.ledger       (table name, columns, amount sign convention, reason/type check/enum, triggers, unique indexes)
--     3. public.jobs         (idem_key column & unique index, status values, cost column, triggers, constraints)
--     4. public.fail_job     (exact signature, return type void vs boolean, status guards, refund/ledger logic)
--     5. public.finish_job   (exact signature, return type void vs boolean, status guards, side effects)
--     6. public.claim_running_batch (exact return columns, interval, lock clause)
--     7. public.create_job   (exact legacy overload signature(s) to back up for rollback)
--
--   Save the outputs of pg_get_functiondef() so you can paste the exact live
--   bodies into supabase/rollbacks/20261224_multi_model_billing.down.sql.
--
--   Compare your live database against supabase/schema.sql (the verified
--   baseline schema in this repo) and follow supabase/CUTOVER.md to pause job
--   creation between running this migration and enabling ENABLE_MULTI_MODEL_RPC
--   / ALLOW_ALL_MODELS.
--
-- READ-ONLY LIVE INSPECTION QUERIES (run first in Supabase SQL Editor):
--   -- 1) Live function definitions
--   SELECT p.proname,
--          pg_get_function_identity_arguments(p.oid) AS args,
--          pg_get_function_result(p.oid) AS returns,
--          pg_get_functiondef(p.oid) AS def
--   FROM pg_proc p
--   JOIN pg_namespace n ON n.oid = p.pronamespace
--   WHERE n.nspname = 'public'
--     AND p.proname IN (
--       'create_job', 'claim_running_batch', 'fail_job', 'finish_job', 'claim_job', 'set_task'
--     )
--   ORDER BY p.proname;
--
--   -- 2) Live columns of jobs, wallets, and ledger
--   SELECT table_name, column_name, data_type, is_nullable, column_default
--   FROM information_schema.columns
--   WHERE table_schema = 'public'
--     AND table_name IN ('jobs', 'wallets', 'ledger')
--   ORDER BY table_name, ordinal_position;
--
--   -- 3) Live constraints on jobs, wallets, and ledger
--   SELECT conrelid::regclass AS table_name, conname, contype, pg_get_constraintdef(oid) AS def
--   FROM pg_constraint
--   WHERE conrelid IN (
--     to_regclass('public.jobs'),
--     to_regclass('public.wallets'),
--     to_regclass('public.ledger')
--   )
--   ORDER BY table_name, contype, conname;
--
--   -- 4) Live indexes & triggers on jobs, wallets, and ledger
--   SELECT tablename, indexname, indexdef
--   FROM pg_indexes
--   WHERE schemaname = 'public'
--     AND tablename IN ('jobs', 'wallets', 'ledger')
--   ORDER BY tablename, indexname;
--
--   SELECT event_object_table AS table_name, trigger_name, event_manipulation, action_statement
--   FROM information_schema.triggers
--   WHERE trigger_schema = 'public'
--     AND event_object_table IN ('jobs', 'wallets', 'ledger')
--   ORDER BY table_name, trigger_name;
-- =============================================================================

BEGIN;

-- 0. Pre-flight guard: abort cleanly if live table/column names differ from template
DO $$
BEGIN
  IF to_regclass('public.jobs') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: public.jobs does not exist';
  END IF;
  IF to_regclass('public.wallets') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: public.wallets does not exist (reconcile live balance table name)';
  END IF;
  IF to_regclass('public.ledger') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: public.ledger does not exist (reconcile live ledger table name)';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'idem_key'
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: public.jobs.idem_key does not exist';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'jobs' AND column_name = 'cost'
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: public.jobs.cost does not exist';
  END IF;
END
$$;

-- 1. Add multi-model billing & routing columns to public.jobs
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS params_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS estimated_usd numeric(10, 4),
  ADD COLUMN IF NOT EXISTS actual_usd numeric(10, 4),
  ADD COLUMN IF NOT EXISTS actual_billable_seconds numeric(10, 2),
  ADD COLUMN IF NOT EXISTS refunded_credits integer NOT NULL DEFAULT 0;

-- 2. Backfill existing legacy rows safely (Kling 4.5 Preview)
UPDATE public.jobs
SET
  model = COALESCE(NULLIF(btrim(model), ''), 'kling-v4.5-preview'),
  provider = COALESCE(
    NULLIF(btrim(provider), ''),
    CASE
      WHEN resolution = '480p' AND COALESCE((params_json->>'draft')::boolean, false) = false THEN 'piapi'
      ELSE 'beatapi'
    END
  )
WHERE model IS NULL OR btrim(model) = '' OR provider IS NULL OR btrim(provider) = '';

-- Index for draft_task_id ownership verification (GET /jobs/:id + POST /jobs draft_final)
CREATE INDEX IF NOT EXISTS jobs_user_provider_task_idx
  ON public.jobs (user_id, provider_task_id)
  WHERE provider_task_id IS NOT NULL;

-- Index for stuck sending retry queries (BeatAPI only)
CREATE INDEX IF NOT EXISTS jobs_sending_provider_idx
  ON public.jobs (status, provider, status_at, created_at)
  WHERE status = 'sending';

-- 3. Drop legacy CHECK constraints targeting mode/resolution/aspect_ratio/seconds/provider/params_json
--    NOTE: PostgreSQL POSIX ERE uses \y (NOT \b) for word boundaries.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conname, pg_get_constraintdef(oid) AS def
    FROM pg_constraint
    WHERE conrelid = 'public.jobs'::regclass
      AND contype = 'c'
      AND (
        pg_get_constraintdef(oid) ~* '\y(mode|resolution|aspect_ratio|seconds|provider|params_json)\y'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END
$$;

-- 4. Allow NULL on aspect_ratio/mode/generate_audio and re-add CHECK constraints matching all 34 worker adapters
ALTER TABLE public.jobs
  ALTER COLUMN aspect_ratio DROP NOT NULL,
  ALTER COLUMN mode DROP NOT NULL,
  ALTER COLUMN generate_audio DROP NOT NULL;

ALTER TABLE public.jobs
  ADD CONSTRAINT jobs_mode_check CHECK (
    mode IS NULL OR mode IN (
      't2v', 'i2v', 'frames', 'first_last', 'reference',
      'edit', 'extend', 'multi_shots', 'draft_final', 'scenes'
    )
  ),
  ADD CONSTRAINT jobs_resolution_check CHECK (
    resolution IN ('480p', '720p', '768p', '1080p', '2K', '4K', 'std', 'pro')
  ),
  ADD CONSTRAINT jobs_aspect_ratio_check CHECK (
    aspect_ratio IS NULL OR aspect_ratio IN (
      '16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '3:2', '2:3', 'adaptive', 'auto'
    )
  ),
  ADD CONSTRAINT jobs_provider_check CHECK (
    provider IS NULL OR provider IN ('beatapi', 'piapi')
  ),
  ADD CONSTRAINT jobs_seconds_check CHECK (
    seconds BETWEEN 1 AND 300
  ),
  ADD CONSTRAINT jobs_params_json_object_check CHECK (
    jsonb_typeof(params_json) = 'object'
  ),
  ADD CONSTRAINT jobs_cost_positive_check CHECK (
    cost IS NULL OR cost > 0
  ),
  ADD CONSTRAINT jobs_actual_usd_check CHECK (
    actual_usd IS NULL OR actual_usd >= 0
  ),
  ADD CONSTRAINT jobs_actual_billable_seconds_check CHECK (
    actual_billable_seconds IS NULL OR actual_billable_seconds > 0
  ),
  ADD CONSTRAINT jobs_refunded_credits_check CHECK (
    refunded_credits >= 0
  );

-- 4b. Allow 'job_usage_refund' on public.ledger and enforce at most one usage refund per job
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'public.ledger'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ~* '\yreason\y'
  LOOP
    EXECUTE format('ALTER TABLE public.ledger DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END
$$;

ALTER TABLE public.ledger
  ADD CONSTRAINT ledger_reason_check CHECK (
    reason IN ('topup', 'job_debit', 'job_refund', 'job_usage_refund')
  );

CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_usage_refund_per_job_idx
  ON public.ledger (job_id)
  WHERE reason = 'job_usage_refund';

-- 5. Drop ALL prior create_job overloads to eliminate PostgREST overload ambiguity
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'create_job'
  LOOP
    EXECUTE format('DROP FUNCTION %s', r.sig);
  END LOOP;
END
$$;

-- 6. New create_job RPC (worker-computed cost, atomic debit + debit ledger row, strict idempotency, service_role only)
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
  p_generate_audio boolean,
  p_cost integer,
  p_model text,
  p_provider text,
  p_params_json jsonb DEFAULT '{}'::jsonb,
  p_estimated_usd numeric DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_existing public.jobs%ROWTYPE;
  v_new_id uuid;
  v_params jsonb := COALESCE(p_params_json, '{}'::jsonb);
  v_prompt text := COALESCE(p_prompt, '');
BEGIN
  -- Reject missing / non-positive credit cost
  IF p_cost IS NULL OR p_cost <= 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;

  IF p_user IS NULL OR p_key IS NULL OR btrim(p_key) = '' THEN
    RAISE EXCEPTION 'input';
  END IF;

  IF p_model IS NULL OR btrim(p_model) = '' THEN
    RAISE EXCEPTION 'input';
  END IF;

  IF p_provider IS NULL OR p_provider NOT IN ('beatapi', 'piapi') THEN
    RAISE EXCEPTION 'input';
  END IF;

  IF jsonb_typeof(v_params) <> 'object' THEN
    RAISE EXCEPTION 'input';
  END IF;

  IF p_estimated_usd IS NOT NULL AND p_estimated_usd <= 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;

  -- Serialize concurrent requests sharing (user_id, idem_key)
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_key, 0));

  SELECT *
    INTO v_existing
  FROM public.jobs
  WHERE user_id = p_user
    AND idem_key = p_key
  LIMIT 1;

  IF FOUND THEN
    IF v_existing.model IS DISTINCT FROM p_model
       OR v_existing.provider IS DISTINCT FROM p_provider
       OR COALESCE(v_existing.prompt, '') IS DISTINCT FROM v_prompt
       OR v_existing.seconds IS DISTINCT FROM p_seconds
       OR v_existing.resolution IS DISTINCT FROM p_res
       OR v_existing.mode IS DISTINCT FROM p_mode
       OR v_existing.aspect_ratio IS DISTINCT FROM p_aspect_ratio
       OR v_existing.start_image_key IS DISTINCT FROM p_start_image_key
       OR v_existing.end_image_key IS DISTINCT FROM p_end_image_key
       OR v_existing.generate_audio IS DISTINCT FROM p_generate_audio
       OR COALESCE(v_existing.params_json, '{}'::jsonb) IS DISTINCT FROM v_params
       OR v_existing.cost IS DISTINCT FROM p_cost THEN
      RAISE EXCEPTION 'key_reused';
    END IF;
    -- Exact duplicate retry: return existing job ID without double-charging
    RETURN v_existing.id;
  END IF;

  -- Atomic debit (RECONCILE: verify live public.wallets columns/constraints before running)
  UPDATE public.wallets
     SET balance = balance - p_cost
   WHERE user_id = p_user
     AND balance >= p_cost;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_balance';
  END IF;

  INSERT INTO public.jobs (
    user_id,
    idem_key,
    prompt,
    seconds,
    resolution,
    mode,
    aspect_ratio,
    start_image_key,
    end_image_key,
    generate_audio,
    cost,
    model,
    provider,
    params_json,
    estimated_usd,
    status,
    status_at,
    created_at
  )
  VALUES (
    p_user,
    p_key,
    v_prompt,
    p_seconds,
    p_res,
    p_mode,
    p_aspect_ratio,
    p_start_image_key,
    p_end_image_key,
    p_generate_audio,
    p_cost,
    p_model,
    p_provider,
    v_params,
    p_estimated_usd,
    'queued',
    now(),
    now()
  )
  RETURNING id INTO v_new_id;

  -- Ledger debit entry (RECONCILE: verify live public.ledger columns, sign convention & reason check values)
  INSERT INTO public.ledger (
    user_id,
    job_id,
    amount,
    reason
  )
  VALUES (
    p_user,
    v_new_id,
    -p_cost,
    'job_debit'
  );

  RETURN v_new_id;
END;
$$;

REVOKE ALL ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric
) TO service_role;

-- 7. Update claim_running_batch to return model, provider, params_json
--    (RECONCILE: inspect live claim_running_batch() output first — preserve any extra columns,
--     status filters, or polling interval your live function uses.)
DROP FUNCTION IF EXISTS public.claim_running_batch(integer);

CREATE OR REPLACE FUNCTION public.claim_running_batch(p_limit integer DEFAULT 4)
RETURNS TABLE (
  id uuid,
  user_id uuid,
  prompt text,
  seconds integer,
  resolution text,
  provider_task_id text,
  mode text,
  aspect_ratio text,
  start_image_key text,
  end_image_key text,
  generate_audio boolean,
  created_at timestamptz,
  model text,
  provider text,
  params_json jsonb,
  cost integer,
  estimated_usd numeric(10, 4)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT j.id
    FROM public.jobs j
    WHERE j.status = 'running'
      AND j.provider_task_id IS NOT NULL
      AND (j.last_checked_at IS NULL OR j.last_checked_at < now() - interval '20 seconds')
    ORDER BY j.last_checked_at ASC NULLS FIRST
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 4), 20))
    FOR UPDATE SKIP LOCKED
  ),
  updated AS (
    UPDATE public.jobs j
       SET last_checked_at = now()
      FROM picked
     WHERE j.id = picked.id
    RETURNING j.*
  )
  SELECT
    u.id,
    u.user_id,
    u.prompt,
    u.seconds,
    u.resolution,
    u.provider_task_id,
    u.mode,
    u.aspect_ratio,
    u.start_image_key,
    u.end_image_key,
    u.generate_audio,
    u.created_at,
    u.model,
    u.provider,
    u.params_json,
    u.cost,
    u.estimated_usd
  FROM updated u;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_running_batch(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_running_batch(integer) TO service_role;

-- 8. Guarded idempotent fail_job (never double-refunds on repeated/concurrent calls; writes refund ledger row)
--    RECONCILE: inspect live fail_job() first — preserve any extra columns (e.g. error_code, updated_at),
--    refund ledger schema, or void return type if callers depend on it.
--    Note: DROP is required when changing return type from void -> boolean (otherwise Postgres raises 42P13).
DROP FUNCTION IF EXISTS public.fail_job(uuid);

CREATE OR REPLACE FUNCTION public.fail_job(p_job uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job public.jobs%ROWTYPE;
BEGIN
  SELECT *
    INTO v_job
  FROM public.jobs
  WHERE id = p_job
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  -- Strictly transition only from active non-terminal states
  IF v_job.status NOT IN ('queued', 'sending', 'running') THEN
    RETURN false;
  END IF;

  UPDATE public.jobs
     SET status = 'failed',
         status_at = now()
   WHERE id = v_job.id;

  IF COALESCE(v_job.cost, 0) > 0 THEN
    -- RECONCILE: verify live public.wallets columns/constraints
    UPDATE public.wallets
       SET balance = balance + v_job.cost
     WHERE user_id = v_job.user_id;

    -- Ledger refund entry (RECONCILE: verify live public.ledger columns, sign convention & reason check values)
    INSERT INTO public.ledger (
      user_id,
      job_id,
      amount,
      reason
    )
    VALUES (
      v_job.user_id,
      v_job.id,
      v_job.cost,
      'job_refund'
    );
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.fail_job(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_job(uuid) TO service_role;

-- 9. Guarded idempotent finish_job (never finishes twice or overwrites failed/refunded job)
--    RECONCILE: inspect live finish_job() first — preserve any extra columns, triggers, or return type.
--    Note: DROP is required when changing return type from void -> boolean (otherwise Postgres raises 42P13).
DROP FUNCTION IF EXISTS public.finish_job(uuid, text);

CREATE OR REPLACE FUNCTION public.finish_job(p_job uuid, p_video_key text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job public.jobs%ROWTYPE;
BEGIN
  IF p_video_key IS NULL OR btrim(p_video_key) = '' THEN
    RAISE EXCEPTION 'input';
  END IF;

  SELECT *
    INTO v_job
  FROM public.jobs
  WHERE id = p_job
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF v_job.status <> 'running' THEN
    RETURN false;
  END IF;

  UPDATE public.jobs
     SET status = 'done',
         video_key = p_video_key,
         status_at = now()
   WHERE id = v_job.id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.finish_job(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_job(uuid, text) TO service_role;

-- 10. Opt-in idempotent usage reconciliation RPC (called only when ENABLE_USAGE_RECONCILIATION=true)
DROP FUNCTION IF EXISTS public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean);

CREATE OR REPLACE FUNCTION public.reconcile_job_usage(
  p_job uuid,
  p_actual_usd numeric,
  p_billable_seconds numeric DEFAULT NULL,
  p_refund_credits integer DEFAULT 0,
  p_undercharged boolean DEFAULT false
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_job public.jobs%ROWTYPE;
  v_applied integer := 0;
  v_req_refund integer := GREATEST(0, COALESCE(p_refund_credits, 0));
BEGIN
  IF p_actual_usd IS NOT NULL AND p_actual_usd < 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;
  IF p_billable_seconds IS NOT NULL AND p_billable_seconds <= 0 THEN
    RAISE EXCEPTION 'input';
  END IF;
  IF p_refund_credits IS NOT NULL AND p_refund_credits < 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;

  SELECT *
    INTO v_job
  FROM public.jobs
  WHERE id = p_job
  FOR UPDATE;

  IF NOT FOUND OR v_job.status <> 'done' THEN
    RETURN 0;
  END IF;

  IF v_req_refund > 0
     AND COALESCE(v_job.cost, 0) > 1
     AND COALESCE(v_job.refunded_credits, 0) = 0
     AND NOT EXISTS (
       SELECT 1 FROM public.ledger
       WHERE job_id = v_job.id AND reason = 'job_usage_refund'
     ) THEN
    v_applied := LEAST(v_req_refund, v_job.cost - 1);
    IF v_applied > 0 THEN
      -- RECONCILE: verify live public.wallets columns/constraints
      UPDATE public.wallets
         SET balance = balance + v_applied
       WHERE user_id = v_job.user_id;

      INSERT INTO public.ledger (user_id, job_id, amount, reason)
      VALUES (v_job.user_id, v_job.id, v_applied, 'job_usage_refund');
    END IF;
  END IF;

  UPDATE public.jobs
     SET actual_usd = COALESCE(actual_usd, p_actual_usd),
         actual_billable_seconds = COALESCE(actual_billable_seconds, p_billable_seconds),
         refunded_credits = refunded_credits + v_applied,
         review_reason = CASE
           WHEN p_undercharged THEN COALESCE(review_reason, 'undercharged_usage')
           ELSE review_reason
         END
   WHERE id = v_job.id;

  RETURN v_applied;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean) TO service_role;

COMMIT;
