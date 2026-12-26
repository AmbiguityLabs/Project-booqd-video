-- =============================================================================
-- Baseline Schema & Payment-Safe RPCs: supabase/schema.sql
--
-- Complete PostgreSQL / Supabase schema matching every table and RPC invoked by
-- worker/index.ts, worker/core/payments.ts, worker/core/beatapi-platform.ts,
-- and worker/core/beatapi-extras.ts.
--
-- WARNING — DO NOT RUN ON THE EXISTING LIVE SUPABASE DATABASE:
--   The live database already has its own schema and applied fix migration
--   (`flag_double_payment_and_harden_grants`, including `job_hits`,
--   `stamp_job_status`, and hardened `settle_order`). Do NOT execute this file
--   against that database; use it strictly for fresh staging/local PGlite tests.
--
-- NOTE FOR EXISTING PRODUCTION DATABASES:
--   Do NOT run this file blindly over a live database that already has tables.
--   Instead, compare your live schema (using the read-only queries at the top
--   of supabase/migrations/20261224_multi_model_billing.sql) against this file
--   and follow supabase/CUTOVER.md.
--
-- SECURITY MODEL:
--   - RLS is enabled on every table with default-deny for anon/authenticated.
--   - All mutations and privileged reads execute exclusively via service_role.
--   - All RPC functions run SECURITY DEFINER with fixed search_path and are
--     granted EXECUTE to service_role ONLY.
--   - Ledger invariants (one topup/order, one debit/job, one refund/job) are
--     enforced by unique partial indexes plus FOR UPDATE row locks.
-- =============================================================================

BEGIN;

-- 0. Ensure Supabase roles exist (no-op on hosted Supabase; useful in local Postgres/PGlite)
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

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

-- Note: on hosted Supabase you may optionally add REFERENCES auth.users(id) on user_id columns.
CREATE TABLE IF NOT EXISTS public.wallets (
  user_id uuid PRIMARY KEY,
  balance integer NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  bdt integer NOT NULL CHECK (bdt BETWEEN 50 AND 50000),
  -- Server-derived credits locked at order creation time (never trusted from webhook payload alone).
  credits integer NOT NULL CHECK (credits > 0),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'failed')),
  trx_id text UNIQUE CHECK (trx_id IS NULL OR length(btrim(trx_id)) > 0),
  failure_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  CONSTRAINT orders_paid_requires_trx_and_settled_at CHECK (
    (status = 'paid' AND trx_id IS NOT NULL AND settled_at IS NOT NULL) OR status <> 'paid'
  )
);

CREATE INDEX IF NOT EXISTS orders_user_created_idx
  ON public.orders (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.payment_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid REFERENCES public.orders(id),
  trx_id text,
  amount integer,
  reason text NOT NULL CHECK (length(btrim(reason)) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trx_id, reason)
);

CREATE TABLE IF NOT EXISTS public.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  idem_key text NOT NULL,
  prompt text NOT NULL DEFAULT '',
  seconds integer NOT NULL CHECK (seconds BETWEEN 1 AND 300),
  resolution text NOT NULL CHECK (resolution IN ('480p', '720p', '768p', '1080p', '2K', '4K', 'std', 'pro')),
  mode text CHECK (
    mode IS NULL OR mode IN (
      't2v', 'i2v', 'frames', 'first_last', 'reference',
      'edit', 'extend', 'multi_shots', 'draft_final', 'scenes'
    )
  ),
  aspect_ratio text CHECK (
    aspect_ratio IS NULL OR aspect_ratio IN (
      '16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '3:2', '2:3', 'adaptive', 'auto'
    )
  ),
  start_image_key text,
  end_image_key text,
  generate_audio boolean,
  cost integer CHECK (cost IS NULL OR cost > 0),
  model text,
  provider text CHECK (provider IS NULL OR provider IN ('beatapi', 'piapi')),
  params_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params_json) = 'object'),
  estimated_usd numeric(10, 4) CHECK (estimated_usd IS NULL OR estimated_usd > 0),
  actual_usd numeric(10, 4) CHECK (actual_usd IS NULL OR actual_usd >= 0),
  actual_billable_seconds numeric(10, 2) CHECK (actual_billable_seconds IS NULL OR actual_billable_seconds > 0),
  refunded_credits integer NOT NULL DEFAULT 0 CHECK (refunded_credits >= 0),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sending', 'running', 'done', 'failed')),
  status_at timestamptz NOT NULL DEFAULT now(),
  last_checked_at timestamptz,
  provider_task_id text CHECK (provider_task_id IS NULL OR length(provider_task_id) > 0),
  video_key text,
  review_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idem_key)
);

CREATE INDEX IF NOT EXISTS jobs_user_provider_task_idx
  ON public.jobs (user_id, provider_task_id)
  WHERE provider_task_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS jobs_sending_provider_idx
  ON public.jobs (status, provider, status_at, created_at)
  WHERE status = 'sending';

CREATE INDEX IF NOT EXISTS jobs_running_poll_idx
  ON public.jobs (status, last_checked_at ASC NULLS FIRST)
  WHERE status = 'running' AND provider_task_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  job_id uuid REFERENCES public.jobs(id),
  order_id uuid REFERENCES public.orders(id),
  amount integer NOT NULL CHECK (amount <> 0),
  reason text NOT NULL CHECK (reason IN ('topup', 'job_debit', 'job_refund', 'job_usage_refund')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ledger_reason_sign_ref_check CHECK (
    (reason = 'topup' AND amount > 0 AND order_id IS NOT NULL AND job_id IS NULL) OR
    (reason = 'job_debit' AND amount < 0 AND job_id IS NOT NULL AND order_id IS NULL) OR
    (reason = 'job_refund' AND amount > 0 AND job_id IS NOT NULL AND order_id IS NULL) OR
    (reason = 'job_usage_refund' AND amount > 0 AND job_id IS NOT NULL AND order_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_topup_per_order_idx
  ON public.ledger (order_id)
  WHERE reason = 'topup';

CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_debit_per_job_idx
  ON public.ledger (job_id)
  WHERE reason = 'job_debit';

CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_refund_per_job_idx
  ON public.ledger (job_id)
  WHERE reason = 'job_refund';

CREATE UNIQUE INDEX IF NOT EXISTS ledger_one_usage_refund_per_job_idx
  ON public.ledger (job_id)
  WHERE reason = 'job_usage_refund';

CREATE TABLE IF NOT EXISTS public.rate_limits (
  user_id uuid NOT NULL,
  bucket text NOT NULL CHECK (bucket IN ('job_create', 'topup')),
  window_start timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 1 CHECK (hits > 0),
  PRIMARY KEY (user_id, bucket, window_start)
);

-- Owner binding table for future per-user BeatAPI realtime session access.
-- Must be checked (user_id = caller uid) before relaxing admin-only access on /ai/realtime/sessions/:id.
CREATE TABLE IF NOT EXISTS public.realtime_sessions (
  session_id text PRIMARY KEY CHECK (session_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  user_id uuid NOT NULL,
  max_duration_seconds integer NOT NULL CHECK (max_duration_seconds IN (15, 60, 300)),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS realtime_sessions_user_idx
  ON public.realtime_sessions (user_id, created_at DESC);

-- Enable RLS (default deny) and lock direct table access to service_role only.
ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.realtime_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.wallets,
  public.orders,
  public.payment_reviews,
  public.jobs,
  public.ledger,
  public.rate_limits,
  public.realtime_sessions
FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE
  public.wallets,
  public.orders,
  public.payment_reviews,
  public.jobs,
  public.ledger,
  public.rate_limits,
  public.realtime_sessions
TO service_role;

-- -----------------------------------------------------------------------------
-- 2. Rate-limiting RPCs
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.hit_job_create(p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_window timestamptz := date_trunc('minute', now());
  v_hits integer;
  v_limit constant integer := 20;
BEGIN
  IF p_user IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.rate_limits (user_id, bucket, window_start, hits)
  VALUES (p_user, 'job_create', v_window, 1)
  ON CONFLICT (user_id, bucket, window_start)
  DO UPDATE SET hits = public.rate_limits.hits + 1
  RETURNING hits INTO v_hits;

  RETURN v_hits <= v_limit;
END;
$$;

CREATE OR REPLACE FUNCTION public.hit_topup(p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_window timestamptz := date_trunc('hour', now());
  v_hits integer;
  v_limit constant integer := 10;
BEGIN
  IF p_user IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.rate_limits (user_id, bucket, window_start, hits)
  VALUES (p_user, 'topup', v_window, 1)
  ON CONFLICT (user_id, bucket, window_start)
  DO UPDATE SET hits = public.rate_limits.hits + 1
  RETURNING hits INTO v_hits;

  RETURN v_hits <= v_limit;
END;
$$;

-- -----------------------------------------------------------------------------
-- 3. Payment RPCs (create_order, settle_order, fail_order)
-- -----------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.create_order(p_user uuid, p_bdt integer)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order_id uuid;
  -- Adjust this multiplier to match your live BDT-to-credits rate before going live.
  v_credits integer := p_bdt;
BEGIN
  IF p_user IS NULL OR p_bdt IS NULL OR p_bdt < 50 OR p_bdt > 50000 THEN
    RAISE EXCEPTION 'amount';
  END IF;

  INSERT INTO public.orders (user_id, bdt, credits, status)
  VALUES (p_user, p_bdt, v_credits, 'pending')
  RETURNING id INTO v_order_id;

  RETURN v_order_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.settle_order(p_order uuid, p_trx text, p_bdt integer)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_trx text := btrim(COALESCE(p_trx, ''));
  v_order public.orders%ROWTYPE;
BEGIN
  IF p_order IS NULL OR v_trx = '' OR p_bdt IS NULL OR p_bdt < 50 OR p_bdt > 50000 THEN
    RAISE EXCEPTION 'invalid_fields';
  END IF;

  -- Serialize concurrent webhooks carrying the same transaction ID.
  PERFORM pg_advisory_xact_lock(hashtextextended('trx:' || v_trx, 0));

  SELECT *
    INTO v_order
  FROM public.orders
  WHERE id = p_order
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'order_not_found';
  END IF;

  IF v_order.bdt <> p_bdt THEN
    RAISE EXCEPTION 'amount_mismatch';
  END IF;

  IF v_order.status = 'paid' THEN
    IF v_order.trx_id = v_trx THEN
      -- Safe idempotent duplicate webhook delivery.
      RETURN false;
    END IF;
    RAISE EXCEPTION 'order_already_paid';
  END IF;

  IF v_order.status <> 'pending' THEN
    RAISE EXCEPTION 'order_not_pending';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.orders
    WHERE trx_id = v_trx
      AND id <> v_order.id
  ) THEN
    RAISE EXCEPTION 'trx_already_used';
  END IF;

  UPDATE public.orders
     SET status = 'paid',
         trx_id = v_trx,
         settled_at = now()
   WHERE id = v_order.id;

  INSERT INTO public.wallets (user_id, balance, updated_at)
  VALUES (v_order.user_id, v_order.credits, now())
  ON CONFLICT (user_id)
  DO UPDATE SET
    balance = public.wallets.balance + EXCLUDED.balance,
    updated_at = now();

  INSERT INTO public.ledger (user_id, order_id, amount, reason)
  VALUES (v_order.user_id, v_order.id, v_order.credits, 'topup');

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_order(p_order uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_order public.orders%ROWTYPE;
BEGIN
  IF p_order IS NULL THEN
    RETURN false;
  END IF;

  SELECT *
    INTO v_order
  FROM public.orders
  WHERE id = p_order
  FOR UPDATE;

  IF NOT FOUND OR v_order.status <> 'pending' THEN
    RETURN false;
  END IF;

  UPDATE public.orders
     SET status = 'failed',
         failure_reason = left(COALESCE(NULLIF(btrim(p_reason), ''), 'failed'), 128)
   WHERE id = v_order.id;

  RETURN true;
END;
$$;

-- -----------------------------------------------------------------------------
-- 4. Job Lifecycle & Billing RPCs
-- -----------------------------------------------------------------------------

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
    RETURN v_existing.id;
  END IF;

  UPDATE public.wallets
     SET balance = balance - p_cost,
         updated_at = now()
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

  INSERT INTO public.ledger (user_id, job_id, amount, reason)
  VALUES (p_user, v_new_id, -p_cost, 'job_debit');

  RETURN v_new_id;
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_job(p_job uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_job IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.jobs
     SET status = 'sending',
         status_at = now()
   WHERE id = p_job
     AND status = 'queued';

  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_task(p_job uuid, p_task text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_task text := btrim(COALESCE(p_task, ''));
BEGIN
  IF p_job IS NULL OR v_task = '' THEN
    RAISE EXCEPTION 'input';
  END IF;

  UPDATE public.jobs
     SET status = 'running',
         provider_task_id = v_task,
         status_at = now()
   WHERE id = p_job
     AND status = 'sending';

  RETURN FOUND;
END;
$$;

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

  IF NOT FOUND OR v_job.status NOT IN ('queued', 'sending', 'running') THEN
    RETURN false;
  END IF;

  UPDATE public.jobs
     SET status = 'failed',
         status_at = now()
   WHERE id = v_job.id;

  IF COALESCE(v_job.cost, 0) > 0 THEN
    UPDATE public.wallets
       SET balance = balance + v_job.cost,
           updated_at = now()
     WHERE user_id = v_job.user_id;

    INSERT INTO public.ledger (user_id, job_id, amount, reason)
    VALUES (v_job.user_id, v_job.id, v_job.cost, 'job_refund');
  END IF;

  RETURN true;
END;
$$;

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

  IF NOT FOUND OR v_job.status <> 'running' THEN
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

  -- Strictly idempotent: at most one usage refund per completed job, capped below job.cost (completed job >= 1 credit).
  IF v_req_refund > 0
     AND COALESCE(v_job.cost, 0) > 1
     AND COALESCE(v_job.refunded_credits, 0) = 0
     AND NOT EXISTS (
       SELECT 1 FROM public.ledger
       WHERE job_id = v_job.id AND reason = 'job_usage_refund'
     ) THEN
    v_applied := LEAST(v_req_refund, v_job.cost - 1);
    IF v_applied > 0 THEN
      UPDATE public.wallets
         SET balance = balance + v_applied,
             updated_at = now()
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

-- -----------------------------------------------------------------------------
-- 5. Restrict all RPC execution strictly to service_role
-- -----------------------------------------------------------------------------

REVOKE ALL ON FUNCTION public.hit_job_create(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hit_topup(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_order(uuid, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_order(uuid, text, integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_order(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric
) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_job(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_task(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_running_batch(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_job(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_job(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.hit_job_create(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.hit_topup(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_order(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_order(uuid, text, integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_order(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric
) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_job(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_task(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_running_batch(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_job(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_job(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean) TO service_role;

COMMIT;
