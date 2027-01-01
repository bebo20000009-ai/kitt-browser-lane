import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const TOKEN = process.env.GITHUB_TOKEN;
const [owner, repo] = ['bebo20000009-ai', 'kitt-browser-lane'];
const ids = process.argv.slice(2);
for (const id of ids) {
  const dir = path.join('lane-out', id);
  fs.mkdirSync(dir, { recursive: true });
  const arts = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${id}/artifacts`, { headers: { authorization: `Bearer ${TOKEN}`, accept: 'application/vnd.github+json' } }).then((r) => r.json());
  const a = (arts.artifacts || [])[0];
  if (!a) { console.log(id, 'no artifact'); continue; }
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/artifacts/${a.id}/zip`, { headers: { authorization: `Bearer ${TOKEN}` }, redirect: 'follow' });
  const zip = path.join(dir, 'art.zip');
  fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  try { execFileSync('unzip', ['-qo', zip, '-d', dir]); } catch {}
  const s = fs.existsSync(path.join(dir, 'summary.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')) : null;
  console.log(JSON.stringify({ runId: id, artifact: a.name, ok: s?.ok, concurrency: s?.concurrency, tasks: s?.taskCount, peak: s?.peakConcurrency, slowestMs: s?.slowestMs, totalMs: s?.totalMs, perTask: s?.wallMsByTask, profiles: (s?.tasks || []).map((t) => t.profile), errors: (s?.tasks || []).filter((t) => !t.ok).map((t) => ({ id: t.id, error: t.error, skipped: t.skipped })) }));
}
