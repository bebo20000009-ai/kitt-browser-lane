// Post the result back to the dispatcher. Nothing is uploaded to the repository:
// the artifact travels straight to our worker with the per-job callback token.
//
// Reads out/result.json or out/summary.json for the verdict, then sends every file
// under out/artifacts, out/screenshots, out/data and out/tasks/<id>/.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const WORKER = process.env.LANE_WORKER || 'https://kitt-lane-dispatcher.alien-relay-7k2.workers.dev';
const JOB_ID = process.env.JOB_ID;
const TOKEN = process.env.CALLBACK_TOKEN;
const KIND = process.env.KIND || 'browser';
const LIMIT = 30 * 1024 * 1024;
const CHUNK = 700 * 1024;

if (!JOB_ID || !TOKEN) {
  console.error('job id or callback token missing');
  process.exit(2);
}

const read = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const result = read('out/result.json');
const summary = read('out/summary.json');

let ok = true;
let error = null;
if (summary) {
  ok = !!summary.ok;
  error = ok ? null : (summary.tasks || []).filter((t) => !t.ok).map((t) => `${t.id}: ${t.error || t.skipped}`).join('; ') || summary.error || 'job failed';
} else if (result) {
  ok = !!result.ok;
  error = result.error || null;
} else {
  ok = false;
  error = 'the job produced no result';
}

const roots = ['out/artifacts', 'out/screenshots', 'out/data', 'out/downloads', 'out/tasks'];
const artifacts = [];
let budget = LIMIT;

function walk(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (full.endsWith('.crdownload')) continue;
    const bytes = fs.statSync(full).size;
    if (bytes === 0 || bytes > budget) continue; // an empty file is not an artifact
    budget -= bytes;
    const buf = fs.readFileSync(full);
    artifacts.push({
      name: full.replace(/^out[\\/]/, '').replace(/\\/g, '/'),
      bytes,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      base64: buf.toString('base64'),
    });
  }
}
for (const r of roots) walk(r);

const body = {
  job_id: JOB_ID,
  callback_token: TOKEN,
  kind: KIND,
  ok,
  error: error ? String(error).slice(0, 400) : null,
  artifacts,
  finalUrl: result?.finalUrl,
  title: result?.title,
  tasks: (summary?.tasks || []).map((t) => ({
    id: t.id,
    ok: t.ok,
    wallMs: t.wallMs,
    profile: t.profile,
    finalUrl: t.finalUrl,
    title: t.title,
    screenshots: (t.screenshots || []).map((s) => (typeof s === 'string' ? s : s.name)),
  })),
};

// artifacts travel in chunks: a Durable Object value is small, so the base64 is split
const chunks = [];
for (const a of body.artifacts) {
  const data = a.base64 || '';
  delete a.base64;
  a.firstChunk = chunks.length;
  a.chunks = 0;
  for (let i = 0; i < data.length; i += CHUNK) {
    chunks.push({ artifact: a.name, index: chunks.length, data: data.slice(i, i + CHUNK) });
    a.chunks += 1;
  }
}

const head = await fetch(`${WORKER}/push`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ ...body, chunk_count: chunks.length }),
});
const headAnswer = await head.json().catch(() => null);
if (!head.ok || !headAnswer || !headAnswer.ok) {
  console.error(`push failed (${head.status}): ${(headAnswer && headAnswer.error) || 'no answer'}`);
  process.exit(3);
}

for (const c of chunks) {
  const r = await fetch(`${WORKER}/push-chunk`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ job_id: JOB_ID, callback_token: TOKEN, ...c }),
  });
  const a = await r.json().catch(() => null);
  if (!r.ok || !a || !a.ok) {
    console.error(`chunk ${c.index} failed (${r.status}): ${(a && a.error) || 'no answer'}`);
    process.exit(4);
  }
}
console.log(`pushed ${artifacts.length} artifact(s), ${(LIMIT - budget / 1024 / 1024).toFixed(1)} MB, ok=${ok}`);
