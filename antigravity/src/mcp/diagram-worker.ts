import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserContext, BrowserType, Page } from 'playwright-core';
import { readStaticAsset } from './asset-store';

const IDLE_TIMEOUT_MS = 20 * 60_000;
const BROWSER_LAUNCH_TIMEOUT_MS = 60_000;
const BROWSER_MISSING = /Executable doesn't exist|is not installed|playwright install|ENOENT/i;
const WORKER_ORIGIN = 'http://docu.internal';

const HOST_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>docu.md diagram host</title></head>
<body>
<iframe id="render-frame" src="${WORKER_ORIGIN}/iframe-render.html" style="position:fixed;left:-99999px;top:-99999px;width:1400px;height:900px;border:0"></iframe>
<script>
(() => {
  const frame = document.getElementById('render-frame');
  let seq = 1;
  const pending = new Map();
  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });

  window.addEventListener('message', async event => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'RENDER_FRAME_READY') {
      try { frame.contentWindow && frame.contentWindow.postMessage({ type: 'READY_ACK' }, '*'); } catch {}
      resolveReady();
      return;
    }
    if (data.__serviceRequest && data.id && data.type) {
      try {
        if (data.type !== 'FETCH_RESOURCE') throw new Error('Unknown renderer request: ' + data.type);
        const rel = String(data.payload && data.payload.path || '').replace(/^\\/+/, '');
        const res = await fetch('${WORKER_ORIGIN}/' + rel);
        if (!res.ok) throw new Error('Asset fetch failed (' + res.status + '): ' + rel);
        const result = await res.text();
        frame.contentWindow && frame.contentWindow.postMessage({
          __serviceResponse: true, id: data.id, ok: true, data: result,
        }, '*');
      } catch (error) {
        frame.contentWindow && frame.contentWindow.postMessage({
          __serviceResponse: true, id: data.id, ok: false, error: String(error),
        }, '*');
      }
      return;
    }
    if (data.type === 'RESPONSE' && typeof data.requestId === 'string') {
      const entry = pending.get(data.requestId);
      if (!entry) return;
      pending.delete(data.requestId);
      if (data.ok) entry.resolve(data.data);
      else entry.reject(new Error((data.error && data.error.message) || String(data.error || 'Diagram render failed')));
    }
  });

  window.__docuWaitReady = () => Promise.race([
    readyPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Diagram render frame ready timeout')), 20000)),
  ]);

  window.__docuSend = async ({ type, payload, timeoutMs }) => {
    await readyPromise;
    const id = 'srv-' + Date.now() + '-' + (seq++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('Diagram render timeout: ' + type));
      }, timeoutMs || 60000);
      pending.set(id, {
        resolve: val => { clearTimeout(timer); resolve(val); },
        reject: err => { clearTimeout(timer); reject(err); },
      });
      frame.contentWindow.postMessage({
        id, type, payload, timestamp: Date.now(), source: 'antigravity-mcp-worker',
      }, '*');
    });
  };
})();
</script>
</body>
</html>`;

function loadChromium(): BrowserType {
  const req = createRequire(import.meta.url);
  const entry = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(entry, 'cli/node_modules/playwright-core'),
    'playwright-core',
  ];
  for (const id of candidates) {
    try {
      const mod = req(id) as { chromium?: BrowserType };
      if (mod?.chromium) return mod.chromium;
    } catch { /* try next */ }
  }
  throw new Error('playwright-core is not available for diagram rendering');
}

function browserLaunchPlan(): Array<{ label: string; options: Record<string, unknown> }> {
  const requested = (process.env.DOCUMD_CHROME_PATH || process.env.MV_CHROME_EXECUTABLE || '').trim();
  const fromEnv = String(process.env.DOCUMD_CHROME_ARGS || '').trim();
  const args = fromEnv ? fromEnv.split(/\s+/) : [];
  if (!args.includes('--no-sandbox')) args.push('--no-sandbox');
  const candidates = requested
    ? [{ label: requested, options: { executablePath: resolve(requested) } }]
    : [
      { label: 'bundled Chromium', options: {} },
      { label: 'installed Chrome', options: { channel: 'chrome' } },
      { label: 'installed Edge', options: { channel: 'msedge' } },
    ];
  return candidates.map(c => ({
    label: c.label,
    options: { headless: true, timeout: BROWSER_LAUNCH_TIMEOUT_MS, args, ...c.options },
  }));
}

function contentTypeFor(pathname: string) {
  if (pathname.endsWith('.html')) return 'text/html; charset=utf-8';
  if (pathname.endsWith('.json')) return 'application/json; charset=utf-8';
  if (pathname.endsWith('.xml')) return 'application/xml; charset=utf-8';
  if (pathname.endsWith('.svg')) return 'image/svg+xml; charset=utf-8';
  if (pathname.endsWith('.css')) return 'text/css; charset=utf-8';
  return 'text/plain; charset=utf-8';
}

let browser: Browser | null = null;
let page: Page | null = null;
let bootPromise: Promise<Page> | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();

function scheduleIdleClose() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { void closeDiagramWorker(); }, IDLE_TIMEOUT_MS);
  idleTimer.unref();
}

export async function routeDiagramAssets(context: BrowserContext) {
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== WORKER_ORIGIN) return route.abort('blockedbyclient');
    const pathname = url.pathname.slice(1);
    try {
      const body = pathname === 'host.html' ? HOST_HTML : readStaticAsset(pathname);
      await route.fulfill({ status: 200, contentType: contentTypeFor(pathname), body });
    } catch {
      await route.abort();
    }
  });
}

async function launchWorkerPage(): Promise<Page> {
  const chromium = loadChromium();
  const plan = browserLaunchPlan();
  const failures: string[] = [];
  let launched: Browser | null = null;
  for (const attempt of plan) {
    try {
      launched = await chromium.launch(attempt.options);
      const context = await launched.newContext({
        viewport: { width: 1400, height: 900 },
        serviceWorkers: 'block',
        offline: true,
      });
      await routeDiagramAssets(context);
      const p = await context.newPage();
      await p.goto(`${WORKER_ORIGIN}/host.html`, { waitUntil: 'domcontentloaded' });
      await p.evaluate(() => (window as unknown as { __docuWaitReady: () => Promise<void> }).__docuWaitReady());
      browser = launched;
      page = p;
      scheduleIdleClose();
      return p;
    } catch (error) {
      if (launched) {
        await launched.close().catch(() => {});
        launched = null;
      }
      const msg = error instanceof Error ? error.message.split('\n')[0] : String(error);
      if (!BROWSER_MISSING.test(msg)) failures.push(`${attempt.label}: ${msg}`);
    }
  }
  const detail = failures.length ? ` (${failures.join('; ')})` : '';
  throw new Error(
    `Diagram rendering requires Chrome, Chromium, or Edge on the host (set DOCUMD_CHROME_PATH to specify a browser)${detail}`,
  );
}

async function ensureWorkerPage(): Promise<Page> {
  if (page && browser && browser.isConnected()) {
    scheduleIdleClose();
    return page;
  }
  if (!bootPromise) {
    bootPromise = launchWorkerPage().finally(() => { bootPromise = null; });
  }
  return bootPromise;
}

export function renderDiagramOnServer<T = unknown>(
  type: 'SET_THEME_CONFIG' | 'RENDER_DIAGRAM',
  payload: unknown,
  timeoutMs = 60_000,
): Promise<T> {
  const job = async (): Promise<T> => {
    const p = await ensureWorkerPage();
    try {
      const result = await p.evaluate(
        (req: { type: string; payload: unknown; timeoutMs: number }) =>
          (window as unknown as { __docuSend: (r: typeof req) => Promise<T> }).__docuSend(req),
        { type, payload, timeoutMs },
      );
      scheduleIdleClose();
      return result;
    } catch (error) {
      if (!browser || !browser.isConnected()) {
        await closeDiagramWorker();
      }
      throw error;
    }
  };
  const next = renderQueue.then(job, job);
  renderQueue = next.then(() => undefined, () => undefined);
  return next;
}

export async function closeDiagramWorker(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const currentBrowser = browser;
  browser = null;
  page = null;
  bootPromise = null;
  if (currentBrowser) {
    await currentBrowser.close().catch(() => {});
  }
}
