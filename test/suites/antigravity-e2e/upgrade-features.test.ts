import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import https from 'node:https';
import { PassThrough } from 'node:stream';
import { fetchRemoteImageChunk } from '../../../antigravity/src/shared/remote-image';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { chromium } from 'playwright-core';
import { evalJs, installPageDiagnostics, waitFor } from '../../helpers/page-driver';

const plugin = path.resolve('dist/antigravity');
const mcp = path.join(plugin, 'mcp/server.mjs');
const HOST_MAX_CONCURRENT_TOOLS = 4;
const uiInit = {
  protocolVersion: '2025-11-25',
  capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
};

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function withHostCsp(html: string, allowWasm = false) {
  const scriptSrc = allowWasm ? "script-src 'unsafe-inline' 'wasm-unsafe-eval'" : "script-src 'unsafe-inline'";
  const csp = `default-src 'none'; ${scriptSrc}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'`;
  return html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`);
}

function startMcpServer(t: TestContext, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [mcp], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  rl.on('line', line => {
    if (!line.trim()) return;
    const msg = JSON.parse(line) as Record<string, unknown>;
    const resolve = pending.get(Number(msg.id));
    if (resolve) {
      pending.delete(Number(msg.id));
      resolve(msg);
    }
  });
  let seq = 1;
  const send = (method: string, params?: unknown, timeoutMs = 90_000) => new Promise<Record<string, unknown>>((resolve, reject) => {
    if (!child.stdin.writable || child.exitCode !== null) return reject(new Error('MCP process stopped'));
    const id = seq++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('MCP timeout: ' + method));
    }, timeoutMs);
    timer.unref();
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) }) + '\n');
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.stdin.end();
    await Promise.race([once(child, 'exit'), new Promise(r => setTimeout(r, 5000))]).catch(() => {});
    if (child.exitCode === null) child.kill('SIGKILL');
  });
  return { send, child };
}

function createBoundedMcpCaller(
  server: ReturnType<typeof startMcpServer>,
  opts?: {
    maxInFlight?: number;
    onBeforeCall?: (name: string, args: Record<string, unknown>) => Promise<void> | void;
    onAfterCall?: (name: string, args: Record<string, unknown>, result: unknown) => void;
  },
) {
  const limit = opts?.maxInFlight ?? HOST_MAX_CONCURRENT_TOOLS;
  const inFlightByView = new Map<string, number>();
  let peakInFlight = 0;
  let concurrencyErrors = 0;
  const callLog: Array<{ name: string; type?: string; docId?: string; contextId?: string; viewId: string; at: number }> = [];

  const call = async (name: string, rawArgs: unknown, viewId = 'default') => {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const inFlight = (inFlightByView.get(viewId) ?? 0) + 1;
    inFlightByView.set(viewId, inFlight);
    peakInFlight = Math.max(peakInFlight, inFlight);
    callLog.push({
      name,
      type: typeof args.type === 'string' ? args.type : undefined,
      docId: typeof args.docId === 'string' ? args.docId : undefined,
      contextId: typeof args.contextId === 'string' ? args.contextId : undefined,
      viewId,
      at: Date.now(),
    });
    try {
      if (inFlight > limit) {
        concurrencyErrors++;
        return { isError: true, content: [{ type: 'text', text: `Host concurrency limit exceeded (${inFlight} > ${limit})` }] };
      }
      if (opts?.onBeforeCall) await opts.onBeforeCall(name, args);
      const result = (await server.send('tools/call', { name, arguments: rawArgs })).result;
      opts?.onAfterCall?.(name, args, result);
      return result;
    } finally {
      const remaining = (inFlightByView.get(viewId) ?? 1) - 1;
      if (remaining <= 0) inFlightByView.delete(viewId);
      else inFlightByView.set(viewId, remaining);
    }
  };

  return {
    call,
    getStats: () => ({ peakInFlight, concurrencyErrors, callLog }),
  };
}

async function browserPage(t: TestContext, viewport = { width: 1280, height: 820 }) {
  const executablePath = process.env.MV_CHROME_EXECUTABLE || process.env.DOCUMD_CHROME_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  const page = await browser.newPage({ locale: 'en-US', viewport });
  installPageDiagnostics(page, 'antigravity-upgrade');
  t.after(async () => {
    await browser.close();
  });
  return page;
}

async function maybeScreenshot(page: Awaited<ReturnType<typeof browserPage>>, filename: string) {
  const dir = process.env.DOCU_E2E_SCREENSHOT_DIR;
  if (!dir) return;
  await fs.mkdir(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, filename), fullPage: false });
}

interface HostCapabilities {
  serverTools?: Record<string, unknown>;
  openLinks?: Record<string, unknown>;
  message?: { text?: Record<string, unknown> };
  updateModelContext?: { text?: Record<string, unknown> };
}

async function mountApp(
  page: Awaited<ReturnType<typeof browserPage>>,
  html: string,
  opts: {
    iframeId?: string;
    theme?: 'light' | 'dark';
    hostVars?: Record<string, string>;
    allowWasm?: boolean;
    capabilities?: HostCapabilities;
    toolResult?: unknown;
    toolInput?: unknown;
    delayedToolResultMs?: number;
    opaqueBlobs?: Record<string, string>;
  },
) {
  const iframeId = opts.iframeId || 'app';
  const theme = opts.theme || 'light';
  const capabilities = opts.capabilities || {
    serverTools: {},
    openLinks: {},
    message: { text: {} },
    updateModelContext: { text: {} },
  };
  const baseVars = theme === 'dark'
    ? { '--color-background-primary': '#1e1e1e', '--color-text-primary': '#e5e5e5', '--color-border-primary': '#3c3c3c' }
    : { '--color-background-primary': '#ffffff', '--color-text-primary': '#1f2328', '--color-border-primary': '#d0d7de' };
  const vars = { ...baseVars, ...(opts.hostVars || {}) };

  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="${iframeId}" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, iframeId, theme, vars, capabilities, toolResult, toolInput, delayedToolResultMs, opaqueBlobs }) => {
    const iframe = document.getElementById(iframeId);
    window.addEventListener('message', async event => {
      if (event.source !== iframe.contentWindow) return;
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.method === 'ui/initialize') {
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'antigravity-upgrade-test', version: '1.0.0' },
            hostContext: { theme, styles: { variables: vars } },
            hostCapabilities: capabilities,
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        if (toolInput) {
          iframe.contentWindow.postMessage({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-input',
            params: toolInput,
          }, '*');
        }
        if (toolResult) {
          const sendResult = () => iframe.contentWindow?.postMessage({
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: toolResult,
          }, '*');
          if (delayedToolResultMs > 0) setTimeout(sendResult, delayedToolResultMs);
          else sendResult();
        }
      } else if (msg.method === 'resources/read') {
        const blob = (opaqueBlobs && opaqueBlobs[msg.params.uri]) || '';
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: { contents: [{ uri: msg.params.uri, mimeType: 'application/octet-stream', blob }] },
        }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments, iframeId);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      } else if (msg.method === 'ui/update-model-context' || msg.method === 'ui/message' || msg.method === 'com.google.antigravity/toggle-aux-pane') {
        const result = window.__recordHostEvent ? await window.__recordHostEvent(msg.method, msg.params) : {};
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, {
    html: withHostCsp(html, opts.allowWasm === true),
    iframeId,
    theme,
    vars,
    capabilities,
    toolResult: opts.toolResult ?? null,
    toolInput: opts.toolInput ?? null,
    delayedToolResultMs: opts.delayedToolResultMs ?? 0,
    opaqueBlobs: opts.opaqueBlobs ?? {},
  });
}

function runDocuHook(
  payload: Record<string, unknown>,
  stateDir: string,
  extraEnv?: Record<string, string>,
): { stdout: string; ms: number } {
  const start = Date.now();
  const stdout = execFileSync(process.execPath, ['./hooks/docu-hook.mjs'], {
    cwd: plugin,
    env: { ...process.env, DOCU_MD_STATE_DIR: stateDir, ...(extraEnv || {}) },
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 5000,
  });
  return { stdout, ms: Date.now() - start };
}

test('packaging: hooks, rules, skills, OpenAPI file-viewer guard, and mobile HTML size cap', async t => {
  for (const rel of [
    'hooks.json',
    'hooks/docu-hook.mjs',
    'rules/AGENTS.md',
    'skills/docu-md/SKILL.md',
    'mcp/server.mjs',
    'mcp/webview/app.html',
    'mcp/webview/chunk-vega.js',
    'mcp/webview/chunk-vega.js.gz',
    'mcp/webview/chunk-dot.js',
    'mcp/webview/chunk-dot.js.gz',
    'mcp/webview/chunk-echarts.js',
    'mcp/webview/chunk-echarts.js.gz',
    'mcp/webview/chunk-book.js',
    'mcp/webview/chunk-book.js.gz',
  ]) {
    assert.equal(fsSync.existsSync(path.join(plugin, rel)), true, `Missing dist/antigravity/${rel}`);
  }

  const appHtmlBytes = (await fs.stat(path.join(plugin, 'mcp/webview/app.html'))).size;
  assert.ok(appHtmlBytes < 1.5 * 1024 * 1024, `app.html (${appHtmlBytes} bytes) exceeds 1.5 MiB cap`);

  const hooksJson = JSON.parse(await fs.readFile(path.join(plugin, 'hooks.json'), 'utf8')) as {
    'docu-md-sync': {
      SessionStart: Array<{ type: string; command: string; timeout: number }>;
      PostToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; timeout: number }> }>;
    };
  };
  assert.equal(hooksJson['docu-md-sync'].SessionStart[0].command, 'node ./hooks/docu-hook.mjs');
  assert.equal(hooksJson['docu-md-sync'].PostToolUse[0].matcher, 'write_file|edit_file');
  assert.equal(hooksJson['docu-md-sync'].PostToolUse[0].hooks[0].command, 'node ./hooks/docu-hook.mjs');

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-pkg-check-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);

  const tools = ((await server.send('tools/list')).result as {
    tools: Array<{ name: string; _meta?: { 'com.google.antigravity/ui'?: { entrypoints?: Array<{ type: string; extensions?: string[] }> } } }>;
  }).tools;
  const fileViewer = tools.find(item => item.name === 'docu_file_viewer')!;
  const exts = fileViewer._meta?.['com.google.antigravity/ui']?.entrypoints?.[0]?.extensions || [];
  assert.ok(exts.includes('.md'), 'file viewer should cover .md');
  assert.equal(exts.includes('.yaml'), false, 'file viewer must NOT hijack .yaml');
  assert.equal(exts.includes('.yml'), false, 'file viewer must NOT hijack .yml');
  assert.equal(exts.includes('.json'), false, 'file viewer must NOT hijack .json');

  // docu_file_viewer returns _meta['docu-md/contextId'] bound to requesting conversation.
  const artDir = path.join(root, 'artifacts');
  await fs.mkdir(artDir, { recursive: true });
  const fvRes = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: { name: 'plan.md', resourceUri: 'antigravity-file://id-1/plan.md' } },
    _meta: { 'antigravity.google/conversation_id': 'conv-fv-1', 'antigravity.google/artifacts_dir': artDir },
  })).result as { structuredContent: { mode: string; file: { name: string } }; _meta?: Record<string, string> };
  assert.equal(fvRes.structuredContent.mode, 'file');
  assert.equal(fvRes.structuredContent.file.name, 'plan.md');
  assert.ok(fvRes._meta?.['docu-md/contextId'], 'docu_file_viewer must return docu-md/contextId');
});

test('P1: Hard 4-RPC concurrency gate handles 6 roots, 8 local images, and active WAIT_FOR_CHANGE with zero errors', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-concurrency4-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');

  const rootDirs: string[] = [];
  for (let i = 0; i < 6; i++) {
    const dir = path.join(root, `folder-${i}`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `doc-${i}.md`), `# Folder ${i} Doc\n\nContent ${i}.\n`);
    rootDirs.push(dir);
  }
  const galleryDir = rootDirs[0];
  const imgLines: string[] = ['# Concurrency Stress Gallery'];
  for (let i = 0; i < 8; i++) {
    await fs.copyFile('demo/icon48.png', path.join(galleryDir, `img-${i}.png`));
    imgLines.push(`![StressImg${i}](./img-${i}.png)`);
  }
  const galleryFile = path.join(galleryDir, 'gallery.md');
  await fs.writeFile(galleryFile, imgLines.join('\n\n'));

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  for (const dir of rootDirs) {
    await server.send('tools/call', { name: 'docu_app_rpc', arguments: { type: 'ADD_WATCH_DIR', payload: { path: dir } } });
  }
  const previewRes = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: galleryFile },
  })).result;
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onBeforeCall: async (_name, args) => {
      if (args.type === 'LIST_TREE' || args.type === 'READ_LOCAL_IMAGE_CHUNK') {
        await new Promise(r => setTimeout(r, 25));
      }
    },
  });

  const page = await browserPage(t, { width: 1200, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);

  await mountApp(page, auxHtml, { toolResult: previewRes });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Concurrency Stress Gallery', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // All 8 local images load cleanly under the 4-RPC host ceiling.
  await waitFor(appFrame, `() => {
    const imgs = [...document.querySelectorAll('img[alt^="StressImg"]')];
    return imgs.length === 8 && imgs.every(img => img.naturalWidth === 48 && img.naturalHeight === 48);
  }`, 20000);

  // All 6 watched roots populate in the drawer alongside active WAIT_FOR_CHANGE!
  for (let i = 0; i < 6; i++) {
    await frame.locator(`#drawer-list [role="option"][data-doc-name="doc-${i}.md"]`).waitFor({ timeout: 10000 });
  }
  // Ensure WAIT_FOR_CHANGE entered flight while foreground calls stayed bounded.
  const waitDeadline = Date.now() + 5000;
  while (Date.now() < waitDeadline && !bounded.getStats().callLog.some(c => c.type === 'WAIT_FOR_CHANGE')) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(bounded.getStats().callLog.some(c => c.type === 'WAIT_FOR_CHANGE'), 'WAIT_FOR_CHANGE should be active');

  const stats = bounded.getStats();
  t.diagnostic(`4-RPC stress test: peakInFlight=${stats.peakInFlight}, concurrencyErrors=${stats.concurrencyErrors}`);
  assert.equal(stats.concurrencyErrors, 0, `Observed ${stats.concurrencyErrors} concurrency violations!`);
  assert.ok(stats.peakInFlight <= 4, `peakInFlight (${stats.peakInFlight}) exceeded hard host limit 4`);
  assert.ok(stats.peakInFlight >= 2, `Expected concurrent requests (peakInFlight=${stats.peakInFlight})`);

  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 0 + P1: Opaque contextId race fix, Two-Tier Trust Model (#opaque-confirm-bar), safe unconfirmed guards, and docu_export sync', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-opaque-twotier-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const fakeHome = path.join(root, 'fake-home');
  const fakeDownloads = path.join(fakeHome, 'Downloads');
  const workspace = path.join(root, 'workspace');
  const artDir = path.join(root, 'brain-art-conv');
  await fs.mkdir(fakeDownloads, { recursive: true });
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(artDir, { recursive: true });

  await fs.copyFile('demo/icon48.png', path.join(workspace, 'ws-logo.png'));
  await fs.copyFile('demo/icon48.png', path.join(artDir, 'art-diagram.png'));

  const initialDoc = path.join(workspace, 'initial-active.md');
  await fs.writeFile(initialDoc, '# Initial Active Doc\n\nPreviously active before opaque view opened.\n');

  const targetMd = [
    '# Target Details',
    ...Array.from({ length: 45 }, (_, i) => `Filler line ${i} to ensure real scroll offset.`),
    '## Deep Anchor',
    'Reached the deep anchor target!',
  ].join('\n\n');
  await fs.writeFile(path.join(workspace, 'details.md'), targetMd);

  const wsDoc = path.join(workspace, 'overview.md');
  const wsDocContent = [
    '# Workspace Overview',
    '',
    '![Workspace Logo](./ws-logo.png)',
    '',
    'Confirmable summary sentence about two-tier security boundaries.',
    '',
    'See [Details Link](./details.md#deep-anchor).',
  ].join('\n');
  await fs.writeFile(wsDoc, wsDocContent);

  const artDoc = path.join(artDir, 'plan.md');
  const artDocContent = '# Artifact Plan\n\n![Artifact Img](./art-diagram.png)\n\nSession-private artifact content.\n';
  await fs.writeFile(artDoc, artDocContent);

  // Identical filename + identical content in BOTH workspace AND conversation Artifact to catch contextId race!
  const raceContent = '# Shared Name Race Test\n\nIdentical bytes in workspace and artifact.\n';
  await fs.writeFile(path.join(workspace, 'race.md'), raceContent);
  await fs.writeFile(path.join(artDir, 'race.md'), raceContent);

  const hookRes = runDocuHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-opaque-1',
    workspacePaths: [workspace],
    artifactDirectoryPath: artDir,
    cwd: workspace,
  }, state);
  assert.equal(hookRes.stdout.trim(), '{}');

  const server = startMcpServer(t, {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    DOCU_MD_STATE_DIR: state,
  });
  await server.send('initialize', uiInit);
  const fileHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/file.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  // Set server activeDoc for conv-opaque-1 to initial-active.md.
  const convMeta = { 'antigravity.google/conversation_id': 'conv-opaque-1', 'antigravity.google/artifacts_dir': artDir };
  await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: initialDoc, workspace_root: workspace },
    _meta: convMeta,
  });

  const saveExportCalls: Array<{ docId: string; path?: string }> = [];
  const matchOpaqueCalls: Array<{ contextId: string; at: number }> = [];
  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onAfterCall: (_name, args, result) => {
      if (args.type === 'MATCH_OPAQUE_FILE') {
        matchOpaqueCalls.push({ contextId: String(args.contextId || ''), at: Date.now() });
      }
      if (args.type === 'SAVE_EXPORT') {
        const outPath = (result as { structuredContent?: { data?: { path?: string } } })?.structuredContent?.data?.path;
        saveExportCalls.push({ docId: String(args.docId || ''), path: outPath });
      }
    },
  });
  const hostEvents: Array<{ method: string; params: Record<string, unknown> }> = [];

  const page = await browserPage(t, { width: 1180, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  // A running desktop server from the previous release treats annotations as a full replacement.
  let legacyStore: unknown[] | undefined;
  let legacyWrites = 0;
  await page.exposeFunction('__mcpCallTool', (name: string, args: Record<string, unknown>, viewId: string) => {
    if (legacyStore && args.type === 'SAVE_REMARKS') {
      legacyWrites++;
      const { annotations } = args.payload as { annotations?: unknown[] };
      if (!Array.isArray(annotations)) {
        return { isError: true, content: [{ type: 'text', text: 'Error: Expected annotations array' }] };
      }
      legacyStore = annotations;
      return { structuredContent: { data: { ok: true } } };
    }
    return bounded.call(name, args, viewId);
  });
  await page.exposeFunction('__recordHostEvent', (method: string, params: Record<string, unknown>) => {
    hostEvents.push({ method, params });
    return {};
  });

  // Delayed and out-of-order tool results must not start a match in an older context.
  const raceArg = { name: 'race.md', resourceUri: 'antigravity-file://opaque-race/race.md' };
  const raceFvRes = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: raceArg },
    _meta: convMeta,
  })).result as { _meta: Record<string, string> };
  const expectedCtxId = raceFvRes._meta['docu-md/contextId'];
  assert.ok(expectedCtxId);

  const previousArg = { name: 'previous.md', resourceUri: 'antigravity-file://old/previous.md' };
  const previousResult = (await server.send('tools/call', {
    name: 'docu_file_viewer', arguments: { file: previousArg },
    _meta: { 'antigravity.google/conversation_id': 'previous-opaque-session' },
  })).result;
  await mountApp(page, fileHtml, {
    iframeId: 'race-file',
    toolInput: { arguments: { file: previousArg } },
    opaqueBlobs: {
      [previousArg.resourceUri]: Buffer.from('# Previous document').toString('base64'),
      [raceArg.resourceUri]: Buffer.from(raceContent, 'utf8').toString('base64'),
    },
  });
  const raceFrame = page.frameLocator('#race-file');
  const notifyRace = (method: string, params: unknown) => evalJs(page,
    `msg => document.getElementById('race-file').contentWindow.postMessage(msg, '*')`,
    { jsonrpc: '2.0', method: 'ui/notifications/' + method, params });
  await raceFrame.getByRole('heading', { name: 'Previous document' }).waitFor();
  await notifyRace('tool-input', { arguments: { file: raceArg } });
  await raceFrame.getByRole('heading', { name: 'Shared Name Race Test' }).waitFor();
  await notifyRace('tool-result', previousResult);
  await raceFrame.locator('#upgrade-workbench').click();
  await raceFrame.locator('#status').filter({ hasText: 'Waiting for the host' }).waitFor();
  assert.equal(matchOpaqueCalls.length, 0);
  await notifyRace('tool-result', raceFvRes);
  await raceFrame.locator('#upgrade-picker').waitFor({ state: 'visible', timeout: 15000 });
  assert.equal(await raceFrame.locator('#upgrade-picker .doc-option').count(), 2, 'Both Artifact and Workspace matches must appear');
  assert.equal(await raceFrame.locator('#opaque-confirm-bar').isHidden(), true, 'Must not tentatively pick workspace on collision');
  assert.ok(matchOpaqueCalls.length >= 1, 'MATCH_OPAQUE_FILE should run after onToolResult');
  assert.ok(matchOpaqueCalls.every(c => c.contextId === expectedCtxId), 'MATCH_OPAQUE_FILE must never run before contextId arrives');

  // Inline Raw Source toggle works even on an un-upgraded opaque file!
  await raceFrame.locator('#source').click();
  await raceFrame.locator('#mv-source-view').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await raceFrame.locator('#mv-source-view').innerText(), /# Shared Name Race Test/);
  await raceFrame.locator('#source').click();
  await raceFrame.locator('#markdown-page').waitFor({ state: 'visible', timeout: 5000 });

  // 2. Two-Tier Trust Model on unique workspace match (overview.md):
  const wsFileArg = { name: 'overview.md', resourceUri: 'antigravity-file://opaque-ws/overview.md' };
  const wsFvResult = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: wsFileArg },
    _meta: convMeta,
  })).result;

  await mountApp(page, fileHtml, {
    iframeId: 'ws-file',
    toolInput: { arguments: { file: wsFileArg } },
    toolResult: wsFvResult,
    opaqueBlobs: { [wsFileArg.resourceUri]: Buffer.from(wsDocContent, 'utf8').toString('base64') },
  });
  const wsFrame = page.frameLocator('#ws-file');
  await wsFrame.getByRole('heading', { name: 'Workspace Overview', exact: true }).waitFor({ timeout: 20000 });
  const wsSub = page.frames().find(f => f !== page.mainFrame())!;

  // Zero-click read-only relative image loads cleanly & #opaque-confirm-bar appears!
  await waitFor(wsSub, `() => {
    const img = document.querySelector('img[alt="Workspace Logo"]');
    return Boolean(img && img.naturalWidth === 48 && img.naturalHeight === 48);
  }`, 15000);
  await wsFrame.locator('#opaque-confirm-bar').waitFor({ state: 'visible', timeout: 10000 });
  assert.match(await wsFrame.locator('#opaque-confirm-bar').innerText(), /Matched/);
  assert.equal((await wsFrame.locator('#status').innerText()).trim(), '', 'No degraded image warning when tentative match loads images');

  // Capture crisp screenshot of the two-tier #opaque-confirm-bar with zero-click rendered image!
  await maybeScreenshot(page, 'opaque-confirm-bar.png');

  // Guard 2a: Server activeDoc is NOT mutated before user clicks Confirm & Link!
  const exportBeforeConfirm = (await server.send('tools/call', {
    name: 'docu_export',
    arguments: { formats: ['html'] },
    _meta: convMeta,
  }, 60_000)).result as { isError?: boolean; structuredContent: { source: string } };
  assert.ok(!exportBeforeConfirm.isError);
  assert.equal(exportBeforeConfirm.structuredContent.source, initialDoc, 'Unconfirmed tentative match must NOT hijack server activeDoc');

  // Guard 2b: Toolbar HTML export while unconfirmed uses safe Downloads path (docId === '') without touching workspace/overview.html!
  const exportsBefore = saveExportCalls.length;
  await wsFrame.locator('#export').click();
  await wsFrame.getByRole('menuitem', { name: 'Export to HTML', exact: true }).click();
  await wsFrame.locator('#status button').filter({ hasText: 'overview.html' }).waitFor({ timeout: 10000 });
  assert.equal(saveExportCalls.length, exportsBefore + 1);
  assert.equal(saveExportCalls[exportsBefore].docId, '', 'Unconfirmed toolbar export must use empty docId (safe Downloads path)');
  assert.ok(saveExportCalls[exportsBefore].path?.startsWith(fakeDownloads), `Expected export in Downloads, got ${saveExportCalls[exportsBefore].path}`);
  assert.equal(fsSync.existsSync(path.join(workspace, 'overview.html')), false, 'Unconfirmed export must not write beside source');

  // Guard 2c: Cite while unconfirmed omits file:/// path!
  const eventsBeforeCite = hostEvents.length;
  await wsFrame.locator('#cite').click();
  await waitFor(wsSub, `() => (document.querySelector('#status')?.textContent || '').includes('Attached')`, 5000);
  const unconfirmedCite = hostEvents.slice(eventsBeforeCite).find(e => e.method === 'ui/update-model-context');
  assert.ok(unconfirmedCite);
  const unconfirmedCiteText = ((unconfirmedCite.params.content as Array<{ text: string }>)[0]).text;
  assert.ok(unconfirmedCiteText.includes('overview.md'));
  assert.equal(unconfirmedCiteText.includes('file://'), false, 'Unconfirmed Cite must NOT emit file:/// URI');

  // Guard 2d: Remark Send Review while unconfirmed omits file:/// and #L edit directives!
  await wsFrame.locator('#remark').click();
  await wsFrame.locator('#remark-sidebar').waitFor({ state: 'visible', timeout: 5000 });
  await evalJs(wsSub, `() => {
    const p = [...document.querySelectorAll('#markdown-content p')].find(el => el.textContent?.includes('two-tier security'));
    if (!p) throw new Error('Paragraph not found');
    const tn = p.firstChild;
    const idx = (tn.textContent || '').indexOf('two-tier security');
    const range = document.createRange();
    range.setStart(tn, idx);
    range.setEnd(tn, idx + 'two-tier security'.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }`);
  const unconfirmedNote = wsFrame.locator('#remark-sidebar .remark-sidebar-note-editor').first();
  await unconfirmedNote.waitFor({ state: 'visible', timeout: 5000 });
  await unconfirmedNote.fill('Verify wording before confirming link.');
  await unconfirmedNote.blur();
  const eventsBeforeRemarkSend = hostEvents.length;
  await wsFrame.locator('#remark-sidebar [data-remark-action="send-review"]').click();
  await wsFrame.locator('#status').filter({ hasText: 'Sent 1 remark' }).waitFor({ timeout: 5000 });
  const unconfirmedRemarkMsg = hostEvents.slice(eventsBeforeRemarkSend).find(e => e.method === 'ui/message');
  assert.ok(unconfirmedRemarkMsg);
  const unconfirmedRemarkText = ((unconfirmedRemarkMsg.params.content as Array<{ text: string }>)[0]).text;
  assert.equal(unconfirmedRemarkText.includes('file://'), false, 'Unconfirmed Remark send must NOT emit file:/// path');
  assert.equal(/#L\d+/.test(unconfirmedRemarkText), false, 'Unconfirmed Remark send must NOT emit #L line edit anchor');
  assert.match(unconfirmedRemarkText, /unconfirmed/i);
  // Reopen the same opaque resource before its conversation metadata arrives.
  const notifyFile = (method: string, params: unknown) => evalJs(page,
    `msg => document.getElementById('ws-file').contentWindow.postMessage(msg, '*')`,
    { jsonrpc: '2.0', method: 'ui/notifications/' + method, params });
  await notifyFile('tool-input', { arguments: { file: wsFileArg } });
  await unconfirmedNote.waitFor({ state: 'detached' });
  await notifyFile('tool-result', wsFvResult);
  await wsFrame.locator('#opaque-confirm-btn').waitFor();
  await unconfirmedNote.waitFor();
  assert.equal(await unconfirmedNote.inputValue(), 'Verify wording before confirming link.');
  await wsFrame.locator('#remark').click(); // close Remark sidebar

  // 3. Click [Confirm & Link] -> binds workbench, syncs server activeDoc so docu_export exports overview.md, enables relative links!
  const updatedHeading = 'Workspace Overview Revised';
  const existingNote = {
    id: 'earlier-review', startLine: 0, endLine: 0, selectedText: 'Workspace Overview',
    note: 'Previously saved note', color: 'blue', timestamp: 1,
  };
  await fs.writeFile(path.join(state, 'settings.json'), JSON.stringify({
    ...JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}')),
    docu_remarks_v1: { version: 1, byUri: { [`rmk:${pathToFileURL(wsDoc).href}`]: [existingNote] } },
  }));
  await fs.writeFile(wsDoc, wsDocContent.replace('# Workspace Overview', '# ' + updatedHeading));
  legacyStore = [existingNote];
  await wsFrame.locator('#opaque-confirm-btn').click();
  await wsFrame.locator('#status').filter({ hasText: 'Refresh the docu.md MCP server' }).waitFor({ timeout: 5000 });
  assert.equal(legacyWrites, 1);
  assert.deepEqual(legacyStore, [existingNote]);
  assert.ok(await wsFrame.locator('#opaque-confirm-btn').isEnabled());
  legacyStore = undefined;
  await wsFrame.locator('#opaque-confirm-btn').click();
  await wsFrame.locator('#opaque-confirm-bar').waitFor({ state: 'hidden', timeout: 10000 });
  await wsFrame.locator('#drawer-toggle').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await wsFrame.locator('#doc-drawer').isHidden(), true, 'Drawer stays collapsed after Confirm & Link');
  await wsFrame.getByRole('heading', { name: updatedHeading, exact: true }).waitFor();
  await wsFrame.locator('#remark').click();
  await wsFrame.locator('.remark-sidebar-note-editor').nth(1).waitFor();
  const notes = await wsFrame.locator('.remark-sidebar-note-editor').evaluateAll(els => els.map(el => (el as HTMLTextAreaElement).value));
  assert.deepEqual(notes.sort(), ['Previously saved note', 'Verify wording before confirming link.']);
  await wsFrame.locator('#remark').click();

  const exportAfterConfirm = (await server.send('tools/call', {
    name: 'docu_export',
    arguments: { formats: ['html'] },
    _meta: convMeta,
  }, 60_000)).result as { isError?: boolean; structuredContent: { source: string } };
  assert.ok(!exportAfterConfirm.isError);
  assert.equal(exportAfterConfirm.structuredContent.source, wsDoc, 'Confirm & Link must sync server activeDoc for docu_export');
  assert.match(await fs.readFile(path.join(workspace, 'overview.html'), 'utf8'), /Workspace Overview Revised/);

  // Relative link with #fragment works cleanly once confirmed!
  await wsFrame.locator('a', { hasText: 'Details Link' }).click();
  await wsFrame.getByRole('heading', { name: 'Target Details', exact: true }).waitFor({ timeout: 10000 });
  await waitFor(wsSub, `() => (document.querySelector('#markdown-wrapper')?.scrollTop ?? 0) > 100`, 10000);

  // 4. Conversation Artifact two-tier confirmation + [Not this file] rejection path:
  const artFileArg = { name: 'plan.md', resourceUri: 'antigravity-file://opaque-art/plan.md' };
  const artFvResult = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: artFileArg },
    _meta: convMeta,
  })).result;

  await mountApp(page, fileHtml, {
    iframeId: 'art-file',
    toolInput: { arguments: { file: artFileArg } },
    toolResult: artFvResult,
    delayedToolResultMs: 250,
    opaqueBlobs: { [artFileArg.resourceUri]: Buffer.from(artDocContent, 'utf8').toString('base64') },
  });
  const artFrame = page.frameLocator('#art-file');
  await artFrame.getByRole('heading', { name: 'Artifact Plan', exact: true }).waitFor({ timeout: 20000 });
  const artSub = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(artSub, `() => {
    const img = document.querySelector('img[alt="Artifact Img"]');
    return Boolean(img && img.naturalWidth === 48 && img.naturalHeight === 48);
  }`, 15000);
  await artFrame.locator('#opaque-confirm-bar').waitFor({ state: 'visible', timeout: 10000 });

  // Clicking [Not this file] rejects the tentative match cleanly and exposes #upgrade-workbench!
  await artFrame.locator('#opaque-reject-btn').click();
  await artFrame.locator('#opaque-confirm-bar').waitFor({ state: 'hidden', timeout: 5000 });
  await artFrame.locator('#upgrade-workbench').waitFor({ state: 'visible', timeout: 5000 });
  await artFrame.locator('#upgrade-workbench').click();
  await artFrame.locator('#opaque-confirm-bar').waitFor({ state: 'visible' });
  assert.ok((await artFrame.locator('.opaque-confirm-text').innerText()).includes(artDoc));
  assert.equal(await artFrame.locator('#drawer-toggle').isHidden(), true);
  await artFrame.locator('#source').click();
  await artFrame.locator('#opaque-confirm-btn').click();
  await artFrame.locator('#drawer-toggle').waitFor({ state: 'visible' });
  assert.equal(await artFrame.locator('#mv-source-view').isVisible(), true);

  // Foreign session without contextId cannot match private Artifact!
  const foreignMatch = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'MATCH_OPAQUE_FILE', payload: { name: 'plan.md', content: artDocContent } },
  })).result as { structuredContent: { data: { matches: unknown[] } } };
  assert.equal(foreignMatch.structuredContent.data.matches.length, 0, 'Other sessions must not match private Artifacts');

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 0 + P1/P2: Per-conversation hooks, ~ expansion, Smart Agent Follow, and locked Agent docu_preview', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-hooks-follow-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'repo');
  const artConv1 = path.join(root, 'art-conv1');
  const artConv2 = path.join(root, 'art-conv2');
  const fakeHome = path.join(root, 'tilde-home');
  const tildeWs = path.join(fakeHome, 'ws-tilde');
  const tildeArt = path.join(fakeHome, 'art-tilde');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(artConv1, { recursive: true });
  await fs.mkdir(artConv2, { recursive: true });
  await fs.mkdir(tildeWs, { recursive: true });
  await fs.mkdir(tildeArt, { recursive: true });

  const alphaFile = path.join(workspace, 'alpha.md');
  const betaFile = path.join(workspace, 'beta.md');
  const gammaFile = path.join(workspace, 'gamma.md');
  const sessionAFile = path.join(workspace, 'session-a.md');
  const sessionBFile = path.join(workspace, 'session-b.md');
  const ignoredTxt = path.join(workspace, 'notes.txt');
  const ignoredYaml = path.join(workspace, 'workflow.yaml');
  const openApiYaml = path.join(workspace, 'api.yaml');
  const foreignArt = path.join(artConv2, 'secret-plan.md');
  const tildeDoc = path.join(tildeWs, 'tilde-note.md');

  await fs.writeFile(alphaFile, [
    '# Alpha Spec',
    'Initial document open in the Antigravity side pane.',
    ...Array.from({ length: 55 }, (_, i) => `Alpha body paragraph ${i} with enough detail to scroll smoothly past line 15.`),
  ].join('\n\n'));
  await fs.writeFile(betaFile, '# Beta Architecture\n\nFreshly drafted by Agent via write_file.\n');
  await fs.writeFile(gammaFile, '# Gamma Release Notes\n\nUpdated while the user was actively reading Alpha.\n');
  await fs.writeFile(sessionAFile, '# Session A Doc\n');
  await fs.writeFile(sessionBFile, '# Session B Doc\n');
  await fs.writeFile(ignoredTxt, 'plain text file');
  await fs.writeFile(ignoredYaml, 'name: CI\non: [push]\n');
  await fs.writeFile(openApiYaml, 'openapi: 3.0.3\ninfo:\n  title: Hook API\n  version: 1.0.0\npaths: {}\n');
  await fs.writeFile(foreignArt, '# Other Session Artifact\n\nMust stay isolated.');
  await fs.writeFile(tildeDoc, '# Tilde Expanded Doc\n');

  // 1. P2: Hook ~ expansion for workspacePaths, artifactDirectoryPath, cwd, and toolCall.args!
  const tildeState = path.join(root, 'tilde-state');
  runDocuHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-tilde',
    workspacePaths: ['~/ws-tilde'],
    artifactDirectoryPath: '~/art-tilde',
    cwd: '~/ws-tilde',
  }, tildeState, { HOME: fakeHome });
  const tildeWorkspaces = JSON.parse(await fs.readFile(path.join(tildeState, 'workspaces.json'), 'utf8')) as string[];
  assert.deepEqual(tildeWorkspaces, [tildeWs], 'Hook must expand ~ in workspacePaths');
  const tildeContexts = JSON.parse(await fs.readFile(path.join(tildeState, 'contexts.json'), 'utf8')) as Array<{
    conversation: string;
    artifactDirs: string[];
  }>;
  assert.deepEqual(tildeContexts[0].artifactDirs, [tildeArt], 'Hook must expand ~ in artifactDirectoryPath');
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-tilde',
    cwd: '~/ws-tilde',
    toolCall: { id: 'tc-t1', name: 'write_file', args: { Path: '~/ws-tilde/tilde-note.md' } },
  }, tildeState, { HOME: fakeHome });
  const tildeActPath = path.join(tildeState, 'agent-activity', `conv-${sha256('conv-tilde')}.json`);
  const tildeAct = JSON.parse(await fs.readFile(tildeActPath, 'utf8')) as { path: string };
  assert.equal(tildeAct.path, tildeDoc, 'Hook must expand ~ in toolCall file path');

  // 2. SessionStart + per-conversation agent-activity/conv-<sha256>.json verification!
  const sessionStart = runDocuHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-follow-1',
    workspacePaths: [workspace],
    artifactDirectoryPath: artConv1,
    cwd: workspace,
  }, state);
  assert.equal(sessionStart.stdout.trim(), '{}');

  const workspacesJson = JSON.parse(await fs.readFile(path.join(state, 'workspaces.json'), 'utf8')) as string[];
  assert.deepEqual(workspacesJson, [workspace]);
  assert.equal(await fs.readFile(path.join(state, 'artifact-roots', sha256(artConv1)), 'utf8'), artConv1);
  const contextsJson = JSON.parse(await fs.readFile(path.join(state, 'contexts.json'), 'utf8')) as Array<{
    conversation: string;
    artifactDirs: string[];
  }>;
  assert.equal(contextsJson[0].conversation, 'conv-follow-1');
  assert.deepEqual(contextsJson[0].artifactDirs, [artConv1]);

  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    cwd: workspace,
    toolCall: { id: 'tc-1', name: 'write_file', args: { Path: openApiYaml } },
  }, state);
  const conv1ActivityFile = path.join(state, 'agent-activity', `conv-${sha256('conv-follow-1')}.json`);
  const actAfterOpenApi = JSON.parse(await fs.readFile(conv1ActivityFile, 'utf8')) as { path: string; at: number };
  assert.equal(actAfterOpenApi.path, openApiYaml);
  assert.equal((await fs.stat(conv1ActivityFile)).mode & 0o777, 0o600, 'Per-session activity file should have mode 0600');

  // Unsupported .txt, non-OpenAPI .yaml, and errored tool calls must NOT overwrite activity!
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    toolCall: { id: 'tc-2', name: 'write_file', args: { Path: ignoredTxt } },
  }, state);
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    toolCall: { id: 'tc-3', name: 'write_file', args: { Path: ignoredYaml } },
  }, state);
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    error: 'permission denied',
    toolCall: { id: 'tc-4', name: 'write_file', args: { Path: betaFile } },
  }, state);
  const actUnchanged = JSON.parse(await fs.readFile(conv1ActivityFile, 'utf8')) as { path: string; at: number };
  assert.equal(actUnchanged.at, actAfterOpenApi.at, 'Unsupported or errored tool calls must not touch agent activity');

  // 3. P2: Concurrent multi-session hook isolation (Session A & Session B edit back-to-back without overwriting each other!)
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);

  const prevA = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: alphaFile },
    _meta: { 'antigravity.google/conversation_id': 'conv-concurrent-A' },
  })).result as { _meta: Record<string, string> };
  const prevB = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: alphaFile },
    _meta: { 'antigravity.google/conversation_id': 'conv-concurrent-B' },
  })).result as { _meta: Record<string, string> };
  const ctxA = prevA._meta['docu-md/contextId'];
  const ctxB = prevB._meta['docu-md/contextId'];
  const bootA = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'BOOT', contextId: ctxA, payload: { mode: 'aux_pane', watch: true } },
  })).result as { structuredContent: { data: { workbench: { watchId: string; agentActivityAt: number } } } };
  const bootB = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'BOOT', contextId: ctxB, payload: { mode: 'aux_pane', watch: true } },
  })).result as { structuredContent: { data: { workbench: { watchId: string; agentActivityAt: number } } } };

  // Both Session A and Session B fire PostToolUse back-to-back BEFORE either polls WAIT_FOR_CHANGE!
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-concurrent-A',
    toolCall: { id: 'tc-ca', name: 'write_file', args: { Path: sessionAFile } },
  }, state);
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-concurrent-B',
    toolCall: { id: 'tc-cb', name: 'write_file', args: { Path: sessionBFile } },
  }, state);

  const waitA = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: {
      type: 'WAIT_FOR_CHANGE',
      contextId: ctxA,
      payload: { watchId: bootA.structuredContent.data.workbench.watchId, lastAgentAt: bootA.structuredContent.data.workbench.agentActivityAt },
    },
  })).result as { structuredContent: { data: { agentUpdatedDoc: { name: string } | null } } };
  const waitB = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: {
      type: 'WAIT_FOR_CHANGE',
      contextId: ctxB,
      payload: { watchId: bootB.structuredContent.data.workbench.watchId, lastAgentAt: bootB.structuredContent.data.workbench.agentActivityAt },
    },
  })).result as { structuredContent: { data: { agentUpdatedDoc: { name: string } | null } } };
  assert.equal(waitA.structuredContent.data.agentUpdatedDoc?.name, 'session-a.md', 'Session A must receive its own edit');
  assert.equal(waitB.structuredContent.data.agentUpdatedDoc?.name, 'session-b.md', 'Session B must receive its own edit');

  // 4. Open Alpha in narrow 480px side pane for Smart Agent Follow + Agent docu_preview lock verification.
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const conv1Meta = { 'antigravity.google/conversation_id': 'conv-follow-1' };
  const previewAlpha = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: alphaFile },
    _meta: conv1Meta,
  })).result;

  const bounded = createBoundedMcpCaller(server, { maxInFlight: 4 });
  const page = await browserPage(t, { width: 480, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);

  await mountApp(page, auxHtml, { toolResult: previewAlpha, theme: 'light' });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Initial load must NOT spuriously switch to pre-boot api.yaml.
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).isVisible(), true);

  // Idle auto-switch -> shows "Followed Agent → beta.md" with "Back" button!
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    toolCall: { id: 'tc-5', name: 'write_file', args: { Path: betaFile } },
  }, state);
  await frame.getByRole('heading', { name: 'Beta Architecture', exact: true }).waitFor({ timeout: 10000 });
  await frame.locator('#status').filter({ hasText: 'Followed Agent' }).waitFor({ timeout: 5000 });
  await frame.locator('#status button', { hasText: 'Back' }).click();
  await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).waitFor({ timeout: 10000 });

  // Cross-session isolation: another conversation writes an artifact -> must NOT switch or toast conv-follow-1!
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-2',
    artifactDirectoryPath: artConv2,
    toolCall: { id: 'tc-6', name: 'write_file', args: { Path: foreignArt } },
  }, state);
  await new Promise(r => setTimeout(r, 400));
  assert.equal(await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).isVisible(), true);
  assert.equal(await frame.locator('#agent-toast').isHidden(), true, 'Foreign session activity must not toast conv-follow-1');

  // 5. Scrolled / reading lock: scroll down on Alpha ->
  //    (a) Hook PostToolUse stays locked + shows #agent-toast ("Agent updated gamma.md")!
  await evalJs(appFrame, `() => {
    const w = document.querySelector('#markdown-wrapper');
    w.scrollTop = 360;
    w.dispatchEvent(new Event('scroll'));
  }`);
  await waitFor(appFrame, `() => (document.querySelector('#markdown-wrapper')?.scrollTop ?? 0) >= 300`, 3000);

  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    toolCall: { id: 'tc-7', name: 'edit_file', args: { TargetFile: gammaFile } },
  }, state);
  await frame.locator('#agent-toast').waitFor({ state: 'visible', timeout: 10000 });
  assert.match(await frame.locator('#agent-toast').innerText(), /Agent updated gamma\.md/);
  assert.equal(await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).isVisible(), true, 'Reading view stays locked');

  // Capture narrow 480px side pane screenshot with decluttered toolbar + Smart Agent Follow toast!
  await maybeScreenshot(page, 'sidepane-narrow-toast.png');

  //    (b) P1: Explicit Agent docu_preview({ file_path: beta.md }) while user is scrolled reading Alpha
  //        MUST ALSO respect the reading lock and show #agent-toast instead of yanking user away!
  const agentPreviewBeta = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: betaFile },
    _meta: conv1Meta,
  })).result;
  await evalJs(page, `toolResult => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult
  }, '*')`, agentPreviewBeta);
  await frame.locator('#agent-toast').filter({ hasText: 'beta.md' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).isVisible(), true, 'docu_preview must not yank scrolled reader');
  const lockedExport = (await server.send('tools/call', {
    name: 'docu_export', arguments: { formats: ['html'] }, _meta: conv1Meta,
  })).result as { structuredContent: { source: string } };
  assert.equal(lockedExport.structuredContent.source, alphaFile);
  assert.match(await fs.readFile(path.join(workspace, 'alpha.html'), 'utf8'), /Alpha Spec/);

  // Click [Switch] on toast -> opens beta.md cleanly and dismisses toast!
  await frame.locator('#agent-toast-switch').click();
  await frame.getByRole('heading', { name: 'Beta Architecture', exact: true }).waitFor({ timeout: 10000 });
  assert.equal(await frame.locator('#agent-toast').isHidden(), true);

  const switchedExport = (await server.send('tools/call', {
    name: 'docu_export', arguments: { formats: ['html'] }, _meta: conv1Meta,
  })).result as { structuredContent: { source: string } };
  assert.equal(switchedExport.structuredContent.source, betaFile);

  // 6. Smart Follow OFF via #more-popover -> stays locked even when idle at top of doc!
  await frame.locator('#more-btn').click();
  await frame.locator('#smart-follow-toggle').click();
  assert.equal(await frame.locator('#smart-follow-state').innerText(), 'OFF');
  await frame.locator('#more-btn').click();

  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-follow-1',
    toolCall: { id: 'tc-8', name: 'write_file', args: { file_path: gammaFile } },
  }, state);
  await frame.locator('#agent-toast').waitFor({ state: 'visible', timeout: 10000 });
  assert.match(await frame.locator('#agent-toast').innerText(), /Agent updated gamma\.md/);
  assert.equal(await frame.getByRole('heading', { name: 'Beta Architecture', exact: true }).isVisible(), true);

  const requestedAlpha = (await server.send('tools/call', {
    name: 'docu_preview', arguments: { file_path: alphaFile, user_requested: true }, _meta: conv1Meta,
  })).result;
  await evalJs(page, `result => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result
  }, '*')`, requestedAlpha);
  await frame.getByRole('heading', { name: 'Alpha Spec', exact: true }).waitFor();

  const nextSessionPreview = (await server.send('tools/call', {
    name: 'docu_preview', arguments: { file_path: betaFile },
    _meta: { 'antigravity.google/conversation_id': 'conv-follow-next' },
  })).result;
  await evalJs(page, `result => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result
  }, '*')`, nextSessionPreview);
  await frame.getByRole('heading', { name: 'Beta Architecture', exact: true }).waitFor();
  assert.equal(await frame.locator('#nav-back').isDisabled(), true);
  assert.equal(await frame.locator('#agent-toast').isHidden(), true);

  // 7. Live hydration check: running MCP server picks up artifactDirectoryPath written later by SessionStart hook!
  const lateArtDir = path.join(root, 'late-art');
  await fs.mkdir(lateArtDir, { recursive: true });
  await fs.writeFile(path.join(lateArtDir, 'late-plan.md'), '# Late Hook Artifact\n');
  const preHookPreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: {},
    _meta: { 'antigravity.google/conversation_id': 'conv-late-hydrate' },
  })).result as { _meta: Record<string, string> };
  const lateCtxId = preHookPreview._meta['docu-md/contextId'];
  runDocuHook({
    hookEventName: 'SessionStart',
    conversationId: 'conv-late-hydrate',
    artifactDirectoryPath: lateArtDir,
  }, state);
  const hydratedDocs = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_DOCS', contextId: lateCtxId },
  })).result as { structuredContent: { data: { docs: Array<{ name: string }> } } };
  assert.ok(
    hydratedDocs.structuredContent.data.docs.some(d => d.name === 'late-plan.md'),
    'Running MCP server must live-hydrate artifactDirectoryPath written by SessionStart hook',
  );

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 0 + P2: OpenAPI .yaml & .openapi.json Redoc rendering, tree filtering, and export overwrite default', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-openapi-exp-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'api-project');
  await fs.mkdir(path.join(workspace, '.github', 'workflows'), { recursive: true });

  const petstoreYaml = path.join(workspace, 'petstore.yaml');
  const ordersJson = path.join(workspace, 'orders.openapi.json');
  const ciYaml = path.join(workspace, '.github', 'workflows', 'ci.yaml');
  const plainJson = path.join(workspace, 'settings.json');
  const notesMd = path.join(workspace, 'notes.md');

  await fs.writeFile(petstoreYaml, [
    'openapi: 3.0.3',
    'info:',
    '  title: Petstore Control API',
    '  version: 2.1.0',
    '  description: Manage pets and inventory.',
    'paths:',
    '  /pets:',
    '    get:',
    '      summary: List all pets',
    '      responses:',
    '        "200":',
    '          description: A paged array of pets',
  ].join('\n'));
  await fs.writeFile(ordersJson, JSON.stringify({
    openapi: '3.0.3',
    info: { title: 'Orders Fulfillment API', version: '1.2.0', description: 'Track order lifecycle.' },
    paths: { '/orders': { get: { summary: 'List active orders', responses: { '200': { description: 'OK' } } } } },
  }, null, 2));
  await fs.writeFile(ciYaml, 'name: Build\non:\n  push:\n    branches: [main]\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
  await fs.writeFile(plainJson, JSON.stringify({ foo: 'bar', nested: { openapi: '3.0.0' } }));
  await fs.writeFile(notesMd, '# Export Overwrite Notes\n\nVersion one content.\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'ADD_WATCH_DIR', payload: { path: workspace } },
  });

  // 1. Tree indexes OpenAPI .yaml & .openapi.json, ignores CI workflow YAML and plain JSON!
  const treeRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_TREE', payload: { root: workspace } },
  })).result as { isError?: boolean; structuredContent: { data: { files: Array<{ rel: string }> } } };
  assert.ok(!treeRes.isError);
  const rels = treeRes.structuredContent.data.files.map(f => f.rel).sort();
  assert.deepEqual(rels, ['notes.md', 'orders.openapi.json', 'petstore.yaml']);

  // 2. Non-OpenAPI YAML is rejected by docu_preview, while OpenAPI YAML & .openapi.json succeed and render in Redoc!
  const badPreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: ciYaml },
  })).result as { isError?: boolean };
  assert.equal(badPreview.isError, true, 'Non-OpenAPI YAML must be rejected');

  const openApiPreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: petstoreYaml, workspace_root: workspace },
  })).result as { isError?: boolean; structuredContent: { doc: { id: string; name: string } } };
  assert.ok(!openApiPreview.isError);
  assert.equal(openApiPreview.structuredContent.doc.name, 'petstore.yaml');

  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const bounded = createBoundedMcpCaller(server, { maxInFlight: 4 });
  const page = await browserPage(t, { width: 1200, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);

  await mountApp(page, auxHtml, { toolResult: openApiPreview });
  const frame = page.frameLocator('#app');
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;
  // Wait for lazy chunk-openapi.js to render Petstore Control API title and /pets endpoint!
  await waitFor(appFrame, `() => {
    const text = document.querySelector('#markdown-content')?.textContent || '';
    return text.includes('Petstore Control API') && text.includes('/pets');
  }`, 30000);

  // Inline Raw Source toggle works seamlessly on OpenAPI YAML!
  await frame.locator('#source').click();
  await frame.locator('#mv-source-view').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#mv-source-view').innerText(), /openapi:\s*3\.0\.3/);
  await frame.locator('#source').click();
  await waitFor(appFrame, `() => !document.documentElement.hasAttribute('data-source-view')`, 5000);

  // P2: Click orders.openapi.json in tree -> MUST render via Redoc (NOT plain raw JSON code block)!
  await frame.locator('#drawer-list [role="option"][data-doc-name="orders.openapi.json"]').click();
  await waitFor(appFrame, `() => {
    const root = document.querySelector('#markdown-content');
    const text = root?.textContent || '';
    const hasRedocDom = Boolean(root?.querySelector('.openapi-preview, .redoc-wrap, [data-plugin-type="openapi"]'));
    return hasRedocDom && text.includes('Orders Fulfillment API') && text.includes('/orders');
  }`, 30000);
  // Inline Raw Source toggle works on .openapi.json too!
  await frame.locator('#source').click();
  await frame.locator('#mv-source-view').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#mv-source-view').innerText(), /"Orders Fulfillment API"/);
  await frame.locator('#source').click();

  // 3. Export overwrite default on EXPORT_PDF & SAVE_EXPORT + explicit opt-out via overwrite:false & exportOverwrite:false!
  const notesPreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: notesMd },
  })).result as { structuredContent: { doc: { id: string } } };
  const notesId = notesPreview.structuredContent.doc.id;

  const pdf1 = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'EXPORT_PDF', docId: notesId, payload: { theme: 'default' } },
  }, 90_000)).result as { isError?: boolean; structuredContent: { data: { path: string } } };
  assert.ok(!pdf1.isError);
  assert.equal(pdf1.structuredContent.data.path, path.join(workspace, 'notes.pdf'));

  await fs.writeFile(notesMd, '# Export Overwrite Notes\n\nVersion two PDF overwrite!\n');
  const pdf2 = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'EXPORT_PDF', docId: notesId, payload: { theme: 'default' } },
  }, 90_000)).result as { isError?: boolean; structuredContent: { data: { path: string } } };
  assert.ok(!pdf2.isError);
  assert.equal(pdf2.structuredContent.data.path, path.join(workspace, 'notes.pdf'));
  assert.equal(fsSync.existsSync(path.join(workspace, 'notes (1).pdf')), false, 'EXPORT_PDF overwrites by default');
  assert.match(execFileSync('pdftotext', [path.join(workspace, 'notes.pdf'), '-'], { encoding: 'utf8' }), /Version two PDF overwrite/);

  // Explicit overwrite: false creates numbered copy.
  const htmlB64 = Buffer.from('<html><body>v1</body></html>', 'utf8').toString('base64');
  const save1 = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SAVE_EXPORT', docId: notesId, payload: { format: 'html', data: htmlB64 } },
  })).result as { structuredContent: { data: { path: string } } };
  assert.equal(save1.structuredContent.data.path, path.join(workspace, 'notes.html'));

  const saveNoOverwrite = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SAVE_EXPORT', docId: notesId, payload: { format: 'html', data: htmlB64, overwrite: false } },
  })).result as { structuredContent: { data: { path: string } } };
  assert.equal(saveNoOverwrite.structuredContent.data.path, path.join(workspace, 'notes (1).html'));

  // Persisted exportOverwrite: false setting also preserves existing files!
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'STORAGE_SET', payload: { items: { exportOverwrite: false } } },
  });
  const saveBySetting = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SAVE_EXPORT', docId: notesId, payload: { format: 'html', data: htmlB64 } },
  })).result as { structuredContent: { data: { path: string } } };
  assert.equal(saveBySetting.structuredContent.data.path, path.join(workspace, 'notes (2).html'));

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 1 + P2: Chrome-Parity Reading UX and Git SEARCH_CONTENT (>100 lines, non-OpenAPI filter, session isolation)', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-phase1-ux-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'docs-repo');
  const gitSearchRepo = path.join(root, 'git-search-repo');
  const art1 = path.join(root, 'art-session-1');
  const art2 = path.join(root, 'art-session-2');
  await fs.mkdir(path.join(workspace, 'guides'), { recursive: true });
  await fs.mkdir(gitSearchRepo, { recursive: true });
  await fs.mkdir(art1, { recursive: true });
  await fs.mkdir(art2, { recursive: true });

  // P2 Git SEARCH_CONTENT stress repo: non-OpenAPI YAML comes first alphabetically with 150 hits,
  // followed by a Markdown file with 140 hits (lines > 100) and a tail Markdown file with hit on line 125!
  execFileSync('git', ['init', '-q'], { cwd: gitSearchRepo });
  await fs.writeFile(
    path.join(gitSearchRepo, '00-big-ci.yaml'),
    ['name: Huge CI Workflow', ...Array.from({ length: 150 }, (_, i) => `step_${i}: DEEP_SEARCH_NEEDLE`)].join('\n'),
  );
  await fs.writeFile(
    path.join(gitSearchRepo, '50-long.md'),
    ['# Long Hit File', ...Array.from({ length: 140 }, (_, i) => `Match line ${i + 1}: DEEP_SEARCH_NEEDLE`)].join('\n'),
  );
  await fs.writeFile(
    path.join(gitSearchRepo, '99-tail.md'),
    [
      '# Tail File',
      ...Array.from({ length: 123 }, (_, i) => `Padding line ${i + 1}`),
      'Line 125 contains DEEP_SEARCH_NEEDLE at the tail!',
    ].join('\n'),
  );

  const guideFile = path.join(workspace, 'guides', 'architecture.md');
  const guideLines: string[] = [
    '# System Architecture',
    '',
    '## Overview',
    '',
    'Core overview of the publication workbench.',
    '',
    '## Pipeline Design',
    '',
  ];
  for (let i = 1; i <= 20; i++) {
    guideLines.push(`Pipeline section paragraph ${i} describing data flow across worker boundaries.`, '');
  }
  guideLines.push(
    '## Deep Telemetry',
    '',
    'This specific line holds QUANTUM_ANCHOR_NEEDLE for full-text jump verification.',
    '',
  );
  for (let i = 1; i <= 25; i++) {
    guideLines.push(`Trailing telemetry paragraph ${i} to give scroll room below the anchor.`, '');
  }
  await fs.writeFile(guideFile, guideLines.join('\n'));

  const secondFile = path.join(workspace, 'guides', 'changelog.md');
  await fs.writeFile(secondFile, '# Release Changelog\n\nMentions QUANTUM_ANCHOR_NEEDLE in summary notes.\n');
  await fs.writeFile(path.join(art1, 'session1-plan.md'), '# Session 1 Plan\n\nContains CONV1_SECRET_TOKEN only.\n');
  await fs.writeFile(path.join(art2, 'session2-plan.md'), '# Session 2 Plan\n\nContains CONV2_SECRET_TOKEN only.\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);

  // Verify Git SEARCH_CONTENT collects >100 matches, filters non-OpenAPI YAML, and sets truncated accurately!
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'ADD_WATCH_DIR', payload: { path: gitSearchRepo } },
  });
  const gitLimited = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SEARCH_CONTENT', payload: { query: 'DEEP_SEARCH_NEEDLE', root: gitSearchRepo, limit: 120 } },
  })).result as { structuredContent: { data: { matches: Array<{ rel: string; line: number }>; truncated: boolean } } };
  assert.equal(gitLimited.structuredContent.data.matches.length, 120, 'Must collect all 120 matches beyond old 100 cap');
  assert.equal(gitLimited.structuredContent.data.truncated, true, 'Must report truncated=true when >120 valid matches exist');
  assert.equal(
    gitLimited.structuredContent.data.matches.some(m => m.rel === '00-big-ci.yaml'),
    false,
    'Non-OpenAPI YAML must be excluded from git SEARCH_CONTENT',
  );
  assert.ok(
    gitLimited.structuredContent.data.matches.some(m => m.rel === '50-long.md' && m.line > 100),
    'Must include matches on lines > 100',
  );

  const gitFull = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SEARCH_CONTENT', payload: { query: 'DEEP_SEARCH_NEEDLE', root: gitSearchRepo, limit: 200 } },
  })).result as { structuredContent: { data: { matches: Array<{ rel: string; line: number }>; truncated: boolean } } };
  assert.equal(gitFull.structuredContent.data.matches.length, 141, 'Expected all 140 + 1 valid matches across git files');
  assert.equal(gitFull.structuredContent.data.truncated, false, 'Expected truncated=false when all matches fit');
  assert.ok(
    gitFull.structuredContent.data.matches.some(m => m.rel === '99-tail.md' && m.line === 125),
    'Tail file match on line 125 must not be dropped',
  );
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'REMOVE_WATCH_DIR', payload: { path: gitSearchRepo } },
  });

  // Seed both sessions' artifacts and workspace.
  const previewS1 = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: guideFile, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-search-1', 'antigravity.google/artifacts_dir': art1 },
  })).result as { _meta: Record<string, string> };
  const ctx1 = previewS1._meta['docu-md/contextId'];

  const previewS2 = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: secondFile },
    _meta: { 'antigravity.google/conversation_id': 'conv-search-2', 'antigravity.google/artifacts_dir': art2 },
  })).result as { _meta: Record<string, string> };
  const ctx2 = previewS2._meta['docu-md/contextId'];
  assert.notEqual(ctx1, ctx2);

  // Verify SEARCH_CONTENT strictly isolates session artifacts!
  const s1Own = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SEARCH_CONTENT', contextId: ctx1, payload: { query: 'CONV1_SECRET_TOKEN' } },
  })).result as { structuredContent: { data: { matches: Array<{ name: string }> } } };
  assert.equal(s1Own.structuredContent.data.matches.length, 1);
  assert.equal(s1Own.structuredContent.data.matches[0].name, 'session1-plan.md');

  const s1LeakCheck = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SEARCH_CONTENT', contextId: ctx1, payload: { query: 'CONV2_SECRET_TOKEN' } },
  })).result as { structuredContent: { data: { matches: unknown[] } } };
  assert.equal(s1LeakCheck.structuredContent.data.matches.length, 0, 'Session 1 must NEVER see Session 2 artifacts');

  const globalLeakCheck = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'SEARCH_CONTENT', payload: { query: 'CONV1_SECRET_TOKEN' } },
  })).result as { structuredContent: { data: { matches: unknown[] } } };
  assert.equal(globalLeakCheck.structuredContent.data.matches.length, 0, 'Global view must NEVER see private artifacts');

  // Mount in Global View (NO fileView / message / updateModelContext caps) on wide 1280x820 viewport!
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const bounded = createBoundedMcpCaller(server, { maxInFlight: 4 });
  const page = await browserPage(t, { width: 1280, height: 820 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);

  await mountApp(page, auxHtml, {
    toolResult: previewS1,
    theme: 'light',
    capabilities: { serverTools: {} },
  });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'System Architecture', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Cold start clears bootstrap "Loading docu.md…" status banner.
  await waitFor(appFrame, `() => (document.querySelector('#status')?.textContent || '').trim() === ''`, 5000);

  // 1. Decluttered header on wide 1280px: breadcrumbs visible, #doc-switcher-btn hidden.
  await frame.locator('#breadcrumbs .crumb-file-trigger').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('#doc-switcher-btn').isVisible(), false, 'Switcher button must stay hidden when breadcrumbs are active');
  assert.equal(await frame.locator('.zoom-group').isVisible(), true, 'Zoom group visible on wide viewport');

  // 2. Wide 3-column docked right TOC sidebar (non-modal, stays open on click, scrolls cleanly!).
  await frame.locator('#toc').click();
  await frame.locator('#toc-sidebar').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('.vscode-toc-drawer.visible').count(), 0, 'Wide viewport must use docked TOC, not floating overlay');
  await frame.locator('#toc-sidebar .docu-toc-link', { hasText: 'Deep Telemetry' }).click();
  await waitFor(appFrame, `() => (document.querySelector('#markdown-wrapper')?.scrollTop ?? 0) > 200`, 5000);
  assert.equal(await frame.locator('#toc-sidebar').isVisible(), true, 'Docked TOC stays pinned after clicking heading');

  await maybeScreenshot(page, 'workbench-wide-docked-toc.png');

  // 3. Layout width presets (narrow -> fullscreen -> normal) update #markdown-page max-width and persist!
  await frame.locator('#more-btn').click();
  await frame.locator('#layout-preset-narrow').click();
  await waitFor(appFrame, `() => getComputedStyle(document.querySelector('#markdown-page')).maxWidth === '680px'`, 5000);
  await frame.locator('#layout-mode').click();
  await waitFor(appFrame, `() => document.body.dataset.layoutMode === 'fullscreen' && document.querySelector('#markdown-page').style.maxWidth === '100%'`, 5000);
  await frame.locator('#layout-mode').click();
  await waitFor(appFrame, `() => getComputedStyle(document.querySelector('#markdown-page')).maxWidth === '1360px'`, 5000);
  await frame.locator('#more-btn').click();
  await frame.locator('#layout-preset-narrow').click();
  await waitFor(appFrame, `() => document.body.dataset.layoutMode === 'narrow'`, 5000);
  const persistDeadline = Date.now() + 5000;
  while (Date.now() < persistDeadline) {
    const saved = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
    if (saved.docu_layout_mode === 'narrow') break;
    await new Promise(r => setTimeout(r, 50));
  }
  const savedAfterLayout = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8'));
  assert.equal(savedAfterLayout.docu_layout_mode, 'narrow');

  // 4. Inline Raw Source toggle works even in Global View (no host fileView!).
  await frame.locator('#source').click();
  await frame.locator('#mv-source-view').waitFor({ state: 'visible', timeout: 5000 });
  assert.ok((await frame.locator('#mv-source-view .mv-source-line').count()) >= 40, 'Raw source view renders numbered lines');
  assert.equal(await frame.locator('#markdown-page').isVisible(), false, 'Rendered page hides while raw source is active');

  await maybeScreenshot(page, 'inline-raw-source.png');

  await frame.locator('#source').click();
  await frame.locator('#markdown-page').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('#source').getAttribute('aria-pressed'), 'false');

  // 5. Back / Forward navigation buttons & Alt+Left / Alt+Right restore previous document AND scroll position!
  await evalJs(appFrame, `() => {
    const w = document.querySelector('#markdown-wrapper');
    w.scrollTop = 500;
    w.dispatchEvent(new Event('scroll'));
  }`);
  await new Promise(r => setTimeout(r, 150));
  await frame.locator('#drawer-list [role="option"][data-doc-name="changelog.md"]').click();
  await frame.getByRole('heading', { name: 'Release Changelog', exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await frame.locator('#nav-back').isDisabled(), false);
  assert.equal(await frame.locator('#nav-forward').isDisabled(), true);

  await frame.locator('#nav-back').click();
  await frame.getByRole('heading', { name: 'System Architecture', exact: true }).waitFor({ timeout: 5000 });
  await waitFor(appFrame, `() => (document.querySelector('#markdown-wrapper')?.scrollTop ?? 0) > 120`, 5000);
  assert.equal(await frame.locator('#nav-forward').isDisabled(), false);

  await frame.locator('#nav-forward').click();
  await frame.getByRole('heading', { name: 'Release Changelog', exact: true }).waitFor({ timeout: 5000 });

  await frame.locator('#markdown-content').click();
  await page.keyboard.press('Alt+ArrowLeft');
  await frame.getByRole('heading', { name: 'System Architecture', exact: true }).waitFor({ timeout: 5000 });
  await page.keyboard.press('Alt+ArrowRight');
  await frame.getByRole('heading', { name: 'Release Changelog', exact: true }).waitFor({ timeout: 5000 });

  // 6. Full-text Content Search in drawer: click match -> opens file and scrolls straight to target line!
  await frame.locator('#drawer-mode-content').click();
  await frame.locator('#drawer-filter').fill('QUANTUM_ANCHOR_NEEDLE');
  const archMatch = frame.locator('.content-match-row[data-doc-name="architecture.md"]').first();
  await archMatch.waitFor({ state: 'visible', timeout: 10000 });
  assert.ok((await archMatch.locator('mark.content-match-hl').count()) >= 1, 'Search match highlights query');
  const matchLine = Number(await archMatch.getAttribute('data-line'));
  assert.ok(matchLine >= 40, `Expected line >= 40, got ${matchLine}`);
  await archMatch.click();
  await frame.getByRole('heading', { name: 'System Architecture', exact: true }).waitFor({ timeout: 5000 });
  await waitFor(appFrame, `() => (document.querySelector('#markdown-wrapper')?.scrollTop ?? 0) > 200`, 5000);

  // 7. Narrow 480px viewport: header collapses to switcher, Zoom works via More popover, TOC falls back to floating drawer!
  await page.setViewportSize({ width: 480, height: 800 });
  await waitFor(appFrame, `() => getComputedStyle(document.querySelector('#doc-switcher-btn')).display !== 'none'`, 5000);
  assert.equal(await frame.locator('#breadcrumbs').isVisible(), false, 'Breadcrumbs collapse on narrow viewport');
  assert.equal(await frame.locator('.zoom-group').isVisible(), false, 'Inline zoom hides on narrow viewport');
  assert.equal(await frame.locator('#toc-sidebar').isVisible(), false, 'Docked TOC hides on narrow viewport');

  await frame.locator('#more-btn').click();
  await frame.locator('#more-zoom-in').click();
  assert.equal(await frame.locator('#more-zoom-reset').innerText(), '110%');
  await frame.locator('#more-zoom-reset').click();
  assert.equal(await frame.locator('#more-zoom-reset').innerText(), '100%');
  await frame.locator('#more-btn').click();

  await frame.locator('#toc').click();
  await frame.locator('.vscode-toc-drawer').waitFor({ state: 'visible', timeout: 5000 });

  // 8. Verify persisted layout mode ('narrow') restores on fresh iframe reload!
  await page.setViewportSize({ width: 1280, height: 820 });
  await mountApp(page, auxHtml, {
    iframeId: 'reloaded-app',
    toolResult: previewS1,
    theme: 'light',
    capabilities: { serverTools: {} },
  });
  const reloadedFrame = page.frameLocator('#reloaded-app');
  await reloadedFrame.getByRole('heading', { name: 'System Architecture', exact: true }).waitFor({ timeout: 20000 });
  const reloadedSub = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(reloadedSub, `() => document.body.dataset.layoutMode === 'narrow' && getComputedStyle(document.querySelector('#markdown-page')).maxWidth === '680px'`, 5000);

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 2 + P1/P2: Server-isolated Remarks, 1-based L5 pills, shifted/deleted anchor protection, and locked docu_preview', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-remark-loop-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'review-ws');
  const artSessionA = path.join(root, 'art-rmk-a');
  const artSessionB = path.join(root, 'art-rmk-b');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(artSessionA, { recursive: true });
  await fs.mkdir(artSessionB, { recursive: true });

  const reviewFile = path.join(workspace, 'design-rfc.md');
  const otherFile = path.join(workspace, 'other-doc.md');
  const artAFile = path.join(artSessionA, 'private-plan.md');
  // Explicit 1-based lines:
  // L1: # Design RFC
  // L2: (blank)
  // L3: Intro paragraph...
  // L4: (blank)
  // L5: The retry policy currently uses an unbounded backoff loop without jitter.
  const baseReviewLines = [
    '# Design RFC',
    '',
    'Intro paragraph describing the payment webhook architecture.',
    '',
    'The retry policy currently uses an unbounded backoff loop without jitter.',
    '',
    '## Rollout',
    '',
    'Deploy gradually across canary clusters before global promotion.',
  ];
  await fs.writeFile(reviewFile, baseReviewLines.join('\n'));
  await fs.writeFile(otherFile, '# Other Document\n\nAgent edited this while user was annotating.\n');
  await fs.writeFile(artAFile, '# Private Plan A\n\nSensitive artifact details.\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  // Verify session-isolated Artifact remarks via GET_REMARKS / SAVE_REMARKS RPCs!
  const prevArtA = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: artAFile },
    _meta: { 'antigravity.google/conversation_id': 'conv-rmk-A', 'antigravity.google/artifacts_dir': artSessionA },
  })).result as { structuredContent: { doc: { id: string } }; _meta: Record<string, string> };
  const prevArtB = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: {},
    _meta: { 'antigravity.google/conversation_id': 'conv-rmk-B', 'antigravity.google/artifacts_dir': artSessionB },
  })).result as { _meta: Record<string, string> };
  const ctxA = prevArtA._meta['docu-md/contextId'];
  const ctxB = prevArtB._meta['docu-md/contextId'];
  const artADocId = prevArtA.structuredContent.doc.id;

  const legacyNote = { id: 'legacy-review', note: 'Earlier artifact review' };
  await fs.writeFile(path.join(state, 'settings.json'), JSON.stringify({
    docu_remarks_v1: { version: 1, byUri: { [`rmk:${pathToFileURL(artAFile).href}`]: [legacyNote] } },
    selectedTheme: 'default',
  }));
  const scopedRpc = async (type: string, contextId: string, payload = {}) =>
    (await server.send('tools/call', { name: 'docu_app_rpc', arguments: { type, docId: artADocId, contextId, payload } }))
      .result as { isError?: boolean; structuredContent: { data: Record<string, unknown> } };
  assert.deepEqual((await scopedRpc('GET_REMARKS', ctxA)).structuredContent.data.annotations, [legacyNote]);
  assert.equal((await scopedRpc('GET_REMARKS', ctxB)).isError, true);
  const publicSettings = await scopedRpc('STORAGE_GET', ctxB, { keys: ['docu_remarks_v1', 'selectedTheme'] });
  assert.deepEqual(publicSettings.structuredContent.data, { selectedTheme: 'default' });
  assert.equal((await scopedRpc('STORAGE_SET', ctxB, { items: { docu_remarks_v1: {} } })).isError, true);
  assert.equal((await scopedRpc('STORAGE_REMOVE', ctxB, { keys: ['docu_remarks_v1'] })).isError, true);
  await scopedRpc('SAVE_REMARKS', ctxA, { changes: [{ id: legacyNote.id, before: legacyNote, after: null }] });
  assert.deepEqual((await scopedRpc('GET_REMARKS', ctxA)).structuredContent.data.annotations, []);

  const saveArtRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: {
      type: 'SAVE_REMARKS',
      docId: artADocId,
      contextId: ctxA,
      payload: {
        annotations: [{
          id: 'ann-art-1', startLine: 2, endLine: 2,
          selectedText: 'Sensitive artifact details.', note: 'Keep confidential', color: 'yellow', timestamp: Date.now(),
        }],
      },
    },
  })).result as { isError?: boolean; structuredContent: { data: { ok: boolean; count: number } } };
  assert.ok(!saveArtRes.isError && saveArtRes.structuredContent.data.count === 1);

  // Artifact remarks live strictly under stateDir/remarks/ctx-<ctxA>/<sha256(file)>.json!
  const expectedArtRemarksPath = path.join(state, 'remarks', `ctx-${ctxA}`, `${sha256(artAFile)}.json`);
  assert.equal(fsSync.existsSync(expectedArtRemarksPath), true, 'Artifact remarks must be isolated under ctx-<contextId>/');
  assert.equal((await fs.stat(expectedArtRemarksPath)).mode & 0o777, 0o600);

  // Session A reads back its own artifact remarks; Session B is strictly rejected!
  const readArtA = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'GET_REMARKS', docId: artADocId, contextId: ctxA },
  })).result as { isError?: boolean; structuredContent: { data: { annotations: Array<{ note: string }> } } };
  assert.ok(!readArtA.isError);
  assert.equal(readArtA.structuredContent.data.annotations[0]?.note, 'Keep confidential');

  const readArtCross = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'GET_REMARKS', docId: artADocId, contextId: ctxB },
  })).result as { isError?: boolean };
  assert.equal(readArtCross.isError, true, 'Session B must NEVER read Session A artifact remarks');

  // Now run full Remark Mode closed loop on workspace doc design-rfc.md!
  const convMeta = { 'antigravity.google/conversation_id': 'conv-remark-1' };
  const previewRfc = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: reviewFile, workspace_root: workspace },
    _meta: convMeta,
  })).result;

  const bounded = createBoundedMcpCaller(server, { maxInFlight: 4 });
  const page = await browserPage(t, { width: 1280, height: 820 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  const hostEvents: Array<{ method: string; params: Record<string, unknown> }> = [];
  let pendingWatch: Promise<void> | undefined;
  let failSnapshot = false;
  await page.exposeFunction('__mcpCallTool', async (name: string, args: Record<string, unknown>, viewId?: string) => {
    if (failSnapshot && args.type === 'READ_DOC') {
      return { isError: true, content: [{ type: 'text', text: 'Snapshot unavailable' }] };
    }
    const result = await bounded.call(name, args, viewId);
    if (args.type === 'WAIT_FOR_CHANGE') await pendingWatch;
    return result;
  });
  await page.exposeFunction('__recordHostEvent', (method: string, params: Record<string, unknown>) => {
    hostEvents.push({ method, params });
    return {};
  });

  await mountApp(page, auxHtml, { toolResult: previewRfc, theme: 'light' });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Design RFC', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(appFrame, `() => (document.querySelector('#status')?.textContent || '').trim() === ''`, 5000);

  // 1. Enter Remark Mode & annotate line 5 paragraph.
  await frame.locator('#remark').click();
  await frame.locator('#remark-sidebar').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('#remark').getAttribute('aria-pressed'), 'true');

  await evalJs(appFrame, `() => {
    const paragraphs = [...document.querySelectorAll('#markdown-content p')];
    const target = paragraphs.find(p => p.textContent?.includes('unbounded backoff loop'));
    if (!target) throw new Error('Target paragraph not found');
    const textNode = target.firstChild;
    const content = textNode.textContent || '';
    const idx = content.indexOf('unbounded backoff loop');
    const range = document.createRange();
    range.setStart(textNode, idx);
    range.setEnd(textNode, idx + 'unbounded backoff loop'.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  }`);

  const noteInput = frame.locator('#remark-sidebar .remark-sidebar-note-editor').first();
  await noteInput.waitFor({ state: 'visible', timeout: 5000 });
  await noteInput.fill('Cap retries at 5 attempts with exponential jitter.');
  await noteInput.blur();

  // P2: Verify 1-based sidebar pill shows L5 (matching inline raw source line 5 AND #L5-L5)!
  await frame.locator('#remark-count-badge').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('#remark-count-badge').innerText(), '1');
  await frame.locator('#markdown-content mark.remark-ann').first().waitFor({ state: 'visible', timeout: 5000 });
  const pillText = (await frame.locator('#remark-sidebar .remark-lineref-pill').first().innerText()).trim();
  assert.equal(pillText, 'L5', `Expected 1-based sidebar pill L5, got "${pillText}"`);

  // Capture refreshed Remark Mode screenshot showing 1-based L5 pill + Agent actions!
  await maybeScreenshot(page, 'remark-mode-sidebar.png');

  // 2. Verify persistence in server-isolated per-doc JSON file (and NEVER in global settings.json docu_remarks_v1!).
  const docRemarksFile = path.join(state, 'remarks', `doc-${sha256(reviewFile)}.json`);
  const persistDeadline = Date.now() + 5000;
  while (Date.now() < persistDeadline && !fsSync.existsSync(docRemarksFile)) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(fsSync.existsSync(docRemarksFile), true, 'Remarks must persist to per-doc server JSON file');
  const settingsAfterRemark = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
  assert.deepEqual(settingsAfterRemark.docu_remarks_v1, {
    version: 1, byUri: { [`rmk:${pathToFileURL(artAFile).href}`]: [legacyNote] },
  }, 'New remarks must leave the legacy store unchanged');

  // 3. Verify Smart Agent Follow AND explicit Agent docu_preview BOTH lock while annotating!
  runDocuHook({
    hookEventName: 'PostToolUse',
    conversationId: 'conv-remark-1',
    toolCall: { id: 'tc-rmk-1', name: 'write_file', args: { Path: otherFile } },
  }, state);
  await frame.locator('#agent-toast').waitFor({ state: 'visible', timeout: 10000 });
  assert.match(await frame.locator('#agent-toast').innerText(), /Agent updated other-doc\.md/);
  assert.equal(await frame.getByRole('heading', { name: 'Design RFC', exact: true }).isVisible(), true);
  await frame.locator('#agent-toast-dismiss').click();

  const agentPreviewOther = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: otherFile },
    _meta: convMeta,
  })).result;
  await evalJs(page, `toolResult => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult
  }, '*')`, agentPreviewOther);
  await frame.locator('#agent-toast').filter({ hasText: 'other-doc.md' }).waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await frame.getByRole('heading', { name: 'Design RFC', exact: true }).isVisible(), true, 'docu_preview must not interrupt Remark Mode');
  await frame.locator('#agent-toast-dismiss').click();

  // 4. Verify Attach & Send Review emit exact 1-based #L5-L5!
  const expectedUri = pathToFileURL(reviewFile).href;
  await frame.locator('#remark-sidebar [data-remark-action="attach-context"]').click();
  await frame.locator('#status').filter({ hasText: 'Attached 1 remark' }).waitFor({ timeout: 5000 });
  const attachEvent = hostEvents.find(e => e.method === 'ui/update-model-context');
  assert.ok(attachEvent);
  const attachText = ((attachEvent.params.content as Array<{ text: string }>)[0]).text;
  assert.ok(attachText.includes('[docu.md Review]'));
  assert.ok(attachText.includes(`${expectedUri}#L5-L5`), `Expected #L5-L5 in attach prompt: ${attachText}`);

  await frame.locator('#remark-sidebar [data-remark-action="send-review"]').click();
  await frame.locator('#status').filter({ hasText: 'Sent 1 remark' }).waitFor({ timeout: 5000 });
  const sendEvent1 = hostEvents.find(e => e.method === 'ui/message');
  assert.ok(sendEvent1);
  assert.equal(sendEvent1.params.role, 'user');
  const sendText1 = ((sendEvent1.params.content as Array<{ text: string }>)[0]).text;
  assert.ok(sendText1.includes(`${expectedUri}#L5-L5`), `Expected #L5-L5 in send prompt: ${sendText1}`);

  // 5. P1 Shifted-lines protection: prepend 5 lines above the annotated paragraph (L5 -> L10) and live-reload!
  const shiftedLines = [
    '# Design RFC',
    '',
    '> Revision 2 header note.',
    '',
    'Added context paragraph shifting original lines down by five.',
    '',
    'Additional scope line.',
    ...baseReviewLines.slice(2),
  ];
  // Check exact 1-based line of "unbounded backoff loop":
  const shiftedLineNum = shiftedLines.findIndex(l => l.includes('unbounded backoff loop')) + 1;
  assert.equal(shiftedLineNum, 10, `Expected shifted line to be 10, got ${shiftedLineNum}`);
  let releaseWatch!: () => void;
  pendingWatch = new Promise<void>(resolve => { releaseWatch = resolve; });
  t.after(() => releaseWatch());
  await fs.writeFile(reviewFile, shiftedLines.join('\n'));
  assert.equal(await frame.locator('.remark-lineref-pill').first().innerText(), 'L5');

  const beforeShiftedSend = hostEvents.length;
  await frame.locator('#remark-sidebar [data-remark-action="send-review"]').click();
  const waitShiftDeadline = Date.now() + 5000;
  while (Date.now() < waitShiftDeadline && !hostEvents.slice(beforeShiftedSend).some(e => e.method === 'ui/message')) {
    await new Promise(r => setTimeout(r, 50));
  }
  const shiftedSendEvent = hostEvents.slice(beforeShiftedSend).find(e => e.method === 'ui/message');
  assert.ok(shiftedSendEvent);
  const shiftedSendText = ((shiftedSendEvent.params.content as Array<{ text: string }>)[0]).text;
  assert.ok(shiftedSendText.includes(`${expectedUri}#L10-L10`), `Expected relocated #L10-L10 in: ${shiftedSendText}`);
  assert.equal(shiftedSendText.includes('#L5-L5'), false, `Must NOT send stale #L5-L5 after shift: ${shiftedSendText}`);

  failSnapshot = true;
  const attachStart = hostEvents.length;
  await frame.locator('#remark-sidebar [data-remark-action="attach-context"]').click();
  await frame.locator('#status').filter({ hasText: 'without verified line anchors' }).waitFor();
  const degraded = hostEvents.slice(attachStart).find(e => e.method === 'ui/update-model-context');
  assert.ok(degraded);
  const degradedText = (degraded.params.content as Array<{ text: string }>)[0].text;
  assert.match(degradedText, /source unavailable/);
  assert.match(degradedText, /unbounded backoff loop/);
  assert.doesNotMatch(degradedText, /#L\d/);
  failSnapshot = false;
  releaseWatch();
  pendingWatch = undefined;
  await waitFor(appFrame, `() => (document.querySelector('#markdown-content')?.textContent || '').includes('Revision 2 header note')`, 15000);
  await waitFor(appFrame, `() => (document.querySelector('#remark-sidebar .remark-lineref-pill')?.textContent || '').trim() === 'L10'`, 10000);

  // 6. P1 Deleted/rewritten-text protection: rewrite paragraph removing annotated quote ->
  //    MUST mark orphaned and MUST NOT emit stale #L10-L10 or #L5-L5!
  const rewrittenLines = [
    '# Design RFC',
    '',
    'Completely replaced architecture summary.',
    '',
    'Exponential retry limits are now fixed to 3 attempts.',
  ];
  await fs.writeFile(reviewFile, rewrittenLines.join('\n'));
  await waitFor(appFrame, `() => (document.querySelector('#markdown-content')?.textContent || '').includes('Completely replaced architecture')`, 15000);
  await waitFor(appFrame, `() => (document.querySelector('#remark-sidebar .remark-lineref-pill')?.textContent || '').includes('⚠️')`, 10000);

  const beforeOutdatedSend = hostEvents.length;
  await frame.locator('#remark-sidebar [data-remark-action="send-review"]').click();
  const waitMsgDeadline = Date.now() + 5000;
  while (Date.now() < waitMsgDeadline && !hostEvents.slice(beforeOutdatedSend).some(e => e.method === 'ui/message')) {
    await new Promise(r => setTimeout(r, 50));
  }
  const outdatedSendEvent = hostEvents.slice(beforeOutdatedSend).find(e => e.method === 'ui/message');
  assert.ok(outdatedSendEvent, 'Expected ui/message for outdated remark review');
  const outdatedSendText = ((outdatedSendEvent.params.content as Array<{ text: string }>)[0]).text;
  assert.equal(/#L\d+/.test(outdatedSendText), false, `Outdated remark must NOT emit stale #L anchor: ${outdatedSendText}`);
  assert.match(outdatedSendText, /outdated anchor/i);

  // 7. Reload persistence via GET_REMARKS + multi-doc switching isolation!
  await mountApp(page, auxHtml, { iframeId: 'reloaded-remark', toolResult: previewRfc, theme: 'light' });
  const reloadFrame = page.frameLocator('#reloaded-remark');
  await reloadFrame.getByRole('heading', { name: 'Design RFC', exact: true }).waitFor({ timeout: 20000 });
  await reloadFrame.locator('#remark-count-badge').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await reloadFrame.locator('#remark-count-badge').innerText(), '1', 'Remark badge persists across reload via GET_REMARKS');

  await reloadFrame.locator('#remark').click();
  await reloadFrame.locator('#remark-sidebar').waitFor({ state: 'visible', timeout: 5000 });
  const restoredNote = await reloadFrame.locator('#remark-sidebar .remark-sidebar-note-editor').first().inputValue();
  assert.equal(restoredNote, 'Cap retries at 5 attempts with exponential jitter.');

  await reloadFrame.locator('#drawer-list [role="option"][data-doc-name="other-doc.md"]').click();
  await reloadFrame.getByRole('heading', { name: 'Other Document', exact: true }).waitFor({ timeout: 5000 });
  assert.equal(await reloadFrame.locator('#remark-count-badge').isHidden(), true, 'Unannotated document hides remark badge');
  await reloadFrame.locator('#drawer-list [role="option"][data-doc-name="design-rfc.md"]').click();
  await reloadFrame.getByRole('heading', { name: 'Design RFC', exact: true }).waitFor({ timeout: 5000 });
  await reloadFrame.locator('#remark-count-badge').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await reloadFrame.locator('#remark-count-badge').innerText(), '1', 'Switching back restores remark badge');

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Real-host smoke regressions: no Mermaid bomb leak, no remote SVG stack trace, silent broken images, and dark-mode contrast', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-realhost-smoke-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'smoke-ws');
  await fs.mkdir(workspace, { recursive: true });

  await fs.copyFile('demo/icon48.png', path.join(workspace, 'badge.png'));
  await fs.writeFile(
    path.join(workspace, 'icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#2563eb"/><circle cx="32" cy="32" r="16" fill="#ffffff"/></svg>',
  );

  const auxSmokeDoc = path.join(workspace, 'smoke-aux.md');
  const auxSmokeContent = [
    '# Real-Host Smoke Verification',
    '',
    '![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)',
    '',
    '![Local Vector](./icon.svg)',
    '',
    '![Missing Asset](./nonexistent.png)',
    '',
    '```mermaid',
    'graph LR',
    '  Valid-->Clean',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  A --> --> B',
    '```',
  ].join('\n');
  await fs.writeFile(auxSmokeDoc, auxSmokeContent);

  const opaqueSmokeDoc = path.join(workspace, 'smoke-opaque.md');
  const opaqueSmokeContent = [
    '# Dark Mode Opaque Smoke',
    '',
    '![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)',
    '',
    '![Local Badge](./badge.png)',
    '',
    '![Missing Asset](./nonexistent.png)',
    '',
    '```mermaid',
    'graph LR',
    '  Host-->DarkUI',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  A --> --> B',
    '```',
  ].join('\n');
  await fs.writeFile(opaqueSmokeDoc, opaqueSmokeContent);

  const darkHostVars = {
    '--color-background-primary': '#16191f',
    '--color-background-secondary': '#1e222a',
    '--color-text-primary': '#e6edf3',
    '--color-border-primary': '#30363d',
  };

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const fileHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/file.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  const previewAux = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: auxSmokeDoc, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-smoke-1' },
  })).result;

  const diagramRenderInputs: Array<{ renderType?: string; input?: string }> = [];
  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onBeforeCall: (_name, args) => {
      if (args.type === 'RENDER_DIAGRAM') {
        const p = (args.payload || {}) as { renderType?: string; input?: string };
        diagramRenderInputs.push({ renderType: p.renderType, input: p.input });
      }
    },
  });

  const page = await browserPage(t, { width: 960, height: 820 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);
  await page.exposeFunction('__recordHostEvent', () => ({}));

  // 1. Aux-pane dark mode: verifies local ./icon.svg renders, remote shields.io SVG never hits RENDER_DIAGRAM/error box,
  //    syntax-error Mermaid leaks zero bomb SVGs onto document.body, missing local PNG never spams #status,
  //    and #status displays legible light text (rgb(230, 237, 243)) in dark mode!
  await mountApp(page, auxHtml, { toolResult: previewAux, theme: 'dark', hostVars: darkHostVars });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Real-Host Smoke Verification', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Wait for valid Mermaid, local SVG, and missing image settling.
  await frame.locator('[data-plugin-type="mermaid"] img').first().waitFor({ timeout: 20000 });
  await waitFor(appFrame, `() => {
    const svgImg = document.querySelector('img[data-plugin-type="svg"], [data-plugin-type="svg"] img');
    return Boolean(svgImg && svgImg.naturalWidth > 0);
  }`, 30000);
  await waitFor(appFrame, `() => {
    const broken = document.querySelector('img[alt="Missing Asset"]');
    return Boolean(broken && broken.getAttribute('data-docu-broken') === 'true');
  }`, 10000);

  // Allow syntax-error Mermaid block to settle and check DOM hygiene outside #markdown-content!
  await new Promise(r => setTimeout(r, 400));
  const domAudit = await evalJs<{
    strayMermaidIds: string[];
    straySyntaxText: boolean;
    hasFailedRemoteSvg: boolean;
    hasRemoteImgElement: boolean;
    statusText: string;
  }>(appFrame, `() => {
    const content = document.querySelector('#markdown-content');
    const strayMermaidIds = [...document.querySelectorAll('[id^="dmermaid-"], body > [id^="mermaid-"]')]
      .filter(el => !content?.contains(el))
      .map(el => el.id);
    const bodyDirectChildren = [...document.body.children].filter(
      el => el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE' && el.id !== 'workspace-shell' && el.id !== 'context' && !el.contains(content),
    );
    const straySyntaxText = bodyDirectChildren.some(el => (el.textContent || '').includes('Syntax error in text') || el.tagName === 'SVG' || Boolean(el.querySelector('svg[aria-roledescription="error"]')));
    const contentText = content?.textContent || '';
    const hasFailedRemoteSvg = contentText.includes('Failed to load remote SVG') || Boolean(content?.querySelector('[data-plugin-type="svg"].mv-plugin-error, [data-plugin-type="svg"] .mv-plugin-error'));
    const hasRemoteImgElement = Boolean(
      content?.querySelector('img[alt="License"][data-docu-remote-src*="img.shields.io"], img[alt="License"][src*="img.shields.io"]'),
    );
    const statusText = (document.querySelector('#status')?.textContent || '').trim();
    return { strayMermaidIds, straySyntaxText, hasFailedRemoteSvg, hasRemoteImgElement, statusText };
  }`);

  assert.deepEqual(domAudit.strayMermaidIds, [], 'Mermaid syntax error must NOT leak dmermaid-* containers onto document.body');
  assert.equal(domAudit.straySyntaxText, false, 'Mermaid syntax error must NOT leak "Syntax error in text" onto document.body');
  assert.equal(domAudit.hasFailedRemoteSvg, false, 'Remote https://*.svg badge must NOT render red SVG stack-trace error box');
  assert.equal(domAudit.hasRemoteImgElement, true, 'Remote https://*.svg badge must stay a plain <img> element');
  assert.equal(
    diagramRenderInputs.some(r => r.renderType === 'svg' && String(r.input || '').includes('shields.io')),
    false,
    'Remote shields.io SVG must NOT invoke RENDER_DIAGRAM',
  );
  assert.equal(domAudit.statusText, '', `Missing local image must NOT spam #status (got: "${domAudit.statusText}")`);

  // Verify dark-mode #status contrast: trigger real status via #cite -> computed color must match #e6edf3 (rgb(230, 237, 243))!
  await frame.locator('#cite').click();
  await waitFor(appFrame, `() => (document.querySelector('#status')?.textContent || '').includes('Attached')`, 5000);
  const statusColor = await evalJs<string>(appFrame, `() => getComputedStyle(document.querySelector('#status')).color`);
  assert.equal(statusColor, 'rgb(230, 237, 243)', `Dark-mode #status text must use light host color, got ${statusColor}`);

  // 2. Dark-mode opaque file view with #opaque-confirm-bar + remote shields.io SVG + broken local image + syntax-error Mermaid!
  const opaqueArg = { name: 'smoke-opaque.md', resourceUri: 'antigravity-file://opaque-smoke/smoke-opaque.md' };
  const opaqueFvRes = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: opaqueArg },
    _meta: { 'antigravity.google/conversation_id': 'conv-smoke-1' },
  })).result;

  await page.setViewportSize({ width: 520, height: 820 });
  await mountApp(page, fileHtml, {
    iframeId: 'dark-opaque-smoke',
    theme: 'dark',
    hostVars: darkHostVars,
    toolInput: { arguments: { file: opaqueArg } },
    toolResult: opaqueFvRes,
    opaqueBlobs: { [opaqueArg.resourceUri]: Buffer.from(opaqueSmokeContent, 'utf8').toString('base64') },
  });
  const oFrame = page.frameLocator('#dark-opaque-smoke');
  await oFrame.getByRole('heading', { name: 'Dark Mode Opaque Smoke', exact: true }).waitFor({ timeout: 20000 });
  const oSub = page.frames().find(f => f !== page.mainFrame())!;

  await oFrame.locator('#opaque-confirm-bar').waitFor({ state: 'visible', timeout: 10000 });
  await oFrame.locator('[data-plugin-type="mermaid"] img').first().waitFor({ timeout: 20000 });
  await waitFor(oSub, `() => {
    const okImg = document.querySelector('img[alt="Local Badge"]');
    const broken = document.querySelector('img[alt="Missing Asset"]');
    return Boolean(okImg && okImg.naturalWidth === 48 && broken?.getAttribute('data-docu-broken') === 'true');
  }`, 15000);
  await new Promise(r => setTimeout(r, 400));

  const opaqueAudit = await evalJs<{
    confirmColor: string;
    confirmClipsHorizontally: boolean;
    statusText: string;
    strayMermaidCount: number;
    hasRemoteSvgError: boolean;
  }>(oSub, `() => {
    const bar = document.querySelector('#opaque-confirm-bar');
    const barRect = bar.getBoundingClientRect();
    const btns = [...bar.querySelectorAll('button')];
    const confirmClipsHorizontally = btns.some(b => b.getBoundingClientRect().right > barRect.right + 2);
    const content = document.querySelector('#markdown-content');
    const strayMermaidCount = [...document.querySelectorAll('[id^="dmermaid-"]')].filter(el => !content?.contains(el)).length;
    const hasRemoteSvgError = (content?.textContent || '').includes('Failed to load remote SVG');
    return {
      confirmColor: getComputedStyle(bar).color,
      confirmClipsHorizontally,
      statusText: (document.querySelector('#status')?.textContent || '').trim(),
      strayMermaidCount,
      hasRemoteSvgError,
    };
  }`);

  assert.equal(opaqueAudit.confirmColor, 'rgb(230, 237, 243)', 'Dark-mode #opaque-confirm-bar must use light host text color');
  assert.equal(opaqueAudit.confirmClipsHorizontally, false, '#opaque-confirm-bar buttons must not clip horizontally on narrow viewport');
  assert.equal(opaqueAudit.statusText, '', 'Broken image must not pollute #status in opaque view');
  assert.equal(opaqueAudit.strayMermaidCount, 0, 'Syntax-error Mermaid must not leak bomb SVG in opaque view');
  assert.equal(opaqueAudit.hasRemoteSvgError, false, 'Remote shields.io SVG must not fail into red stack trace in opaque view');

  // Capture visual proof screenshot of dark-mode opaque view (shields.io SVG + broken local image + syntax-error Mermaid + #opaque-confirm-bar)!
  await maybeScreenshot(page, 'real-host-dark-smoke.png');

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Option A: SSRF-proof opt-in remote HTTPS image proxy, consent gate, 4-RPC chunking, and per-doc / Always Allow UX', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-remote-img-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'remote-ws');
  await fs.mkdir(workspace, { recursive: true });

  const badges = [
    { alt: 'Build Passing', url: 'https://img.shields.io/badge/build-passing-brightgreen.svg', label: 'build', value: 'passing', color: '#2ea043' },
    { alt: 'Version 6.1', url: 'https://img.shields.io/badge/version-6.1.1-blue.svg', label: 'version', value: '6.1.1', color: '#1f6feb' },
    { alt: 'License GPLv3', url: 'https://img.shields.io/badge/license-GPLv3-purple.svg', label: 'license', value: 'GPLv3', color: '#8250df' },
    { alt: 'MCP App', url: 'https://img.shields.io/badge/MCP-App-orange.svg', label: 'MCP', value: 'App', color: '#d29922' },
    { alt: 'Zero SSRF', url: 'https://img.shields.io/badge/SSRF-protected-teal.svg', label: 'SSRF', value: 'protected', color: '#0e8a8a' },
  ];
  const doc2Badges = [
    { alt: 'Coverage 100', url: 'https://img.shields.io/badge/coverage-100%25-brightgreen.svg', label: 'coverage', value: '100%', color: '#2ea043' },
    { alt: 'Status Ready', url: 'https://img.shields.io/badge/status-ready-blue.svg', label: 'status', value: 'ready', color: '#1f6feb' },
  ];

  const makeBadgeSvg = (label: string, value: string, color: string) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="128" height="22" role="img" aria-label="${label}: ${value}">`
    + `<rect width="58" height="22" rx="4" fill="#30363d"/>`
    + `<rect x="54" width="74" height="22" rx="4" fill="${color}"/>`
    + `<rect x="54" width="4" height="22" fill="${color}"/>`
    + `<g fill="#fff" text-anchor="middle" font-family="system-ui,sans-serif" font-size="11" font-weight="600">`
    + `<text x="27" y="15">${label}</text><text x="91" y="15">${value}</text></g></svg>`;

  const mockRemoteSvgMap = new Map<string, Buffer>();
  for (const b of [...badges, ...doc2Badges]) {
    mockRemoteSvgMap.set(b.url, Buffer.from(makeBadgeSvg(b.label, b.value, b.color), 'utf8'));
  }

  const doc1 = path.join(workspace, 'readme.md');
  const doc2 = path.join(workspace, 'changelog.md');
  await fs.writeFile(doc1, [
    '# docu.md Antigravity Plugin',
    '',
    badges.map(b => `![${b.alt}](${b.url})`).join(' '),
    '',
    'Remote HTTPS badges stay cleanly blocked offline until explicitly approved by the user.',
  ].join('\n'));
  await fs.writeFile(doc2, [
    '# Release Changelog',
    '',
    doc2Badges.map(b => `![${b.alt}](${b.url})`).join(' '),
    '',
    'Per-document approval must not auto-allow external images in other documents.',
  ].join('\n'));

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);

  // 1. Real server consent gate + SSRF defense directly against live server.mjs!
  const unapprovedRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'FETCH_REMOTE_IMAGE_CHUNK', payload: { url: 'https://example.com/a.png' } },
  })).result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(unapprovedRes.isError, true, 'FETCH_REMOTE_IMAGE_CHUNK must reject without consent');
  assert.match(unapprovedRes.content[0].text, /disabled/i);

  const ssrfVectors = [
    'http://example.com/a.png',
    'https://127.0.0.1/a.png',
    'https://169.254.169.254/latest/meta-data/',
    'https://10.0.0.1/a.png',
    'https://192.168.1.1/a.png',
    'https://[::1]/a.png',
    'https://[::ffff:127.0.0.1]/a.png',
    'https://localhost/a.png',
    'https://example.com:8443/a.png',
    'https://user:pass@example.com/a.png',
  ];
  for (const url of ssrfVectors) {
    const res = (await server.send('tools/call', {
      name: 'docu_app_rpc',
      arguments: { type: 'FETCH_REMOTE_IMAGE_CHUNK', payload: { url, userApproved: true } },
    })).result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(res.isError, true, `Server MUST reject SSRF/invalid remote image URL: ${url}`);
  }

  // 2. Playwright E2E UI & 4-RPC Concurrency flow with dark host theme!
  const darkHostVars = {
    '--color-background-primary': '#16191f',
    '--color-background-secondary': '#1e222a',
    '--color-text-primary': '#e6edf3',
    '--color-border-primary': '#30363d',
  };
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const previewDoc1 = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: doc1, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-remote-1' },
  })).result;

  const remoteFetchUrls: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  let concurrencyErrors = 0;
  const mockHostCall = async (name: string, rawArgs: unknown) => {
    const args = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      if (inFlight > 4) {
        concurrencyErrors++;
        return { isError: true, content: [{ type: 'text', text: `Host concurrency limit exceeded (${inFlight} > 4)` }] };
      }
      if (args.type === 'FETCH_REMOTE_IMAGE_CHUNK') {
        const p = (args.payload && typeof args.payload === 'object' ? args.payload : {}) as Record<string, unknown>;
        const url = String(p.url || '');
        const buf = mockRemoteSvgMap.get(url);
        if (buf) {
          assert.equal(p.userApproved, true, 'Client must send userApproved: true on FETCH_REMOTE_IMAGE_CHUNK');
          remoteFetchUrls.push(url);
          await new Promise(r => setTimeout(r, 25)); // Force genuine overlap across 5 parallel badge requests
          // Slice in two 3-byte-aligned chunks to exercise multi-chunk reassembly too!
          const offset = typeof p.offset === 'number' ? p.offset : 0;
          const chunkSize = Math.max(120, Math.floor(buf.length / 2 / 3) * 3);
          const end = Math.min(buf.length, offset + chunkSize);
          return {
            content: [{ type: 'text', text: 'ok' }],
            structuredContent: {
              data: {
                data: buf.subarray(offset, end).toString('base64'),
                mime: 'image/svg+xml',
                nextOffset: end,
                size: buf.length,
                revision: 'mock-rev-1',
              },
            },
          };
        }
      }
      return (await server.send('tools/call', { name, arguments: rawArgs })).result;
    } finally {
      inFlight--;
    }
  };

  const page = await browserPage(t, { width: 960, height: 720 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', mockHostCall);
  await page.exposeFunction('__recordHostEvent', () => ({}));

  await mountApp(page, auxHtml, { toolResult: previewDoc1, theme: 'dark', hostVars: darkHostVars });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'docu.md Antigravity Plugin', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Default offline mode: #remote-images-bar shows External images blocked (5), 0 fetches, clean placeholders!
  await frame.locator('#remote-images-bar').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#remote-images-text').innerText(), /External images blocked \(5\)/);
  assert.equal(remoteFetchUrls.length, 0, 'Offline default must fire 0 FETCH_REMOTE_IMAGE_CHUNK calls');

  const blockedCheck = await evalJs<{
    barColor: string;
    blockedCount: number;
    pillCount: number;
    anyHttpsSrc: boolean;
  }>(appFrame, `() => {
    const imgs = [...document.querySelectorAll('#markdown-content img')];
    return {
      barColor: getComputedStyle(document.querySelector('#remote-images-bar')).color,
      blockedCount: imgs.filter(img => img.getAttribute('data-docu-remote-blocked') === 'true').length,
      pillCount: document.querySelectorAll('#markdown-content .docu-remote-img-pill').length,
      anyHttpsSrc: imgs.some(img => (img.getAttribute('src') || '').startsWith('http')),
    };
  }`);
  assert.equal(blockedCheck.barColor, 'rgb(230, 237, 243)', 'Dark-mode #remote-images-bar must use light host text');
  assert.equal(blockedCheck.blockedCount, 5);
  assert.equal(blockedCheck.pillCount, 5);
  assert.equal(blockedCheck.anyHttpsSrc, false, 'Blocked remote images must not leave raw https:// src');

  await maybeScreenshot(page, 'remote-images-blocked.png');

  // Click [Load for this doc] -> all 5 badges load via multi-chunk FETCH_REMOTE_IMAGE_CHUNK under 4-RPC cap!
  await frame.locator('#remote-images-load-once').click();
  await waitFor(appFrame, `() => {
    const imgs = [...document.querySelectorAll('#markdown-content img')];
    return imgs.length === 5 && imgs.every(img =>
      (img.getAttribute('src') || '').startsWith('data:image/svg+xml;base64,') && img.naturalWidth > 0
    );
  }`, 15000);
  await frame.locator('#remote-images-bar').waitFor({ state: 'hidden', timeout: 5000 });
  assert.equal(await frame.locator('#markdown-content .docu-remote-img-pill').count(), 0, 'Placeholder pills removed after load');
  assert.equal(concurrencyErrors, 0, '4-RPC concurrency cap must never be exceeded during 5-badge load');
  assert.ok(peakInFlight <= 4, `peakInFlight (${peakInFlight}) exceeded 4`);

  // Capture crisp dark-mode screenshot of all 5 Shields.io badges cleanly loaded!
  await maybeScreenshot(page, 'remote-images-loaded.png');

  // Switch to Doc 2 (changelog.md) -> still blocked by default (proving Load for this doc is strictly per-doc)!
  const fetchesBeforeDoc2 = remoteFetchUrls.length;
  await frame.locator('#drawer-list [role="option"][data-doc-name="changelog.md"]').click();
  await frame.getByRole('heading', { name: 'Release Changelog', exact: true }).waitFor({ timeout: 10000 });
  await frame.locator('#remote-images-bar').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#remote-images-text').innerText(), /External images blocked \(2\)/);
  assert.equal(remoteFetchUrls.length, fetchesBeforeDoc2, 'Per-doc approval must NOT auto-load remote images on Doc 2');

  // Click [Always allow] -> loads Doc 2 badges, hides bar, persists docu_allow_remote_images: true, syncs #remote-images-toggle!
  await frame.locator('#remote-images-always').click();
  await waitFor(appFrame, `() => {
    const imgs = [...document.querySelectorAll('#markdown-content img')];
    return imgs.length === 2 && imgs.every(img =>
      (img.getAttribute('src') || '').startsWith('data:image/svg+xml;base64,') && img.naturalWidth > 0
    );
  }`, 15000);
  await frame.locator('#remote-images-bar').waitFor({ state: 'hidden', timeout: 5000 });

  const persistDeadline = Date.now() + 5000;
  while (Date.now() < persistDeadline) {
    const saved = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
    if (saved.docu_allow_remote_images === true) break;
    await new Promise(r => setTimeout(r, 50));
  }
  const savedAllow = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8'));
  assert.equal(savedAllow.docu_allow_remote_images, true);

  await frame.locator('#more-btn').click();
  assert.equal(await frame.locator('#remote-images-toggle').getAttribute('aria-pressed'), 'true');
  await frame.locator('#more-btn').click();

  // Reload iframe on Doc 2 -> auto-loads remote images via BOOT without showing #remote-images-bar!
  const previewDoc2 = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: doc2, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-remote-1' },
  })).result;
  await mountApp(page, auxHtml, { iframeId: 'reloaded-remote', toolResult: previewDoc2, theme: 'dark', hostVars: darkHostVars });
  const reloadFrame = page.frameLocator('#reloaded-remote');
  await reloadFrame.getByRole('heading', { name: 'Release Changelog', exact: true }).waitFor({ timeout: 20000 });
  const reloadSub = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(reloadSub, `() => {
    const imgs = [...document.querySelectorAll('#markdown-content img')];
    return imgs.length === 2 && imgs.every(img =>
      (img.getAttribute('src') || '').startsWith('data:image/svg+xml;base64,') && img.naturalWidth > 0
    );
  }`, 15000);
  assert.equal(await reloadFrame.locator('#remote-images-bar').isHidden(), true, 'Always Allow must skip banner on reload');

  // Toggle #remote-images-toggle back OFF -> persists false!
  await reloadFrame.locator('#more-btn').click();
  await reloadFrame.locator('#remote-images-toggle').click();
  assert.equal(await reloadFrame.locator('#remote-images-toggle').getAttribute('aria-pressed'), 'false');
  const offDeadline = Date.now() + 5000;
  while (Date.now() < offDeadline) {
    const saved = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
    if (saved.docu_allow_remote_images === false) break;
    await new Promise(r => setTimeout(r, 50));
  }
  const savedOff = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8'));
  assert.equal(savedOff.docu_allow_remote_images, false);

  assert.equal(concurrencyErrors, 0);
  assert.ok(peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 3: Client-side lazy diagram chunks (Vega-Lite, Graphviz DOT, ECharts) render in-webview with zero server RENDER_DIAGRAM calls', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-lazy-diagrams-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'diagrams-ws');
  await fs.mkdir(workspace, { recursive: true });

  const diagramDoc = path.join(workspace, 'charts.md');
  await fs.writeFile(diagramDoc, [
    '# Client-Side Lazy Diagrams',
    '',
    '## Vega-Lite Bar Chart',
    '',
    '```vega-lite',
    JSON.stringify({
      $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
      width: 360,
      height: 140,
      data: { values: [{ stage: 'Boot', ms: 42 }, { stage: 'Parse', ms: 18 }, { stage: 'Render', ms: 65 }] },
      mark: { type: 'bar', cornerRadiusTopLeft: 4, cornerRadiusTopRight: 4, color: '#2563eb' },
      encoding: {
        x: { field: 'stage', type: 'nominal' },
        y: { field: 'ms', type: 'quantitative' },
      },
    }),
    '```',
    '',
    '## Graphviz Pipeline',
    '',
    '```dot',
    'digraph G {',
    '  rankdir=LR;',
    '  node [shape=box, style="rounded,filled", fillcolor="#eff6ff", color="#2563eb"];',
    '  Markdown -> Chunks -> Webview;',
    '}',
    '```',
    '',
    '## ECharts Trend',
    '',
    '```echarts',
    JSON.stringify({
      animation: false,
      title: { text: 'Throughput', left: 'center', textStyle: { fontSize: 13 } },
      xAxis: { type: 'category', data: ['Q1', 'Q2', 'Q3', 'Q4'] },
      yAxis: { type: 'value' },
      series: [{ type: 'bar', data: [120, 200, 175, 260], itemStyle: { color: '#10b981' } }],
    }),
    '```',
  ].join('\n'));

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const previewRes = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: diagramDoc, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-diagrams-1' },
  })).result;

  const serverRenderCalls: Array<{ renderType?: string }> = [];
  const loadedChunks = new Set<string>();
  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onBeforeCall: (_name, args) => {
      if (args.type === 'RENDER_DIAGRAM') {
        const p = (args.payload || {}) as { renderType?: string };
        serverRenderCalls.push({ renderType: p.renderType });
      }
      if (args.type === 'READ_ASSET_CHUNK') {
        const p = (args.payload || {}) as { path?: string };
        if (typeof p.path === 'string' && p.path.startsWith('chunk-')) loadedChunks.add(p.path);
      }
    },
  });

  const page = await browserPage(t, { width: 1180, height: 1020 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);
  await page.exposeFunction('__recordHostEvent', () => ({}));

  // Enable 'wasm-unsafe-eval' matching Chromium/Electron MCP App hosts so @viz-js/viz runs in-webview!
  await mountApp(page, auxHtml, { toolResult: previewRes, theme: 'light', allowWasm: true });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Client-Side Lazy Diagrams', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Wait for ALL 3 diagram blocks (vega-lite, dot, echarts) to render valid images in-webview!
  await waitFor(appFrame, `() => {
    const types = ['vega-lite', 'dot', 'echarts'];
    return types.every(tp => {
      const img = document.querySelector(\`[data-plugin-type="\${tp}"] img\`);
      return Boolean(img && img.naturalWidth > 0 && img.naturalHeight > 0);
    });
  }`, 45000);

  // Verify ZERO server RENDER_DIAGRAM RPCs were fired for vega-lite, dot, or echarts!
  assert.deepEqual(
    serverRenderCalls.filter(c => ['vega-lite', 'vega', 'dot', 'echarts'].includes(String(c.renderType || ''))),
    [],
    `Expected 0 server RENDER_DIAGRAM calls for client-side lazy chunks, got: ${JSON.stringify(serverRenderCalls)}`,
  );
  assert.ok(loadedChunks.has('chunk-vega.js'), 'chunk-vega.js should load lazily');
  assert.ok(loadedChunks.has('chunk-dot.js'), 'chunk-dot.js should load lazily');
  assert.ok(loadedChunks.has('chunk-echarts.js'), 'chunk-echarts.js should load lazily');

  // Capture crisp visual screenshot of all 3 client-rendered diagrams!
  await maybeScreenshot(page, 'client-lazy-diagrams.png');

  // Verify strict CSP without 'wasm-unsafe-eval' on a fresh uncached document:
  // vega-lite & echarts STILL render client-side with 0 server RENDER_DIAGRAM calls,
  // while @viz-js/viz (dot WASM) hits CompileError -> isEnvFailure and falls back cleanly to server RENDER_DIAGRAM!
  const strictDoc = path.join(workspace, 'charts-strict.md');
  await fs.writeFile(strictDoc, [
    '# Strict CSP Fallback Diagrams',
    '',
    '```vega-lite',
    JSON.stringify({
      $schema: 'https://vega.github.io/schema/vega-lite/v5.json',
      width: 300,
      height: 120,
      data: { values: [{ k: 'A', v: 11 }, { k: 'B', v: 29 }] },
      mark: 'bar',
      encoding: { x: { field: 'k', type: 'nominal' }, y: { field: 'v', type: 'quantitative' } },
    }),
    '```',
    '',
    '```dot',
    'digraph FallbackFlow { CspGate -> Fallback -> Server; }',
    '```',
    '',
    '```echarts',
    JSON.stringify({
      animation: false,
      xAxis: { type: 'category', data: ['X', 'Y'] },
      yAxis: { type: 'value' },
      series: [{ type: 'line', data: [7, 19] }],
    }),
    '```',
  ].join('\n'));
  const previewStrict = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: strictDoc, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-diagrams-2' },
  })).result;

  const callsBeforeStrict = serverRenderCalls.length;
  await mountApp(page, auxHtml, { iframeId: 'strict-csp-diagrams', toolResult: previewStrict, theme: 'light', allowWasm: false });
  const strictFrame = page.frameLocator('#strict-csp-diagrams');
  await strictFrame.getByRole('heading', { name: 'Strict CSP Fallback Diagrams', exact: true }).waitFor({ timeout: 20000 });
  const strictSub = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(strictSub, `() => {
    const types = ['vega-lite', 'dot', 'echarts'];
    return types.every(tp => {
      const img = document.querySelector(\`[data-plugin-type="\${tp}"] img\`);
      return Boolean(img && img.naturalWidth > 0 && img.naturalHeight > 0);
    });
  }`, 60000);
  const strictCalls = serverRenderCalls.slice(callsBeforeStrict).map(c => String(c.renderType || ''));
  assert.equal(strictCalls.includes('vega-lite'), false, `vega-lite must not hit server even without wasm-unsafe-eval: ${JSON.stringify(strictCalls)}`);
  assert.equal(strictCalls.includes('echarts'), false, `echarts must not hit server even without wasm-unsafe-eval: ${JSON.stringify(strictCalls)}`);
  assert.equal(strictCalls.includes('dot'), true, `dot WASM must fall back to server RENDER_DIAGRAM when CSP omits wasm-unsafe-eval: ${JSON.stringify(strictCalls)}`);

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('Phase 2: GitBook SUMMARY.md multi-chapter navigation, Book drawer tab, and whole-book DOCX / EPUB / PDF exports', { timeout: 150000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-gitbook-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const bookDir = path.join(root, 'guide-book');
  await fs.mkdir(bookDir, { recursive: true });

  await fs.copyFile('demo/icon48.png', path.join(bookDir, 'badge.png'));
  await fs.writeFile(path.join(bookDir, 'SUMMARY.md'), [
    '# Guide Book',
    '',
    '## Part 1',
    '',
    '- [Chapter One](ch1.md)',
    '- [Chapter Two](ch2.md)',
  ].join('\n'));
  const ch1File = path.join(bookDir, 'ch1.md');
  const ch2File = path.join(bookDir, 'ch2.md');
  await fs.writeFile(ch1File, [
    '# Chapter One',
    '',
    '## Setup Steps',
    '',
    'Unique chapter one alpha body text for whole-book verification.',
    '',
    '![Cover Badge](./badge.png)',
  ].join('\n'));
  await fs.writeFile(ch2File, [
    '# Chapter Two',
    '',
    'Unique chapter two beta body text for whole-book verification.',
    '',
    '```mermaid',
    'graph LR',
    '  ChapterOne-->ChapterTwo',
    '```',
  ].join('\n'));

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const previewCh1 = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: ch1File, workspace_root: bookDir },
    _meta: { 'antigravity.google/conversation_id': 'conv-book-1' },
  })).result;

  const savedPaths: Array<{ type: string; path: string }> = [];
  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onAfterCall: (_name, args, result) => {
      if (args.type === 'SAVE_EXPORT' || args.type === 'EXPORT_BOOK_PDF') {
        const p = (result as { structuredContent?: { data?: { path?: string } } })?.structuredContent?.data?.path;
        if (p) savedPaths.push({ type: String(args.type), path: p });
      }
    },
  });

  const page = await browserPage(t, { width: 1220, height: 820 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);
  await page.exposeFunction('__recordHostEvent', () => ({}));

  await mountApp(page, auxHtml, { toolResult: previewCh1, theme: 'light' });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Chapter One', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Book drawer tab auto-reveals when SUMMARY.md is discovered!
  await frame.locator('#drawer-mode-book').waitFor({ state: 'visible', timeout: 10000 });
  await frame.locator('#drawer-mode-book').click();
  await frame.locator('#drawer-book .book-chapter-btn[data-chapter-rel="ch1.md"].is-active').waitFor({ state: 'visible', timeout: 5000 });
  await frame.locator('#drawer-book .book-chapter-btn[data-chapter-rel="ch2.md"]').waitFor({ state: 'visible', timeout: 5000 });

  // #book-nav-footer displays Next: Chapter Two!
  await frame.locator('#book-nav-footer').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#book-nav-footer .book-nav-btn[data-book-nav="next"]').innerText(), /Chapter Two/);

  // Wait for Chapter One image and reveal heading hover # anchor cleanly for screenshot!
  await waitFor(appFrame, `() => {
    const img = document.querySelector('img[alt="Cover Badge"]');
    return Boolean(img && img.naturalWidth === 48);
  }`, 15000);
  await frame.locator('h2#setup-steps').hover();
  await frame.locator('h2#setup-steps + .docu-heading-anchor').waitFor({ state: 'visible', timeout: 5000 });

  // Capture crisp GitBook workbench screenshot (Book tab + active chapter + Next footer + hover # anchor)!
  await maybeScreenshot(page, 'gitbook-workbench.png');

  // Verify #export dropdown exposes 7 items (4 doc + 3 book exports) + separator inside a GitBook!
  await frame.locator('#export').click();
  await frame.locator('.mv-action-menu').waitFor({ state: 'visible', timeout: 5000 });
  assert.equal(await frame.locator('.mv-action-menu [role="menuitem"]').count(), 7, 'GitBook export menu should include 4 doc + 3 book items');
  assert.equal(await frame.locator('.mv-action-menu-separator').count(), 1);
  // Trigger Book DOCX from the toolbar #export dropdown menu!
  const pathsBeforeDocx = savedPaths.length;
  await frame.locator('.mv-action-menu [role="menuitem"]').filter({ hasText: /DOCX/i }).last().click();
  const docxDeadline = Date.now() + 60000;
  while (Date.now() < docxDeadline && savedPaths.length === pathsBeforeDocx) {
    await new Promise(r => setTimeout(r, 100));
  }
  const bookDocxPath = savedPaths[pathsBeforeDocx]?.path;
  assert.ok(bookDocxPath && bookDocxPath.endsWith('.docx'), `Expected book DOCX path, got ${bookDocxPath}`);
  assert.equal(path.dirname(bookDocxPath), bookDir, 'Book DOCX must save beside SUMMARY.md');
  assert.equal(path.basename(bookDocxPath), 'Guide Book.docx', 'Book DOCX must use sanitized book title');
  const docxEntries = execFileSync('unzip', ['-Z1', bookDocxPath], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.ok(docxEntries.some(e => e.startsWith('word/media/')), 'Book DOCX should embed chapter images/diagrams');
  const docxXml = execFileSync('unzip', ['-p', bookDocxPath, 'word/document.xml'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  assert.match(docxXml, /Unique chapter one alpha body text/);
  assert.match(docxXml, /Unique chapter two beta body text/);
  // Ensure progress ring restored cleanly after export!
  await waitFor(appFrame, `() => !document.querySelector('#export').classList.contains('is-exporting')`, 5000);

  // Navigate to Chapter Two via #book-nav-footer Next button!
  await frame.locator('#book-nav-footer .book-nav-btn[data-book-nav="next"]').click();
  await frame.getByRole('heading', { name: 'Chapter Two', exact: true }).waitFor({ timeout: 10000 });
  await frame.locator('[data-plugin-type="mermaid"] img').first().waitFor({ timeout: 20000 });
  await frame.locator('#book-nav-footer .book-nav-btn[data-book-nav="prev"]').waitFor({ state: 'visible', timeout: 5000 });
  assert.match(await frame.locator('#book-nav-footer .book-nav-btn[data-book-nav="prev"]').innerText(), /Chapter One/);

  // Trigger Book EPUB via #drawer-book button!
  const pathsBeforeEpub = savedPaths.length;
  await frame.locator('#drawer-book .book-export-btn[data-book-export="epub"]').click();
  const epubDeadline = Date.now() + 60000;
  while (Date.now() < epubDeadline && savedPaths.length === pathsBeforeEpub) {
    await new Promise(r => setTimeout(r, 100));
  }
  const bookEpubPath = savedPaths[pathsBeforeEpub]?.path;
  assert.ok(bookEpubPath && bookEpubPath.endsWith('.epub'), `Expected book EPUB path, got ${bookEpubPath}`);
  assert.equal(path.dirname(bookEpubPath), bookDir, 'Book EPUB must save beside SUMMARY.md');
  assert.equal(path.basename(bookEpubPath), 'Guide Book.epub', 'Book EPUB must use sanitized book title');
  const epubAllEntries = execFileSync('unzip', ['-Z1', bookEpubPath], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.ok(epubAllEntries.some(e => /\.(png|svg|jpe?g|webp)$/i.test(e)), 'Book EPUB should embed chapter images/diagrams');
  const epubEntries = epubAllEntries.filter(e => e.endsWith('.xhtml'));
  const epubText = epubEntries.map(e => execFileSync('unzip', ['-p', bookEpubPath, e], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })).join('\n');
  assert.match(epubText, /Unique chapter one alpha body text/);
  assert.match(epubText, /Unique chapter two beta body text/);
  await waitFor(appFrame, `() => !document.querySelector('#export').classList.contains('is-exporting')`, 5000);

  // Trigger Book PDF via #drawer-book button!
  const pathsBeforePdf = savedPaths.length;
  await frame.locator('#drawer-book .book-export-btn[data-book-export="pdf"]').click();
  const pdfDeadline = Date.now() + 90000;
  while (Date.now() < pdfDeadline && savedPaths.length === pathsBeforePdf) {
    await new Promise(r => setTimeout(r, 100));
  }
  const bookPdfPath = savedPaths[pathsBeforePdf]?.path;
  assert.ok(bookPdfPath && bookPdfPath.endsWith('.pdf'), `Expected book PDF path, got ${bookPdfPath}`);
  assert.equal(path.dirname(bookPdfPath), bookDir, 'Book PDF must save beside SUMMARY.md');
  assert.equal(path.basename(bookPdfPath), 'Guide Book.pdf', 'Book PDF must use sanitized book title');
  const pdfText = execFileSync('pdftotext', [bookPdfPath, '-'], { encoding: 'utf8' });
  assert.match(pdfText, /Unique chapter one alpha body text/);
  assert.match(pdfText, /Unique chapter two beta body text/);
  await waitFor(appFrame, `() => !document.querySelector('#export').classList.contains('is-exporting')`, 5000);

  await fs.rename(ch1File, ch1File + '.moved');
  for (const [format, file] of [['pdf', bookPdfPath], ['docx', bookDocxPath], ['epub', bookEpubPath]]) {
    const completeBook = await fs.readFile(file);
    const callsBeforeFailure = bounded.getStats().callLog.length;
    await frame.locator('#drawer-book .book-export-btn[data-book-export="' + format + '"]').click();
    await frame.locator('#status').filter({ hasText: /Could not render chapters: Chapter One/ }).waitFor();
    await waitFor(appFrame, `() => !document.querySelector('#export').classList.contains('is-exporting')`);
    const writes = bounded.getStats().callLog.slice(callsBeforeFailure)
      .filter(call => call.type === 'SAVE_EXPORT' || call.type === 'EXPORT_BOOK_PDF');
    assert.deepEqual(writes, [], format + ' must report the missing chapter before saving');
    assert.deepEqual(await fs.readFile(file), completeBook, format + ' must preserve the complete file');
  }

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

async function denyClipboardWrites(frame: import('playwright-core').Frame) {
  await evalJs(frame, `() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('Clipboard unavailable'); } },
    });
    document.execCommand = () => false;
  }`);
}

test('Phase 3: Heading hover # copy-anchor links (confirmed vs unconfirmed opaque) and toolbar export progress ring', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-anchors-ring-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const workspace = path.join(root, 'anchor-ws');
  await fs.mkdir(workspace, { recursive: true });

  const localDoc = path.join(workspace, 'anchors.md');
  await fs.writeFile(localDoc, '# Top Title\n\n## Architecture Overview\n\nBody content for anchor and export ring verification.\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const fileHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/file.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const previewLocal = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: localDoc, workspace_root: workspace },
    _meta: { 'antigravity.google/conversation_id': 'conv-anchor-1' },
  })).result;

  let releaseSaveExport: (() => void) | null = null;
  let markSaveExportReached: (() => void) | null = null;
  const saveExportReached = new Promise<void>(resolve => { markSaveExportReached = resolve; });
  let saveExportPaused = false;
  const bounded = createBoundedMcpCaller(server, {
    maxInFlight: 4,
    onBeforeCall: async (_name, args) => {
      if (args.type === 'SAVE_EXPORT' && !saveExportPaused) {
        saveExportPaused = true;
        markSaveExportReached?.();
        await new Promise<void>(resolve => { releaseSaveExport = resolve; });
      }
    },
  });

  const page = await browserPage(t, { width: 1100, height: 760 });
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.exposeFunction('__mcpCallTool', bounded.call);
  await page.exposeFunction('__recordHostEvent', () => ({}));

  // 1. Confirmed local doc: heading # anchor copies file:///...#architecture-overview!
  await mountApp(page, auxHtml, { toolResult: previewLocal, theme: 'light' });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Architecture Overview', exact: true }).waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  await denyClipboardWrites(appFrame);
  const deniedAnchor = frame.locator('#markdown-content').getByRole('button', { name: /Architecture Overview/ });
  await deniedAnchor.focus();
  await page.keyboard.press('Enter');
  await frame.locator('#status').filter({ hasText: 'Copy to clipboard failed' }).waitFor();
  assert.equal(await deniedAnchor.getAttribute('data-copied'), null);

  await evalJs(appFrame, `() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__copiedTexts.push(text); } },
    });
  }`);

  const anchorBtn = frame.locator('#markdown-content').getByRole('button', { name: /Architecture Overview/ });
  await frame.locator('h1 + .docu-heading-anchor').focus();
  await page.keyboard.press('Tab');
  assert.equal(await anchorBtn.evaluate(el => el === document.activeElement && el.matches(':focus-visible')), true);
  await page.keyboard.press('Enter');
  await waitFor(appFrame, `() => window.__copiedTexts.length === 1`, 5000);
  const expectedLocalAnchor = `${pathToFileURL(localDoc).href}#architecture-overview`;
  const copiedLocal = await evalJs<string[]>(appFrame, `() => window.__copiedTexts`);
  assert.equal(copiedLocal[0], expectedLocalAnchor, `Expected confirmed heading anchor ${expectedLocalAnchor}`);
  assert.equal(await anchorBtn.getAttribute('data-copied'), 'true');
  await frame.locator('#status').filter({ hasText: 'Copied link:' }).waitFor({ timeout: 5000 });

  // 2. Toolbar Export Progress Ring activates .is-exporting + .docu-export-ring during export and restores afterward!
  const originalExportHtml = await evalJs<string>(appFrame, `() => document.querySelector('#export').innerHTML`);
  await frame.locator('#export').click();
  await frame.getByRole('menuitem', { name: 'Export to HTML', exact: true }).click();
  try {
    await saveExportReached;
    await waitFor(appFrame, `() => {
      const btn = document.querySelector('#export');
      return Boolean(btn && btn.classList.contains('is-exporting') && btn.disabled && btn.querySelector('.docu-export-ring'));
    }`, 10000);
  } finally {
    releaseSaveExport?.();
  }
  await frame.locator('#status button').filter({ hasText: 'anchors.html' }).waitFor({ timeout: 10000 });
  await waitFor(appFrame, `() => {
    const btn = document.querySelector('#export');
    return Boolean(btn && !btn.classList.contains('is-exporting') && !btn.disabled && !btn.querySelector('.docu-export-ring'));
  }`, 5000);
  assert.equal(
    await evalJs<string>(appFrame, `() => document.querySelector('#export').innerHTML`),
    originalExportHtml,
    'Export button icon must restore identically after export finishes',
  );
  // Exported HTML must NOT contain .docu-heading-anchor buttons!
  const exportedHtml = await fs.readFile(path.join(workspace, 'anchors.html'), 'utf8');
  assert.equal(exportedHtml.includes('data-docu-ui="heading-anchor"'), false, 'HTML export must strip heading-anchor buttons');

  // 3. Unconfirmed opaque file view: heading # anchor copies #opaque-heading ONLY (never leaks file:///)!
  const opaqueContent = '# Opaque Note\n\n## Opaque Heading\n\nUnconfirmed content.\n';
  const opaqueArg = { name: 'unmatched.md', resourceUri: 'antigravity-file://opaque-anchor/unmatched.md' };
  const opaqueFvRes = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: opaqueArg },
    _meta: { 'antigravity.google/conversation_id': 'conv-anchor-1' },
  })).result;

  await mountApp(page, fileHtml, {
    iframeId: 'opaque-anchor-app',
    toolInput: { arguments: { file: opaqueArg } },
    toolResult: opaqueFvRes,
    opaqueBlobs: { [opaqueArg.resourceUri]: Buffer.from(opaqueContent, 'utf8').toString('base64') },
  });
  const oFrame = page.frameLocator('#opaque-anchor-app');
  await oFrame.getByRole('heading', { name: 'Opaque Heading', exact: true }).waitFor({ timeout: 20000 });
  const oSub = page.frames().find(f => f !== page.mainFrame())!;
  await evalJs(oSub, `() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__copiedTexts.push(text); } },
    });
  }`);
  await oFrame.locator('h2#opaque-heading + .docu-heading-anchor[data-docu-ui="heading-anchor"]').click({ force: true });
  await waitFor(oSub, `() => window.__copiedTexts.length === 1`, 5000);
  const copiedOpaque = await evalJs<string[]>(oSub, `() => window.__copiedTexts`);
  assert.equal(copiedOpaque[0], '#opaque-heading', 'Unconfirmed opaque heading anchor must copy #slug only');

  assert.equal(bounded.getStats().concurrencyErrors, 0);
  assert.ok(bounded.getStats().peakInFlight <= 4);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('confirmed export selection survives watch expiry and headless previews still follow requests', { timeout: 90000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-confirmed-export-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const a = path.join(root, 'alpha.md');
  const b = path.join(root, 'beta.md');
  await fs.writeFile(a, '# Alpha after expiry');
  await fs.writeFile(b, '# Beta after switch');
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  const call = async <T>(name: string, args: Record<string, unknown>, conversation = 'reader') => {
    const { result } = await server.send('tools/call', {
      name, arguments: args, _meta: { 'antigravity.google/conversation_id': conversation },
    });
    const res = result as { isError?: boolean; structuredContent: T };
    assert.ok(!res.isError, JSON.stringify(res));
    return res.structuredContent;
  };
  const preview = (file: string, conversation?: string) => call<{ doc: { id: string } }>('docu_preview', { file_path: file }, conversation);
  const rpc = async <T>(type: string, payload: Record<string, unknown>, docId?: string) =>
    (await call<{ data: T }>('docu_app_rpc', { type, payload, docId })).data;
  const alpha = await preview(a);
  const { workbench } = await rpc<{ workbench: { watchId: string } }>('BOOT', { mode: 'aux_pane', watch: true });
  await rpc('READ_DOC', { open: true }, alpha.doc.id);
  await new Promise(resolve => setTimeout(resolve, 31000));
  assert.equal((await rpc<{ expired: boolean }>('WAIT_FOR_CHANGE', { watchId: workbench.watchId })).expired, true);
  const beta = await preview(b);
  const resumed = await rpc<{ workbench: { doc: { uri: string } } }>('BOOT', { mode: 'aux_pane', watch: false });
  assert.equal(resumed.workbench.doc.uri, pathToFileURL(a).href);
  assert.equal((await call<{ source: string }>('docu_export', { formats: ['html'] })).source, a);
  assert.match(await fs.readFile(path.join(root, 'alpha.html'), 'utf8'), /Alpha after expiry/);
  await rpc('READ_DOC', { open: true }, beta.doc.id);
  assert.equal((await call<{ source: string }>('docu_export', { formats: ['html'] })).source, b);
  await preview(a, 'headless');
  await preview(b, 'headless');
  assert.equal((await call<{ source: string }>('docu_export', { formats: ['html'] }, 'headless')).source, b);
});

test('concurrent remark views preserve independent edits and report same-remark conflicts', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-concurrent-remarks-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'notes.md');
  await fs.writeFile(file, '# Review');
  const connect = async () => {
    const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
    await server.send('initialize', uiInit);
    const preview = (await server.send('tools/call', { name: 'docu_preview', arguments: { file_path: file } })).result as {
      structuredContent: { doc: { id: string } };
    };
    return async (type: string, payload = {}) => (await server.send('tools/call', {
      name: 'docu_app_rpc', arguments: { type, payload, docId: preview.structuredContent.doc.id },
    })).result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { data: { annotations: Array<{ id: string; note: string }> } } };
  };
  const first = await connect();
  const second = await connect();
  const note = (id: string) => ({ id, note: id, selectedText: 'Review', startLine: 0, endLine: 0, color: 'yellow', timestamp: 1 });
  const a = note('a'), b = note('b');
  const list = async () => (await first('GET_REMARKS')).structuredContent.data.annotations;
  assert.deepEqual(await list(), []);
  assert.deepEqual((await second('GET_REMARKS')).structuredContent.data.annotations, []);
  const saves = await Promise.all([
    first('SAVE_REMARKS', { changes: [{ id: 'a', before: null, after: a }] }),
    second('SAVE_REMARKS', { changes: [{ id: 'b', before: null, after: b }] }),
  ]);
  for (const save of saves) assert.ok(!save.isError, JSON.stringify(save.content));
  assert.deepEqual((await list()).map((r: { id: string }) => r.id).sort(), ['a', 'b']);
  const edited = { ...a, note: 'changed in first view' };
  const edit = { id: 'a', before: a, after: edited };
  const removeB = { id: 'b', before: b, after: null };
  await Promise.all([first('SAVE_REMARKS', { changes: [edit] }), second('SAVE_REMARKS', { changes: [removeB] })]);
  assert.deepEqual(await list(), [edited]);
  assert.ok(!(await first('SAVE_REMARKS', { changes: [edit, removeB] })).isError, 'Lost-response retry is idempotent');
  for (const after of [{ ...a, note: 'changed in second view' }, null]) {
    const stale = await second('SAVE_REMARKS', { changes: [
      { id: 'b', before: null, after: b }, { id: 'a', before: a, after },
    ] });
    assert.ok(stale.isError);
    assert.match(stale.content[0].text, /conflict/i);
    assert.deepEqual(await list(), [edited], 'Conflict must not partially apply the batch');
  }
  // An older open iframe can still add a note. Its stale snapshot cannot remove another view's note.
  assert.ok(!(await second('SAVE_REMARKS', { annotations: [b] })).isError);
  assert.deepEqual(await list(), [edited, b]);
  assert.ok((await second('SAVE_REMARKS', { annotations: [a] })).isError);
  assert.ok((await second('SAVE_REMARKS', { annotations: [] })).isError);
  assert.deepEqual(await list(), [edited, b]);
});

test('two open Remark sidebars save different notes and recover a private conflict draft after reopening', { timeout: 60000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-two-sidebars-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'review.md');
  await fs.writeFile(file, '# Review\n\nFirst paragraph.\n\nSecond paragraph.');
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  const preview = (await server.send('tools/call', { name: 'docu_preview', arguments: { file_path: file } })).result as {
    structuredContent: { doc: { id: string } };
  };
  const rpc = async (type: string, payload = {}) => (await server.send('tools/call', {
    name: 'docu_app_rpc', arguments: { type, payload, docId: preview.structuredContent.doc.id },
  })).result as { isError?: boolean; structuredContent: { data: { annotations: Array<{ id: string; note: string }> } } };
  const notes = ['First paragraph.', 'Second paragraph.'].map((selectedText, i) => ({
    id: 'note-' + i, note: 'Original ' + i, selectedText, startLine: 2 + i * 2, endLine: 2 + i * 2, color: 'yellow', timestamp: 1,
  }));
  assert.ok(!(await rpc('SAVE_REMARKS', { annotations: notes })).isError);
  const resource = (await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  };
  const previewFor = async (conversation: string, filePath = file) =>
    (await server.send('tools/call', {
      name: 'docu_preview', arguments: { file_path: filePath }, _meta: { 'antigravity.google/conversation_id': conversation },
    })).result;
  async function openSidebar(conversation: string) {
    const scopedPreview = await previewFor(conversation);
    const page = await browserPage(t, { width: 1100, height: 800 });
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    let saved: ((result: unknown) => void) | undefined;
    const client = createBoundedMcpCaller(server, { onAfterCall: (_name, args, result) => {
      if (args.type === 'SAVE_REMARKS') { saved?.(result); saved = undefined; }
    } });
    await page.exposeFunction('__mcpCallTool', client.call);
    await mountApp(page, resource.contents[0].text, { toolResult: scopedPreview });
    const frame = page.frameLocator('#app');
    await frame.getByRole('heading', { name: 'Review', exact: true }).waitFor();
    await frame.locator('#remark').click();
    const editor = (id: number) => frame.locator(`[data-ann-id="note-${id}"] .remark-sidebar-note-editor`);
    await editor(1).waitFor();
    return { page, errors, frame, editor, async edit(id: number, text: string) {
      const ack = new Promise(resolve => { saved = resolve; });
      await editor(id).fill(text);
      await editor(id).blur();
      await ack;
    } };
  }
  const first = await openSidebar('reader-A');
  const second = await openSidebar('reader-B');
  await first.edit(0, 'Edited by first reader');
  await second.edit(1, 'Edited by second reader');
  const expected = ['Edited by first reader', 'Edited by second reader'];
  const read = async () => (await rpc('GET_REMARKS')).structuredContent.data.annotations.map(n => n.note);
  assert.deepEqual(await read(), expected);
  const savedFile = path.join(root, 'state', 'remarks', `doc-${sha256(file)}.json`);
  const savedBytes = await fs.readFile(savedFile);
  await second.edit(0, 'My unsaved draft');
  await second.frame.locator('#status').filter({ hasText: 'Remark conflict' }).waitFor();
  assert.equal(await second.editor(0).inputValue(), 'My unsaved draft');
  assert.deepEqual(await read(), expected);
  await second.page.close();
  const reopened = await openSidebar('reader-B');
  const recovered = reopened.frame.getByRole('textbox', { name: 'Recovered draft' });
  await recovered.waitFor({ timeout: 5000 });
  assert.equal(await recovered.inputValue(), 'My unsaved draft');
  assert.equal(await reopened.editor(0).inputValue(), expected[0]);
  const other = await openSidebar('reader-A');
  assert.equal(await other.frame.getByRole('textbox', { name: 'Recovered draft' }).count(), 0);
  assert.deepEqual(await read(), expected);
  const otherFile = path.join(root, 'other.md');
  await fs.writeFile(otherFile, '# Another document');
  const otherPreview = await previewFor('reader-B', otherFile) as { structuredContent: { doc: { id: string } } };
  const otherRemarks = (await server.send('tools/call', {
    name: 'docu_app_rpc', _meta: { 'antigravity.google/conversation_id': 'reader-B' },
    arguments: { type: 'GET_REMARKS', docId: otherPreview.structuredContent.doc.id, payload: { recoverDrafts: true } },
  })).result as { structuredContent: { data: { drafts: unknown[] } } };
  assert.deepEqual(otherRemarks.structuredContent.data.drafts, []);
  assert.deepEqual(await fs.readFile(savedFile), savedBytes);
  await denyClipboardWrites(reopened.page.frames().find(f => f !== reopened.page.mainFrame())!);
  await reopened.frame.getByRole('button', { name: 'Copy draft' }).click();
  await reopened.frame.locator('#status').filter({ hasText: 'Copy to clipboard failed' }).waitFor();
  assert.equal(await recovered.inputValue(), 'My unsaved draft');
  await reopened.frame.getByRole('button', { name: 'Discard draft' }).click();
  await recovered.waitFor({ state: 'detached' });
  await reopened.page.close();
  const again = await openSidebar('reader-B');
  assert.equal(await again.frame.getByRole('textbox', { name: 'Recovered draft' }).count(), 0);
  assert.deepEqual(await read(), expected);
  assert.deepEqual([...first.errors, ...second.errors, ...reopened.errors, ...other.errors, ...again.errors], []);
  await Promise.all([first.page.close(), other.page.close(), again.page.close()]);
});

test('a reused sidebar retries a queued edit with its original document and conversation', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-remark-retry-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'review.md');
  await fs.writeFile(file, '# Review\n\nParagraph.');
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  const previewFor = async (conversation: string) => (await server.send('tools/call', {
    name: 'docu_preview', arguments: { file_path: file }, _meta: { 'antigravity.google/conversation_id': conversation },
  })).result as { _meta: { 'docu-md/contextId': string }; structuredContent: { doc: { id: string } } };
  const first = await previewFor('first');
  const second = await previewFor('second');
  const firstContext = first._meta['docu-md/contextId'];
  assert.notEqual(firstContext, second._meta['docu-md/contextId']);
  // A late host acknowledgement can already carry the next conversation's metadata.
  // Exercise the guard without addressing a document or sending any edits.
  for (const type of ['GET_REMARKS', 'SAVE_REMARKS']) {
    const response = (await server.send('tools/call', {
      name: 'docu_app_rpc', arguments: { type, contextId: firstContext, docId: '', payload: {} },
      _meta: { 'antigravity.google/conversation_id': 'second' },
    })).result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /remark conversation changed/);
  }
  const resource = (await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  };
  const page = await browserPage(t);
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const client = createBoundedMcpCaller(server);
  const writes: Array<{ contextId: string; docId: string }> = [];
  // Use an in-memory store to hold the first edit pending until the same iframe changes context.
  await page.exposeFunction('__mcpCallTool', async (name: string, args: { type: string; contextId: string; docId: string }) => {
    if (args.type === 'GET_REMARKS') {
      const note = args.contextId === firstContext ? 'First view' : 'Second view';
      return { structuredContent: { data: { annotations: [{
        id: 'note', note, selectedText: 'Paragraph.', startLine: 2, endLine: 2, color: 'yellow', timestamp: 1,
      }] } } };
    }
    if (args.type === 'SAVE_REMARKS') {
      writes.push({ contextId: args.contextId, docId: args.docId });
      if (writes.length === 1) return { isError: true, content: [{ type: 'text', text: 'Temporary save failure' }] };
      return { structuredContent: { data: {} } };
    }
    return client.call(name, args);
  });
  await mountApp(page, resource.contents[0].text, { toolResult: first });
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Review' }).waitFor();
  await frame.locator('#remark').click();
  const editor = frame.locator('.remark-sidebar-note-editor');
  await editor.fill('Pending edit');
  await editor.blur();
  await frame.locator('#status').filter({ hasText: 'Temporary save failure' }).waitFor();
  await evalJs(page, `result => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result
  }, '*')`, second);
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(appFrame, `() => document.querySelector('.remark-sidebar-note-editor')?.value === 'Second view'`);
  const originalTarget = { contextId: firstContext, docId: first.structuredContent.doc.id };
  assert.deepEqual(writes, [originalTarget, originalTarget]);
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('relative resources respect the artifact visibility of the requesting session', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-resource-visibility-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const artifactDir = path.join(workspace, 'artifacts');
  await fs.mkdir(artifactDir, { recursive: true });
  const source = path.join(workspace, 'SUMMARY.md');
  await fs.writeFile(source, '# Sample');
  await fs.writeFile(path.join(artifactDir, 'chapter.md'), 'Chapter');
  await fs.writeFile(path.join(artifactDir, 'image.png'), Buffer.from([1, 2, 3]));
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  for (const owner of [true, false]) {
    const meta = {
      'antigravity.google/conversation_id': owner ? 'owner' : 'reader',
      ...(owner ? { 'antigravity.google/artifacts_dir': artifactDir } : {}),
    };
    const preview = (await server.send('tools/call', {
      name: 'docu_preview', arguments: { file_path: source, workspace_root: workspace }, _meta: meta,
    })).result as { structuredContent: { doc: { id: string } } };
    for (const [type, file] of [['READ_LOCAL_FILE', 'chapter.md'], ['READ_LOCAL_IMAGE_CHUNK', 'image.png']]) {
      const resource = (await server.send('tools/call', {
        name: 'docu_app_rpc', _meta: meta,
        arguments: { type, docId: preview.structuredContent.doc.id, payload: { path: 'artifacts/' + file } },
      })).result as { isError?: boolean; content: Array<{ text: string }>; structuredContent?: { data: unknown } };
      if (owner) {
        assert.ok(resource.structuredContent?.data);
      } else {
        assert.equal(resource.isError, true);
        assert.match(resource.content[0].text, /not accessible in this session/);
        assert.equal(resource.structuredContent, undefined);
      }
    }
  }
});

test('image proxy closes redirect and error responses before their bodies finish', async t => {
  const responses = [302, 404].map(statusCode => Object.assign(new PassThrough(), {
    statusCode, headers: statusCode === 302 ? { location: '/redirected' } : {},
  }));
  let calls = 0;
  t.mock.method(https, 'request', (_options, receive) => {
    const response = responses[calls++];
    return Object.assign(new EventEmitter(), {
      end() { queueMicrotask(() => receive(response)); },
    });
  });
  // A literal address skips DNS. The mocked transport never opens a socket.
  await assert.rejects(fetchRemoteImageChunk('https://1.1.1.1/fixture'), /HTTP 404/);
  assert.equal(calls, 2);
  for (const response of responses) assert.equal(response.destroyed, true);
});
