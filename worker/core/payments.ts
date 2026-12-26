import type { Env } from '../types.ts';
import { ALLOWED_MFS, MAX_TOPUP_BDT, MAX_WEBHOOK_AGE_SEC, MIN_TOPUP_BDT_DEFAULT, STRICT_UUID_RE, getMinTopupBdt } from './config.ts';
import { db, requireAuth, rpc } from './db.ts';
import { jsonResponse, validHmacHex } from './http.ts';

async function markOrderFailedIfEnabled(env: Env, orderId: string, reason: string): Promise<void> {
  if (env.USE_FAIL_ORDER_RPC !== 'true') return;
  try {
    await rpc(env, 'fail_order', { p_order: orderId, p_reason: reason });
  } catch (err) {
    console.log('Could not mark order as failed', orderId, reason, err instanceof Error ? err.message : String(err));
  }
}

async function saveReviewSafe(env: Env, e: Record<string, unknown> | null, reason: string): Promise<void> {
  try {
    const orderId =
      typeof e?.merchant_order_id === 'string' && STRICT_UUID_RE.test(e.merchant_order_id)
        ? e.merchant_order_id
        : null;
    const trxId = typeof e?.txn_id === 'string' ? e.txn_id.slice(0, 128) : null;
    const amount = Number.isInteger(e?.amount) ? (e?.amount as number) : null;

    await db(env, 'payment_reviews?on_conflict=trx_id,reason', {
      method: 'POST',
      headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify({ order_id: orderId, trx_id: trxId, amount, reason }),
    });
  } catch (err) {
    console.log('Could not save payment review record', reason, err instanceof Error ? err.message : String(err));
  }
}

export async function handleTopup(req: Request, env: Env): Promise<Response> {
  const auth = await requireAuth(req, env, 'billing');
  if (!auth.ok) {
    return jsonResponse(env, { error: auth.code, message: auth.message }, auth.status);
  }
  const uid = auth.principal.userId;

  const minTopup = getMinTopupBdt(env);
  const payload = (await req.json().catch(() => null)) as { amount?: unknown } | null;
  const amount = payload?.amount;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < minTopup || amount > MAX_TOPUP_BDT) {
    return jsonResponse(env, { error: 'amount', message: `Please enter a whole amount between ${minTopup} and ${MAX_TOPUP_BDT} BDT.` }, 400);
  }

  // Fail closed BEFORE consuming rate-limit or creating orphan pending orders
  if (!env.VT_SECRET_KEY?.trim() || !env.SITE_URL?.trim()) {
    return jsonResponse(env, { error: 'payments_unconfigured', message: 'Top-up payments are temporarily unavailable. Please try again later.' }, 500);
  }
  let validSiteUrl = false;
  try {
    const u = new URL(env.SITE_URL);
    validSiteUrl = u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  } catch {
    validSiteUrl = false;
  }
  if (!validSiteUrl) {
    return jsonResponse(env, { error: 'payments_unconfigured', message: 'Top-up payments are temporarily unavailable. Please try again later.' }, 500);
  }

  if (!(await rpc<boolean>(env, 'hit_topup', { p_user: uid }))) {
    return jsonResponse(env, { error: 'rate_limited', message: 'Too many top-up attempts. Please wait a moment and try again.' }, 429);
  }

  const orderId = await rpc<string>(env, 'create_order', { p_user: uid, p_bdt: amount });
  let res: Response;
  try {
    res = await fetch('https://vtapi.byzo.cc/v1/checkout/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': env.VT_SECRET_KEY },
      body: JSON.stringify({
        amount,
        merchant_order_id: orderId,
        success_url: `${env.SITE_URL}/wallet`,
        expires_in_seconds: 3600,
      }),
    });
  } catch (err) {
    console.log('Network error while creating checkout session', orderId, err instanceof Error ? err.message : String(err));
    await markOrderFailedIfEnabled(env, orderId, 'network_error');
    return jsonResponse(env, { error: 'checkout', message: 'Unable to start checkout right now. Please try again shortly.' }, 502);
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    console.log('Checkout session creation failed', orderId, res.status, errText.slice(0, 200));
    await markOrderFailedIfEnabled(env, orderId, `http_${res.status}`);
    return jsonResponse(env, { error: 'checkout', message: 'Unable to start checkout right now. Please try again shortly.' }, 502);
  }

  const session = (await res.json().catch(() => null)) as { checkout_url?: unknown } | null;
  if (typeof session?.checkout_url !== 'string' || !session.checkout_url) {
    await markOrderFailedIfEnabled(env, orderId, 'missing_checkout_url');
    return jsonResponse(env, { error: 'checkout' }, 502);
  }

  try {
    if (new URL(session.checkout_url).protocol !== 'https:') throw new Error('non_https');
  } catch {
    await markOrderFailedIfEnabled(env, orderId, 'invalid_checkout_url');
    return jsonResponse(env, { error: 'checkout' }, 502);
  }

  return jsonResponse(env, { url: session.checkout_url });
}

export async function handleVerifyTakaWebhook(req: Request, env: Env): Promise<Response> {
  const raw = await req.arrayBuffer();
  const sig = req.headers.get('X-VerifyTaka-Signature');
  if (!(await validHmacHex(raw, sig, env.VT_WEBHOOK_SECRET))) {
    return jsonResponse(env, { error: 'signature' }, 401);
  }

  const tsHeader = req.headers.get('X-VerifyTaka-Timestamp');
  if (env.REQUIRE_WEBHOOK_TIMESTAMP === 'true' && !tsHeader) {
    return jsonResponse(env, { error: 'missing_timestamp' }, 401);
  }
  if (tsHeader) {
    const tsSec = Number(tsHeader);
    if (!Number.isFinite(tsSec) || Math.abs(Date.now() / 1000 - tsSec) > MAX_WEBHOOK_AGE_SEC) {
      return jsonResponse(env, { error: 'stale_timestamp' }, 401);
    }
  }

  let e: Record<string, unknown>;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(env, { error: 'invalid_payload' }, 400);
    }
    e = parsed as Record<string, unknown>;
  } catch {
    return jsonResponse(env, { error: 'invalid_json' }, 400);
  }

  if (e.event === 'payment.underpaid') {
    await saveReviewSafe(env, e, 'underpaid');
    return jsonResponse(env, { ignored: true });
  }
  if (e.event !== 'payment.verified') return jsonResponse(env, { ignored: true });

  if (
    typeof e.merchant_order_id !== 'string' ||
    !STRICT_UUID_RE.test(e.merchant_order_id) ||
    typeof e.txn_id !== 'string' ||
    !e.txn_id.trim() ||
    typeof e.amount !== 'number' ||
    !Number.isInteger(e.amount) ||
    e.amount < MIN_TOPUP_BDT_DEFAULT ||
    e.amount > MAX_TOPUP_BDT
  ) {
    await saveReviewSafe(env, e, 'invalid_fields');
    return jsonResponse(env, { error: 'invalid_fields' }, 400);
  }

  if (e.crypto_payment === true) {
    await saveReviewSafe(env, e, 'crypto');
    return jsonResponse(env, { ignored: true });
  }

  const mfsType = typeof e.mfs_type === 'string' ? e.mfs_type.trim().toUpperCase() : '';
  const badMethod = e.verification_method !== undefined && e.verification_method !== 'trxid';
  if (badMethod || !ALLOWED_MFS.has(mfsType)) {
    await saveReviewSafe(env, e, 'method');
    return jsonResponse(env, { ignored: true });
  }

  try {
    await rpc(env, 'settle_order', {
      p_order: e.merchant_order_id,
      p_trx: e.txn_id.trim(),
      p_bdt: e.amount,
    });
  } catch (err) {
    console.log('Order settlement failed', e.merchant_order_id, err instanceof Error ? err.message : String(err));
    await saveReviewSafe(env, e, 'settle_failed');
    return jsonResponse(env, { error: 'settle_failed', message: 'Unable to settle payment right now. It has been queued for review.' }, 500);
  }

  return jsonResponse(env, { ok: true });
}
