import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';

const SCHEMA_PATH = resolve(process.cwd(), 'supabase/schema.sql');
const SCHEMA_SQL = readFileSync(SCHEMA_PATH, 'utf8');

const USER_1 = '11111111-1111-4111-8111-111111111111';
const USER_2 = '22222222-2222-4222-8222-222222222222';

test('baseline schema enforces RLS, service_role-only RPCs, payment safety, and full job lifecycle', async () => {
  const db = new PGlite();
  try {
    await db.exec(SCHEMA_SQL);

    // 1. RLS enabled on every public table
    const tables = await db.query<{ tablename: string; rowsecurity: boolean }>(
      `SELECT tablename, rowsecurity
       FROM pg_tables
       WHERE schemaname = 'public'
       ORDER BY tablename`,
    );
    assert.deepEqual(
      tables.rows.map((r) => r.tablename),
      ['jobs', 'ledger', 'orders', 'payment_reviews', 'rate_limits', 'realtime_sessions', 'wallets'],
    );
    for (const row of tables.rows) {
      assert.equal(row.rowsecurity, true, `RLS must be enabled on public.${row.tablename}`);
    }

    // 2. All 12 RPCs are executable by service_role ONLY
    const fns = [
      'public.hit_job_create(uuid)',
      'public.hit_topup(uuid)',
      'public.create_order(uuid, integer)',
      'public.settle_order(uuid, text, integer)',
      'public.fail_order(uuid, text)',
      'public.create_job(uuid, text, text, integer, text, text, text, text, text, boolean, integer, text, text, jsonb, numeric)',
      'public.claim_job(uuid)',
      'public.set_task(uuid, text)',
      'public.claim_running_batch(integer)',
      'public.fail_job(uuid)',
      'public.finish_job(uuid, text)',
      'public.reconcile_job_usage(uuid, numeric, numeric, integer, boolean)',
    ];
    for (const fn of fns) {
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

    // 3. Payment order validation & safe settlement
    await assert.rejects(() => db.query(`SELECT public.create_order($1, 49)`, [USER_1]), /amount/);
    await assert.rejects(() => db.query(`SELECT public.create_order($1, 50001)`, [USER_1]), /amount/);

    const o1 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 500) AS id`, [USER_1])).rows[0].id;
    const o2 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 500) AS id`, [USER_2])).rows[0].id;
    const o3 = (await db.query<{ id: string }>(`SELECT public.create_order($1, 200) AS id`, [USER_1])).rows[0].id;

    // Amount mismatch rejected without crediting wallet
    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_BAD_AMT', 499)`, [o1]), /amount_mismatch/);

    // Valid settlement credits wallet & inserts single topup ledger row
    const s1 = await db.query<{ ok: boolean }>(`SELECT public.settle_order($1, 'TRX_VALID_1', 500) AS ok`, [o1]);
    assert.equal(s1.rows[0].ok, true);

    // Duplicate retry with same order + trx_id is an idempotent no-op
    const s1Dup = await db.query<{ ok: boolean }>(`SELECT public.settle_order($1, 'TRX_VALID_1', 500) AS ok`, [o1]);
    assert.equal(s1Dup.rows[0].ok, false);

    // Different trx_id against an already-paid order is rejected
    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_OTHER', 500)`, [o1]), /order_already_paid/);

    // Reusing an already-settled trx_id against another order is rejected
    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_VALID_1', 500)`, [o2]), /trx_already_used/);

    // fail_order never downgrades a paid order, and transitions pending -> failed
    const failPaid = await db.query<{ ok: boolean }>(`SELECT public.fail_order($1, 'timeout') AS ok`, [o1]);
    assert.equal(failPaid.rows[0].ok, false);
    const failPending = await db.query<{ ok: boolean }>(`SELECT public.fail_order($1, 'http_502') AS ok`, [o3]);
    assert.equal(failPending.rows[0].ok, true);
    await assert.rejects(() => db.query(`SELECT public.settle_order($1, 'TRX_AFTER_FAIL', 200)`, [o3]), /order_not_pending/);

    const w1 = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(w1.rows[0].balance, 500);

    // 4. payment_reviews unique upsert works with (trx_id, reason)
    await db.query(
      `INSERT INTO public.payment_reviews (order_id, trx_id, amount, reason)
       VALUES ($1, 'TRX_UNDER', 100, 'underpaid')
       ON CONFLICT (trx_id, reason) DO NOTHING`,
      [o2],
    );
    await db.query(
      `INSERT INTO public.payment_reviews (order_id, trx_id, amount, reason)
       VALUES ($1, 'TRX_UNDER', 100, 'underpaid')
       ON CONFLICT (trx_id, reason) DO NOTHING`,
      [o2],
    );
    const reviewCount = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.payment_reviews`);
    assert.equal(reviewCount.rows[0].cnt, 1);

    // 5. Full job lifecycle: create_job -> claim_job -> set_task -> finish_job
    const j1 = (
      await db.query<{ id: string }>(
        `SELECT public.create_job(
           $1, 'idem_base_001', 'Sunset', 5, '1080p', 't2v', '16:9',
           NULL, NULL, true, 120, 'kling-v4.5-preview', 'beatapi', '{}'::jsonb, 0.788
         ) AS id`,
        [USER_1],
      )
    ).rows[0].id;

    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.claim_job($1) AS ok`, [j1])).rows[0].ok, true);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.claim_job($1) AS ok`, [j1])).rows[0].ok, false);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.set_task($1, 'task_base_1') AS ok`, [j1])).rows[0].ok, true);
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.set_task($1, 'task_base_2') AS ok`, [j1])).rows[0].ok, false);
    assert.equal(
      (await db.query<{ ok: boolean }>(`SELECT public.finish_job($1, '${USER_1}/${j1}.mp4') AS ok`, [j1])).rows[0].ok,
      true,
    );
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.fail_job($1) AS ok`, [j1])).rows[0].ok, false);

    // 6. Rate limits enforce caps atomically
    for (let i = 0; i < 20; i++) {
      assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_2])).rows[0].ok, true);
    }
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_job_create($1) AS ok`, [USER_2])).rows[0].ok, false);

    for (let i = 0; i < 10; i++) {
      assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_topup($1) AS ok`, [USER_2])).rows[0].ok, true);
    }
    assert.equal((await db.query<{ ok: boolean }>(`SELECT public.hit_topup($1) AS ok`, [USER_2])).rows[0].ok, false);

    // 7. Ledger sign/ref invariants enforced at DB level
    await assert.rejects(() =>
      db.query(
        `INSERT INTO public.ledger (user_id, order_id, amount, reason) VALUES ($1, $2, -50, 'topup')`,
        [USER_1, o1],
      ),
    );
    await assert.rejects(() =>
      db.query(
        `INSERT INTO public.ledger (user_id, job_id, amount, reason) VALUES ($1, $2, -10, 'job_usage_refund')`,
        [USER_1, j1],
      ),
    );

    // 8. Usage reconciliation: partial refund capped at cost-1, idempotent on repeat, and undercharge review flag
    const rec1 = await db.query<{ applied: number }>(
      `SELECT public.reconcile_job_usage($1, 0.5, 4.5, 999, false) AS applied`,
      [j1],
    );
    assert.equal(rec1.rows[0].applied, 119); // j1.cost = 120, capped at cost - 1
    const rec2 = await db.query<{ applied: number }>(
      `SELECT public.reconcile_job_usage($1, 0.5, 4.5, 50, false) AS applied`,
      [j1],
    );
    assert.equal(rec2.rows[0].applied, 0);

    const wAfterRec = await db.query<{ balance: number }>(`SELECT balance FROM public.wallets WHERE user_id = $1`, [USER_1]);
    assert.equal(wAfterRec.rows[0].balance, 500 - 120 + 119);

    const usageRefundRows = await db.query<{ cnt: number }>(
      `SELECT count(*)::int AS cnt FROM public.ledger WHERE job_id = $1 AND reason = 'job_usage_refund'`,
      [j1],
    );
    assert.equal(usageRefundRows.rows[0].cnt, 1);

    const recUnder = await db.query<{ applied: number }>(
      `SELECT public.reconcile_job_usage($1, 1.25, 5.0, 0, true) AS applied`,
      [j1],
    );
    assert.equal(recUnder.rows[0].applied, 0);
    const j1Meta = await db.query<{ actual_usd: string; actual_billable_seconds: string; refunded_credits: number; review_reason: string }>(
      `SELECT actual_usd::text, actual_billable_seconds::text, refunded_credits, review_reason FROM public.jobs WHERE id = $1`,
      [j1],
    );
    assert.equal(j1Meta.rows[0].actual_usd, '0.5000');
    assert.equal(j1Meta.rows[0].actual_billable_seconds, '4.50');
    assert.equal(j1Meta.rows[0].refunded_credits, 119);
    assert.equal(j1Meta.rows[0].review_reason, 'undercharged_usage');
  } finally {
    await db.close();
  }
});
