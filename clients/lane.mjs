// kitt browser lane client — dispatch a job on the Windows runner, wait for it,
// download the artifacts and unpack them. No dependencies (Node 18+).
//
//   GITHUB_TOKEN=... node clients/lane.mjs job.json
//   node clients/lane.mjs --url https://example.com --shot
//
// The token is read from GITHUB_TOKEN and never written anywhere.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const OWNER = process.env.LANE_OWNER || 'bebo20000009-ai';
const REPO = process.env.LANE_REPO || 'kitt-browser-lane';
const WORKFLOW = 'browser-job.yml';
const TOKEN = process.env.GITHUB_TOKEN;
if (!TOKEN) {
  console.error('GITHUB_TOKEN is not set');
  process.exit(2);
}

const API = 'https://api.github.com';
const headers = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'kitt-browser-lane-client',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(pathname, init = {}) {
  const res = await fetch(API + pathname, { ...init, headers: { ...headers, ...(init.headers || {}) } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} on ${pathname}: ${(await res.text()).slice(0, 300)}`);
  if (res.status === 204) return null;
  return res.json();
}

export async function runJob(job, { label = '', pollMs = 5000, timeoutMs = 15 * 60 * 1000 } = {}) {
  const jobId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  await api(`/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: 'main', inputs: { job: JSON.stringify(job), kind: String(job.kind || 'browser'), label, job_id: jobId } }),
  });
  const startedAt = Date.now();

  // find the run this dispatch created (its run name carries the job id)
  let run = null;
  while (Date.now() - startedAt < 120000) {
    const { workflow_runs } = await api(
      `/repos/${OWNER}/${REPO}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=20`
    );
    run = (workflow_runs || []).find((r) => (r.name || '') === `lane-${jobId}`);
    if (run) break;
    await sleep(1500);
  }
  if (!run) throw new Error('dispatch did not create a run');

  while (Date.now() - startedAt < timeoutMs) {
    const r = await api(`/repos/${OWNER}/${REPO}/actions/runs/${run.id}`);
    if (r.status === 'completed') {
      run = r;
      break;
    }
    await sleep(pollMs);
  }
  if (run.status !== 'completed') throw new Error(`run ${run.id} did not finish in time`);

  const outDir = path.join('lane-out', String(run.id));
  fs.mkdirSync(outDir, { recursive: true });
  const { artifacts } = await api(`/repos/${OWNER}/${REPO}/actions/runs/${run.id}/artifacts`);
  for (const a of artifacts) {
    const zipPath = path.join(outDir, `${a.name}.zip`);
    const res = await fetch(`${API}/repos/${OWNER}/${REPO}/actions/artifacts/${a.id}/zip`, { headers });
    if (!res.ok) throw new Error(`artifact download failed: ${res.status}`);
    fs.writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
    try {
      execFileSync('tar', ['-xf', zipPath, '-C', outDir], { stdio: 'ignore' });
    } catch {
      execFileSync('unzip', ['-o', zipPath, '-d', outDir], { stdio: 'ignore' });
    }
  }
  const wallMs = new Date(run.updated_at) - new Date(run.run_started_at || run.created_at);
  const read = (f) => (fs.existsSync(path.join(outDir, f)) ? JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8')) : null);
  const result = read('result.json');
  const summary = read('summary.json');
  const queuedMs = run.run_started_at ? new Date(run.run_started_at) - new Date(run.created_at) : null;
  return { runId: run.id, conclusion: run.conclusion, htmlUrl: run.html_url, wallMs, queuedMs, outDir, result, summary };
}

// ---------------------------------------------------------------- CLI

const isMain = process.argv[1] && /lane\.mjs$/.test(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const args = process.argv.slice(2);
  let job = null;
  let label = '';
  if (args[0] === '--url') {
    job = { url: args[1], steps: [{ op: 'goto', url: args[1] }, { op: 'screenshot', name: 'page', fullPage: true }] };
    label = 'screenshot';
  } else if (args[0] === '--prompt') {
    const url = args[1];
    job = { url, prompt: args[2] || '', steps: [{ op: 'goto', url }, { op: 'screenshot', name: 'page', fullPage: true }, { op: 'extract', name: 'page-text', js: 'return {url: location.href, title: document.title, text: document.body.innerText.slice(0,20000)};' }] };
    label = 'prompt';
  } else if (args[0]) {
    job = JSON.parse(fs.readFileSync(args[0], 'utf8'));
    label = path.basename(args[0]);
  }
  if (!job) {
    console.error('usage: node clients/lane.mjs <job.json> | --url <url> | --prompt <url> "ask"');
    process.exit(2);
  }
  runJob(job, { label })
    .then((r) => {
      console.log(JSON.stringify({ runId: r.runId, conclusion: r.conclusion, wallSeconds: Math.round(r.wallMs / 1000), outDir: r.outDir, finalUrl: r.result?.finalUrl, ok: r.result?.ok }, null, 2));
      if (r.conclusion !== 'success') process.exitCode = 1;
    })
    .catch((e) => {
      console.error('lane failed: ' + e.message);
      process.exitCode = 1;
    });
}
