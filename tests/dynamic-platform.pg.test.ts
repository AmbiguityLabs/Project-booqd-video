import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const LIVE_UPGRADE_SQL = readFileSync(resolve(process.cwd(), 'supabase/live_upgrade.sql'), 'utf8');
const DYNAMIC_MIGRATION_SQL = readFileSync(
  resolve(process.cwd(), 'supabase/migrations/20261226_dynamic_platform.sql'),
  'utf8',
);

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

const BASE_REPLICA_SQL = `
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

  CREATE TABLE public.budget (day date PRIMARY KEY, spent bigint NOT NULL DEFAULT 0 CHECK (spent >= 0));
  CREATE TABLE public.job_hits (user_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.topup_hits (user_id uuid NOT NULL, at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE public.payment_reviews (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id text, trx_id text, amount numeric, reason text NOT NULL,
    resolved boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (trx_id, reason)
  );
  CREATE TABLE public.topups (
    trx_id text PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id),
    amount bigint NOT NULL CHECK (amount > 0), created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE public.wallets (
    user_id uuid PRIMARY KEY REFERENCES auth.users(id),
    balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0)
  );
  CREATE TABLE public.ledger (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id),
    delta bigint NOT NULL CHECK (delta <> 0),
    balance_after bigint NOT NULL CHECK (balance_after >= 0),
    reason text NOT NULL, ref text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reason, ref),
    CONSTRAINT ledger_reason_check CHECK (reason = ANY (ARRAY['topup','job','refund','admin']))
  );
  CREATE TABLE public.orders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    amount_bdt integer NOT NULL CHECK (amount_bdt >= 50),
    credit bigint NOT NULL CHECK (credit > 0),
    status text NOT NULL DEFAULT 'pending', trx_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT orders_status_check CHECK (status = ANY (ARRAY['pending','paid']))
  );
  CREATE TABLE public.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES auth.users(id),
    idem_key text NOT NULL, prompt text NOT NULL, seconds integer NOT NULL,
    resolution text NOT NULL, cost bigint NOT NULL CHECK (cost > 0),
    status text NOT NULL DEFAULT 'queued', provider_task_id text UNIQUE,
    video_key text, created_at timestamptz NOT NULL DEFAULT now(),
    status_at timestamptz NOT NULL DEFAULT now(), last_checked_at timestamptz,
    review_reason text, model text, provider text,
    params_json jsonb NOT NULL DEFAULT '{}'::jsonb, estimated_usd numeric,
    UNIQUE (user_id, idem_key)
  );
  CREATE OR REPLACE FUNCTION public.add_credit(p_user uuid, p_trx text, p_amount bigint) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $fn$
  DECLARE v_bal bigint;
  BEGIN
    INSERT INTO public.topups(trx_id, user_id, amount) VALUES (p_trx, p_user, p_amount);
    INSERT INTO public.wallets AS w (user_id, balance) VALUES (p_user, p_amount)
    ON CONFLICT (user_id) DO UPDATE SET balance = w.balance + p_amount
    RETURNING w.balance INTO v_bal;
    INSERT INTO public.ledger(user_id, delta, balance_after, reason, ref) VALUES (p_user, p_amount, v_bal, 'topup', p_trx);
  END $fn$;

  INSERT INTO public.wallets (user_id, balance) VALUES ('${USER_1}', 100000);
`;

test('20261226_dynamic_platform.sql applies idempotently and enforces atomic billing, refunds, RLS, and hash isolation', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(BASE_REPLICA_SQL);
    await pg.exec(LIVE_UPGRADE_SQL);
    // Run twice to guarantee idempotency
    await pg.exec(DYNAMIC_MIGRATION_SQL);
    await pg.exec(DYNAMIC_MIGRATION_SQL);

    // 1. RLS enabled on both new tables & api_keys completely revoked from client roles
    const rls = await pg.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('api_keys','generations') ORDER BY tablename`,
    );
    assert.deepEqual(rls.rows, [
      { tablename: 'api_keys', rowsecurity: true },
      { tablename: 'generations', rowsecurity: true },
    ]);

    const apiKeyPerms = await pg.query<{ anon: boolean; auth: boolean; svc: boolean }>(
      `SELECT
         has_table_privilege('anon', 'public.api_keys', 'SELECT') AS anon,
         has_table_privilege('authenticated', 'public.api_keys', 'SELECT') AS auth,
         has_table_privilege('service_role', 'public.api_keys', 'SELECT') AS svc`,
    );
    assert.deepEqual(apiKeyPerms.rows[0], { anon: false, auth: false, svc: true });

    // 2. Reject invalid api_keys scope & malformed hash
    const validHash = 'a'.repeat(64);
    await pg.query(
      `INSERT INTO public.api_keys (user_id, name, key_prefix, key_hash, scopes) VALUES ($1, 'Prod Key', 'vk_live_12345678', $2, ARRAY['generate','read'])`,
      [USER_1, validHash],
    );
    await assert.rejects(() =>
      pg.query(
        `INSERT INTO public.api_keys (user_id, name, key_prefix, key_hash, scopes) VALUES ($1, 'Bad', 'vk_live_12345678', $2, ARRAY['admin'])`,
        [USER_1, 'b'.repeat(64)],
      ),
    );
    await assert.rejects(() =>
      pg.query(
        `INSERT INTO public.api_keys (user_id, name, key_prefix, key_hash, scopes) VALUES ($1, 'BadHash', 'vk_live_12345678', 'plaintext-secret', ARRAY['read'])`,
        [USER_1],
      ),
    );

    // 3. All RPCs strictly locked to service_role and search_path=""
    for (const fn of [
      'public.reserve_generation(uuid, text, text, text, text, jsonb, bigint, numeric)',
      'public.claim_generation(uuid)',
      'public.set_generation_task(uuid, text)',
      'public.finish_generation(uuid, jsonb, text, numeric, bigint, integer, integer, boolean)',
      'public.fail_generation(uuid)',
      'public.claim_running_generations(integer)',
    ]) {
      const p = await pg.query<{ svc: boolean; anon: boolean; auth: boolean }>(
        `SELECT
           has_function_privilege('service_role', $1, 'EXECUTE') AS svc,
           has_function_privilege('anon', $1, 'EXECUTE') AS anon,
           has_function_privilege('authenticated', $1, 'EXECUTE') AS auth`,
        [fn],
      );
      assert.deepEqual(p.rows[0], { svc: true, anon: false, auth: false }, fn);
    }

    // 4. Atomic reserve_generation + idempotency + key_reused guard
    const gen1 = (
      await pg.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'gen_idem_001', 'text', 'claude-fable-5-2', 'beatapi', '{"messages":[]}'::jsonb, 20000, 0.1111) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    const gen1Retry = (
      await pg.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'gen_idem_001', 'text', 'claude-fable-5-2', 'beatapi', '{"messages":[]}'::jsonb, 20000, 0.1111) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    assert.equal(gen1Retry, gen1);

    await assert.rejects(
      () =>
        pg.query(
          `SELECT public.reserve_generation($1, 'gen_idem_001', 'image', 'nano-banana-3', 'beatapi', '{}'::jsonb, 5000, 0.03)`,
          [USER_1],
        ),
      /key_reused/,
    );

    await assert.rejects(
      () =>
        pg.query(
          `SELECT public.reserve_generation($1, 'gen_idem_over', 'image', 'nano-banana-3', 'beatapi', '{}'::jsonb, 999999, 5.0)`,
          [USER_1],
        ),
      /no_balance/,
    );

    // 5. Claim + finish with exact partial usage refund (capped & strictly idempotent)
    assert.equal((await pg.query<{ ok: boolean }>(`SELECT public.claim_generation($1) AS ok`, [gen1])).rows[0].ok, true);
    assert.equal((await pg.query<{ ok: boolean }>(`SELECT public.claim_generation($1) AS ok`, [gen1])).rows[0].ok, false);

    const refund = (
      await pg.query<{ r: string }>(
        `SELECT public.finish_generation($1, '{"ok":true}'::jsonb, NULL, 0.02, 16000, 120, 80, false)::text AS r`,
        [gen1],
      )
    ).rows[0].r;
    assert.equal(refund, '16000');

    // Second finish_generation must be a no-op (zero double refund)
    const refundDup = (
      await pg.query<{ r: string }>(
        `SELECT public.finish_generation($1, '{"ok":true}'::jsonb, NULL, 0.02, 16000, 120, 80, false)::text AS r`,
        [gen1],
      )
    ).rows[0].r;
    assert.equal(refundDup, '0');

    // Wallet should be 100000 - 20000 + 16000 = 96000
    const bal1 = (await pg.query<{ b: string }>(`SELECT balance::text AS b FROM public.wallets WHERE user_id = $1`, [USER_1])).rows[0].b;
    assert.equal(bal1, '96000');

    // 6. Async image generation: reserve -> claim -> set_task -> claim_running_generations -> fail_generation (100% refund)
    const gen2 = (
      await pg.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'gen_img_001', 'image', 'nano-banana-3', 'beatapi', '{"prompt":"cat"}'::jsonb, 6000, 0.03) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    assert.equal((await pg.query<{ ok: boolean }>(`SELECT public.claim_generation($1) AS ok`, [gen2])).rows[0].ok, true);
    assert.equal(
      (await pg.query<{ ok: boolean }>(`SELECT public.set_generation_task($1, 'task_img_123') AS ok`, [gen2])).rows[0].ok,
      true,
    );

    const picked = await pg.query<{ id: string }>(`SELECT id FROM public.claim_running_generations(5)`);
    assert.deepEqual(picked.rows, [{ id: gen2 }]);
    // Cooldown prevents duplicate poll within 20s
    assert.equal((await pg.query(`SELECT id FROM public.claim_running_generations(5)`)).rows.length, 0);

    assert.equal((await pg.query<{ ok: boolean }>(`SELECT public.fail_generation($1) AS ok`, [gen2])).rows[0].ok, true);
    assert.equal((await pg.query<{ ok: boolean }>(`SELECT public.fail_generation($1) AS ok`, [gen2])).rows[0].ok, false);

    // Wallet back to 96000 after 100% refund
    const bal2 = (await pg.query<{ b: string }>(`SELECT balance::text AS b FROM public.wallets WHERE user_id = $1`, [USER_1])).rows[0].b;
    assert.equal(bal2, '96000');

    // Check ledger reasons recorded cleanly
    const reasons = (
      await pg.query<{ reason: string }>(`SELECT reason FROM public.ledger WHERE user_id = $1 ORDER BY id`, [USER_1])
    ).rows.map((r) => r.reason);
    assert.deepEqual(reasons, ['generation', 'generation_usage_refund', 'generation', 'generation_refund']);
  } finally {
    await pg.close();
  }
});
