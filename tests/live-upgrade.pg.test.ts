import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const LIVE_UPGRADE_PATH = resolve(process.cwd(), 'supabase/live_upgrade.sql');
const LIVE_UPGRADE_SQL = readFileSync(LIVE_UPGRADE_PATH, 'utf8');

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

/**
 * Exact PGlite replica of the inspected live Supabase public schema
 * (columns, types, defaults, constraints, duplicate indexes, trigger, RLS, policies, all 14 functions).
 */
const LIVE_REPLICA_SQL = `
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY);
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULL::uuid; $$;

  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
  END
  $$;

  INSERT INTO auth.users (id) VALUES ('${USER_1}'), ('${USER_2}');

  CREATE TABLE public.budget (
    day date PRIMARY KEY,
    spent bigint NOT NULL DEFAULT 0 CHECK (spent >= 0)
  );

  CREATE TABLE public.job_hits (
    user_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX job_hits_user_at_idx ON public.job_hits (user_id, at DESC);

  CREATE TABLE public.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    idem_key text NOT NULL,
    prompt text NOT NULL,
    seconds integer NOT NULL,
    resolution text NOT NULL,
    cost bigint NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    provider_task_id text UNIQUE,
    video_key text,
    created_at timestamptz NOT NULL DEFAULT now(),
    status_at timestamptz NOT NULL DEFAULT now(),
    last_checked_at timestamptz,
    review_reason text,
    mode text NOT NULL DEFAULT 't2v',
    aspect_ratio text DEFAULT '16:9',
    start_image_key text,
    end_image_key text,
    generate_audio boolean NOT NULL DEFAULT true,
    model text,
    provider text,
    params_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    estimated_usd numeric,
    UNIQUE (user_id, idem_key),
    CONSTRAINT jobs_aspect_ratio_check CHECK (aspect_ratio = ANY (ARRAY['16:9','9:16','1:1','4:3','3:4','21:9','3:2','2:3','adaptive','auto'])),
    CONSTRAINT jobs_cost_check CHECK (cost > 0),
    CONSTRAINT jobs_cost_non_negative CHECK (cost >= 0) NOT VALID,
    CONSTRAINT jobs_end_requires_start_check CHECK (end_image_key IS NULL OR start_image_key IS NOT NULL),
    CONSTRAINT jobs_idem_key_check CHECK (length(idem_key) >= 8 AND length(idem_key) <= 64),
    CONSTRAINT jobs_mode_check CHECK (mode = ANY (ARRAY['t2v','i2v','frames','first_last','reference','edit','extend','multi_shots','draft_final','scenes'])),
    CONSTRAINT jobs_params_check CHECK (jsonb_typeof(params_json) = 'object'),
    CONSTRAINT jobs_prompt_check CHECK (length(prompt) <= 20000 AND (length(prompt) >= 1 OR mode = 'draft_final')),
    CONSTRAINT jobs_provider_check CHECK (provider = ANY (ARRAY['beatapi','piapi'])),
    CONSTRAINT jobs_resolution_check CHECK (resolution = ANY (ARRAY['480p','720p','768p','1080p','2K','4K','std','pro'])),
    CONSTRAINT jobs_seconds_check CHECK (seconds >= 1 AND seconds <= 300),
    CONSTRAINT jobs_status_check CHECK (status = ANY (ARRAY['queued','sending','running','done','failed']))
  );
  CREATE UNIQUE INDEX jobs_user_idem_key_uidx ON public.jobs (user_id, idem_key);

  CREATE TABLE public.ledger (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id),
    delta bigint NOT NULL CHECK (delta <> 0),
    balance_after bigint NOT NULL CHECK (balance_after >= 0),
    reason text NOT NULL,
    ref text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reason, ref),
    CONSTRAINT ledger_reason_check CHECK (reason = ANY (ARRAY['topup','job','refund','admin']))
  );

  CREATE TABLE public.orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    amount_bdt integer NOT NULL CHECK (amount_bdt >= 50),
    credit bigint NOT NULL CHECK (credit > 0),
    status text NOT NULL DEFAULT 'pending',
    trx_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT orders_amount_bdt_bounds CHECK (amount_bdt >= 50 AND amount_bdt <= 50000) NOT VALID,
    CONSTRAINT orders_status_check CHECK (status = ANY (ARRAY['pending','paid']))
  );
  CREATE UNIQUE INDEX orders_trx_id_uidx ON public.orders (trx_id) WHERE trx_id IS NOT NULL;

  CREATE TABLE public.payment_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id text,
    trx_id text,
    amount numeric,
    reason text NOT NULL,
    resolved boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (trx_id, reason)
  );
  CREATE UNIQUE INDEX payment_reviews_trx_reason_uidx ON public.payment_reviews (trx_id, reason);

  CREATE TABLE public.rates (
    resolution text PRIMARY KEY CHECK (resolution = ANY (ARRAY['480p','1080p'])),
    price_per_sec bigint NOT NULL CHECK (price_per_sec > 0)
  );
  INSERT INTO public.rates (resolution, price_per_sec) VALUES ('480p', 4000), ('1080p', 16000);

  CREATE TABLE public.showcase (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    title text NOT NULL,
    video_url text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE public.topup_hits (
    user_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE public.topups (
    trx_id text PRIMARY KEY CHECK (trx_id = upper(btrim(trx_id)) AND length(trx_id) >= 6 AND length(trx_id) <= 64),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    amount bigint NOT NULL CHECK (amount > 0),
    created_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE TABLE public.wallets (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id),
    balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0),
    CONSTRAINT wallets_balance_non_negative CHECK (balance >= 0) NOT VALID
  );

  ALTER TABLE public.budget ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.job_hits ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.jobs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.ledger ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.payment_reviews ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.rates ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.showcase ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.topup_hits ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.topups ENABLE ROW LEVEL SECURITY;
  ALTER TABLE public.wallets ENABLE ROW LEVEL SECURITY;

  CREATE POLICY own_jobs ON public.jobs FOR SELECT USING (user_id = auth.uid());
  CREATE POLICY own_ledger ON public.ledger FOR SELECT USING (user_id = auth.uid());
  CREATE POLICY own_orders ON public.orders FOR SELECT USING (user_id = auth.uid());
  CREATE POLICY read_rates ON public.rates FOR SELECT USING (true);
  CREATE POLICY showcase_read ON public.showcase FOR SELECT USING (true);
  CREATE POLICY own_wallet ON public.wallets FOR SELECT USING (user_id = auth.uid());

  CREATE OR REPLACE FUNCTION public.stamp_job_status() RETURNS trigger LANGUAGE plpgsql SET search_path TO '' AS $fn$
  BEGIN
    IF new.status IS DISTINCT FROM old.status THEN
      new.status_at := now();
      new.review_reason := null;
    END IF;
    RETURN new;
  END $fn$;
  CREATE TRIGGER jobs_status_at BEFORE UPDATE ON public.jobs FOR EACH ROW EXECUTE FUNCTION public.stamp_job_status();

  CREATE OR REPLACE FUNCTION public.add_credit(p_user uuid, p_trx text, p_amount bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_trx text := upper(btrim(p_trx)); v_bal bigint;
  BEGIN
    INSERT INTO public.topups(trx_id, user_id, amount) VALUES (v_trx, p_user, p_amount);
    INSERT INTO public.wallets AS w (user_id, balance) VALUES (p_user, p_amount)
    ON CONFLICT (user_id) DO UPDATE SET balance = w.balance + p_amount
    RETURNING w.balance INTO v_bal;
    INSERT INTO public.ledger(user_id, delta, balance_after, reason, ref) VALUES (p_user, p_amount, v_bal, 'topup', v_trx);
  END $fn$;

  CREATE OR REPLACE FUNCTION public.admin_adjust(p_user uuid, p_delta bigint, p_note text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_bal bigint;
  BEGIN
    UPDATE public.wallets SET balance = balance + p_delta WHERE user_id = p_user RETURNING balance INTO v_bal;
    IF NOT FOUND THEN RAISE EXCEPTION 'no_wallet'; END IF;
    INSERT INTO public.ledger(user_id, delta, balance_after, reason, ref) VALUES (p_user, p_delta, v_bal, 'admin', p_note);
    RETURN v_bal;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.claim_job(p_job uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  BEGIN
    UPDATE public.jobs SET status = 'sending' WHERE id = p_job AND status = 'queued';
    RETURN found;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.claim_running_batch(p_limit integer DEFAULT 4)
  RETURNS TABLE(id uuid, user_id uuid, prompt text, seconds integer, resolution text, provider_task_id text, model text, provider text, params_json jsonb)
  LANGUAGE sql SECURITY DEFINER SET search_path TO '' AS $fn$
    WITH picked AS (
      SELECT j.id FROM public.jobs j WHERE j.status = 'running'
      ORDER BY j.last_checked_at ASC NULLS FIRST
      LIMIT greatest(1, least(coalesce(p_limit, 4), 10))
      FOR UPDATE SKIP LOCKED
    )
    UPDATE public.jobs j SET last_checked_at = now() FROM picked WHERE j.id = picked.id
    RETURNING j.id, j.user_id, j.prompt, j.seconds, j.resolution, j.provider_task_id, j.model, j.provider, j.params_json;
  $fn$;

  CREATE OR REPLACE FUNCTION public.create_job(p_user uuid, p_key text, p_prompt text, p_seconds integer, p_res text, p_mode text DEFAULT 't2v', p_aspect_ratio text DEFAULT '16:9', p_start_image_key text DEFAULT NULL, p_end_image_key text DEFAULT NULL, p_generate_audio boolean DEFAULT true)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_price bigint; v_cost bigint; v_bal bigint; v_id uuid;
  BEGIN
    SELECT price_per_sec INTO v_price FROM public.rates WHERE resolution = p_res;
    IF v_price IS NULL THEN RAISE EXCEPTION 'invalid_resolution'; END IF;
    v_cost := v_price * p_seconds;
    UPDATE public.wallets SET balance = balance - v_cost WHERE user_id = p_user AND balance >= v_cost RETURNING balance INTO v_bal;
    IF v_bal IS NULL THEN RAISE EXCEPTION 'no_balance'; END IF;
    INSERT INTO public.jobs (user_id, idem_key, prompt, seconds, resolution, cost, status, mode, aspect_ratio, start_image_key, end_image_key, generate_audio)
    VALUES (p_user, p_key, p_prompt, p_seconds, p_res, v_cost, 'queued', p_mode, p_aspect_ratio, p_start_image_key, p_end_image_key, p_generate_audio)
    RETURNING id INTO v_id;
    INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref) VALUES (p_user, -v_cost, v_bal, 'job', v_id::text);
    RETURN v_id;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.create_job(p_user uuid, p_key text, p_prompt text, p_seconds integer, p_res text, p_mode text, p_aspect_ratio text, p_start_image_key text, p_end_image_key text, p_generate_audio boolean, p_cost bigint, p_model text, p_provider text, p_params_json jsonb DEFAULT '{}'::jsonb, p_estimated_usd numeric DEFAULT NULL)
  RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v public.jobs; v_bal bigint; v_id uuid; v_params jsonb := coalesce(p_params_json, '{}'::jsonb);
  BEGIN
    IF p_cost IS NULL OR p_cost <= 0 THEN RAISE EXCEPTION 'invalid_cost'; END IF;
    IF coalesce(btrim(p_model), '') = '' OR p_provider IS NULL THEN RAISE EXCEPTION 'input'; END IF;
    IF (p_start_image_key IS NOT NULL AND p_start_image_key NOT LIKE 'inputs/' || p_user::text || '/%')
       OR (p_end_image_key IS NOT NULL AND p_end_image_key NOT LIKE 'inputs/' || p_user::text || '/%') THEN
      RAISE EXCEPTION 'invalid_image_key';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(p_user::text || ':' || p_key, 0));
    SELECT * INTO v FROM public.jobs WHERE user_id = p_user AND idem_key = p_key;
    IF found THEN
      IF (v.model, v.provider, v.prompt, v.seconds, v.resolution, v.mode, v.aspect_ratio,
          v.start_image_key, v.end_image_key, v.generate_audio, v.params_json, v.cost)
         IS DISTINCT FROM
         (p_model, p_provider, p_prompt, p_seconds, p_res, p_mode, p_aspect_ratio,
          p_start_image_key, p_end_image_key, p_generate_audio, v_params, p_cost) THEN
        RAISE EXCEPTION 'key_reused';
      END IF;
      RETURN v.id;
    END IF;
    UPDATE public.wallets SET balance = balance - p_cost WHERE user_id = p_user AND balance >= p_cost RETURNING balance INTO v_bal;
    IF NOT found THEN RAISE EXCEPTION 'no_balance'; END IF;
    INSERT INTO public.jobs (user_id, idem_key, prompt, seconds, resolution, cost, status, mode, aspect_ratio,
      start_image_key, end_image_key, generate_audio, model, provider, params_json, estimated_usd)
    VALUES (p_user, p_key, p_prompt, p_seconds, p_res, p_cost, 'queued', p_mode, p_aspect_ratio,
      p_start_image_key, p_end_image_key, p_generate_audio, p_model, p_provider, v_params, p_estimated_usd)
    RETURNING id INTO v_id;
    INSERT INTO public.ledger (user_id, delta, balance_after, reason, ref) VALUES (p_user, -p_cost, v_bal, 'job', v_id::text);
    RETURN v_id;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.create_order(p_user uuid, p_bdt integer) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_id uuid;
  BEGIN
    IF p_bdt IS NULL OR p_bdt NOT BETWEEN 50 AND 50000 THEN RAISE EXCEPTION 'bad_amount'; END IF;
    INSERT INTO public.orders(user_id, amount_bdt, credit) VALUES (p_user, p_bdt, p_bdt::bigint * 1000) RETURNING id INTO v_id;
    RETURN v_id;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.fail_job(p_job uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_job public.jobs; v_bal bigint;
  BEGIN
    UPDATE public.jobs SET status = 'failed' WHERE id = p_job AND status IN ('queued','sending','running') RETURNING * INTO v_job;
    IF NOT found THEN RETURN false; END IF;
    UPDATE public.wallets SET balance = balance + v_job.cost WHERE user_id = v_job.user_id RETURNING balance INTO v_bal;
    INSERT INTO public.ledger(user_id, delta, balance_after, reason, ref) VALUES (v_job.user_id, v_job.cost, v_bal, 'refund', p_job::text);
    RETURN true;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.finish_job(p_job uuid, p_video_key text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  BEGIN
    UPDATE public.jobs SET status = 'done', video_key = p_video_key WHERE id = p_job AND status = 'running' AND p_video_key IS NOT NULL;
    RETURN found;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.hit_job_create(p_user uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
  BEGIN RETURN true; END $fn$;

  CREATE OR REPLACE FUNCTION public.hit_topup(p_user uuid) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $fn$
  BEGIN RETURN true; END $fn$;

  CREATE OR REPLACE FUNCTION public.set_task(p_job uuid, p_task text) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  BEGIN
    UPDATE public.jobs SET status = 'running', provider_task_id = p_task WHERE id = p_job AND status = 'sending' AND p_task IS NOT NULL;
    RETURN found;
  END $fn$;

  CREATE OR REPLACE FUNCTION public.settle_order(p_order uuid, p_trx text, p_bdt numeric) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v public.orders; v_trx text := upper(btrim(coalesce(p_trx, '')));
  BEGIN
    SELECT * INTO v FROM public.orders WHERE id = p_order FOR UPDATE;
    IF NOT found THEN RAISE EXCEPTION 'no_order'; END IF;
    IF v.status = 'paid' THEN
      IF v.trx_id IS DISTINCT FROM v_trx THEN
        INSERT INTO public.payment_reviews(order_id, trx_id, amount, reason)
        VALUES (p_order::text, v_trx, p_bdt, 'order_already_paid')
        ON CONFLICT (trx_id, reason) DO NOTHING;
      END IF;
      RETURN false;
    END IF;
    IF p_bdt IS DISTINCT FROM v.amount_bdt THEN RAISE EXCEPTION 'amount_mismatch'; END IF;
    PERFORM public.add_credit(v.user_id, v_trx, v.credit);
    UPDATE public.orders SET status = 'paid', trx_id = v_trx WHERE id = p_order;
    RETURN true;
  END $fn$;

  REVOKE ALL ON FUNCTION public.admin_adjust(uuid, bigint, text) FROM PUBLIC, anon, authenticated, service_role;
`;

test('live_upgrade.sql applies idempotently on exact live replica and hardens RPCs, ledger, orders, and reconciliation', async () => {
  const db = new PGlite();
  try {
    await db.exec(LIVE_REPLICA_SQL);

    // Run twice to prove strict idempotency
    await db.exec(LIVE_UPGRADE_SQL);
    await db.exec(LIVE_UPGRADE_SQL);

    // 1. All 11 tables keep RLS enabled
    const rls = await db.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    assert.equal(rls.rows.length, 11);
    for (const r of rls.rows) assert.equal(r.rowsecurity, true);

    // 2. Duplicate indexes removed & backing UNIQUE constraints intact
    const idxNames = new Set(
      (await db.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`)).rows.map((r) => r.indexname),
    );
    assert.equal(idxNames.has('jobs_user_idem_key_uidx'), false);
    assert.equal(idxNames.has('orders_trx_id_uidx'), false);
    assert.equal(idxNames.has('payment_reviews_trx_reason_uidx'), false);
    assert.equal(idxNames.has('jobs_user_id_idem_key_key'), true);
    assert.equal(idxNames.has('orders_trx_id_key'), true);
    assert.equal(idxNames.has('payment_reviews_trx_id_reason_key'), true);

    // 3. Redundant NOT VALID constraints dropped, orders_amount_bdt_bounds validated
    const cons = await db.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'c'`,
    );
    const conMap = new Map(cons.rows.map((r) => [r.conname, r.convalidated]));
    assert.equal(conMap.has('jobs_cost_non_negative'), false);
    assert.equal(conMap.has('wallets_balance_non_negative'), false);
    assert.equal(conMap.get('orders_amount_bdt_bounds'), true);

    // 4. Modified/created RPCs are service_role ONLY and search_path=''
    for (const fn of [
      'public.fail_order(uuid, text)',
      'public.settle_order(uuid, text, numeric)',
      'public.claim_running_batch(integer)',
      'public.reconcile_job_usage(uuid, numeric, numeric, bigint, boolean)',
      'public.hit_job_create(uuid)',
      'public.hit_topup(uuid)',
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

    const searchPaths = await db.query<{ proname: string; proconfig: string[] }>(
      `SELECT proname, proconfig FROM pg_proc
       WHERE pronamespace = 'public'::regnamespace
         AND proname IN ('hit_job_create','hit_topup','fail_order','settle_order','claim_running_batch','reconcile_job_usage')`,
    );
    for (const sp of searchPaths.rows) {
      assert.ok(sp.proconfig?.includes('search_path=""'), `${sp.proname} must lock search_path=""`);
    }

    // admin_adjust remains revoked from service_role too
    const adj = await db.query<{ svc: boolean }>(`SELECT has_function_privilege('service_role', 'public.admin_adjust(uuid, bigint, text)', 'EXECUTE') AS svc`);
    assert.equal(adj.rows[0].svc, false);

    // 5. Rate limits enforce exact live caps (10/min job_create, 3/10min topup)
    for (let i = 0; i < 10; i++) {
      assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_2])).rows[0].ok, true);
    }
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_2])).rows[0].ok, false);

    for (let i = 0; i < 3; i++) {
      assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_topup($1) AS ok`, [USER_2])).rows[0].ok, true);
    }
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_topup($1) AS ok`, [USER_2])).rows[0].ok, false);

    // 6. Payment safety: settle_order, duplicate trx, order_already_paid review, fail_order, order_not_pending
    const o1 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 500) AS id`, [USER_1])).rows[0].id;
    const o2 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 200) AS id`, [USER_1])).rows[0].id;
    const o3 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 100) AS id`, [USER_2])).rows[0].id;

    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.settle_order($1, 'trx_live_001', 500) AS ok`, [o1])).rows[0].ok, true);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.settle_order($1, 'TRX_LIVE_001', 500) AS ok`, [o1])).rows[0].ok, false);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.settle_order($1, 'TRX_LIVE_002', 500) AS ok`, [o1])).rows[0].ok, false);
    const rev = await db.query<{ reason: string; trx_id: string }>(`SELECT reason, trx_id FROM public.payment_reviews`);
    assert.deepEqual(rev.rows, [{ reason: 'order_already_paid', trx_id: 'TRX_LIVE_002' }]);

    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_LIVE_001', 100)`, [o3]));

    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.fail_order($1, 'timeout') AS ok`, [o1])).rows[0].ok, false);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.fail_order($1, 'http_502') AS ok`, [o2])).rows[0].ok, true);
    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_LIVE_003', 200)`, [o2]), /order_not_pending/);

    const w1 = await db.query<{ balance: string }>(`SELECT balance::text FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(w1.rows[0].balance, '500000');

    // 7. Both create_job overloads remain intact and functional
    const jLegacy = (await db.query<{ id: string }>(
      `SELECT public.create_job($1, 'legacy_key_01', 'Hi', 5, '480p') AS id`,
      [USER_1],
    )).rows[0].id;
    assert.ok(jLegacy);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.fail_job($1) AS ok`, [jLegacy])).rows[0].ok, true);

    const jMulti = (await db.query<{ id: string }>(
      `SELECT public.create_job($1, 'multi_key_001', 'Ocean', 5, '1080p', 't2v', '16:9', NULL, NULL, true, 120000, 'kling-v4.5-preview', 'beatapi', '{}'::jsonb, 0.8) AS id`,
      [USER_1],
    )).rows[0].id;
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.claim_job($1) AS ok`, [jMulti])).rows[0].ok, true);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.set_task($1, 'task_live_1') AS ok`, [jMulti])).rows[0].ok, true);

    // Job with NULL provider_task_id must NOT be returned by claim_running_batch
    const jNoTask = (await db.query<{ id: string }>(
      `SELECT public.create_job($1, 'multi_key_002', 'Sky', 5, '720p', 't2v', '16:9', NULL, NULL, true, 50000, 'muse-video-2', 'beatapi', '{}'::jsonb, 0.3) AS id`,
      [USER_1],
    )).rows[0].id;
    await db.query(`UPDATE public.jobs SET status = 'running' WHERE id = $1`, [jNoTask]);

    // 8. claim_running_batch returns cost & estimated_usd, filters null task, enforces 20s cooldown
    const batch1 = await db.query<{ id: string; cost: string; estimated_usd: string }>(
      `SELECT id, cost::text, estimated_usd::text FROM public.claim_running_batch(10)`,
    );
    assert.equal(batch1.rows.length, 1);
    assert.equal(batch1.rows[0].id, jMulti);
    assert.equal(batch1.rows[0].cost, '120000');
    assert.equal(batch1.rows[0].estimated_usd, '0.8');

    const batchCooldown = await db.query<{ id: string }>(`SELECT id FROM public.claim_running_batch(10)`);
    assert.equal(batchCooldown.rows.length, 0);

    // 9. finish_job + reconcile_job_usage on live ledger(delta, balance_after, reason='usage_refund', ref)
    const beforeDone = await db.query<{ applied: string }>(`SELECT public.reconcile_job_usage($1, 0.5, 4.5, 5000, false)::text AS applied`, [jMulti]);
    assert.equal(beforeDone.rows[0].applied, '0');

    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.finish_job($1, '${USER_1}/${jMulti}.mp4') AS ok`, [jMulti])).rows[0].ok, true);

    const rec1 = await db.query<{ applied: string }>(`SELECT public.reconcile_job_usage($1, 0.5, 4.5, 999999, false)::text AS applied`, [jMulti]);
    assert.equal(rec1.rows[0].applied, '119999'); // capped at cost - 1

    const rec2 = await db.query<{ applied: string }>(`SELECT public.reconcile_job_usage($1, 0.5, 4.5, 1000, false)::text AS applied`, [jMulti]);
    assert.equal(rec2.rows[0].applied, '0'); // strictly idempotent

    const recUnder = await db.query<{ applied: string }>(`SELECT public.reconcile_job_usage($1, 1.2, 5.0, 0, true)::text AS applied`, [jMulti]);
    assert.equal(recUnder.rows[0].applied, '0');

    const jMeta = await db.query<{ actual_usd: string; actual_billable_seconds: string; refunded_credits: string; review_reason: string }>(
      `SELECT actual_usd::text, actual_billable_seconds::text, refunded_credits::text, review_reason FROM public.jobs WHERE id = $1`,
      [jMulti],
    );
    assert.deepEqual(jMeta.rows[0], {
      actual_usd: '0.5000',
      actual_billable_seconds: '4.50',
      refunded_credits: '119999',
      review_reason: 'undercharged_usage',
    });

    const wFinal = await db.query<{ balance: string }>(`SELECT balance::text FROM public.wallets WHERE user_id = $1`, [USER_1]);
    // 500000 - 120000 (jMulti) - 50000 (jNoTask) + 119999 (usage_refund) = 449999
    assert.equal(wFinal.rows[0].balance, '449999');

    const refundRows = await db.query<{ delta: string; reason: string; ref: string }>(
      `SELECT delta::text, reason, ref FROM public.ledger WHERE reason = 'usage_refund' AND ref = $1`,
      [jMulti],
    );
    assert.deepEqual(refundRows.rows, [{ delta: '119999', reason: 'usage_refund', ref: jMulti }]);
  } finally {
    await db.close();
  }
});

test('live_upgrade.sql pre-flight guard aborts cleanly on mismatched repo-template ledger schema', async () => {
  const db = new PGlite();
  try {
    await db.exec(`
      CREATE TABLE public.ledger (id uuid PRIMARY KEY, user_id uuid NOT NULL, amount integer NOT NULL, reason text NOT NULL);
      CREATE TABLE public.orders (id uuid PRIMARY KEY, user_id uuid NOT NULL, bdt integer NOT NULL, credits integer NOT NULL);
    `);
    await assert.rejects(() => db.exec(LIVE_UPGRADE_SQL), /Pre-flight failed: public\.ledger/);
  } finally {
    await db.close();
  }
});
