-- =============================================================================
-- Rollback: 20261224_multi_model_billing.down.sql
-- STATUS: TEMPLATE — DO NOT RUN WITHOUT RECONCILING AGAINST LIVE DB FIRST.
--
-- IMPORTANT BEFORE ROLLING BACK (see supabase/CUTOVER.md):
--   1. Pause POST /jobs first so no caller hits a mismatched create_job signature.
--   2. Unset ALLOW_ALL_MODELS and ENABLE_MULTI_MODEL_RPC on the Worker
--      (and redeploy the legacy Worker code if needed).
--   3. Restore the EXACT live definitions of create_job, claim_running_batch,
--      fail_job, and finish_job (plus any wallets/ledger/idem_key specifics)
--      that you saved from pg_get_functiondef() BEFORE running the up migration.
--   4. Do NOT drop model/provider/params_json/estimated_usd columns unless
--      you are certain you will not need them for auditing already-created jobs.
-- =============================================================================

BEGIN;

-- 1. Drop the new 15-arg create_job signature
DROP FUNCTION IF EXISTS public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric
);

-- 2. Restore the legacy 10-arg create_job definition from your pre-migration backup
--    (Example signature only — paste the exact live body captured via pg_get_functiondef!)
/*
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
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  -- Paste exact pre-migration live function body here.
  RAISE EXCEPTION 'Replace with saved pre-migration create_job body';
END;
$$;

REVOKE ALL ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_job(
  uuid, text, text, integer, text, text, text, text, text, boolean
) TO service_role;
*/

-- 3. Restore claim_running_batch from your pre-migration backup (paste exact live body)
DROP FUNCTION IF EXISTS public.claim_running_batch(integer);
/*
-- Paste exact pre-migration claim_running_batch(integer) body here, plus:
REVOKE ALL ON FUNCTION public.claim_running_batch(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_running_batch(integer) TO service_role;
*/

-- 4. Restore fail_job / finish_job from your pre-migration backup if they were replaced.
--    (Paste exact pre-migration definitions here.)

-- 5. Remove new indexes (safe, non-destructive)
DROP INDEX IF EXISTS public.jobs_sending_provider_idx;
DROP INDEX IF EXISTS public.jobs_user_provider_task_idx;

-- 6. Retain new columns by default so historical billing data is preserved.
--    Uncomment ONLY if rolling back an empty/staging database:
/*
ALTER TABLE public.jobs
  DROP CONSTRAINT IF EXISTS jobs_mode_check,
  DROP CONSTRAINT IF EXISTS jobs_resolution_check,
  DROP CONSTRAINT IF EXISTS jobs_aspect_ratio_check,
  DROP CONSTRAINT IF EXISTS jobs_provider_check,
  DROP CONSTRAINT IF EXISTS jobs_seconds_check,
  DROP CONSTRAINT IF EXISTS jobs_params_json_object_check,
  DROP CONSTRAINT IF EXISTS jobs_cost_positive_check;

ALTER TABLE public.jobs
  DROP COLUMN IF EXISTS estimated_usd,
  DROP COLUMN IF EXISTS params_json,
  DROP COLUMN IF EXISTS provider,
  DROP COLUMN IF EXISTS model;
*/

COMMIT;
