import { runJob } from '../clients/lane.mjs';
const url = process.argv[2] || 'https://kitt.andriahq.cv';
const job = (n) => ({ url, steps: [{ op: 'goto', url }, { op: 'sleep', ms: 1500 }, { op: 'screenshot', name: `picture-${n}`, fullPage: false }] });
const t0 = Date.now();
const results = await Promise.all([1,2,3].map((n) => runJob(job(n), { label: `picture-${n}` })));
for (const r of results) console.log(JSON.stringify({ runId: r.runId, conclusion: r.conclusion, wallSeconds: Math.round(r.wallMs/1000), ok: r.result?.ok, finalUrl: r.result?.finalUrl, title: r.result?.title, outDir: r.outDir }));
console.log('three dispatched at once, total wall', Math.round((Date.now()-t0)/1000), 's');
