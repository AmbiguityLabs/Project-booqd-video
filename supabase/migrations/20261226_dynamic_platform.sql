-- =============================================================================
-- Additive Live Database Migration: 20261226_dynamic_platform.sql
--
-- Unlocks:
--   1. Developer API Keys (public.api_keys) — SHA-256 hashed vk_live_... keys
--   2. Unified Dynamic Generations (public.generations) — billed Image (35),
--      Audio (8), and Text (63) execution with atomic reserve & exact refund
--
-- Tailored specifically to the verified live Supabase schema:
--   - public.wallets (user_id uuid PK, balance bigint) — no updated_at column
--   - public.ledger  (id, user_id, delta, balance_after, reason, ref, created_at)
--   - Does NOT drop, rename, or break any existing table, column, or RPC.
--   - All RPCs run SECURITY DEFINER with SET search_path TO '' and service_role-only EXECUTE.
-- =============================================================================

BEGIN;

-- 0. Pre-flight guard: abort cleanly if run against a mismatched schema
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ledger' AND column_name = 'delta'
  ) OR NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'ledger' AND column_name = 'balance_after'
  ) OR to_regclass('public.wallets') IS NULL OR to_regclass('public.jobs') IS NULL THEN
    RAISE EXCEPTION 'Pre-flight failed: database does not match the inspected live schema';
  END IF;
END
$$;

-- -----------------------------------------------------------------------------
-- 1. Extend public.ledger reason CHECK safely (idempotent)
-- -----------------------------------------------------------------------------
ALTER TABLE public.ledger
  DROP CONSTRAINT IF EXISTS ledger_reason_check;

ALTER TABLE public.ledger
  ADD CONSTRAINT ledger_reason_check
  CHECK (reason = ANY (ARRAY[
    'topup'::text,
    'job'::text,
    'refund'::text,
    'admin'::text,
    'usage_refund'::text,
    'generation'::text,
    'generation_refund'::text,
    'generation_usage_refund'::text
  ]));

-- -----------------------------------------------------------------------------
-- 2. Developer API Keys table (SHA-256 hash only — plaintext never stored)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 64),
  key_prefix text NOT NULL CHECK (length(key_prefix) BETWEEN 8 AND 24),
  key_hash text NOT NULL UNIQUE CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL DEFAULT ARRAY['generate','read']::text[],
  last_used_at timestamptz,
  revoked_at timestamptz,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT api_keys_scopes_check CHECK (
    cardinality(scopes) >= 1
    AND scopes <@ ARRAY['generate','read','billing']::text[]
  )
);

CREATE INDEX IF NOT EXISTS api_keys_user_active_idx
  ON public.api_keys (user_id, created_at DESC)
  WHERE revoked_at IS NULL;

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;

-- Keep key_hash strictly inaccessible from client roles; API serves metadata via service_role.
REVOKE ALL ON TABLE public.api_keys FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.api_keys TO service_role;

-- -----------------------------------------------------------------------------
-- 3. Unified Dynamic Generations table (Image, Audio, Text)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.generations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id),
  idem_key text NOT NULL CHECK (length(idem_key) BETWEEN 8 AND 64),
  category text NOT NULL CHECK (category = ANY (ARRAY['image'::text, 'audio'::text, 'text'::text])),
  model text NOT NULL CHECK (length(btrim(model)) >= 1),
  provider text NOT NULL DEFAULT 'beatapi' CHECK (provider = ANY (ARRAY['beatapi'::text])),
  params_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(params_json) = 'object'),
  output_json jsonb,
  output_key text,
  status text NOT NULL DEFAULT 'queued' CHECK (status = ANY (ARRAY['queued'::text, 'sending'::text, 'running'::text, 'done'::text, 'failed'::text])),
  provider_task_id text UNIQUE,
  cost bigint NOT NULL CHECK (cost > 0),
  estimated_usd numeric(10, 4) CHECK (estimated_usd IS NULL OR estimated_usd >= 0),
  actual_usd numeric(10, 4) CHECK (actual_usd IS NULL OR actual_usd >= 0),
  refunded_credits bigint NOT NULL DEFAULT 0 CHECK (refunded_credits >= 0),
  input_tokens integer CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens integer CHECK (output_tokens IS NULL OR output_tokens >= 0),
  review_reason text,
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  status_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idem_key)
);

CREATE INDEX IF NOT EXISTS generations_user_created_idx
  ON public.generations (user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS generations_running_poll_idx
  ON public.generations (last_checked_at ASC NULLS FIRST)
  WHERE status = 'running' AND provider_task_id IS NOT NULL;

ALTER TABLE public.generations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS own_generations ON public.generations;
CREATE POLICY own_generations ON public.generations
  FOR SELECT USING (user_id = auth.uid());

REVOKE ALL ON TABLE public.generations FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.generations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.generations TO service_role;

CREATE OR REPLACE FUNCTION public.stamp_generation_status()
RETURNS trigger
LANGUAGE plpgsql
SET search_path TO ''
AS $function$
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.status_at := now();
    NEW.review_reason := NULL;
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS generations_status_at ON public.generations;
CREATE TRIGGER generations_status_at
  BEFORE UPDATE ON public.generations
  FOR EACH ROW
  EXECUTE FUNCTION public.stamp_generation_status();

-- -----------------------------------------------------------------------------
-- 4. Atomic Generation RPCs (service_role only, locked search_path)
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

  UPDATE public.wallets
     SET balance = balance - p_cost
   WHERE user_id = p_user AND balance >= p_cost
   RETURNING balance INTO v_bal;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'no_balance';
  END IF;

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

CREATE OR REPLACE FUNCTION public.claim_generation(p_gen uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.generations
     SET status = 'sending'
   WHERE id = p_gen AND status = 'queued';
  RETURN FOUND;
END
$function$;

CREATE OR REPLACE FUNCTION public.set_generation_task(p_gen uuid, p_task text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO ''
AS $function$
BEGIN
  UPDATE public.generations
     SET status = 'running',
         provider_task_id = p_task
   WHERE id = p_gen AND status = 'sending' AND COALESCE(btrim(p_task), '') <> '';
  RETURN FOUND;
END
$function$;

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

  -- Strictly idempotent refund capped at cost - 1 so every completed generation costs >= 1 credit.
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
           WHEN p_undercharged THEN COALESCE(review_reason, 'undercharged_usage')
           ELSE review_reason
         END
   WHERE id = v_gen.id;

  RETURN v_applied;
END
$function$;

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

  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION public.claim_running_generations(p_limit integer DEFAULT 2)
RETURNS TABLE(
  id uuid,
  user_id uuid,
  category text,
  model text,
  provider text,
  provider_task_id text,
  cost bigint,
  estimated_usd numeric
)
LANGUAGE sql
SECURITY DEFINER
SET search_path TO ''
AS $function$
  WITH picked AS (
    SELECT g.id
    FROM public.generations g
    WHERE g.status = 'running'
      AND g.provider_task_id IS NOT NULL
      AND (g.last_checked_at IS NULL OR g.last_checked_at < now() - interval '20 seconds')
    ORDER BY g.last_checked_at ASC NULLS FIRST
    LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 2), 10))
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.generations g
     SET last_checked_at = now()
    FROM picked
   WHERE g.id = picked.id
  RETURNING
    g.id,
    g.user_id,
    g.category,
    g.model,
    g.provider,
    g.provider_task_id,
    g.cost,
    g.estimated_usd;
$function$;

-- -----------------------------------------------------------------------------
-- 5. Lock down EXECUTE strictly to service_role
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.reserve_generation(uuid, text, text, text, text, jsonb, bigint, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_generation(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_generation_task(uuid, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.finish_generation(uuid, jsonb, text, numeric, bigint, integer, integer, boolean) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fail_generation(uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.claim_running_generations(integer) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reserve_generation(uuid, text, text, text, text, jsonb, bigint, numeric) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_generation(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.set_generation_task(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.finish_generation(uuid, jsonb, text, numeric, bigint, integer, integer, boolean) TO service_role;
GRANT EXECUTE ON FUNCTION public.fail_generation(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.claim_running_generations(integer) TO service_role;

COMMIT;
