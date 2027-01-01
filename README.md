# kitt browser lane

A GitHub-hosted **Windows** runner that gives kitt a real browser, one job at a time.

One workflow run = one Windows machine = one browser = one job. The machine starts,
opens Chrome or Edge, does the job (a URL plus steps, or a prompt), returns the
artifacts, and ends. Nothing is installed on it, no desktop is handed to anyone, and
nothing keeps running afterwards. State is files and artifacts only.

This is also the fallback lane when the cloud browser answers 429: each run gets a
fresh runner and a fresh IP, so a burst of jobs does not share a rate-limit bucket.

## Dispatch a job

```bash
curl -X POST \
  -H "Authorization: Bearer $GITHUB_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  https://api.github.com/repos/bebo20000009-ai/kitt-browser-lane/actions/workflows/browser-job.yml/dispatches \
  -d '{"ref":"main","inputs":{"job":"{\"url\":\"https://example.com\",\"steps\":[{\"op\":\"goto\"},{\"op\":\"screenshot\",\"name\":\"home\"}]}"}}'
```

Or with the client (dispatch, wait, download and unpack the artifacts):

```bash
GITHUB_TOKEN=... node clients/lane.mjs job.json
GITHUB_TOKEN=... node clients/lane.mjs --url https://example.com
```

`GITHUB_TOKEN` needs a classic personal access token with **repo** and **workflow**.

## Job format

```json
{
  "url": "https://example.com",
  "viewport": {"width": 1366, "height": 900},
  "prompt": "optional natural-language ask, recorded in the log",
  "steps": [
    {"op": "goto", "url": "https://example.com"},
    {"op": "waitFor", "selector": "#main", "timeoutMs": 20000},
    {"op": "type", "selector": "input[name=q]", "value": "Cairo", "submit": true},
    {"op": "click", "selector": "button.search", "waitForNavigation": true},
    {"op": "click", "text": "Accept all"},
    {"op": "scroll", "y": 800},
    {"op": "sleep", "ms": 1500},
    {"op": "screenshot", "name": "results", "fullPage": true},
    {"op": "extract", "name": "rows", "js": "return [...document.querySelectorAll('h2')].map(e => e.innerText)"},
    {"op": "download", "selector": "a#invoice-pdf"},
    {"op": "upload", "selector": "input[type=file]", "file": "some/path.pdf"}
  ]
}
```

Steps: `goto`, `waitFor`, `click`, `type`, `press`, `sleep`, `scroll`, `screenshot`,
`extract`, `download`, `upload`. `click` and `type` take either `selector` or `text`
(smallest visible element containing that text). With no `steps`, the lane opens
`url`, takes a full-page screenshot and extracts the page text — that is the
"prompt" shape: kitt reads the artifacts and decides.

## What comes back

Artifacts of the run (`lane-<run_id>.zip`) contain:

- `screenshots/*.png` — every `screenshot` step, plus `failed-N.png` on a failure
- `data/*.json` — every `extract` step
- `downloads/*` — files the job downloaded
- `console.log` — page console and exceptions
- `result.json` — `{ok, finalUrl, title, steps[{step, ok, ms}], totalMs, browser}`

The run log shows `LANE_START` and `LANE_END` lines with UTC timestamps, so wall
time and the machine's start and end are visible in the log itself.

## How it works

`runner/cdp-job.mjs` drives the browser over the DevTools Protocol using only
Node's built-in `WebSocket` and `fetch` — no npm packages, no Playwright, no
installed software. It launches the browser that is already on the runner image
(Chrome, else Edge) in headless mode, attaches to a page, and runs the steps with
real mouse and keyboard events. The workflow uses `windows-latest`, a 15-minute
timeout, and uploads `out/` even when the job fails.

## Limits

- GitHub-hosted runners are for CI, not a hosting service: jobs are short, not
  persistent. Nothing survives a run except the artifacts.
- 15 minutes per job (workflow timeout).
- Artifacts are kept 3 days.
- Public sites only, unless the job signs in — no account cookies are stored
  between runs.
