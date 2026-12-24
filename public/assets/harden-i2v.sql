-- Migration: Kling 4.5 Preview Image-to-Video & First/Last Frame Support
-- Run this in Supabase SQL Editor BEFORE deploying the updated worker.js.
-- Safe to re-run (uses IF NOT EXISTS / CREATE OR REPLACE / DROP+REVOKE).

-- 1. Extend public.jobs with I2V & frame columns (backward compatible with existing t2v rows)
ALTER TABLE public.jobs
  ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 't2v',
  ADD COLUMN IF NOT EXISTS aspect_ratio text NOT NULL DEFAULT '16:9',
  ADD COLUMN IF NOT EXISTS start_image_key text,
  ADD COLUMN IF NOT EXISTS end_image_key text,
  ADD COLUMN IF NOT EXISTS generate_audio boolean NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'jobs_mode_check'
  ) THEN
    ALTER TABLE public.jobs
      ADD CONSTRAINT jobs_mode_check CHECK (mode IN ('t2v', 'i2v', 'first_last'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'jobs_aspect_ratio_check'
  ) THEN
    ALTER TABLE public.jobs
      ADD CONSTRAINT jobs_aspect_ratio_check CHECK (aspect_ratio IN ('16:9', '9:16', '1:1', '4:3', '3:4', '21:9'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'jobs_end_requires_start_check'
  ) THEN
    ALTER TABLE public.jobs
      ADD CONSTRAINT jobs_end_requires_start_check CHECK (end_image_key IS NULL OR start_image_key IS NOT NULL);
  END IF;
END $$;

-- 2. Replace create_job RPC with I2V parameters (strictly locked to service_role)
-- Drop the old 5-arg signature so PostgREST never hits ambiguous overload resolution.
DROP FUNCTION IF EXISTS public.create_job(uuid, text, text, integer, text);

CREATE OR REPLACE FUNCTION public.create_job(
  p_user uuid,
  p_key text,
  p_prompt text,
  p_seconds integer,
  p_res text,
  p_mode text DEFAULT 't2v',
  p_aspect_ratio text DEFAULT '16:9',
  p_start_image_key text DEFAULT NULL,
  p_end_image_key text DEFAULT NULL,
  p_generate_audio boolean DEFAULT true
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
DECLARE
  v_existing uuid;
  v_existing_prompt text;
  v_existing_seconds integer;
  v_existing_res text;
  v_existing_mode text;
  v_existing_ratio text;
  v_existing_start text;
  v_existing_end text;
  v_existing_audio boolean;
  v_price_per_sec bigint;
  v_cost bigint;
  v_bal bigint;
  v_job_id uuid;
BEGIN
  IF p_mode NOT IN ('t2v', 'i2v', 'first_last') THEN
    RAISE EXCEPTION 'invalid_mode';
  END IF;

  IF p_aspect_ratio NOT IN ('16:9', '9:16', '1:1', '4:3', '3:4', '21:9') THEN
    RAISE EXCEPTION 'invalid_aspect_ratio';
  END IF;

  IF p_end_image_key IS NOT NULL AND p_start_image_key IS NULL THEN
    RAISE EXCEPTION 'start_image_required';
  END IF;

  IF p_start_image_key IS NOT NULL AND p_start_image_key NOT LIKE ('inputs/' || p_user::text || '/%') THEN
    RAISE EXCEPTION 'invalid_image_key';
  END IF;

  IF p_end_image_key IS NOT NULL AND p_end_image_key NOT LIKE ('inputs/' || p_user::text || '/%') THEN
    RAISE EXCEPTION 'invalid_image_key';
  END IF;

  -- Idempotency check (same user + key)
  SELECT id, prompt, seconds, resolution, mode, aspect_ratio, start_image_key, end_image_key, generate_audio
    INTO v_existing, v_existing_prompt, v_existing_seconds, v_existing_res,
         v_existing_mode, v_existing_ratio, v_existing_start, v_existing_end, v_existing_audio
    FROM public.jobs
   WHERE user_id = p_user AND idem_key = p_key;

  IF v_existing IS NOT NULL THEN
    IF v_existing_prompt = p_prompt
       AND v_existing_seconds = p_seconds
       AND v_existing_res = p_res
       AND v_existing_mode = p_mode
       AND v_existing_ratio = p_aspect_ratio
       AND v_existing_start IS NOT DISTINCT FROM p_start_image_key
       AND v_existing_end IS NOT DISTINCT FROM p_end_image_key
       AND v_existing_audio = p_generate_audio THEN
      RETURN v_existing;
    END IF;
    RAISE EXCEPTION 'key_reused';
  END IF;

  SELECT price_per_sec INTO v_price_per_sec
    FROM public.rates
   WHERE resolution = p_res;

  IF v_price_per_sec IS NULL THEN
    RAISE EXCEPTION 'invalid_resolution';
  END IF;

  v_cost := v_price_per_sec * p_seconds;

  -- Atomic balance deduction
  UPDATE public.wallets
     SET balance = balance - v_cost
   WHERE user_id = p_user AND balance >= v_cost
   RETURNING balance INTO v_bal;

  IF v_bal IS NULL THEN
    RAISE EXCEPTION 'no_balance';
  END IF;

  INSERT INTO public.jobs (
    user_id, idem_key, prompt, seconds, resolution, cost, status,
    mode, aspect_ratio, start_image_key, end_image_key, generate_audio
  )
  VALUES (
    p_user, p_key, p_prompt, p_seconds, p_res, v_cost, 'queued',
    p_mode, p_aspect_ratio, p_start_image_key, p_end_image_key, p_generate_audio
  )
  RETURNING id INTO v_job_id;

  INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref)
  VALUES (p_user, -v_cost, v_bal, 'job', v_job_id::text);

  RETURN v_job_id;
END;
$function$;

REVOKE EXECUTE ON FUNCTION public.create_job(uuid, text, text, integer, text, text, text, text, text, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_job(uuid, text, text, integer, text, text, text, text, text, boolean) TO service_role;

-- 3. Double-check privileges remain locked on all public functions
SELECT proname,
       has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_run,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can_run
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public' AND p.proname = 'create_job';
