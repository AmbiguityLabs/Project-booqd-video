-- =============================================================================
-- Migration: 20261224_multi_model_billing.sql
-- STATUS: TEMPLATE — DO NOT RUN WITHOUT RECONCILING AGAINST LIVE DB FIRST.
--
-- Why this is a template:
--   Live Supabase credentials were not available in the build environment.
--   Before executing, run the read-only inspection queries below in Supabase
--   SQL Editor and verify:
--     1. The exact live table & column storing user credits/balance
--        (placeholder below: public.wallets(user_id, balance)).
--     2. The exact live columns returned by claim_running_batch().
--     3. The exact live fail_job() / finish_job() ledger & status rules
--        (e.g. if your live DB inserts into a credit_ledger/transactions table).
--     4. Exact existing constraint names & legacy create_job overload args.
--     5. Any existing rows in public.jobs that predate model/provider columns.
--
-- READ-ONLY LIVE INSPECTION QUERIES (run first):
--   SELECT proname, pg_get_function_identity_arguments(p.oid) AS args,
--          pg_get_functiondef(p.oid) AS def
--   FROM pg_proc p
--   JOIN pg_namespace n ON n.oid = p.pronamespace
--   WHERE n.nspname = 'public'
--     AND p.proname IN ('create_job', 'claim_running_batch', 'fail_job', 'finish_job', 'claim_job', 'set_task');
--
--   SELECT column_name, data_type, is_nullable, column_default
--   FROM information_schema.columns
--   WHERE table_schema = 'public' AND table_name = 'jobs'
--   ORDER BY ordinal_position;
--
--   SELECT conname, pg_get_constraintdef(oid) AS def
--   FROM pg_constraint
--   WHERE conrelid = 'public.jobs'::regclass AND contype = 'c';
-- =============================================================================

BEGIN;

-- 1. Add multi-model billing & routing columns to public.jobs
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS model text,
  ADD COLUMN IF NOT EXISTS provider text,
  ADD COLUMN IF NOT EXISTS params_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS estimated_usd numeric(10, 4);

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

-- 3. Drop legacy CHECK constraints targeting mode/resolution/aspect_ratio/seconds/provider
--    (Inspect pg_constraint first if you want explicit DROP CONSTRAINT names instead.)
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
        pg_get_constraintdef(oid) ~* '\b(mode|resolution|aspect_ratio|seconds|provider|params_json)\b'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.jobs DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END
$$;

-- 4. Re-add CHECK constraints matching all 34 worker adapters exactly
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
  );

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

-- 6. New create_job RPC (worker-computed cost, atomic debit, strict idempotency, service_role only)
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

  -- Serialize concurrent requests sharing (user_id, idempotency_key)
  PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_key, 0));

  SELECT *
    INTO v_existing
  FROM public.jobs
  WHERE user_id = p_user
    AND idempotency_key = p_key -- RECONCILE: verify live column name (idempotency_key vs key)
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

  -- Atomic debit (RECONCILE: replace table/column names with your live balance table)
  UPDATE public.wallets
     SET balance = balance - p_cost
   WHERE user_id = p_user
     AND balance >= p_cost;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_balance';
  END IF;

  INSERT INTO public.jobs (
    user_id,
    idempotency_key, -- RECONCILE: verify live column name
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

  -- RECONCILE: if your live DB records a debit row in credit_ledger/transactions, insert it here.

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
--    (RECONCILE: verify exact live return columns & polling cadence/interval.)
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
  params_json jsonb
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
    u.params_json
  FROM updated u;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_running_batch(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_running_batch(integer) TO service_role;

-- 8. Guarded idempotent fail_job (never double-refunds on repeated/concurrent calls)
--    RECONCILE: verify live balance table/column & ledger table before replacing live fail_job.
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
    -- RECONCILE: replace table/column names with your live balance table
    UPDATE public.wallets
       SET balance = balance + v_job.cost
     WHERE user_id = v_job.user_id;
    -- RECONCILE: if your live DB records a refund row in credit_ledger/transactions, insert it here.
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.fail_job(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_job(uuid) TO service_role;

-- 9. Guarded idempotent finish_job (never finishes twice or overwrites failed/refunded job)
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

COMMIT;
