# Multi-Model Billing Cutover Runbook

> **WARNING:** Do **NOT** run `supabase/migrations/20261224_multi_model_billing.sql` or `supabase/schema.sql` on the existing live Supabase database (which already uses its own schema and applied migration `flag_double_payment_and_harden_grants`). Keep `ENABLE_MULTI_MODEL_RPC` off until `CREDITS_PER_USD` is set within `120000..500000`.

Because dropping the legacy 10-arg `create_job` overload and adding the 15-arg `create_job` signature is a **breaking RPC change**, **job creation must be paused** between applying the SQL migration and enabling `ENABLE_MULTI_MODEL_RPC="true"` on the Worker.

## Why pausing is required
- **Old Worker / `ENABLE_MULTI_MODEL_RPC` unset** calls the **10-arg** `create_job` signature.
- **After the migration**, only the **15-arg** `create_job` signature exists (the old one is dropped to prevent PostgREST overload ambiguity).
- During the gap between migration and enabling `ENABLE_MULTI_MODEL_RPC="true"`, any `POST /jobs` request would fail with `404`/`500` from PostgREST (and should never silently hit the old pricing formula).
- Existing **polling**, **video downloads**, **uploads**, **`/models`**, **top-ups**, and **webhooks** do not call `create_job` and continue working (once `claim_running_batch` keeps returning all required columns).

## Step-by-step cutover

### 1. Reconcile & back up live database (no downtime)
Run the read-only inspection queries at the top of `supabase/migrations/20261224_multi_model_billing.sql` and save the full output for:
- `public.wallets` (columns, constraints, triggers)
- `public.ledger` (columns, amount sign convention, `reason` enum/check, unique indexes, triggers)
- `public.jobs` (verify `idem_key`, `cost`, constraints, triggers)
- `pg_get_functiondef` of `create_job`, `claim_running_batch`, `fail_job`, `finish_job`, `claim_job`, `set_task`

Paste the saved live bodies into `supabase/rollbacks/20261224_multi_model_billing.down.sql` so rollback is instant and exact.

### 2. Rehearse on staging / local Postgres
Run the automated migration test against a copy of your reconciled old schema:
```bash
npm test
```
(`tests/migration.pg.test.ts` runs the old schema + migration + `create_job` / `claim_running_batch` / `fail_job` / `finish_job` on real PostgreSQL via PGlite.)

### 3. Pause job creation (start maintenance window)
Pause new `POST /jobs` calls before running the migration:
- **Preferred:** Enable your frontend maintenance banner / disable the Generate button and pause any API clients calling `POST /jobs`.
- **Server-side backstop (optional):** Add a temporary Cloudflare WAF/Rate Limit rule blocking `POST /jobs` with `503` (or wait until in-flight `POST /jobs` requests drain for ~30 seconds).
- Confirm no new `queued` jobs are arriving:
  ```sql
  SELECT count(*), status
  FROM public.jobs
  WHERE created_at > now() - interval '2 minutes'
  GROUP BY status;
  ```

### 4. Apply the SQL migration
Run the reconciled `supabase/migrations/20261224_multi_model_billing.sql` inside its `BEGIN; ... COMMIT;` transaction in Supabase SQL Editor.

Immediately verify:
```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public' AND p.proname IN ('create_job', 'claim_running_batch', 'fail_job', 'finish_job');
```
Confirm only **one** `create_job` overload exists (the 15-arg version) and `EXECUTE` is granted only to `service_role`.

### 5. Deploy new Worker code (flags still off)
Deploy the updated Worker code while keeping:
- `ENABLE_MULTI_MODEL_RPC` unset (or `"false"`)
- `ALLOW_ALL_MODELS` unset (or `"false"`)
- `CREDITS_PER_USD` set to your approved value (including margin)

Verify `GET /models` returns HTTP 200 and only `kling-v4.5-preview` has `enabled: true`.

### 6. Enable multi-model RPC (still Kling-only)
Set `ENABLE_MULTI_MODEL_RPC="true"` on the Worker (keep `ALLOW_ALL_MODELS` unset / `"false"`).

While job creation is still restricted to your test account, run smoke checks:
1. Create a `kling-v4.5-preview` **1080p** job → verify `jobs.model`, `jobs.provider='beatapi'`, `jobs.cost`, `wallets.balance` debit, and `ledger` debit row.
2. Create a `kling-v4.5-preview` **480p draft** job → verify `provider='beatapi'`, polls BeatAPI, exposes `draft_task_id` only to the owner once `done`.
3. Create a **`draft_final`** job from that draft → verify `mode='draft_final'`, `aspect_ratio IS NULL`, billed at the real draft duration.
4. Create a `kling-v4.5-preview` **480p non-draft** job → verify `provider='piapi'` and polls PiAPI.
5. Verify reusing `idem_key` with different params returns `400 key_reused` without debiting.
6. Confirm a failed job refunds `wallets.balance` and writes a single refund row in `ledger`.

### 7. Resume job creation (Kling-only)
Remove the maintenance block / WAF rule on `POST /jobs` and monitor logs for 15–30 minutes (watch for `pricing_config`, `invalid_cost`, `key_reused`, `invalid_draft`, `missing_model`, `send_unknown`).

### 8. Enable all 34 models
Only after Kling-only traffic and cron polling look clean, set `ALLOW_ALL_MODELS="true"`. Verify `GET /models` shows all 34 models with `enabled: true`, and test one low-cost model (`muse-video-2`) and one high-cost model (`seedance-2.6`) for exact `cost` and `ledger` entries.

## Emergency rollback
1. Pause `POST /jobs` again.
2. Unset `ALLOW_ALL_MODELS` and `ENABLE_MULTI_MODEL_RPC` (redeploy previous Worker if needed).
3. Run your reconciled `supabase/rollbacks/20261224_multi_model_billing.down.sql` with the exact saved pre-migration function definitions.
4. Resume `POST /jobs`.
