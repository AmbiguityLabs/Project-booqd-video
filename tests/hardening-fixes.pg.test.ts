import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const BASE_LIVE_SQL = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN;
  CREATE SCHEMA IF NOT EXISTS auth;
  CREATE TABLE auth.users (id uuid PRIMARY KEY);
  CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT NULL::uuid $$;

  CREATE TABLE public.wallets (
    user_id uuid PRIMARY KEY,
    balance bigint NOT NULL CHECK (balance >= 0)
  );
  CREATE TABLE public.ledger (
    id bigserial PRIMARY KEY,
    user_id uuid NOT NULL,
    delta bigint NOT NULL,
    balance_after bigint NOT NULL,
    reason text NOT NULL CHECK (reason IN ('topup', 'job', 'refund', 'admin')),
    ref text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (reason, ref)
  );
  CREATE TABLE public.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'queued',
    cost bigint NOT NULL DEFAULT 100
  );
  CREATE TABLE public.job_hits (
    id bigserial PRIMARY KEY,
    user_id uuid NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
  );
`;

const MIGRATION_1 = fs.readFileSync(
  path.resolve('supabase/migrations/20261226_dynamic_platform.sql'),
  'utf8',
);
const MIGRATION_2 = fs.readFileSync(
  path.resolve('supabase/migrations/20261227_hardening_fixes.sql'),
  'utf8',
);

const USER_1 = '11111111-1111-4111-8111-111111111111';

test('20261227_hardening_fixes.sql fixes trigger wipe, daily cap, partial/queued refunds, rate lock, and upload quota', async () => {
  const db = new PGlite();
  try {
    await db.exec(BASE_LIVE_SQL);
    await db.exec(MIGRATION_1);
    await db.exec(MIGRATION_2);

    await db.query(`INSERT INTO auth.users (id) VALUES ($1)`, [USER_1]);
    await db.query(`INSERT INTO public.wallets (user_id, balance) VALUES ($1, 100000)`, [USER_1]);

    // 1. Trigger preserves 'undercharged_usage' even when row previously had 'timeout'
    const g1 = (
      await db.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'idem_trig_01', 'image', 'flux-3.1', 'beatapi', '{"prompt":"a"}'::jsonb, 1000, 0.01) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    await db.query(`SELECT public.claim_generation($1)`, [g1]);
    await db.query(`SELECT public.set_generation_task($1, 'task_trig_1')`, [g1]);
    await db.query(`UPDATE public.generations SET review_reason = 'timeout' WHERE id = $1`, [g1]);
    await db.query(
      `SELECT public.finish_generation($1, '{"ok":true}'::jsonb, NULL, 0.05, 0, NULL, NULL, true)`,
      [g1],
    );
    const g1Row = (
      await db.query<{ status: string; review_reason: string | null }>(
        `SELECT status, review_reason FROM public.generations WHERE id = $1`,
        [g1],
      )
    ).rows[0];
    assert.equal(g1Row.status, 'done');
    assert.equal(g1Row.review_reason, 'undercharged_usage');

    // Status change WITHOUT changing review_reason still clears stale review_reason
    const gClear = (
      await db.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'idem_trig_02', 'image', 'flux-3.1', 'beatapi', '{"prompt":"b"}'::jsonb, 500, 0.005) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    await db.query(`UPDATE public.generations SET review_reason = 'stale_flag' WHERE id = $1`, [gClear]);
    await db.query(`SELECT public.claim_generation($1)`, [gClear]);
    const gClearRow = (
      await db.query<{ review_reason: string | null }>(
        `SELECT review_reason FROM public.generations WHERE id = $1`,
        [gClear],
      )
    ).rows[0];
    assert.equal(gClearRow.review_reason, null);

    // 2. Global daily cap (Asia/Dhaka) blocks new requests without debiting wallet, allows idempotent retry, releases on refund
    await db.query(`UPDATE public.daily_spend_config SET cap_credits = 2000 WHERE id = 1`);
    // Already spent 1500 today (g1=1000, gClear=500). New 600 must fail with daily_cap!
    await assert.rejects(
      () =>
        db.query(
          `SELECT public.reserve_generation($1, 'idem_cap_fail', 'image', 'flux-3.1', 'beatapi', '{"prompt":"c"}'::jsonb, 600, 0.006)`,
          [USER_1],
        ),
      /daily_cap/,
    );
    // Wallet unchanged after rejected cap
    const balAfterCap = (
      await db.query<{ balance: string }>(`SELECT balance::text FROM public.wallets WHERE user_id = $1`, [USER_1])
    ).rows[0].balance;
    assert.equal(balAfterCap, '98500');

    // Idempotent retry of existing g1 still succeeds even near cap
    const retryG1 = (
      await db.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'idem_trig_01', 'image', 'flux-3.1', 'beatapi', '{"prompt":"a"}'::jsonb, 1000, 0.01) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    assert.equal(retryG1, g1);

    // 3. Atomic queued-only fail refunds gClear (no longer queued) -> false; real queued -> true + releases daily spend
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.fail_queued_generation($1) AS ok`, [gClear])).rows[0].ok,
      false,
    );
    const gQueued = (
      await db.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'idem_queued_1', 'image', 'flux-3.1', 'beatapi', '{"prompt":"q"}'::jsonb, 500, 0.005) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.fail_queued_generation($1) AS ok`, [gQueued])).rows[0].ok,
      true,
    );
    // Daily spend released from 2000 back to 1500
    const spentAfterQ = (
      await db.query<{ spent_credits: string }>(`SELECT spent_credits::text FROM public.daily_spend LIMIT 1`)
    ).rows[0].spent_credits;
    assert.equal(spentAfterQ, '1500');

    // 4. Partial failure refund: charged 200 of 500 -> refund 300 with ledger row + daily_spend released by 300
    const partialRefund = (
      await db.query<{ r: string }>(
        `SELECT public.fail_generation_partial($1, 200, 0.002)::text AS r`,
        [gClear],
      )
    ).rows[0].r;
    assert.equal(partialRefund, '300');
    const spentAfterPartial = (
      await db.query<{ spent_credits: string }>(`SELECT spent_credits::text FROM public.daily_spend LIMIT 1`)
    ).rows[0].spent_credits;
    assert.equal(spentAfterPartial, '1200');

    // Partial failure with FULL charge (refund = 0) writes NO ledger row
    const gFullCharge = (
      await db.query<{ id: string }>(
        `SELECT public.reserve_generation($1, 'idem_full_chg', 'image', 'flux-3.1', 'beatapi', '{"prompt":"f"}'::jsonb, 400, 0.004) AS id`,
        [USER_1],
      )
    ).rows[0].id;
    const ledgerCountBefore = (
      await db.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.ledger WHERE ref = $1 AND reason = 'generation_refund'`, [gFullCharge])
    ).rows[0].c;
    const zeroRefund = (
      await db.query<{ r: string }>(`SELECT public.fail_generation_partial($1, 400, 0.004)::text AS r`, [gFullCharge])
    ).rows[0].r;
    assert.equal(zeroRefund, '0');
    const ledgerCountAfter = (
      await db.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.ledger WHERE ref = $1 AND reason = 'generation_refund'`, [gFullCharge])
    ).rows[0].c;
    assert.equal(ledgerCountBefore, '0');
    assert.equal(ledgerCountAfter, '0');

    // 5. hit_job_create still enforces 10/min
    for (let i = 0; i < 10; i++) {
      assert.equal(
        (await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_1])).rows[0].ok,
        true,
      );
    }
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_1])).rows[0].ok,
      false,
    );

    // 6. hit_upload enforces byte quota (250 MB/hr)
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.hit_upload($1, 200000000) AS ok`, [USER_1])).rows[0].ok,
      true,
    );
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.hit_upload($1, 100000000) AS ok`, [USER_1])).rows[0].ok,
      false,
    );
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.hit_upload($1, 50000000) AS ok`, [USER_1])).rows[0].ok,
      true,
    );

    // 7. Security: anon/authenticated cannot execute new RPCs
    await db.exec(`SET ROLE authenticated`);
    await assert.rejects(() => db.query(`SELECT public.fail_generation_partial($1, 0)`, [gClear]), /permission denied/);
    await assert.rejects(() => db.query(`SELECT public.fail_queued_generation($1)`, [gQueued]), /permission denied/);
    await assert.rejects(() => db.query(`SELECT public.hit_upload($1, 10)`, [USER_1]), /permission denied/);
    await db.exec(`RESET ROLE`);
  } finally {
    await db.close();
  }
});

test('20261228_five_fixes.sql: fail_job_partial handles partial/zero video failure refunds and restricts execute', async () => {
  const db = new PGlite();
  try {
    const sql2028 = fs.readFileSync(new URL('../supabase/migrations/20261228_five_fixes.sql', import.meta.url), 'utf8');
    await db.exec(`
      DO $$ BEGIN CREATE ROLE anon NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE authenticated NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;
      DO $$ BEGIN CREATE ROLE service_role NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

      CREATE TABLE public.wallets (
        user_id uuid PRIMARY KEY,
        balance bigint NOT NULL DEFAULT 0 CHECK (balance >= 0)
      );
      CREATE TABLE public.ledger (
        id bigserial PRIMARY KEY,
        user_id uuid NOT NULL,
        delta bigint NOT NULL,
        balance_after bigint NOT NULL,
        reason text NOT NULL,
        ref text,
        UNIQUE (reason, ref)
      );
      CREATE TABLE public.jobs (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        status text NOT NULL,
        cost bigint NOT NULL,
        review_reason text
      );
      INSERT INTO public.wallets (user_id, balance) VALUES ('${USER_1}', 0);
      INSERT INTO public.jobs (id, user_id, status, cost) VALUES
        ('aaaa1111-1111-4111-8111-111111111111', '${USER_1}', 'running', 10000),
        ('bbbb2222-2222-4222-8222-222222222222', '${USER_1}', 'running', 5000);
    `);
    await db.exec(sql2028);

    // Partial refund: 10000 cost - 1800 moderation charge = 8200 refunded
    const r1 = (await db.query<{ r: string }>(`SELECT public.fail_job_partial('aaaa1111-1111-4111-8111-111111111111', 1800, 0.01)::text AS r`)).rows[0].r;
    assert.equal(r1, '8200');
    const j1 = (await db.query<{ status: string; review_reason: string; refunded_credits: string; actual_usd: string }>(
      `SELECT status, review_reason, refunded_credits::text, actual_usd::text FROM public.jobs WHERE id = 'aaaa1111-1111-4111-8111-111111111111'`,
    )).rows[0];
    assert.equal(j1.status, 'failed');
    assert.equal(j1.review_reason, 'partial_failure_charge');
    assert.equal(j1.refunded_credits, '8200');
    assert.equal(j1.actual_usd, '0.0100');

    // Second call is idempotent (0 refunded)
    const r1Again = (await db.query<{ r: string }>(`SELECT public.fail_job_partial('aaaa1111-1111-4111-8111-111111111111', 0, 0)::text AS r`)).rows[0].r;
    assert.equal(r1Again, '0');

    // Full charge retained -> refund = 0, no ledger row created
    const r2 = (await db.query<{ r: string }>(`SELECT public.fail_job_partial('bbbb2222-2222-4222-8222-222222222222', 5000, 0.03)::text AS r`)).rows[0].r;
    assert.equal(r2, '0');
    const c2 = (await db.query<{ c: string }>(`SELECT count(*)::text AS c FROM public.ledger WHERE ref = 'bbbb2222-2222-4222-8222-222222222222'`)).rows[0].c;
    assert.equal(c2, '0');

    // Balance matches 8200 exactly
    const bal = (await db.query<{ b: string }>(`SELECT balance::text AS b FROM public.wallets WHERE user_id = '${USER_1}'`)).rows[0].b;
    assert.equal(bal, '8200');

    // authenticated cannot execute fail_job_partial
    await db.exec(`SET ROLE authenticated`);
    await assert.rejects(() => db.query(`SELECT public.fail_job_partial('aaaa1111-1111-4111-8111-111111111111', 0)`), /permission denied/);
    await db.exec(`RESET ROLE`);
  } finally {
    await db.close();
  }
});
