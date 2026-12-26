-- =============================================================================
-- 20261228_five_fixes.sql
-- Additive migration (does NOT modify any earlier migration).
-- Adds:
--   1. Ensures public.jobs.actual_usd & public.jobs.refunded_credits exist safely
--   2. public.fail_job_partial(p_job, p_charged_credits, p_actual_usd)
--      Handles BeatAPI moderation/partial failure charges on video jobs without
--      refunding the retained provider fee to the user (no ledger row when refund=0).
-- =============================================================================

DO $$
BEGIN
  IF to_regclass('public.jobs') IS NULL OR to_regclass('public.ledger') IS NULL OR to_regclass('public.wallets') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: required tables (jobs, ledger, wallets) do not exist';
  END IF;
END $$;

ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS actual_usd numeric(10, 4),
  ADD COLUMN IF NOT EXISTS refunded_credits bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'jobs_actual_usd_check' AND conrelid = 'public.jobs'::regclass
  ) THEN
    ALTER TABLE public.jobs
      ADD CONSTRAINT jobs_actual_usd_check CHECK (actual_usd IS NULL OR actual_usd >= 0);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'jobs_refunded_credits_check' AND conrelid = 'public.jobs'::regclass
  ) THEN
    ALTER TABLE public.jobs
      ADD CONSTRAINT jobs_refunded_credits_check CHECK (refunded_credits >= 0);
  END IF;
END $$;

-- Atomic partial-refund failure RPC for video jobs (moderation or retained provider charges).
-- Strictly matches live ledger(user_id, delta, balance_after, reason, ref) with reason = 'refund'.
CREATE OR REPLACE FUNCTION public.fail_job_partial(
  p_job uuid,
  p_charged_credits bigint,
  p_actual_usd numeric DEFAULT NULL
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_job public.jobs;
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
    INTO v_job
  FROM public.jobs
  WHERE id = p_job
  FOR UPDATE;

  IF NOT FOUND OR v_job.status NOT IN ('queued', 'sending', 'running') THEN
    RETURN 0;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.ledger
    WHERE reason = 'refund' AND ref = v_job.id::text
  ) THEN
    RETURN 0;
  END IF;

  v_charged := LEAST(v_job.cost, GREATEST(0::bigint, COALESCE(p_charged_credits, 0::bigint)));
  v_refund := GREATEST(0::bigint, v_job.cost - v_charged);

  IF v_refund > 0 THEN
    UPDATE public.wallets
       SET balance = balance + v_refund
     WHERE user_id = v_job.user_id
     RETURNING balance INTO v_bal;

    INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
    VALUES (v_job.user_id, v_refund, v_bal, 'refund', v_job.id::text);
  END IF;

  UPDATE public.jobs
     SET status = 'failed',
         actual_usd = COALESCE(actual_usd, p_actual_usd),
         refunded_credits = v_refund,
         review_reason = CASE
           WHEN v_charged > 0 THEN 'partial_failure_charge'
           ELSE review_reason
         END
   WHERE id = v_job.id;

  RETURN v_refund;
END
$function$;

REVOKE ALL ON FUNCTION public.fail_job_partial(uuid, bigint, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fail_job_partial(uuid, bigint, numeric) TO service_role;
