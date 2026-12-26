-- =============================================================================
-- Live Database Upgrade: supabase/live_upgrade.sql
--
-- Tailored specifically to the inspected live Supabase schema (public.*):
--   - public.ledger uses (id, user_id, delta, balance_after, reason, ref)
--     with UNIQUE (reason, ref) and reason IN ('topup','job','refund','admin')
--   - public.orders uses (id, user_id, amount_bdt, credit, status, trx_id)
--     with 1 BDT = 1,000 credits (matches CREDITS_PER_USD 120,000..500,000)
--   - public.wallets uses (user_id, balance bigint) with no updated_at column
--   - public.jobs uses cost bigint, already has model/provider/params_json/estimated_usd
--
-- SAFE TO RUN ON THE LIVE SUPABASE DATABASE (idempotent, zero data loss):
--   - Does NOT drop tables, columns, user data, or either existing create_job overload.
--   - Does NOT touch public.budget (daily spend cap awaits your chosen BDT limit).
--   - Does NOT touch public.rates, public.showcase, or public.admin_adjust.
--   - All RPCs run SECURITY DEFINER with SET search_path TO '' and service_role-only EXECUTE.
--
-- FOLLOW-UP (only AFTER ENABLE_MULTI_MODEL_RPC=true is live and verified):
--   DROP FUNCTION IF EXISTS public.create_job(uuid, text, text, integer, text, text, text, text, text, boolean);
-- =============================================================================

BEGIN;

-- 0. Pre-flight guard: abort cleanly if run against any other database schema
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ledger' AND column_name = 'delta'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ledger' AND column_name = 'balance_after'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ledger' AND column_name = 'ref'
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: public.ledger does not match the inspected live schema (delta, balance_after, ref)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'amount_bdt'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'orders' AND column_name = 'credit'
  ) THEN
    RAISE EXCEPTION 'Pre-flight failed: public.orders does not match the inspected live schema (amount_bdt, credit)';
  END IF;

  IF to_regclass('public.topups') IS NULL
     OR to_regclass('public.wallets') IS NULL
     OR to_regclass('public.jobs') IS NULL
     OR to_regclass('public.job_hits') IS NULL
     OR to_regclass('public.topup_hits') IS NULL
     OR to_regclass('public.payment_reviews') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: required live table is missing in public schema';
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 1. Optional usage reconciliation columns on public.jobs (opt-in via worker flag)
-- -----------------------------------------------------------------------------
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS actual_usd numeric(10, 4),
  ADD COLUMN IF NOT EXISTS actual_billable_seconds numeric(10, 2),
  ADD COLUMN IF NOT EXISTS refunded_credits bigint NOT NULL DEFAULT 0;

ALTER TABLE public.jobs
  DROP CONSTRAINT IF EXISTS jobs_actual_usd_check,
  DROP CONSTRAINT IF EXISTS jobs_actual_billable_seconds_check,
  DROP CONSTRAINT IF EXISTS jobs_refunded_credits_check;

ALTER TABLE public.jobs
  ADD CONSTRAINT jobs_actual_usd_check CHECK (actual_usd IS NULL OR actual_usd >= 0),
  ADD CONSTRAINT jobs_actual_billable_seconds_check CHECK (actual_billable_seconds IS NULL OR actual_billable_seconds > 0),
  ADD CONSTRAINT jobs_refunded_credits_check CHECK (refunded_credits >= 0);

-- -----------------------------------------------------------------------------
-- 2. Extend public.ledger reason CHECK to allow 'usage_refund'
--    (Existing UNIQUE (reason, ref) enforces at most one usage_refund per job_id.)
-- -----------------------------------------------------------------------------
ALTER TABLE public.ledger
  DROP CONSTRAINT IF EXISTS ledger_reason_check;

ALTER TABLE public.ledger
  ADD CONSTRAINT ledger_reason_check
  CHECK (reason = ANY (ARRAY['topup'::text, 'job'::text, 'refund'::text, 'admin'::text, 'usage_refund'::text]));

-- -----------------------------------------------------------------------------
-- 3. Support failed checkout orders cleanly (required before USE_FAIL_ORDER_RPC=true)
-- -----------------------------------------------------------------------------
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS failure_reason text;

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_status_check;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_status_check
  CHECK (status = ANY (ARRAY['pending'::text, 'paid'::text, 'failed'::text]));

CREATE OR REPLACE FUNCTION public.fail_order(p_order uuid, p_reason text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_order public.orders;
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
END
$function$;

-- Harden settle_order: keep exact live signature (uuid, text, numeric),
-- add advisory lock on trx_id and explicit status <> 'pending' guard.
CREATE OR REPLACE FUNCTION public.settle_order(p_order uuid, p_trx text, p_bdt numeric)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v public.orders;
  v_trx text := upper(btrim(COALESCE(p_trx, '')));
BEGIN
  IF v_trx = '' THEN
    RAISE EXCEPTION 'bad_trx';
  END IF;

  -- Serialize concurrent webhooks carrying the same transaction ID.
  PERFORM pg_advisory_xact_lock(hashtextextended('trx:' || v_trx, 0));

  SELECT *
    INTO v
  FROM public.orders
  WHERE id = p_order
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_order';
  END IF;

  IF v.status = 'paid' THEN
    IF v.trx_id IS DISTINCT FROM v_trx THEN
      INSERT INTO public.payment_reviews(order_id, trx_id, amount, reason)
      VALUES (p_order::text, v_trx, p_bdt, 'order_already_paid')
      ON CONFLICT (trx_id, reason) DO NOTHING;
    END IF;
    RETURN false;
  END IF;

  IF v.status <> 'pending' THEN
    RAISE EXCEPTION 'order_not_pending';
  END IF;

  IF p_bdt IS DISTINCT FROM v.amount_bdt THEN
    RAISE EXCEPTION 'amount_mismatch';
  END IF;

  PERFORM public.add_credit(v.user_id, v_trx, v.credit);

  UPDATE public.orders
     SET status = 'paid',
         trx_id = v_trx
   WHERE id = p_order;

  RETURN true;
END
$function$;

-- -----------------------------------------------------------------------------
-- 4. Upgrade claim_running_batch:
--    - filter provider_task_id IS NOT NULL
--    - add 20-second polling cooldown so cron cannot hammer provider APIs
--    - return cost & estimated_usd for usage reconciliation / undercharge detection
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.claim_running_batch(integer);

CREATE OR REPLACE FUNCTION public.claim_running_batch(p_limit integer DEFAULT 4)
RETURNS TABLE(
  id uuid,
  user_id uuid,
  prompt text,
  seconds integer,
  resolution text,
  provider_task_id text,
  model text,
  provider text,
  params_json jsonb,
  cost bigint,
  estimated_usd numeric
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH picked AS (
    SELECT j.id
    FROM public.jobs j
    WHERE j.status = 'running'
      AND j.provider_task_id IS NOT NULL
      AND (j.last_checked_at IS NULL OR j.last_checked_at < now() - interval '20 seconds')
    ORDER BY j.last_checked_at ASC NULLS FIRST
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 4), 10))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.jobs j
     SET last_checked_at = now()
    FROM picked
   WHERE j.id = picked.id
  RETURNING
    j.id,
    j.user_id,
    j.prompt,
    j.seconds,
    j.resolution,
    j.provider_task_id,
    j.model,
    j.provider,
    j.params_json,
    j.cost,
    j.estimated_usd;
$function$;

-- -----------------------------------------------------------------------------
-- 5. Add reconcile_job_usage matching live ledger(delta, balance_after, reason, ref)
--    (Invoked by worker only when ENABLE_USAGE_RECONCILIATION=true)
-- -----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.reconcile_job_usage(uuid, numeric, numeric, bigint, boolean);

CREATE OR REPLACE FUNCTION public.reconcile_job_usage(
  p_job uuid,
  p_actual_usd numeric,
  p_billable_seconds numeric DEFAULT NULL,
  p_refund_credits bigint DEFAULT 0,
  p_undercharged boolean DEFAULT false
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_job public.jobs;
  v_bal bigint;
  v_applied bigint := 0;
  v_req_refund bigint := GREATEST(0::bigint, COALESCE(p_refund_credits, 0::bigint));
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

  -- Strictly idempotent: at most one 'usage_refund' ledger row per completed job,
  -- capped at cost - 1 so a completed job always costs >= 1 credit.
  IF v_req_refund > 0
     AND COALESCE(v_job.cost, 0) > 1
     AND COALESCE(v_job.refunded_credits, 0) = 0
     AND NOT EXISTS (
       SELECT 1
       FROM public.ledger
       WHERE reason = 'usage_refund'
         AND ref = v_job.id::text
     ) THEN
    v_applied := LEAST(v_req_refund, v_job.cost - 1);
    IF v_applied > 0 THEN
      UPDATE public.wallets
         SET balance = balance + v_applied
       WHERE user_id = v_job.user_id
       RETURNING balance INTO v_bal;

      INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
      VALUES (v_job.user_id, v_applied, v_bal, 'usage_refund', v_job.id::text);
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
END
$function$;

-- -----------------------------------------------------------------------------
-- 6. Harden search_path on hit_job_create and hit_topup (same exact limits)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.hit_job_create(p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_count integer;
BEGIN
  DELETE FROM public.job_hits WHERE at < now() - interval '5 minutes';

  SELECT count(*) INTO v_count
  FROM public.job_hits
  WHERE user_id = p_user AND at > now() - interval '60 seconds';

  IF v_count >= 10 THEN
    RETURN false;
  END IF;

  INSERT INTO public.job_hits (user_id, at) VALUES (p_user, now());
  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION public.hit_topup(p_user uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(p_user::text));
  DELETE FROM public.topup_hits WHERE user_id = p_user AND at < now() - interval '10 minutes';
  IF (SELECT count(*) FROM public.topup_hits WHERE user_id = p_user) >= 3 THEN
    RETURN false;
  END IF;
  INSERT INTO public.topup_hits(user_id) VALUES (p_user);
  RETURN true;
END
$function$;

-- -----------------------------------------------------------------------------
-- 7. Remove exact duplicate standalone indexes & redundant NOT VALID checks
--    (All backing UNIQUE constraints and stricter validated checks remain intact.)
-- -----------------------------------------------------------------------------
DROP INDEX IF EXISTS public.jobs_user_idem_key_uidx;
DROP INDEX IF EXISTS public.orders_trx_id_uidx;
DROP INDEX IF EXISTS public.payment_reviews_trx_reason_uidx;

ALTER TABLE public.jobs
  DROP CONSTRAINT IF EXISTS jobs_cost_non_negative;

ALTER TABLE public.wallets
  DROP CONSTRAINT IF EXISTS wallets_balance_non_negative;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.orders'::regclass
      AND conname = 'orders_amount_bdt_bounds'
      AND NOT convalidated
  ) THEN
    IF NOT EXISTS (SELECT 1 FROM public.orders WHERE amount_bdt < 50 OR amount_bdt > 50000) THEN
      ALTER TABLE public.orders VALIDATE CONSTRAINT orders_amount_bdt_bounds;
    ELSE
      RAISE NOTICE 'Skipped VALIDATE orders_amount_bdt_bounds: existing row outside 50..50000';
    END IF;
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 8. Enforce service_role-only EXECUTE on all modified/created RPCs
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.fail_order(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.settle_order(uuid, text, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_running_batch(integer) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, bigint, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hit_job_create(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hit_topup(uuid) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.fail_order(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.settle_order(uuid, text, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_running_batch(integer) TO service_role;
GRANT EXECUTE ON FUNCTION public.reconcile_job_usage(uuid, numeric, numeric, bigint, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.hit_job_create(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.hit_topup(uuid) TO service_role;

COMMIT;
