import { runJob } from '../clients/lane.mjs';
const conc = Number(process.argv[2] || 2);
const count = Number(process.argv[3] || conc);
const url = process.argv[4] || 'https://example.com';
const task = (i) => ({
  id: `t${i + 1}`,
  url,
  steps: [
    { op: 'goto', url },
    { op: 'sleep', ms: 1500 },
    { op: 'screenshot', name: 'page', fullPage: false },
    { op: 'extract', name: 'title', js: 'return document.title' },
  ],
});
const job = { concurrency: conc, deadlineMs: 600000, tasks: Array.from({ length: count }, (_, i) => task(i)) };
const r = await runJob(job, { label: `conc-${conc}` });
const s = r.summary || {};
console.log(JSON.stringify({
  concurrency: conc,
  tasks: count,
  runId: r.runId,
  conclusion: r.conclusion,
  runWallSeconds: Math.round(r.wallMs / 1000),
  queuedSeconds: Math.round((r.queuedMs || 0) / 1000),
  peak: s.peakConcurrency,
  slowestMs: s.slowestMs,
  totalMs: s.totalMs,
  perTaskMs: s.wallMsByTask,
  profiles: (s.tasks || []).map((t) => t.profile),
  ok: s.ok,
}, null, 2));
