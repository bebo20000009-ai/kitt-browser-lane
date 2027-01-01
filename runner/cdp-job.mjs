// kitt browser lane — drive the runner's own Chrome/Edge over the DevTools Protocol.
// No npm dependencies: Node 22's built-in WebSocket + fetch, the browser's own binary.
//
// Input : env JOB = {"url":..., "steps":[...], "prompt":..., "viewport":{...}}
// Output: out/screenshots/*.png, out/data/*.json, out/downloads/*, out/result.json

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';

const OUT = process.env.OUT_DIR || 'out';
const SHOTS = path.join(OUT, 'screenshots');
const DATA = path.join(OUT, 'data');
const DL = path.join(OUT, 'downloads');
for (const d of [OUT, SHOTS, DATA, DL]) fs.mkdirSync(d, { recursive: true });

const t0 = Date.now();
const logLines = [];
function log(...args) {
  const line = `[${((Date.now() - t0) / 1000).toFixed(1)}s] ` + args.join(' ');
  console.log(line);
  logLines.push(line);
}

let job = {};
try {
  job = JSON.parse(process.env.JOB || '{}');
} catch (e) {
  job = {};
}
if (!job.url && !job.steps) {
  console.error('JOB env must be JSON with url and/or steps');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- CDP client

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    ws.addEventListener('message', async (ev) => {
      let raw = ev.data;
      if (typeof raw !== 'string') {
        try {
          raw = typeof raw.text === 'function' ? await raw.text() : Buffer.from(raw).toString('utf8');
        } catch {
          return;
        }
      }
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) {
          try {
            l(msg);
          } catch {}
        }
      }
    });
  }
  opened() {
    if (this.ws.readyState === 1) return Promise.resolve();
    return new Promise((resolve, reject) => {
      this.ws.addEventListener('open', resolve, { once: true });
      this.ws.addEventListener('error', () => reject(new Error('websocket error')), { once: true });
    });
  }
  send(method, params = {}, sessionId, timeoutMs = 60000) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP timeout: ${method}`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify(payload));
    });
  }
  once(method, { predicate = () => true, timeoutMs = 30000, sessionId } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.listeners.delete(h);
        reject(new Error(`event timeout: ${method}`));
      }, timeoutMs);
      const h = (msg) => {
        if (msg.method !== method) return;
        if (sessionId && msg.sessionId !== sessionId) return;
        if (!predicate(msg)) return;
        clearTimeout(timer);
        this.listeners.delete(h);
        resolve(msg);
      };
      this.listeners.add(h);
    });
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

// ------------------------------------------------------------ browser launch

function browserCandidates() {
  const pf = process.env.ProgramFiles || 'C:/Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:/Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  return [
    process.env.CHROME_PATH,
    path.join(pf, 'Google/Chrome/Application/chrome.exe'),
    path.join(pf86, 'Google/Chrome/Application/chrome.exe'),
    local ? path.join(local, 'Google/Chrome/Application/chrome.exe') : null,
    path.join(pf86, 'Microsoft/Edge/Application/msedge.exe'),
    path.join(pf, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
}

function findBrowser() {
  for (const c of browserCandidates()) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {}
  }
  for (const name of ['chrome', 'msedge', 'google-chrome', 'chromium']) {
    try {
      const cmd = process.platform === 'win32' ? 'where' : 'which';
      const out = execFileSync(cmd, [name], { encoding: 'utf8' }).split(/\r?\n/)[0].trim();
      if (out && fs.existsSync(out)) return out;
    } catch {}
  }
  throw new Error('no Chrome or Edge binary found on this runner');
}

async function launchBrowser(port) {
  const exe = findBrowser();
  const profile = path.join(os.tmpdir(), `kitt-lane-${Date.now()}`);
  const args = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-background-networking',
    '--disable-sync',
    '--disable-features=Translate,MediaRouter,OptimizationHints,CalculateNativeWinOcclusion',
    '--window-size=1366,900',
    'about:blank',
  ];
  log(`browser: ${exe}`);
  const proc = spawn(exe, args, { stdio: 'ignore', windowsHide: true });
  proc.on('error', (e) => log('browser spawn error: ' + e.message));

  const deadline = Date.now() + 45000;
  let version = null;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (r.ok) {
        version = await r.json();
        break;
      }
    } catch {}
    await sleep(400);
  }
  if (!version) throw new Error('browser did not expose the DevTools endpoint');
  log(`browser version: ${version.Browser}`);
  return { proc, version, profile };
}

function killBrowser(proc) {
  if (!proc || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    try {
      proc.kill();
    } catch {}
  }
}

// ------------------------------------------------------------------- helpers

const KEYMAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9, text: '\t' },
  Escape: { key: 'Escape', code: 'Escape', vk: 27, text: '' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8, text: '' },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40, text: '' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38, text: '' },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34, text: '' },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
};

const TEXT_SEARCH = `
  (() => {
    const t = TEXT.toLowerCase();
    const nodes = Array.from(document.querySelectorAll(
      'a,button,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],label,li,td,span,div,p,h1,h2,h3'
    ));
    const hits = nodes.filter((e) => {
      const s = (e.innerText || e.value || '').trim().toLowerCase();
      return s && s.includes(t);
    });
    if (!hits.length) return null;
    hits.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return ra.width * ra.height - rb.width * rb.height;
    });
    const el = hits[0];
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName };
  })()
`;

// --------------------------------------------------------------------- main

async function main() {
  const port = Number(process.env.CDP_PORT || 9333);
  const { proc, version } = await launchBrowser(port);
  const wsUrl = version.webSocketDebuggerUrl;
  const conn = new Conn(new WebSocket(wsUrl));
  await conn.opened();

  const { targetId } = await conn.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await conn.send('Target.attachToTarget', { targetId, flatten: true });
  const S = sessionId;

  await conn.send('Page.enable', {}, S);
  await conn.send('Runtime.enable', {}, S);
  await conn.send('Log.enable', {}, S).catch(() => {});

  const vp = job.viewport || { width: 1366, height: 900 };
  await conn.send(
    'Emulation.setDeviceMetricsOverride',
    { width: vp.width, height: vp.height, deviceScaleFactor: 1, mobile: false },
    S
  );
  await conn.send(
    'Browser.setDownloadBehavior',
    { behavior: 'allow', downloadPath: path.resolve(DL), eventsEnabled: true },
    undefined
  ).catch(async () => {
    await conn.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: path.resolve(DL) }, S).catch(() => {});
  });

  const consoleLines = [];
  conn.listeners.add((msg) => {
    if (msg.method === 'Runtime.consoleAPICalled') {
      const args = (msg.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      consoleLines.push(`[console.${msg.params.type}] ${args}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails || {};
      consoleLines.push(`[exception] ${d.text || ''} ${d.exception?.description || ''}`.trim());
    } else if (msg.method === 'Log.entryAdded') {
      consoleLines.push(`[log.${msg.params.entry.level}] ${msg.params.entry.text}`);
    }
  });

  const evaluate = async (expression, { awaitPromise = false } = {}) => {
    const r = await conn.send(
      'Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise, userGesture: true },
      S
    );
    if (r.exceptionDetails) {
      throw new Error(
        'page script error: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text)
      );
    }
    return r.result?.value;
  };

  const waitForExpression = async (expression, timeoutMs) => {
    const end = Date.now() + timeoutMs;
    let lastErr = null;
    while (Date.now() < end) {
      try {
        const v = await evaluate(expression);
        if (v) return v;
      } catch (e) {
        lastErr = e;
      }
      await sleep(300);
    }
    throw new Error(`waitFor timed out after ${timeoutMs}ms${lastErr ? ': ' + lastErr.message : ''}`);
  };

  const navigate = async (url, waitUntil = 'load', timeoutMs = 45000) => {
    const nav = conn.once('Page.frameNavigated', {
      predicate: (m) => !m.params.frame.parentId,
      timeoutMs,
      sessionId: S,
    });
    await conn.send('Page.navigate', { url }, S);
    await nav.catch(() => {});
    if (waitUntil === 'load') {
      await conn.once('Page.loadEventFired', { timeoutMs: Math.min(timeoutMs, 20000), sessionId: S }).catch(() => {});
    }
    await sleep(400);
    return evaluate('location.href');
  };

  const locate = async (step) => {
    let expr;
    if (step.selector) {
      expr = `
        (() => {
          const el = document.querySelector(${JSON.stringify(step.selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, tag: el.tagName };
        })()`;
    } else if (step.text) {
      expr = `(() => { const TEXT = ${JSON.stringify(step.text)}; return ${TEXT_SEARCH}; })()`;
    } else {
      throw new Error('step needs selector or text');
    }
    const box = await evaluate(expr);
    if (!box) throw new Error(`element not found: ${step.selector || 'text=' + step.text}`);
    return box;
  };

  const mouseClick = async (x, y) => {
    const base = { x, y, button: 'left', clickCount: 1, buttons: 1 };
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', buttons: 0 }, S);
    await conn.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...base }, S);
    await conn.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...base, buttons: 0 }, S);
  };

  const pressKey = async (name) => {
    const k = KEYMAP[name] || { key: name, code: name, vk: 0, text: '' };
    const common = {
      key: k.key,
      code: k.code,
      windowsVirtualKeyCode: k.vk,
      nativeVirtualKeyCode: k.vk,
    };
    await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', ...common, text: k.text || undefined }, S);
    if (k.text) await conn.send('Input.dispatchKeyEvent', { type: 'char', ...common, text: k.text }, S);
    await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...common }, S);
  };

  const takeScreenshot = async (name, fullPage) => {
    const safe = (name || `shot-${Date.now()}`).replace(/[^a-zA-Z0-9._-]/g, '-');
    let params = { format: 'png' };
    if (fullPage) {
      const metrics = await conn.send('Page.getLayoutMetrics', {}, S);
      const size = metrics.cssContentSize || metrics.contentSize;
      const height = Math.min(Math.ceil(size.height), 8000);
      const width = Math.min(Math.ceil(size.width), 2000);
      params = { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale: 1 } };
    }
    const shot = await conn.send('Page.captureScreenshot', params, S);
    const file = path.join(SHOTS, `${safe}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    log(`screenshot -> ${file} (${fs.statSync(file).size} bytes)`);
    return file;
  };

  const runJs = async (js, awaitPromise = true) => {
    const wrapped = `(async () => { ${js} })()`;
    return evaluate(wrapped, { awaitPromise });
  };

  const waitForDownload = async (timeoutMs = 90000) => {
    const end = Date.now() + timeoutMs;
    let stable = 0;
    let lastSize = -1;
    while (Date.now() < end) {
      const files = fs.readdirSync(DL).filter((f) => !f.endsWith('.crdownload'));
      const partial = fs.readdirSync(DL).some((f) => f.endsWith('.crdownload'));
      const size = files.reduce((a, f) => a + fs.statSync(path.join(DL, f)).size, 0);
      if (files.length && !partial && size === lastSize && size > 0) {
        stable += 1;
        if (stable >= 2) return files;
      } else {
        stable = 0;
      }
      lastSize = size;
      await sleep(700);
    }
    const files = fs.readdirSync(DL);
    if (files.length) return files;
    throw new Error('download did not produce a file');
  };

  const steps = Array.isArray(job.steps) && job.steps.length ? job.steps : null;
  const plan = steps || [
    { op: 'goto', url: job.url },
    { op: 'screenshot', name: 'page', fullPage: true },
    { op: 'extract', name: 'page-text', js: 'return {url: location.href, title: document.title, text: document.body.innerText.slice(0, 20000)};' },
  ];

  if (job.prompt) log(`prompt: ${job.prompt}`);
  if (job.url && !steps) log(`url: ${job.url}`);

  const report = [];
  for (let i = 0; i < plan.length; i++) {
    const step = plan[i];
    const started = Date.now();
    const label = `${i + 1}. ${step.op}${step.name ? ' ' + step.name : ''}${step.selector ? ' ' + step.selector : ''}`;
    try {
      switch (step.op) {
        case 'goto':
          await navigate(step.url || job.url, step.waitUntil || 'load', step.timeoutMs || 45000);
          break;
        case 'waitFor':
          await waitForExpression(
            step.js
              ? `(async () => { ${step.js} })()`
              : step.selector
              ? `!!document.querySelector(${JSON.stringify(step.selector)})`
              : `document.body && document.body.innerText.toLowerCase().includes(${JSON.stringify((step.text || '').toLowerCase())})`,
            step.timeoutMs || 20000
          );
          break;
        case 'click': {
          const box = await locate(step);
          await mouseClick(box.x, box.y);
          if (step.waitForNavigation) {
            await conn
              .once('Page.frameNavigated', { predicate: (m) => !m.params.frame.parentId, timeoutMs: 30000, sessionId: S })
              .catch(() => {});
          }
          break;
        }
        case 'type': {
          if (step.selector || step.text) {
            const box = await locate(step);
            await mouseClick(box.x, box.y);
          }
          if (step.clear) {
            await evaluate(
              `(() => { const el = document.activeElement; if (el && 'value' in el) { el.value=''; el.dispatchEvent(new Event('input',{bubbles:true})); } })()`
            );
          }
          if (step.mode === 'keys') {
            for (const ch of step.value || '') {
              await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch }, S);
              await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch }, S);
            }
          } else {
            await conn.send('Input.insertText', { text: step.value || '' }, S);
          }
          if (step.submit) {
            await pressKey('Enter');
            await conn
              .once('Page.frameNavigated', { predicate: (m) => !m.params.frame.parentId, timeoutMs: 30000, sessionId: S })
              .catch(() => {});
          }
          break;
        }
        case 'press':
          await pressKey(step.key || 'Enter');
          break;
        case 'sleep':
          await sleep(step.ms || 1000);
          break;
        case 'scroll':
          await evaluate(`window.scrollBy(${step.x || 0}, ${step.y || 0})`);
          await sleep(400);
          break;
        case 'screenshot':
          await takeScreenshot(step.name, step.fullPage !== false);
          break;
        case 'extract': {
          const safe = (step.name || `data-${i + 1}`).replace(/[^a-zA-Z0-9._-]/g, '-');
          const value = await runJs(step.js || 'return null;');
          fs.writeFileSync(path.join(DATA, `${safe}.json`), JSON.stringify(value, null, 2));
          log(`extract -> ${safe}.json`);
          break;
        }
        case 'download': {
          const box = await locate(step);
          await mouseClick(box.x, box.y);
          const files = await waitForDownload(step.timeoutMs || 90000);
          log(`downloaded: ${files.join(', ')}`);
          break;
        }
        case 'upload': {
          const doc = await conn.send('DOM.getDocument', {}, S);
          const node = await conn.send(
            'DOM.querySelector',
            { nodeId: doc.root.nodeId, selector: step.selector },
            S
          );
          if (!node.nodeId) throw new Error('file input not found: ' + step.selector);
          await conn.send(
            'DOM.setFileInputFiles',
            { nodeId: node.nodeId, files: [path.resolve(step.file)] },
            S
          );
          break;
        }
        default:
          throw new Error(`unknown op: ${step.op}`);
      }
      report.push({ step: label, ok: true, ms: Date.now() - started });
      log(`${label} ok (${Date.now() - started}ms)`);
    } catch (e) {
      report.push({ step: label, ok: false, ms: Date.now() - started, error: e.message });
      log(`${label} FAILED: ${e.message}`);
      await takeScreenshot(`failed-${i + 1}`).catch(() => {});
      throw e;
    }
  }

  const finalUrl = await evaluate('location.href').catch(() => '');
  const title = await evaluate('document.title').catch(() => '');

  fs.writeFileSync(path.join(OUT, 'console.log'), consoleLines.join('\n'));

  const result = {
    ok: true,
    finalUrl,
    title,
    steps: report,
    totalMs: Date.now() - t0,
    finishedAt: new Date().toISOString(),
    browser: version.Browser,
  };
  fs.writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
  log(`done in ${result.totalMs}ms — ${finalUrl}`);

  if (process.env.GITHUB_STEP_SUMMARY) {
    const md = [
      '### kitt browser lane',
      '',
      `- final URL: ${finalUrl}`,
      `- title: ${title}`,
      `- wall time: ${(result.totalMs / 1000).toFixed(1)}s`,
      `- browser: ${version.Browser}`,
      '',
      '| step | ok | ms |',
      '| --- | --- | --- |',
      ...report.map((r) => `| ${r.step.replace(/\|/g, '/')} | ${r.ok ? 'yes' : 'no'} | ${r.ms} |`),
      '',
    ].join('\n');
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }

  conn.close();
  killBrowser(proc);
}

main().catch(async (e) => {
  log('FATAL: ' + (e && e.message ? e.message : String(e)));
  fs.writeFileSync(
    path.join(OUT, 'result.json'),
    JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e), log: logLines, totalMs: Date.now() - t0 }, null, 2)
  );
  process.exitCode = 1;
});
