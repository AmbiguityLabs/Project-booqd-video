// Secrets: SUPABASE_URL, SERVICE_KEY, VT_SECRET_KEY, VT_WEBHOOK_SECRET, SITE_URL, PIAPI_KEY, BEATAPI_KEY
// 480p = PiAPI, 1080p = BeatAPI | R2: VIDEOS | Cron: * * * * *
// আগে harden.sql চালাতে হবে | 1 credit = ৳1 = 1000 unit
const json = (env, data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': env.SITE_URL,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  },
});

async function db(env, path, init = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SERVICE_KEY,
      Authorization: `Bearer ${env.SERVICE_KEY}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${path.split('?')[0]}: ${text}`);
  return text ? JSON.parse(text) : null; // void function খালি উত্তর দেয়
}
const rpc = (env, fn, args) => db(env, `rpc/${fn}`, { method: 'POST', body: JSON.stringify(args) });
const patchJobs = (env, filter, body) => db(env, `jobs?${filter}`, {
  method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify(body),
});
const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();

async function userId(req, env) {
  const auth = req.headers.get('Authorization');
  if (!auth) return null;
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SERVICE_KEY, Authorization: auth },
  });
  return r.ok ? (await r.json()).id : null;
}

async function validSignature(raw, sig, secret) {
  if (!secret || !/^[0-9a-f]{64}$/i.test(sig || '')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(sig.match(/../g), h => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', key, bytes, raw);
}

async function topup(req, env) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);
  const amount = (await req.json().catch(() => null))?.amount;
  if (!Number.isInteger(amount) || amount < 50)
    return json(env, { error: 'amount' }, 400);
  if (!await rpc(env, 'hit_topup', { p_user: uid }))
    return json(env, { error: 'rate_limited' }, 429);
  const orderId = await rpc(env, 'create_order', { p_user: uid, p_bdt: amount });
  const r = await fetch('https://vtapi.byzo.cc/v1/checkout/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': env.VT_SECRET_KEY },
    body: JSON.stringify({
      amount,
      merchant_order_id: orderId,
      success_url: `${env.SITE_URL}/wallet`,
      expires_in_seconds: 3600,
    }),
  });
  if (!r.ok) {
    console.log('checkout failed', r.status, await r.text());
    return json(env, { error: 'checkout' }, 502);
  }
  const session = await r.json();
  if (!session.checkout_url) {
    console.log('no checkout_url; fields:', Object.keys(session).join());
    return json(env, { error: 'checkout' }, 502);
  }
  return json(env, { url: session.checkout_url });
}

// একই trx + কারণ দুবার জমা হয় না
const saveReview = (env, e, reason) => db(env, 'payment_reviews?on_conflict=trx_id,reason', {
  method: 'POST',
  headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
  body: JSON.stringify({
    order_id: e.merchant_order_id, trx_id: e.txn_id, amount: e.amount, reason,
  }),
});

async function webhook(req, env) {
  const raw = await req.arrayBuffer();
  const sig = req.headers.get('X-VerifyTaka-Signature');
  if (!await validSignature(raw, sig, env.VT_WEBHOOK_SECRET)) {
    const seen = sig || req.headers.get('x-signature') || 'none';
    console.log('bad signature; headers:', [...req.headers.keys()].join(),
      'shape:', seen.replace(/[0-9a-f]{16,}/gi, '<hex>'));
    return json(env, { error: 'signature' }, 401);
  }
  const e = JSON.parse(new TextDecoder().decode(raw));
  console.log('webhook fields:', Object.keys(e).join());
  if (e.event !== 'payment.verified') return json(env, { ignored: true });
  if (e.verification_method !== 'trxid' || !['BKASH', 'NAGAD', 'ROCKET'].includes(e.mfs_type)) {
    await saveReview(env, e, 'method');
    return json(env, { ignored: true });
  }
  try {
    await rpc(env, 'settle_order',
      { p_order: e.merchant_order_id, p_trx: e.txn_id, p_bdt: e.amount });
  } catch (err) {
    await saveReview(env, e, 'settle_failed');
    throw err;
  }
  return json(env, { ok: true });
}

const piapi = (env, path = '', init = {}) =>
  fetch(`https://api.piapi.ai/api/v1/task${path}`, {
    ...init,
    headers: { 'X-API-Key': env.PIAPI_KEY, 'Content-Type': 'application/json' },
  });
const beat = (env, path, init = {}) =>
  fetch(`https://api.beatapi.io/v1${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.BEATAPI_KEY}`,
      'Content-Type': 'application/json', ...init.headers },
  });

// retry শুধু BeatAPI: একই key + একই body। retry-তে কখনো refund হয় না
async function sendJob(env, job, retry = false) {
  if (!retry && !await rpc(env, 'claim_job', { p_job: job.id })) return;
  const hd = job.resolution === '1080p';
  const r = hd ? await beat(env, '/videos/tasks', {
    method: 'POST',
    headers: { 'Idempotency-Key': job.id },
    body: JSON.stringify({
      model: 'kling-v4.5-preview',
      prompt: job.prompt,
      duration: job.seconds,
      aspect_ratio: '16:9',
      resolution: '1080p',
    }),
  }) : await piapi(env, '', {
    method: 'POST',
    body: JSON.stringify({
      model: 'kling',
      task_type: 'text_to_video',
      input: { version: '4.5-preview', prompt: job.prompt,
        duration: job.seconds, mode: 'std', aspect_ratio: '16:9' },
      config: { service_mode: 'public' },
    }),
  });
  const d = await r.json().catch(() => null);
  const task = hd ? d?.data?.id : d?.data?.task_id;
  const rejected = [400, 401, 402, 403, 422, 429, ...(hd ? [410, 503] : [])];
  if (r.ok && task) await rpc(env, 'set_task', { p_job: job.id, p_task: task });
  else if (!retry && rejected.includes(r.status)) {
    console.log('rejected', job.id, r.status, JSON.stringify(d));
    await rpc(env, 'fail_job', { p_job: job.id });
  } else console.log('unknown send result', job.id, r.status, JSON.stringify(d));
}

async function createJob(req, env) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);
  const b = await req.json().catch(() => null);
  const prompt = typeof b?.prompt === 'string' ? b.prompt.trim() : '';
  if (!prompt || prompt.length > 2500 || !Number.isInteger(b.seconds) ||
      !['480p', '1080p'].includes(b.resolution) ||
      b.seconds < (b.resolution === '1080p' ? 4 : 3) || b.seconds > 45 ||
      typeof b.key !== 'string' || b.key.length < 8 || b.key.length > 64)
    return json(env, { error: 'input' }, 400);
  let id;
  try {
    id = await rpc(env, 'create_job', { p_user: uid, p_key: b.key,
      p_prompt: prompt, p_seconds: b.seconds, p_res: b.resolution });
  } catch (err) {
    const code = ['no_balance', 'key_reused']
      .find(c => err.message.includes(c));
    if (!code) throw err;
    return json(env, { error: code }, 400);
  }
  await sendJob(env, { id, prompt, seconds: b.seconds, resolution: b.resolution })
    .catch(err => console.log('send', id, err.message));
  return json(env, { id });
}

async function readJob(req, env, kind, id) {
  const uid = await userId(req, env);
  if (!uid) return json(env, { error: 'login' }, 401);
  const [job] = await db(env,
    `jobs?id=eq.${id}&user_id=eq.${uid}&select=id,status,video_key,cost,review_reason`);
  if (!job) return json(env, { error: 'not_found' }, 404);
  if (kind === 'jobs') {
    const { review_reason, ...rest } = job;
    return json(env, { ...rest, review: Boolean(review_reason) });
  }
  const file = job.status === 'done' && await env.VIDEOS.get(job.video_key);
  if (!file) return json(env, { error: 'not_ready' }, 404);
  return new Response(file.body, { headers: {
    'Content-Type': 'video/mp4',
    'Cache-Control': 'private, no-store',
    'Access-Control-Allow-Origin': env.SITE_URL,
  } });
}

// শুধু চিহ্নিত করে, নিজে refund করে না
async function flag(env, status, minutes, reason) {
  const rows = await patchJobs(env,
    `status=eq.${status}&status_at=lt.${ago(minutes)}&review_reason=is.null&select=id`,
    { review_reason: reason });
  if (rows?.length) console.log('REVIEW', reason, rows.map(j => j.id).join());
}

// যেগুলো সবচেয়ে আগে চেক হয়েছে সেগুলো নেয়
async function nextBatch(env, filter, limit) {
  const jobs = await db(env, `jobs?${filter}&order=last_checked_at.asc.nullsfirst&limit=${limit}` +
    '&select=id,user_id,prompt,seconds,resolution,provider_task_id');
  if (jobs.length)
    await patchJobs(env, `id=in.(${jobs.map(j => j.id)})&select=id`,
      { last_checked_at: new Date().toISOString() });
  return jobs;
}

async function check(env, j) {
  const hd = j.resolution === '1080p';
  const r = hd ? await beat(env, `/tasks/${j.provider_task_id}`)
    : await piapi(env, `/${j.provider_task_id}`);
  if (!r.ok) return console.log('status', j.id, r.status);
  const t = (await r.json()).data;
  const status = String(t?.status).toLowerCase();
  if (status === 'failed') return rpc(env, 'fail_job', { p_job: j.id });
  const url = hd ? t?.output?.url : t?.output?.video;
  if (status !== (hd ? 'succeeded' : 'completed') || !url) return;
  const video = await fetch(url);
  if (!video.ok) return console.log('download', j.id, video.status);
  // R2-তে stream রাখতে size লাগে
  const body = video.headers.get('Content-Length') ? video.body : await video.arrayBuffer();
  const key = `${j.user_id}/${j.id}.mp4`;
  await env.VIDEOS.put(key, body, { httpMetadata: { contentType: 'video/mp4' } });
  await rpc(env, 'finish_job', { p_job: j.id, p_video_key: key });
}

// Workers Free-র subrequest সীমার জন্য batch ছোট
async function poll(env) {
  await flag(env, 'sending', 15, 'send_unknown');
  await flag(env, 'running', 60, 'timeout');

  for (const j of await nextBatch(env, 'status=eq.running', 7))
    await check(env, j).catch(err => console.log('poll', j.id, err.message));

  const stuck = `status=eq.sending&resolution=eq.1080p&status_at=lt.${ago(2)}&created_at=gt.${ago(23 * 60)}`;
  for (const j of await nextBatch(env, stuck, 2))
    await sendJob(env, j, true).catch(err => console.log('resend', j.id, err.message));

  const queued = await db(env, `jobs?status=eq.queued&created_at=lt.${ago(2)}` +
    '&select=id,prompt,seconds,resolution&order=created_at&limit=2');
  for (const j of queued)
    await sendJob(env, j).catch(err => console.log('send', j.id, err.message));
}

export default {
  async scheduled(event, env) {
    await poll(env);
  },
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === 'OPTIONS') return json(env, {});
      if (req.method === 'POST' && pathname === '/topup') return await topup(req, env);
      if (req.method === 'POST' && pathname === '/webhook/verifytaka') return await webhook(req, env);
      if (req.method === 'POST' && pathname === '/jobs') return await createJob(req, env);
      const m = pathname.match(/^\/(jobs|videos)\/([0-9a-f-]{36})$/i);
      if (req.method === 'GET' && m) return await readJob(req, env, m[1], m[2]);
      return json(env, { error: 'not_found' }, 404);
    } catch (err) {
      console.log(err.message);
      return json(env, { error: 'server' }, 500);
    }
  },
};
