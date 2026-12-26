-- =============================================================================
-- Additive Hardening Migration: 20261227_hardening_fixes.sql
--
-- Does NOT modify previous migrations (20261226_dynamic_platform.sql / live_upgrade.sql).
-- Safe to run on staging first, then live Supabase AFTER verifying with pg_get_functiondef.
--
-- Includes:
--   1. Preserve review_reason updates in stamp_generation_status() trigger
--   2. Overwrite review_reason with 'undercharged_usage' inside finish_generation()
--   3. Global daily spend cap (Asia/Dhaka) via public.daily_spend_config & public.daily_spend
--      (cap_credits starts NULL = disabled until you explicitly set your desired limit)
--   4. Partial failure refund RPC: public.fail_generation_partial(uuid, bigint)
--   5. Atomic queued-only fail RPC: public.fail_queued_generation(uuid)
--   6. Exact outbound_body persistence columns on public.generations (and public.jobs if present)
--   7. Advisory lock inside public.hit_job_create(uuid) to eliminate rate-limit race
--   8. DB-backed upload count + byte quota (public.upload_hits + public.hit_upload)
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- 0. Pre-flight guard
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.generations') IS NULL
     OR to_regclass('public.wallets') IS NULL
     OR to_regclass('public.ledger') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: required tables (generations, wallets, ledger) are missing';
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 1. Fix review_reason wiping bug in generations status trigger
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.stamp_generation_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.status_at := now();
    IF NEW.review_reason IS NOT DISTINCT FROM OLD.review_reason THEN
      NEW.review_reason := NULL;
    END IF;
  END IF;
  RETURN NEW;
END
$function$;

-- -----------------------------------------------------------------------------
-- 2. Exact outbound_body columns for safe idempotent retries
-- -----------------------------------------------------------------------------
ALTER TABLE public.generations
  ADD COLUMN IF NOT EXISTS outbound_body text;

DO $$
BEGIN
  IF to_regclass('public.jobs') IS NOT NULL THEN
    ALTER TABLE public.jobs
      ADD COLUMN IF NOT EXISTS outbound_body text;
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 3. Global Daily Spend Cap (Asia/Dhaka timezone)
--    cap_credits = NULL means no cap enforced until you set a positive limit.
--    Example to enable later: UPDATE public.daily_spend_config SET cap_credits = 5000000 WHERE id = 1;
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.daily_spend_config (
  id smallint PRIMARY KEY CHECK (id = 1),
  cap_credits bigint CHECK (cap_credits IS NULL OR cap_credits > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.daily_spend_config (id, cap_credits)
VALUES (1, NULL)
ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.daily_spend (
  day_dhaka date PRIMARY KEY,
  spent_credits bigint NOT NULL DEFAULT 0 CHECK (spent_credits >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.daily_spend_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.daily_spend ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.daily_spend_config FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.daily_spend FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.daily_spend_config TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.daily_spend TO service_role;

-- Helper: subtract refunded credits from that generation's Asia/Dhaka creation day
CREATE OR REPLACE FUNCTION public._release_daily_spend(p_created_at timestamptz, p_credits bigint)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_day date := (COALESCE(p_created_at, now()) AT TIME ZONE 'Asia/Dhaka')::date;
  v_amount bigint := GREATEST(0::bigint, COALESCE(p_credits, 0::bigint));
BEGIN
  IF v_amount <= 0 THEN
    RETURN;
  END IF;
  UPDATE public.daily_spend
     SET spent_credits = GREATEST(0::bigint, spent_credits - v_amount),
         updated_at = now()
   WHERE day_dhaka = v_day;
END
$function$;

-- -----------------------------------------------------------------------------
-- 4. Upgrade reserve_generation with transactional global daily cap (Asia/Dhaka)
--    Runs AFTER idempotency return and BEFORE wallet debit.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reserve_generation(
  p_user uuid,
  p_key text,
  p_category text,
  p_model text,
  p_provider text,
  p_params_json jsonb,
  p_cost bigint,
  p_estimated_usd numeric DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_existing public.generations;
  v_bal bigint;
  v_id uuid;
  v_params jsonb := COALESCE(p_params_json, '{}'::jsonb);
  v_day date := (now() AT TIME ZONE 'Asia/Dhaka')::date;
  v_cap bigint;
  v_spent bigint;
BEGIN
  IF p_cost IS NULL OR p_cost <= 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;
  IF COALESCE(btrim(p_model), '') = '' OR p_category NOT IN ('image', 'audio', 'text') OR p_provider <> 'beatapi' THEN
    RAISE EXCEPTION 'input';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('gen:' || p_user::text || ':' || p_key, 0));

  SELECT *
    INTO v_existing
  FROM public.generations
  WHERE user_id = p_user AND idem_key = p_key;

  IF FOUND THEN
    IF (v_existing.category, v_existing.model, v_existing.provider, v_existing.params_json, v_existing.cost)
       IS DISTINCT FROM
       (p_category, p_model, p_provider, v_params, p_cost) THEN
      RAISE EXCEPTION 'key_reused';
    END IF;
    RETURN v_existing.id;
  END IF;

  -- Global daily cap check & reserve inside the same transaction BEFORE wallet debit
  SELECT cap_credits INTO v_cap
  FROM public.daily_spend_config
  WHERE id = 1;

  INSERT INTO public.daily_spend (day_dhaka, spent_credits, updated_at)
  VALUES (v_day, 0, now())
  ON CONFLICT (day_dhaka) DO NOTHING;

  SELECT spent_credits INTO v_spent
  FROM public.daily_spend
  WHERE day_dhaka = v_day
  FOR UPDATE;

  IF v_cap IS NOT NULL AND v_spent + p_cost > v_cap THEN
    RAISE EXCEPTION 'daily_cap';
  END IF;

  UPDATE public.wallets
     SET balance = balance - p_cost
   WHERE user_id = p_user AND balance >= p_cost
   RETURNING balance INTO v_bal;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_balance';
  END IF;

  UPDATE public.daily_spend
     SET spent_credits = spent_credits + p_cost,
         updated_at = now()
   WHERE day_dhaka = v_day;

  INSERT INTO public.generations (
    user_id, idem_key, category, model, provider, params_json, status, cost, estimated_usd
  )
  VALUES (
    p_user, p_key, p_category, p_model, p_provider, v_params, 'queued', p_cost, p_estimated_usd
  )
  RETURNING id INTO v_id;

  INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
  VALUES (p_user, -p_cost, v_bal, 'generation', v_id::text);

  RETURN v_id;
END
$function$;

-- -----------------------------------------------------------------------------
-- 5. Upgrade finish_generation:
--    - Set review_reason = 'undercharged_usage' directly (no COALESCE swallow)
--    - Release refunded credits from that generation's Asia/Dhaka daily_spend
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finish_generation(
  p_gen uuid,
  p_output_json jsonb,
  p_output_key text DEFAULT NULL,
  p_actual_usd numeric DEFAULT NULL,
  p_refund_credits bigint DEFAULT 0,
  p_input_tokens integer DEFAULT NULL,
  p_output_tokens integer DEFAULT NULL,
  p_undercharged boolean DEFAULT false
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_gen public.generations;
  v_bal bigint;
  v_applied bigint := 0;
  v_req_refund bigint := GREATEST(0::bigint, COALESCE(p_refund_credits, 0::bigint));
BEGIN
  IF (p_actual_usd IS NOT NULL AND p_actual_usd < 0)
     OR (p_refund_credits IS NOT NULL AND p_refund_credits < 0)
     OR (p_input_tokens IS NOT NULL AND p_input_tokens < 0)
     OR (p_output_tokens IS NOT NULL AND p_output_tokens < 0) THEN
    RAISE EXCEPTION 'invalid_usage';
  END IF;

  SELECT *
    INTO v_gen
  FROM public.generations
  WHERE id = p_gen
  FOR UPDATE;

  IF NOT FOUND OR v_gen.status NOT IN ('sending', 'running') THEN
    RETURN 0;
  END IF;

  IF v_req_refund > 0
     AND COALESCE(v_gen.cost, 0) > 1
     AND COALESCE(v_gen.refunded_credits, 0) = 0
     AND NOT EXISTS (
       SELECT 1 FROM public.ledger
       WHERE reason = 'generation_usage_refund' AND ref = v_gen.id::text
     ) THEN
    v_applied := LEAST(v_req_refund, v_gen.cost - 1);
    IF v_applied > 0 THEN
      UPDATE public.wallets
         SET balance = balance + v_applied
       WHERE user_id = v_gen.user_id
       RETURNING balance INTO v_bal;

      INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
      VALUES (v_gen.user_id, v_applied, v_bal, 'generation_usage_refund', v_gen.id::text);

      PERFORM public._release_daily_spend(v_gen.created_at, v_applied);
    END IF;
  END IF;

  UPDATE public.generations
     SET status = 'done',
         output_json = COALESCE(p_output_json, '{}'::jsonb),
         output_key = COALESCE(p_output_key, output_key),
         actual_usd = COALESCE(actual_usd, p_actual_usd),
         refunded_credits = refunded_credits + v_applied,
         input_tokens = COALESCE(p_input_tokens, input_tokens),
         output_tokens = COALESCE(p_output_tokens, output_tokens),
         review_reason = CASE
           WHEN p_undercharged THEN 'undercharged_usage'
           ELSE review_reason
         END
   WHERE id = v_gen.id;

  RETURN v_applied;
END
$function$;

-- -----------------------------------------------------------------------------
-- 6. Upgrade fail_generation to release daily_spend
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fail_generation(p_gen uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_gen public.generations;
  v_bal bigint;
BEGIN
  UPDATE public.generations
     SET status = 'failed'
   WHERE id = p_gen AND status IN ('queued', 'sending', 'running')
   RETURNING * INTO v_gen;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.wallets
     SET balance = balance + v_gen.cost
   WHERE user_id = v_gen.user_id
   RETURNING balance INTO v_bal;

  INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
  VALUES (v_gen.user_id, v_gen.cost, v_bal, 'generation_refund', v_gen.id::text);

  PERFORM public._release_daily_spend(v_gen.created_at, v_gen.cost);

  RETURN true;
END
$function$;

-- -----------------------------------------------------------------------------
-- 7. Partial failure refund RPC (no ledger row when refund = 0)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fail_generation_partial(
  p_gen uuid,
  p_charged_credits bigint,
  p_actual_usd numeric DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_gen public.generations;
  v_charged bigint;
  v_refund bigint;
  v_bal bigint;
BEGIN
  IF p_charged_credits IS NOT NULL AND p_charged_credits < 0 THEN
    RAISE EXCEPTION 'invalid_cost';
  END IF;
  IF p_actual_usd IS NOT NULL AND p_actual_usd < 0 THEN
    RAISE EXCEPTION 'invalid_usage';
  END IF;

  SELECT *
    INTO v_gen
  FROM public.generations
  WHERE id = p_gen
  FOR UPDATE;

  IF NOT FOUND OR v_gen.status NOT IN ('queued', 'sending', 'running') THEN
    RETURN 0;
  END IF;

  v_charged := LEAST(v_gen.cost, GREATEST(0::bigint, COALESCE(p_charged_credits, 0::bigint)));
  v_refund := GREATEST(0::bigint, v_gen.cost - v_charged);

  IF v_refund > 0 THEN
    UPDATE public.wallets
       SET balance = balance + v_refund
     WHERE user_id = v_gen.user_id
     RETURNING balance INTO v_bal;

    INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
    VALUES (v_gen.user_id, v_refund, v_bal, 'generation_refund', v_gen.id::text);

    PERFORM public._release_daily_spend(v_gen.created_at, v_refund);
  END IF;

  UPDATE public.generations
     SET status = 'failed',
         actual_usd = COALESCE(actual_usd, p_actual_usd),
         refunded_credits = v_refund,
         review_reason = CASE
           WHEN v_charged > 0 THEN 'partial_failure_charge'
           ELSE review_reason
         END
   WHERE id = v_gen.id;

  RETURN v_refund;
END
$function$;

-- -----------------------------------------------------------------------------
-- 8. Atomic queued-only fail & refund RPC (for stuck queued generations)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fail_queued_generation(p_gen uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_gen public.generations;
  v_bal bigint;
BEGIN
  UPDATE public.generations
     SET status = 'failed',
         review_reason = 'queued_timeout_refund'
   WHERE id = p_gen AND status = 'queued'
   RETURNING * INTO v_gen;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.wallets
     SET balance = balance + v_gen.cost
   WHERE user_id = v_gen.user_id
   RETURNING balance INTO v_bal;

  INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
  VALUES (v_gen.user_id, v_gen.cost, v_bal, 'generation_refund', v_gen.id::text);

  PERFORM public._release_daily_spend(v_gen.created_at, v_gen.cost);

  RETURN true;
END
$function$;

-- -----------------------------------------------------------------------------
-- 9. Fix rate-limit race in hit_job_create using user-level advisory lock
-- -----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.job_hits') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION public.hit_job_create(p_user uuid)
    RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path TO ''
    AS $fn$
    DECLARE
      v_count integer;
    BEGIN
      IF p_user IS NULL THEN
        RETURN false;
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('hit_job:' || p_user::text, 0));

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
    $fn$;
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 10. DB-backed upload count + byte quota (eliminates isolate-local Map bypass)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.upload_hits (
  id bigserial PRIMARY KEY,
  user_id uuid NOT NULL,
  bytes bigint NOT NULL CHECK (bytes > 0),
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS upload_hits_user_at_idx
  ON public.upload_hits (user_id, at DESC);

ALTER TABLE public.upload_hits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.upload_hits FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.upload_hits TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.upload_hits_id_seq TO service_role;

CREATE OR REPLACE FUNCTION public.hit_upload(
  p_user uuid,
  p_bytes bigint,
  p_max_per_min integer DEFAULT 20,
  p_max_per_hr integer DEFAULT 100,
  p_max_bytes_hr bigint DEFAULT 262144000
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_min_count integer;
  v_hr_count integer;
  v_hr_bytes bigint;
BEGIN
  IF p_user IS NULL OR p_bytes IS NULL OR p_bytes <= 0 THEN
    RETURN false;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('hit_upload:' || p_user::text, 0));

  DELETE FROM public.upload_hits WHERE at < now() - interval '2 hours';

  SELECT
    count(*) FILTER (WHERE at > now() - interval '60 seconds'),
    count(*),
    COALESCE(sum(bytes), 0::bigint)
  INTO v_min_count, v_hr_count, v_hr_bytes
  FROM public.upload_hits
  WHERE user_id = p_user AND at > now() - interval '1 hour';

  IF v_min_count >= p_max_per_min
     OR v_hr_count >= p_max_per_hr
     OR v_hr_bytes + p_bytes > p_max_bytes_hr THEN
    RETURN false;
  END IF;

  INSERT INTO public.upload_hits (user_id, bytes, at)
  VALUES (p_user, p_bytes, now());

  RETURN true;
END
$function$;

-- -----------------------------------------------------------------------------
-- 11. Lock down EXECUTE strictly to service_role
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._release_daily_spend(timestamptz, bigint) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.reserve_generation(uuid, text, text, text, text, jsonb, bigint, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_generation(uuid, jsonb, text, numeric, bigint, integer, integer, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_generation(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_generation_partial(uuid, bigint, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_queued_generation(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.hit_upload(uuid, bigint, integer, integer, bigint) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public._release_daily_spend(timestamptz, bigint) TO service_role;
GRANT EXECUTE ON FUNCTION public.reserve_generation(uuid, text, text, text, text, jsonb, bigint, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_generation(uuid, jsonb, text, numeric, bigint, integer, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_generation(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_generation_partial(uuid, bigint, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_queued_generation(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.hit_upload(uuid, bigint, integer, integer, bigint) TO service_role;

DO $$
BEGIN
  IF to_regprocedure('public.hit_job_create(uuid)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.hit_job_create(uuid) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.hit_job_create(uuid) TO service_role;
  END IF;
END
$$;

COMMIT;
