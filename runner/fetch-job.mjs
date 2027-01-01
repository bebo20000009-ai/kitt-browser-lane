// Pull this job's payload from the dispatcher. The runner proves who it is with the
// GitHub Actions OIDC token: short-lived, signed by GitHub, tied to this repo and to
// workflow_dispatch. Nothing secret lives in the repository or in the dispatch inputs.
//
// Writes out/job.json and exports KIND and CALLBACK_TOKEN to later steps.

import fs from 'node:fs';

const WORKER = process.env.LANE_WORKER || 'https://kitt-lane-dispatcher.alien-relay-7k2.workers.dev';
const JOB_ID = process.env.JOB_ID;
if (!JOB_ID) {
  console.error('JOB_ID is missing');
  process.exit(2);
}

const tokenUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
const tokenAuth = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
if (!tokenUrl || !tokenAuth) {
  console.error('this job cannot prove who it is: id-token permission missing');
  process.exit(3);
}

const idRes = await fetch(`${tokenUrl}&audience=kitt-lane`, {
  headers: { authorization: `Bearer ${tokenAuth}` },
});
if (!idRes.ok) {
  console.error(`could not get an identity token (${idRes.status})`);
  process.exit(4);
}
const { value: oidc } = await idRes.json();

const res = await fetch(`${WORKER}/pull`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${oidc}` },
  body: JSON.stringify({ job_id: JOB_ID }),
});
const body = await res.json().catch(() => null);
if (!res.ok || !body || !body.ok) {
  console.error(`pull failed (${res.status}): ${(body && (body.error || body.reason)) || 'no answer'}`);
  process.exit(5);
}

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync('out/job.json', JSON.stringify(body.payload, null, 2));
fs.appendFileSync(process.env.GITHUB_ENV, `KIND=${body.kind}\n`);
fs.appendFileSync(process.env.GITHUB_ENV, `CALLBACK_TOKEN=${body.callback_token}\n`);
console.log(`pulled job ${JOB_ID} kind=${body.kind}`);
