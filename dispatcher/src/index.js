// kitt lane dispatcher, callback handover (v3).
//
// The public repo keeps only the workflow and the scripts. A job's payload and its
// result never touch the repository: the runner pulls the payload from here and
// pushes the artifact back here, and both calls are authenticated.
//
//  POST /job   caller submits {customer, kind, job}; the dispatcher stores the payload,
//              dispatches the workflow with only the job id, waits for the callback and
//              returns the artifacts. Per-customer caps: concurrent + per hour.
//  POST /pull  the runner fetches its payload. Authenticated by the GitHub Actions OIDC
//              token (short-lived, signed, tied to this repo and workflow_dispatch only),
//              and answered with a per-job callback token.
//  POST /push  the runner posts its artifact with that per-job callback token.
//  GET  /health
//
// Nothing is kept after the job: the DO entry expires, and the artifact lives only in
// the response to the caller.

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };
const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj, null, 2), { status, headers: { ...JSON_HEADERS, ...extra } });

const OIDC_ISS = 'https://token.actions.githubusercontent.com';
const OIDC_JWKS = `${OIDC_ISS}/.well-known/jwks`;

let jwksCache = { at: 0, keys: [] };

async function oidcKeys() {
  if (Date.now() - jwksCache.at < 3600000 && jwksCache.keys.length) return jwksCache.keys;
  const res = await fetch(OIDC_JWKS);
  const { keys } = await res.json();
  jwksCache = { at: Date.now(), keys: keys || [] };
  return jwksCache.keys;
}

function b64urlToBytes(s) {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const raw = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/** Verify a GitHub Actions OIDC token: signed by GitHub, issued for this repo, dispatch only. */
async function verifyOidc(token, env) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return { ok: false, reason: 'not a jwt' };
  const [h, p, s] = parts;
  const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
  const claims = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
  const keys = await oidcKeys();
  const jwk = keys.find((k) => k.kid === header.kid) || keys.find((k) => k.kty === 'RSA');
  if (!jwk) return { ok: false, reason: 'no matching key' };
  const key = await crypto.subtle.importKey(
    'jwk',
    { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: 'RS256', ext: true },
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const good = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    key,
    b64urlToBytes(s),
    new TextEncoder().encode(`${h}.${p}`)
  );
  if (!good) return { ok: false, reason: 'bad signature' };
  if (claims.iss !== OIDC_ISS) return { ok: false, reason: 'wrong issuer' };
  if (Number(claims.exp) * 1000 < Date.now()) return { ok: false, reason: 'expired' };
  if (claims.repository !== `${env.LANE_OWNER}/${env.LANE_REPO}`) return { ok: false, reason: 'wrong repository' };
  if (claims.event_name !== 'workflow_dispatch') return { ok: false, reason: 'wrong event' };
  return { ok: true, claims };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/health') {
      return json({
        ok: true,
        lane: `${env.LANE_OWNER}/${env.LANE_REPO}`,
        caps: { concurrent: Number(env.CONCURRENT_CAP || 2), hourly: Number(env.HOURLY_CAP || 20) },
        handover: 'callback',
      });
    }

    if (path === '/limits' && request.method === 'GET') {
      const key0 = request.headers.get('x-lane-key') || '';
      if (!env.LANE_KEY || key0 !== env.LANE_KEY) return json({ error: 'unauthorized' }, 401);
      const c = url.searchParams.get('customer') || '';
      const lim = env.LIMITER.get(env.LIMITER.idFromName(c));
      const out = await lim.fetch('https://limiter/stats', { method: 'POST', body: JSON.stringify({ customer: c }) }).then((r) => r.json());
      return json({ ok: true, customer: c, limits: out, caps: { concurrent: Number(env.CONCURRENT_CAP || 2), hourly: Number(env.HOURLY_CAP || 20) } });
    }

    if (path === '/result' && request.method === 'GET') {
      const key0 = request.headers.get('x-lane-key') || '';
      if (!env.LANE_KEY || key0 !== env.LANE_KEY) return json({ error: 'unauthorized' }, 401);
      const jobId0 = url.searchParams.get('job_id') || '';
      if (!jobId0) return json({ error: 'job_id required' }, 400);
      const jobs0 = env.JOBS.get(env.JOBS.idFromName(jobId0));
      const out0 = await jobs0.fetch('https://jobs/result', { method: 'POST', body: JSON.stringify({ jobId: jobId0 }) }).then((r) => r.json());
      if (!out0.ok) return json({ error: 'unknown job' }, 404);
      if (!out0.result) return json({ ok: true, pending: true, jobId: jobId0 }, 202);
      return json({ ok: true, jobId: jobId0, result: await withArtifacts(env, jobs0, jobId0, out0.result) });
    }

    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'body must be JSON' }, 400);
    }

    // ---------------------------------------------------------------- runner pulls
    if (path === '/pull') {
      const auth = (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      const check = await verifyOidc(auth, env);
      if (!check.ok) return json({ error: 'unauthorized', reason: check.reason }, 401);
      const jobId = String(body.job_id || '');
      if (!jobId) return json({ error: 'job_id required' }, 400);
      const jobs = env.JOBS.get(env.JOBS.idFromName(jobId));
      const res = await jobs.fetch('https://jobs/pull', { method: 'POST', body: JSON.stringify({ jobId }) });
      const out = await res.json();
      if (!out.ok) return json({ error: 'unknown job' }, 404);
      return json({ ok: true, payload: out.payload, callback_token: out.callback_token, kind: out.kind });
    }

    // ---------------------------------------------------------------- runner pushes
    if (path === '/push') {
      const jobId = String(body.job_id || '');
      const token = String(body.callback_token || '');
      if (!jobId || !token) return json({ error: 'job_id and callback_token required' }, 400);
      const jobs = env.JOBS.get(env.JOBS.idFromName(jobId));
      const res = await jobs.fetch('https://jobs/push', {
        method: 'POST',
        body: JSON.stringify({
          jobId,
          token,
          ok: !!body.ok,
          error: body.error || null,
          kind: body.kind || null,
          artifacts: body.artifacts || [],
        }),
      });
      const out = await res.json();
      if (out.ok && out.customer) {
        const lim = env.LIMITER.get(env.LIMITER.idFromName(out.customer));
        await lim
          .fetch('https://limiter/release', {
            method: 'POST',
            body: JSON.stringify({
              customer: out.customer,
              id: jobId,
              concurrent: Number(env.CONCURRENT_CAP || 2),
              hourly: Number(env.HOURLY_CAP || 20),
            }),
          })
          .catch(() => {});
      }
      return json(out, out.ok ? 200 : 403);
    }

    // ------------------------------------------------------------- runner chunks
    if (path === '/push-chunk') {
      const jobId = String(body.job_id || '');
      const token = String(body.callback_token || '');
      if (!jobId || !token) return json({ error: 'job_id and callback_token required' }, 400);
      const jobs = env.JOBS.get(env.JOBS.idFromName(jobId));
      const out = await jobs
        .fetch('https://jobs/chunk', {
          method: 'POST',
          body: JSON.stringify({ jobId, token, index: body.index, artifact: body.artifact, data: body.data }),
        })
        .then((r) => r.json());
      return json(out, out.ok ? 200 : 403);
    }

    // ---------------------------------------------------------------- caller submits
    if (path !== '/job') return json({ error: 'not found' }, 404);

    const key = request.headers.get('x-lane-key') || '';
    if (!env.LANE_KEY || key !== env.LANE_KEY) return json({ error: 'unauthorized' }, 401);

    const customer = String(body.customer || '').trim();
    if (!customer) return json({ error: 'customer is required' }, 400);
    const kind = String(body.kind || (body.job && body.job.kind) || 'browser');
    const payload = body.job || body.payload;
    if (!payload) return json({ error: 'job payload is required' }, 400);

    const caps = { concurrent: Number(env.CONCURRENT_CAP || 2), hourly: Number(env.HOURLY_CAP || 20) };
    const jobId = `${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 8)}`;

    const limiter = env.LIMITER.get(env.LIMITER.idFromName(customer));
    const acquire = await limiter
      .fetch('https://limiter/acquire', {
        method: 'POST',
        body: JSON.stringify({ customer, id: jobId, ...caps }),
      })
      .then((r) => r.json());
    if (!acquire.ok) {
      const detail =
        acquire.reason === 'concurrent'
          ? `this customer already has ${acquire.active} job(s) running (cap ${caps.concurrent})`
          : `this customer has used ${acquire.used} job(s) this hour (cap ${caps.hourly})`;
      return json({ error: 'rate_limited', reason: acquire.reason, detail, caps }, 429, {
        'retry-after': acquire.reason === 'hourly' ? '900' : '30',
      });
    }

    const started = Date.now();
    let keepSlot = false;
    try {
      const jobs = env.JOBS.get(env.JOBS.idFromName(jobId));
      const token = crypto.randomUUID();
      await jobs.fetch('https://jobs/create', {
        method: 'POST',
        body: JSON.stringify({ jobId, token, kind, payload, customer, ttlMs: 30 * 60 * 1000 }),
      });

      const dispatch = await gh(env, `/repos/${env.LANE_OWNER}/${env.LANE_REPO}/actions/workflows/browser-job.yml/dispatches`, {
        method: 'POST',
        body: JSON.stringify({ ref: env.LANE_REF || 'main', inputs: { job_id: jobId } }),
      });
      if (!dispatch.ok && dispatch.status !== 204) {
        throw new Error(`dispatch failed ${dispatch.status}: ${(await dispatch.text()).slice(0, 200)}`);
      }

      const longKind = ['render', 'blender3d'].includes(kind);
      if (body.async === true || longKind) {
        // the slot stays taken until the runner pushes its result (or the 15 minute sweep)
        keepSlot = true;
        return json(
          {
            ok: true,
            accepted: true,
            jobId,
            kind,
            poll: `/result?job_id=${jobId}`,
            note: longKind ? 'render jobs run up to 60 minutes; poll the result until it lands' : undefined,
          },
          202
        );
      }

      const deadline = Date.now() + Number(env.LANE_TIMEOUT_SEC || 300) * 1000;
      let result = null;
      while (Date.now() < deadline) {
        await sleep(4000);
        const r = await jobs.fetch('https://jobs/result', { method: 'POST', body: JSON.stringify({ jobId }) });
        const out = await r.json();
        if (out.ok && out.result) {
          result = out.result;
          break;
        }
      }
      if (!result) throw new Error('the job did not report back in time');
      if (!result.ok) throw new Error(result.error || 'the job failed without a reason');

      const full = await withArtifacts(env, jobs, jobId, result);
      return json({
        source: 'windows-lane',
        kind,
        jobId,
        customer,
        ok: true,
        wallSeconds: Math.round((Date.now() - started) / 1000),
        artifacts: full.artifacts,
        finalUrl: result.finalUrl,
        title: result.title,
        tasks: result.tasks || null,
        caps,
      });
    } catch (e) {
      return json({ error: 'lane_failed', detail: String((e && e.message) || e), jobId }, 502);
    } finally {
      if (!keepSlot) {
        await limiter
          .fetch('https://limiter/release', { method: 'POST', body: JSON.stringify({ customer, id: jobId, ...caps }) })
          .catch(() => {});
      }
    }
  },
};


/** Assemble the chunked artifact bytes so every answer carries decodable base64. */
async function withArtifacts(env, jobs, jobId, result) {
  const artifacts = [];
  for (const a of (result && result.artifacts) || []) {
    const first = Number(a.firstChunk || 0);
    const n = Number(a.chunks || 0);
    const parts = [];
    for (let i = 0; i < n; i++) {
      const r = await jobs
        .fetch('https://jobs/chunk-get', { method: 'POST', body: JSON.stringify({ jobId, index: first + i }) })
        .then((x) => x.json())
        .catch(() => ({ ok: false }));
      if (r.ok && r.data) parts.push(r.data);
    }
    const base64 = parts.join('');
    artifacts.push({ ...a, firstChunk: first, chunks: n, base64, bytes: a.bytes || Math.floor((base64.length * 3) / 4) });
  }
  return { ...result, artifacts };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function gh(env, pathname, init = {}) {
  return fetch(`https://api.github.com${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'kitt-lane-dispatcher',
      ...(init.headers || {}),
    },
  });
}

// ------------------------------------------------------------- job store (DO)

export class LaneJobs {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = await request.json().catch(() => ({}));
    const id = String(body.jobId || '');
    const key = `job:${id}`;

    if (url.pathname === '/create') {
      await this.state.storage.put(key, {
        token: body.token,
        kind: body.kind,
        payload: body.payload,
        customer: body.customer,
        createdAt: Date.now(),
        expiresAt: Date.now() + Number(body.ttlMs || 1800000),
        result: null,
      });
      return json({ ok: true });
    }

    const rec = await this.state.storage.get(key);
    if (!rec) return json({ ok: false, error: 'unknown job' });

    if (url.pathname === '/pull') {
      if (rec.result) return json({ ok: false, error: 'already done' });
      return json({ ok: true, payload: rec.payload, callback_token: rec.token, kind: rec.kind });
    }

    if (url.pathname === '/push') {
      if (String(body.token) !== String(rec.token)) return json({ ok: false, error: 'bad token' }, 403);
      rec.result = {
        ok: !!body.ok,
        error: body.error || null,
        kind: body.kind || rec.kind,
        artifacts: body.artifacts || [],
        at: Date.now(),
      };
      await this.state.storage.put(key, rec);
      return json({ ok: true, customer: rec.customer });
    }

    if (url.pathname === '/chunk') {
      if (String(body.token) !== String(rec.token)) return json({ ok: false, error: 'bad token' }, 403);
      const index = Number(body.index || 0);
      await this.state.storage.put(`chunk:${id}:${index}`, { artifact: body.artifact, data: body.data });
      return json({ ok: true, index });
    }

    if (url.pathname === '/chunk-get') {
      const rec2 = await this.state.storage.get(`chunk:${id}:${Number(body.index || 0)}`);
      return json({ ok: !!rec2, data: rec2 ? rec2.data : null });
    }

    if (url.pathname === '/result') {
      return json({ ok: true, result: rec.result });
    }

    return json({ ok: false, error: 'not found' }, 404);
  }
}

// ------------------------------------------------------------ rate limiter (DO)

export class LaneLimiter {
  constructor(state) {
    this.state = state;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const body = await request.json().catch(() => ({}));
    const { customer, id } = body;
    const concurrentCap = Number(body.concurrent || 2);
    const hourlyCap = Number(body.hourly || 20);
    const now = Date.now();
    const hourKey = `h:${customer}:${Math.floor(now / 3600000)}`;

    const active = (await this.state.storage.get(`c:${customer}`)) || {};
    for (const [k, ts] of Object.entries(active)) {
      if (now - ts > 900000) delete active[k];
    }
    const used = (await this.state.storage.get(hourKey)) || 0;

    if (url.pathname === '/acquire') {
      if (Object.keys(active).length >= concurrentCap)
        return json({ ok: false, reason: 'concurrent', active: Object.keys(active).length, used });
      if (used >= hourlyCap) return json({ ok: false, reason: 'hourly', active: Object.keys(active).length, used });
      active[id] = now;
      await this.state.storage.put({ [`c:${customer}`]: active, [hourKey]: used + 1 });
      return json({ ok: true, active: Object.keys(active).length, used: used + 1 });
    }

    if (url.pathname === '/release') {
      delete active[id];
      await this.state.storage.put(`c:${customer}`, active);
      return json({ ok: true, active: Object.keys(active).length, used });
    }

    if (url.pathname === '/stats') {
      return json({ active: Object.keys(active), used, concurrentCap, hourlyCap });
    }

    return json({ error: 'not found' }, 404);
  }
}
