// kitt lane dispatcher
//
// The hands worker calls POST /job. If Cloudflare's browser answers 429 (or the
// primary path is unavailable), the job goes to the Windows lane on GitHub and
// comes back in the same shape. Per-customer caps keep one customer from filling
// the queue: a concurrency cap and an hourly cap, counted in a Durable Object.

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8' };

function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj, null, 2), { status, headers: { ...JSON_HEADERS, ...extra } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return json({
        ok: true,
        lane: `${env.LANE_OWNER}/${env.LANE_REPO}`,
        caps: { concurrent: Number(env.CONCURRENT_CAP || 2), hourly: Number(env.HOURLY_CAP || 20) },
        primary: env.PRIMARY_URL ? 'configured' : 'not configured',
      });
    }

    if (url.pathname !== '/job') return json({ error: 'not found' }, 404);
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);

    const key = request.headers.get('x-lane-key') || '';
    if (!env.LANE_KEY || key !== env.LANE_KEY) return json({ error: 'unauthorized' }, 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: 'body must be JSON' }, 400);
    }

    const customer = String(body.customer || '').trim();
    if (!customer) return json({ error: 'customer is required' }, 400);
    const job = body.job;
    if (!job || (!job.url && !job.steps)) return json({ error: 'job.url or job.steps is required' }, 400);

    const caps = {
      concurrent: Number(env.CONCURRENT_CAP || 2),
      hourly: Number(env.HOURLY_CAP || 20),
    };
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
      return json(
        { error: 'rate_limited', reason: acquire.reason, detail, caps, active: acquire.active, used: acquire.used },
        429,
        { 'retry-after': acquire.reason === 'hourly' ? '900' : '30' }
      );
    }

    const started = Date.now();
    try {
      const primary = await tryPrimary(env, customer, job, body.simulate);
      let out;
      if (primary.ok) {
        out = { source: 'primary', result: primary.value };
      } else {
        const lane = await runLane(env, job, jobId);
        out = { source: 'windows-lane', fallbackReason: primary.reason, ...lane };
      }
      return json({
        ...out,
        customer,
        jobId,
        wallSeconds: Math.round((Date.now() - started) / 1000),
        caps,
        usage: { activeNow: Math.max(0, (acquire.active || 1) - 1), hourlyUsed: acquire.used },
      });
    } catch (e) {
      return json({ error: 'lane_failed', detail: String((e && e.message) || e), jobId }, 502);
    } finally {
      await limiter
        .fetch('https://limiter/release', {
          method: 'POST',
          body: JSON.stringify({ customer, id: jobId, ...caps }),
        })
        .catch(() => {});
    }
  },
};

// ------------------------------------------------------------------ primary

async function tryPrimary(env, customer, job, simulate) {
  if (simulate === 'primary-429') return { ok: false, reason: 'primary-429 (simulated)' };
  if (!env.PRIMARY_URL) return { ok: false, reason: 'primary-not-configured' };
  try {
    const res = await fetch(env.PRIMARY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(env.PRIMARY_KEY ? { 'x-primary-key': env.PRIMARY_KEY } : {}) },
      body: JSON.stringify({ customer, job }),
      signal: AbortSignal.timeout(Number(env.PRIMARY_TIMEOUT_SEC || 60) * 1000),
    });
    if (res.status === 429) return { ok: false, reason: 'primary-429' };
    if (!res.ok) return { ok: false, reason: `primary-${res.status}` };
    return { ok: true, value: await res.json().catch(() => null) };
  } catch (e) {
    return { ok: false, reason: `primary-error: ${String((e && e.message) || e).slice(0, 120)}` };
  }
}

// --------------------------------------------------------------- github lane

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

async function runLane(env, job, jobId) {
  try {
    return await runLaneOnce(env, job, jobId);
  } catch (e) {
    const first = String((e && e.message) || e);
    if (/ended (failure|cancelled)/.test(first)) throw e; // the job itself ran and failed; a retry would repeat it
    const second = `${jobId}-r`;
    try {
      const out = await runLaneOnce(env, job, second);
      return { ...out, retried: true, firstAttempt: first };
    } catch (e2) {
      throw new Error(`${first}; retry: ${String((e2 && e2.message) || e2)}`);
    }
  }
}

async function runLaneOnce(env, job, jobId) {
  const repo = `/repos/${env.LANE_OWNER}/${env.LANE_REPO}`;
  const dispatch = await gh(env, `${repo}/actions/workflows/browser-job.yml/dispatches`, {
    method: 'POST',
    body: JSON.stringify({
      ref: env.LANE_REF || 'main',
      inputs: { job: JSON.stringify(job), kind: String(job.kind || 'browser'), label: `dispatcher-${jobId}`, job_id: jobId },
    }),
  });
  if (!dispatch.ok && dispatch.status !== 204) {
    throw new Error(`dispatch failed ${dispatch.status}: ${(await dispatch.text()).slice(0, 200)}`);
  }

  const runName = `lane-${jobId}`;
  const deadline = Date.now() + Number(env.LANE_TIMEOUT_SEC || 180) * 1000;
  let run = null;

  while (Date.now() < deadline && !run) {
    const res = await gh(env, `${repo}/actions/workflows/browser-job.yml/runs?event=workflow_dispatch&per_page=20`);
    const { workflow_runs } = await res.json();
    run = (workflow_runs || []).find((r) => r.name === runName);
    if (!run) await sleep(3000);
  }
  if (!run) throw new Error('the run never appeared');

  while (Date.now() < deadline && run.status !== 'completed') {
    await sleep(10000);
    const res = await gh(env, `${repo}/actions/runs/${run.id}`);
    run = await res.json();
  }
  if (run.status !== 'completed') throw new Error(`run ${run.id} did not finish in time`);
  if (run.conclusion !== 'success') throw new Error(`run ${run.id} ended ${run.conclusion}: ${run.html_url}`);

  const artifacts = await gh(env, `${repo}/actions/runs/${run.id}/artifacts`).then((r) => r.json());
  const artifact = (artifacts.artifacts || [])[0];
  if (!artifact) throw new Error(`run ${run.id} produced no artifact`);

  // the artifact endpoint answers 302 to a signed blob URL; ask for it directly
  // and fetch the signed URL without our token (the token is rejected there)
  let zipRes = await gh(env, `${repo}/actions/artifacts/${artifact.id}/zip`, { redirect: 'manual' });
  if (zipRes.status >= 300 && zipRes.status < 400) {
    const location = zipRes.headers.get('location');
    if (!location) throw new Error('artifact redirect had no location');
    zipRes = await fetch(location);
  }
  if (!zipRes.ok) throw new Error(`artifact download failed ${zipRes.status}`);
  const files = await unzip(await zipRes.arrayBuffer());

  // a public repo means anyone can read its artifacts: delete ours as soon as we have them
  await gh(env, `${repo}/actions/artifacts/${artifact.id}`, { method: 'DELETE' }).catch(() => {});

  const dec = (bytes) => new TextDecoder().decode(bytes);
  const summaryBytes = files.get('summary.json');
  const summary = summaryBytes ? JSON.parse(dec(summaryBytes)) : null;

  const taskIds = summary && Array.isArray(summary.tasks) && summary.tasks.length
    ? summary.tasks.map((t) => String(t.id))
    : ['t1'];

  const tasks = [];
  let budget = 6 * 1024 * 1024;
  for (const id of taskIds) {
    const prefix = `tasks/${id}/`;
    const task = { id, ok: false, screenshots: [], data: {} };
    const resultBytes = files.get(`${prefix}result.json`) || (taskIds.length === 1 ? files.get('result.json') : null);
    if (resultBytes) {
      try {
        const r = JSON.parse(dec(resultBytes));
        task.ok = !!r.ok;
        task.finalUrl = r.finalUrl;
        task.title = r.title;
        task.wallMs = r.wallMs != null ? r.wallMs : r.totalMs;
        task.error = r.error;
        task.profile = r.profile;
        task.steps = r.steps || [];
      } catch {}
    }
    for (const [name, bytes] of files) {
      if (!name.startsWith(prefix)) continue;
      if (name.startsWith(`${prefix}screenshots/`) && name.endsWith('.png')) {
        if (task.screenshots.length >= 4 || bytes.byteLength > budget) continue;
        budget -= bytes.byteLength;
        task.screenshots.push({ name: name.slice(`${prefix}screenshots/`.length), bytes: bytes.byteLength, base64: b64(bytes) });
      } else if (name.startsWith(`${prefix}data/`) && name.endsWith('.json')) {
        try {
          task.data[name.slice(`${prefix}data/`.length).replace(/\.json$/, '')] = JSON.parse(dec(bytes));
        } catch {}
      }
    }
    tasks.push(task);
  }

  const rootResultBytes = files.get('result.json');
  const rootResult = rootResultBytes ? JSON.parse(dec(rootResultBytes)) : null;
  const docArtifacts = [];
  for (const [name, bytes] of files) {
    if (!name.startsWith('artifacts/')) continue;
    if (docArtifacts.length >= 6 || bytes.byteLength > budget) continue;
    budget -= bytes.byteLength;
    const meta = ((rootResult && rootResult.artifacts) || []).find((a) => a.path && a.path.endsWith(name.slice('artifacts/'.length)));
    docArtifacts.push({
      name: name.slice('artifacts/'.length),
      bytes: bytes.byteLength,
      sha256: meta ? meta.sha256 : null,
      base64: b64(bytes),
    });
  }

  const first = tasks[0] || {};
  return {
    runId: run.id,
    runUrl: run.html_url,
    kind: (rootResult && rootResult.kind) || 'browser',
    artifacts: docArtifacts,
    ok: tasks.length > 0 && tasks.every((t) => t.ok),
    finalUrl: first.finalUrl,
    title: first.title,
    browserWallMs: summary ? summary.slowestMs : first.wallMs,
    browser: (summary && summary.browser) || null,
    peakConcurrency: summary ? summary.peakConcurrency : null,
    slowestMs: summary ? summary.slowestMs : null,
    tasks,
    artifactBytes: artifact.size_in_bytes,
  };
}

function b64(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

// ------------------------------------------------------------- tiny unzipper

async function unzip(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // end of central directory
  let eocd = -1;
  for (let i = buffer.byteLength - 22; i >= Math.max(0, buffer.byteLength - 65558); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('artifact is not a zip (no central directory)');

  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const out = new Map();

  for (let n = 0; n < count; n++) {
    if (view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localOffset = view.getUint32(offset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    offset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith('/')) continue;

    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      out.set(name, raw);
    } else if (method === 8) {
      const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
      out.set(name, new Uint8Array(await new Response(stream).arrayBuffer()));
    }
  }
  return out;
}

// ------------------------------------------------------------ rate limiter

export class LaneLimiter {
  constructor(state, env) {
    this.state = state;
    this.env = env;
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
      if (now - ts > 900000) delete active[k]; // a job that never reported back
    }
    const used = (await this.state.storage.get(hourKey)) || 0;

    if (url.pathname === '/acquire') {
      if (Object.keys(active).length >= concurrentCap) {
        return json({ ok: false, reason: 'concurrent', active: Object.keys(active).length, used });
      }
      if (used >= hourlyCap) {
        return json({ ok: false, reason: 'hourly', active: Object.keys(active).length, used });
      }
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
      return json({ active: Object.keys(active).length, used, concurrentCap, hourlyCap });
    }

    return json({ error: 'not found' }, 404);
  }
}
