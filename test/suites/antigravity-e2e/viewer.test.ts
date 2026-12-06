import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { documentRevision, register, snapshot } from '../../../antigravity/src/shared/doc-registry';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { evalJs, installPageDiagnostics, waitFor } from '../../helpers/page-driver';
import { isWithinRoot } from '../../../src/utils/local-asset-path';
import { routeDiagramAssets } from '../../../antigravity/src/mcp/diagram-worker';
import { chromium } from 'playwright-core';
import { publish, safeFilename } from '../../../antigravity/src/shared/path-guard';
import { ViewWatch } from '../../../antigravity/src/mcp/view-watch';
import './upgrade-features.test';

const plugin = path.resolve('dist/antigravity');
const mcp = path.join(plugin, 'mcp/server.mjs');
const uiInit = {
  protocolVersion: '2025-11-25',
  capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
};

function withHostCsp(html: string) {
  const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'";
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

async function browserPage(t: TestContext, viewport = { width: 1200, height: 800 }) {
  const executablePath = process.env.MV_CHROME_EXECUTABLE || process.env.DOCUMD_CHROME_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  const page = await browser.newPage({ locale: 'en-US', viewport });
  installPageDiagnostics(page, 'antigravity');
  const output = process.env.MV_E2E_ARTIFACT_DIR;
  if (output) await page.context().tracing.start({ screenshots: true, snapshots: true });
  t.after(async () => {
    try {
      if (output) {
        await fs.mkdir(output, { recursive: true });
        await page.context().tracing.stop({ path: path.join(output, t.name.replace(/[^a-z0-9]+/gi, '-') + '.zip') });
      }
    } finally { await browser.close(); }
  });
  return page;
}

async function mountAux(page: Awaited<ReturnType<typeof browserPage>>, auxHtml: string, toolResult: unknown) {
  // Mount the app with a host-imposed CSP in an iframe (no outer shell, no 127.0.0.1!).
  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="app" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, toolResult }) => {
    const iframe = document.getElementById('app');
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
            hostInfo: { name: 'antigravity-test', version: '1.0.0' },
            hostContext: { theme: 'dark', styles: { variables: { '--color-background-primary': '#1e1e1e', '--color-text-primary': '#e5e5e5' } } },
            hostCapabilities: { serverTools: {}, openLinks: {}, message: { text: {} }, updateModelContext: { text: {} } },
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        iframe.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      } else if (msg.method === 'ui/update-model-context' || msg.method === 'ui/message' || msg.method === 'com.google.antigravity/toggle-aux-pane') {
        const result = await window.__recordHostEvent(msg.method, msg.params);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, { html: withHostCsp(auxHtml), toolResult });
}

test('resource containment uses Windows drive boundaries', () => {
  assert.equal(isWithinRoot('C:/plugin/webview', 'C:/plugin/webview/themes/a.json', path.win32), true);
  assert.equal(isWithinRoot('C:/plugin/webview', 'D:/data/a.json', path.win32), false);
  assert.equal(isWithinRoot('C:/plugin/webview', 'C:/plugin/webview-old/a.json', path.win32), false);
});

test('revision polls read metadata without reading the document body', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-revision-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'note.md');
  await fs.writeFile(file, '# Note');
  const { id } = register(file);
  const reads = t.mock.method(fsSync, 'readFileSync');
  syncBuiltinESMExports();
  try {
    const first = documentRevision(id);
    assert.ok(first);
    assert.equal(documentRevision(id), first);
    await fs.writeFile(file, '# Updated note');
    assert.notEqual(documentRevision(id), first);
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 0);
    assert.equal(snapshot(id).content, '# Updated note');
    assert.equal(reads.mock.calls.filter(call => call.arguments[0] === file).length, 1);
  } finally {
    reads.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a failed atomic replace leaves the previous export intact', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-publish-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'generated');
  const target = path.join(dir, 'report.pdf');
  await fs.writeFile(input, 'new PDF');
  await fs.writeFile(target, 'original PDF');
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('replace failed'); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(publish(input, 'report.md', dir, 'pdf', true), /replace failed/);
    assert.equal(await fs.readFile(target, 'utf8'), 'original PDF');
    assert.deepEqual((await fs.readdir(dir)).sort(), ['generated', 'report.pdf']);
  } finally {
    rename.mock.restore();
    syncBuiltinESMExports();
  }
});

test('diagram worker cancels HTTP requests outside the packaged origin', async t => {
  const page = await browserPage(t);
  let forwarded = 0;
  // Intercept any fallthrough locally, even if the production route regresses.
  await page.context().route('**/*', route => {
    forwarded++;
    return route.fulfill({ body: 'unexpected' });
  });
  await routeDiagramAssets(page.context());
  await assert.rejects(page.goto('https://assets.example.test/chart.png'), /ERR_BLOCKED_BY_CLIENT/);
  assert.equal(forwarded, 0);
});

test('artifact discovery follows the requesting conversation or the originating view', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-context-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  await fs.mkdir(a);
  await fs.mkdir(b);
  await fs.writeFile(path.join(a, 'first.md'), '# First');
  await fs.writeFile(path.join(b, 'second.md'), '# Second');
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  async function preview(id: string, dir?: string) {
    const reply = await server.send('tools/call', {
      name: 'docu_preview', arguments: {},
      _meta: { 'antigravity.google/conversation_id': id, 'antigravity.google/artifacts_dir': dir },
    });
    return reply.result as { structuredContent: { doc: { id: string; name: string } | null }; _meta: Record<string, string> };
  }
  const first = await preview('first-session', a);
  assert.equal(first.structuredContent.doc?.name, 'first.md');
  const contextId = first._meta['docu-md/contextId'];
  await server.send('tools/call', { name: 'docu_app_rpc',
    arguments: { type: 'READ_DOC', docId: first.structuredContent.doc!.id, contextId, payload: { open: true } } });
  assert.equal((await preview('second-session')).structuredContent.doc, null);
  assert.equal((await preview('second-session', b)).structuredContent.doc?.name, 'second.md');
  assert.equal((await preview('first-session')).structuredContent.doc?.name, 'first.md');
  const list = async (id?: string) => {
    const reply = await server.send('tools/call', { name: 'docu_app_rpc',
      arguments: { type: 'LIST_DOCS', contextId: id } });
    return (reply.result as { structuredContent: { data: { docs: Array<{ name: string }> } } }).structuredContent.data.docs.map(doc => doc.name);
  };
  assert.deepEqual(await list(contextId), ['first.md']);
  assert.deepEqual(await list(), []);

  // Restart MCP server with the same state dir: existing viewContextId stays bound and artifacts never leak to global MRU.
  const stopped = once(server.child, 'exit');
  server.child.stdin.end();
  await stopped;

  const fakeHome = path.join(root, 'home');
  const brainArtifact = path.join(fakeHome, '.gemini', 'antigravity', 'brain', '12345678-aaaa-bbbb-cccc-1234567890ab', 'plan.md');
  await fs.mkdir(path.dirname(brainArtifact), { recursive: true });
  await fs.writeFile(brainArtifact, '# Brain Plan');
  const regularDoc = path.join(root, 'regular.md');
  await fs.writeFile(regularDoc, '# Regular');

  const restarted = startMcpServer(t, {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    DOCU_MD_STATE_DIR: path.join(root, 'state'),
  });
  await restarted.send('initialize', uiInit);
  const listAfterRestart = async (id?: string) => {
    const reply = await restarted.send('tools/call', {
      name: 'docu_app_rpc',
      arguments: { type: 'LIST_DOCS', contextId: id },
    });
    return (reply.result as { structuredContent: { data: { docs: Array<{ name: string }> } } }).structuredContent.data.docs.map(doc => doc.name);
  };
  // Pre-MCP installations stored artifacts in the shared history.
  const legacyHistory = path.join(root, 'state', 'mru', 'a'.repeat(64));
  await fs.writeFile(legacyHistory, brainArtifact);
  // Original session still sees its own artifact after restart.
  assert.deepEqual(await listAfterRestart(contextId), ['first.md']);
  // Opening an artifact with an empty/stale context must be rejected and never leak into global MRU.
  const staleOpen = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'OPEN_PATH', contextId: 'stale-invalid-context', payload: { path: path.join(a, 'first.md') } },
  })).result as { isError?: boolean };
  assert.equal(staleOpen.isError, true);
  // Unregistered ~/.gemini/*/brain/ artifacts are also rejected and stay out of global MRU.
  const brainOpen = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'OPEN_PATH', payload: { path: brainArtifact } },
  })).result as { isError?: boolean };
  assert.equal(brainOpen.isError, true);
  // Cross-session READ_DOC, CHECK_REV, and OPEN_RELATIVE cannot read another conversation's artifact by docId.
  const ownedList = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_DOCS', contextId },
  })).result as { structuredContent: { data: { docs: Array<{ id: string; name: string }> } } };
  const ownedArtifactId = ownedList.structuredContent.data.docs[0].id;
  const crossRead = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_DOC', docId: ownedArtifactId },
  })).result as { isError?: boolean };
  assert.equal(crossRead.isError, true);
  const crossRev = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'CHECK_REV', docId: ownedArtifactId },
  })).result as { structuredContent?: { data?: { rev: string | null } } };
  assert.equal(crossRev.structuredContent?.data?.rev, null);
  const crossRel = (await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'OPEN_RELATIVE', docId: ownedArtifactId, payload: { path: 'first.md' } },
  })).result as { isError?: boolean };
  assert.equal(crossRel.isError, true);
  assert.deepEqual(await listAfterRestart(), []);
  // Regular documents still enter global MRU as expected.
  await restarted.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'OPEN_PATH', payload: { path: regularDoc } },
  });
  assert.deepEqual(await listAfterRestart(), ['regular.md']);
  await restarted.send('tools/call', {
    name: 'docu_preview', arguments: { workspace_root: root },
  });
  await restarted.send('tools/call', {
    name: 'docu_app_rpc', arguments: { type: 'ADD_WATCH_DIR', payload: { path: b } },
  });
  // Only shared and owned files remain when workspace, watched roots and MRU overlap.
  assert.deepEqual(await listAfterRestart(), ['regular.md']);
  assert.deepEqual((await listAfterRestart(contextId)).sort(), ['first.md', 'regular.md']);
});

test('packaging, tool negotiation, security confinement, and headless exports', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-mcp-')));
  const state = path.join(root, 'state');
  const repo = path.join(root, 'repo');
  const docsDir = path.join(repo, 'docs', 'guides');
  const sharedImgDir = path.join(repo, 'docs', 'images');
  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  await fs.mkdir(docsDir, { recursive: true });
  await fs.mkdir(sharedImgDir, { recursive: true });
  await fs.copyFile('demo/icon48.png', path.join(sharedImgDir, 'shared.png'));
  await fs.copyFile('icons/icon128.png', path.join(docsDir, 'local.png'));
  await fs.writeFile(path.join(repo, '.env'), 'SECRET_KEY=do-not-leak\n');
  await fs.writeFile(path.join(repo, 'outside.key'), 'PRIVATE KEY');
  const guide = path.join(docsDir, 'guide.md');
  await fs.writeFile(guide, '# Export Guide\n\n![Local](./local.png)\n\n![Shared](../images/shared.png)\n\n$E = mc^2$\n');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // Sidecar directory must no longer be packaged.
  await assert.rejects(fs.access(path.join(plugin, 'sidecars')));

  const env = { ...process.env, DOCU_MD_STATE_DIR: state };

  // Non-UI client gets only model-visible tools (docu_preview, docu_export).
  const nonUi = startMcpServer(t, env);
  await nonUi.send('initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  const nonUiTools = ((await nonUi.send('tools/list')).result as { tools: Array<{ name: string }> }).tools.map(x => x.name);
  assert.deepEqual(nonUiTools.sort(), ['docu_export', 'docu_preview']);

  // UI-capable client gets full tool set with app-only visibility on internal tools.
  const ui = startMcpServer(t, env);
  const initRes = (await ui.send('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
  })).result as Record<string, unknown>;
  assert.deepEqual(initRes.capabilities, { tools: {}, resources: {} });

  const listedTools = ((await ui.send('tools/list')).result as {
    tools: Array<{ name: string; _meta?: { ui?: { resourceUri?: string; visibility?: string[] } } }>;
  }).tools;
  assert.deepEqual(listedTools.map(x => x.name).sort(), ['docu_app_rpc', 'docu_export', 'docu_file_viewer', 'docu_preview']);
  assert.equal(listedTools.find(x => x.name === 'docu_preview')!._meta?.ui?.resourceUri, 'ui://docu-md/aux.html');
  assert.deepEqual(listedTools.find(x => x.name === 'docu_file_viewer')!._meta?.ui?.visibility, ['app']);
  assert.deepEqual(listedTools.find(x => x.name === 'docu_app_rpc')!._meta?.ui?.visibility, ['app']);

  // Self-contained mobile-safe HTML shell (<1.5 MiB, well under Antigravity's 2 MiB remote proxy cap) with zero loopback server URLs and strict default CSP.
  const auxRes = ((await ui.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ mimeType: string; text: string; _meta?: { ui?: { csp?: unknown } } }>;
  }).contents[0];
  assert.equal(auxRes.mimeType, 'text/html;profile=mcp-app');
  assert.ok(Buffer.byteLength(auxRes.text, 'utf8') < 1.5 * 1024 * 1024);
  assert.equal(auxRes._meta?.ui?.csp, undefined, 'strict default CSP requires no csp overrides');
  assert.ok(!auxRes.text.includes('http://127.0.0.1'), 'no loopback URL in MCP App HTML');

  // Security checks on READ_ASSET, READ_ASSET_CHUNK, and READ_LOCAL_FILE.
  const badAsset = (await ui.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_ASSET', payload: { path: '../server.mjs' } },
  })).result as { isError?: boolean };
  assert.equal(badAsset.isError, true);

  const badAssetChunk = (await ui.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_ASSET_CHUNK', payload: { path: '../server.mjs', offset: 0 } },
  })).result as { isError?: boolean };
  assert.equal(badAssetChunk.isError, true);

  const previewRes = (await ui.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: guide },
  })).result as { structuredContent: { doc: { id: string } } };
  const docId = previewRes.structuredContent.doc.id;

  // Parent relative image inside repo root succeeds.
  const allowedImg = (await ui.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_LOCAL_FILE', docId, payload: { path: '../images/shared.png', binary: true } },
  })).result as { isError?: boolean; structuredContent?: { data?: string } };
  assert.ok(!allowedImg.isError && allowedImg.structuredContent?.data);

  // Hidden files (.env) and non-allowlisted extensions (.key) are rejected even inside repo root.
  const secretEnv = (await ui.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_LOCAL_FILE', docId, payload: { path: '../../.env' } },
  })).result as { isError?: boolean };
  assert.equal(secretEnv.isError, true);

  const secretKey = (await ui.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'READ_LOCAL_FILE', docId, payload: { path: '../../outside.key' } },
  })).result as { isError?: boolean };
  assert.equal(secretKey.isError, true);

  // Headless export does not block concurrent ping.
  const exportPromise = ui.send('tools/call', {
    name: 'docu_export',
    arguments: { file_path: guide, formats: ['docx', 'pdf'], theme: 'academic' },
  }, 120_000);
  const pingReply = await ui.send('ping');
  assert.deepEqual(pingReply.result, {});
  const exportResult = (await exportPromise).result as { isError?: boolean; content: Array<{ text: string }> };
  assert.ok(!exportResult.isError, exportResult.content?.[0]?.text);
  const exported = exportResult.content[0].text.split('\n');
  assert.equal(exported.length, 2);
  assert.ok(exported[0].endsWith('.docx') && exported[1].endsWith('.pdf'));
  assert.match(execFileSync('unzip', ['-p', exported[0], 'word/document.xml'], { encoding: 'utf8' }), /Export Guide/);
  const media = execFileSync('unzip', ['-Z1', exported[0]], { encoding: 'utf8' }).split('\n')
    .filter(name => name.startsWith('word/media/') && !name.endsWith('/'));
  const shared = await fs.readFile(path.join(sharedImgDir, 'shared.png'));
  const images = media.map(name => execFileSync('unzip', ['-p', exported[0], name]));
  assert.ok(images.some(bytes => bytes.equals(shared)));
  const local = await fs.readFile(path.join(docsDir, 'local.png'));
  assert.ok(images.some(bytes => bytes.equals(local)));
  assert.match(execFileSync('pdftotext', [exported[1], '-'], { encoding: 'utf8' }), /Export Guide/);
});

test('Single-file MCP App renders diagrams, relative assets, Artifacts, drawer, cold-start replay, AI actions, and opaque files under strict CSP', { timeout: 180000 }, async t => {
  const page = await browserPage(t, { width: 1100, height: 800 });
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-app-e2e-')));
  const state = path.join(root, 'state');
  const repo = path.join(root, 'my-repo');
  const artifactsDir = path.join(root, 'brain-conv-1');
  const extraFolder = path.join(root, 'extra-notes');

  await fs.mkdir(path.join(repo, '.git'), { recursive: true });
  await fs.mkdir(path.join(repo, 'docs', 'guides'), { recursive: true });
  await fs.mkdir(path.join(repo, 'docs', 'assets'), { recursive: true });
  await fs.mkdir(path.join(repo, '.github'), { recursive: true });
  await fs.mkdir(artifactsDir, { recursive: true });
  await fs.mkdir(extraFolder, { recursive: true });

  await fs.copyFile('demo/icon48.png', path.join(repo, 'docs', 'assets', 'pic.png'));
  // A valid 24-bit BMP whose single Base64 response would exceed 2 MiB.
  const bmp = Buffer.alloc(54 + 1024 * 512 * 3);
  for (let i = 54; i < bmp.length; i++) bmp[i] = i % 251;
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(54, 10);
  bmp.writeUInt32LE(40, 14);
  bmp.writeInt32LE(1024, 18);
  bmp.writeInt32LE(512, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(24, 28);
  await fs.writeFile(path.join(repo, 'docs', 'assets', 'large.bmp'), bmp);
  const reportFile = path.join(repo, 'docs', 'guides', 'Report.md');
  const pictures = Array.from({ length: 6 }, (_, i) => `![Pic${i}](../assets/pic.png)`).join('\n\n');
  await fs.writeFile(reportFile, [
    '# MCP App Report',
    '## Architecture',
    pictures,
    '![Large](../assets/large.bmp)',
    '$a^2 + b^2 = c^2$',
    '```mermaid\ngraph LR\n  Phone-->Mac\n```',
  ].join('\n\n'));
  await fs.writeFile(path.join(repo, '.github', 'CONTRIBUTING.md'), '# Contributing Guide');
  const artifactFile = path.join(artifactsDir, 'implementation_plan.md');
  await fs.writeFile(artifactFile, '# Conversation Plan\n\nArtifact body.');
  await fs.writeFile(path.join(extraFolder, 'Scratch.md'), '# Scratch Pad');

  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const env = { ...process.env, DOCU_MD_STATE_DIR: state };
  let server = startMcpServer(t, env);
  await server.send('initialize', uiInit);

  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const fileHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/file.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  // Trigger docu_preview with Antigravity _meta carrying artifacts_dir & conversation_id + temporary theme.
  const previewMeta = {
    'antigravity.google/conversation_id': 'conv-e2e-1234',
    'antigravity.google/artifacts_dir': artifactsDir,
  };
  const previewResult = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: reportFile, theme: 'academic' },
    _meta: previewMeta,
  })).result as { structuredContent: { doc: { id: string; name: string; uri: string }; theme: string } };

  // Simulate trajectory replay after server restart with a stale doc.id (only doc.uri stays valid!).
  const replayedToolResult = {
    ...previewResult,
    structuredContent: {
      ...previewResult.structuredContent,
      doc: { ...previewResult.structuredContent.doc, id: 'stale-id-from-previous-process' },
    },
  };

  let inFlight = 0;
  let peakCalls = 0;
  const openedDocuments: string[] = [];
  let pdfTheme: unknown;
  let rejectNextMessage = true;
  const hostEvents: Array<{ method: string; params: unknown }> = [];

  const MOBILE_PROXY_LIMIT = 2 * 1024 * 1024;
  let maxRpcResponseBytes = 0;

  await page.exposeFunction('__mcpCallTool', async (name: string, args: unknown) => {
    inFlight++;
    peakCalls = Math.max(peakCalls, inFlight);
    try {
      if (inFlight > 4) return { isError: true, content: [{ type: 'text', text: 'Host concurrency limit (max 4)' }] };
      const result = (await server.send('tools/call', { name, arguments: args })).result;
      const call = args as { type: string; docId: string; payload: Record<string, unknown> };
      if (call.type === 'EXPORT_PDF') pdfTheme = call.payload.theme;
      if (call.type === 'READ_DOC') openedDocuments.push(call.docId);
      const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
      maxRpcResponseBytes = Math.max(maxRpcResponseBytes, bytes);
      if (bytes >= MOBILE_PROXY_LIMIT) {
        return { isError: true, content: [{ type: 'text', text: `Upstream proxy limit exceeded (${bytes} bytes)` }] };
      }
      return result;
    } finally { inFlight--; }
  });
  await page.exposeFunction('__recordHostEvent', (method: string, params: unknown) => {
    hostEvents.push({ method, params });
    if (method === 'ui/message' && rejectNextMessage) {
      rejectNextMessage = false;
      return { isError: true };
    }
    return {};
  });

  await mountAux(page, auxHtml, replayedToolResult);

  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'MCP App Report', exact: true }).waitFor({ timeout: 25000 });
  await frame.locator('.katex').first().waitFor({ timeout: 15000 });
  // Mermaid diagram rendered via Mac-side Playwright diagram worker (zero client-side 12MB worker).
  await frame.locator('[data-plugin-type="mermaid"] img').first().waitFor({ timeout: 45000 });

  const appFrame = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(appFrame, `() => {
    const pictures = [...document.querySelectorAll('img[alt^=Pic]')];
    return pictures.length === 6 && pictures.every(img => img.naturalWidth === 48 && img.naturalHeight === 48);
  }`, 15000);
  await waitFor(appFrame, `() => {
    const image = document.querySelector('img[alt="Large"]');
    return image?.naturalWidth === 1024 && image.naturalHeight === 512;
  }`, 15000);
  const largeSrc = await frame.locator('img[alt="Large"]').getAttribute('src');
  assert.ok(Buffer.from(largeSrc!.split(',')[1], 'base64').equals(bmp), 'all image chunks reassemble in order');
  assert.deepEqual(openedDocuments, [previewResult.structuredContent.doc.id]);
  assert.ok(peakCalls <= 4, `peak simultaneous tools/call was ${peakCalls} (Antigravity host limit is 4)`);
  assert.ok(maxRpcResponseBytes < MOBILE_PROXY_LIMIT, `max RPC response was ${maxRpcResponseBytes} bytes`);

  // Temporary preview theme ('academic') must NOT overwrite persisted settings.json default!
  const savedSettings = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
  assert.notEqual(savedSettings?.markdownViewerSettings?.themeId, 'academic');

  // Collapsible drawer opens automatically on wide viewport and lists Artifacts + Workspace (.github included!).
  await frame.locator('#doc-drawer').waitFor({ state: 'visible' });
  await frame.locator('#drawer-list [role="option"][data-doc-name="implementation_plan.md"]').waitFor({ timeout: 5000 });
  await frame.locator('#drawer-list [role="option"][data-doc-name="CONTRIBUTING.md"]').waitFor({ timeout: 5000 });

  // Add a watched folder via More menu -> #folder button and verify discovery.
  await frame.locator('#more-btn').click();
  await frame.locator('#folder').click();
  await frame.locator('#path').fill(extraFolder);
  await frame.locator('#submit-path').click();
  await frame.locator('#drawer-list [role="option"][data-doc-name="Scratch.md"]').waitFor({ timeout: 5000 });

  await frame.locator('#export').click();
  await frame.getByRole('menuitem', { name: 'Print to PDF', exact: true }).click();
  await frame.locator('#status button').filter({ hasText: 'Report.pdf' }).waitFor();
  assert.equal(pdfTheme, 'academic');
  assert.match(execFileSync('pdftotext', [path.join(path.dirname(reportFile), 'Report.pdf'), '-'], { encoding: 'utf8' }), /MCP App Report/);
  const settingsAfterPdf = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8').catch(() => '{}'));
  assert.notEqual(settingsAfterPdf.markdownViewerSettings?.themeId, 'academic');

  // Zoom controls work.
  await frame.locator('#zoom-in').click();
  assert.equal(await frame.locator('#zoom-reset').innerText(), '110%');
  await frame.locator('#zoom-reset').click();
  assert.equal(await frame.locator('#zoom-reset').innerText(), '100%');

  // AI collaboration actions (updateModelContext & sendMessage).
  await frame.locator('#cite').click();
  await waitFor(appFrame, `() => document.querySelector('#status')?.textContent?.includes('Attached')`, 5000);
  await frame.locator('#ask').click();
  await frame.locator('#ask-input').fill('Please tighten the intro');
  await frame.locator('#ask-submit').click();
  await frame.locator('#status').filter({ hasText: 'declined' }).waitFor();
  assert.equal(await frame.locator('#ask-input').inputValue(), 'Please tighten the intro');
  assert.equal(await frame.locator('#ask-form').isVisible(), true);
  await frame.locator('#ask-submit').click();
  await waitFor(appFrame, `() => document.querySelector('#status')?.textContent?.includes('Sent')`, 5000);
  assert.equal(await frame.locator('#ask-form').isHidden(), true);
  assert.ok(hostEvents.some(e => e.method === 'ui/update-model-context'));
  assert.ok(hostEvents.some(e => e.method === 'ui/message'));

  // Keep the same iframe and reconnect its RPC transport to a new process.
  const oldServer = server;
  const restarted = startMcpServer(t, env);
  await restarted.send('initialize', uiInit);
  server = restarted;
  const exited = once(oldServer.child, 'exit');
  oldServer.child.stdin.end();
  await exited;
  await fs.writeFile(reportFile, '# Updated after restart');
  await frame.getByRole('heading', { name: 'Updated after restart', exact: true }).waitFor({ timeout: 15000 });
  await fs.writeFile(reportFile, '# Second live edit');
  await frame.getByRole('heading', { name: 'Second live edit', exact: true }).waitFor({ timeout: 15000 });

  const historyFile = path.join(root, 'history.md');
  await fs.writeFile(historyFile, '# Reopened from history');
  await evalJs(page, `doc => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result',
    params: { content: [], structuredContent: { mode: 'aux_pane', doc } }
  }, '*')`, { id: 'previous-process', uri: pathToFileURL(historyFile).href, name: 'history.md' });
  await frame.getByRole('heading', { name: 'Reopened from history', exact: true }).waitFor();

  // Test file mode (opaque antigravity-file:// with relative image warning + TOC).
  await page.setViewportSize({ width: 390, height: 844 });
  const opaqueBlob = Buffer.from('# Opaque File View\n\n## Details\n\n![Missing](./local.png)\n', 'utf8').toString('base64');
  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="app2" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, blob }) => {
    const iframe = document.getElementById('app2');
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
            hostInfo: { name: 'antigravity-test', version: '1.0.0' },
            hostContext: { theme: 'light' },
            hostCapabilities: { serverTools: {} },
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-input',
          params: { arguments: { file: { name: 'Notes.md', resourceUri: 'antigravity-file://uuid-123/Notes.md' } } },
        }, '*');
      } else if (msg.method === 'resources/read') {
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: { contents: [{ uri: msg.params.uri, mimeType: 'application/octet-stream', blob }] },
        }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, { html: withHostCsp(fileHtml), blob: opaqueBlob });

  const fileFrame = page.frameLocator('#app2');
  await fileFrame.getByRole('heading', { name: 'Opaque File View', exact: true }).waitFor({ timeout: 20000 });
  assert.equal(await fileFrame.locator('#file-title').innerText(), 'Notes.md');
  await fileFrame.locator('#status').filter({ hasText: 'Relative images' }).waitFor({ timeout: 5000 });
  // Global/no-conversation capabilities hide cite/ask/source buttons.
  assert.equal(await fileFrame.locator('#cite').isHidden(), true);
  assert.equal(await fileFrame.locator('#ask').isHidden(), true);
  await fileFrame.locator('#toc').click();
  await fileFrame.locator('.vscode-toc-drawer').waitFor({ state: 'visible' });
  assert.match(await fileFrame.locator('.vscode-toc-drawer').innerText(), /Details/);
});

test('visible pane follows atomic saves, folder membership and the last document', { timeout: 60000 }, async t => {
  const page = await browserPage(t);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-live-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'docs');
  await fs.mkdir(folder);
  const file = path.join(folder, 'Example.md');
  const body = ['# Example', '![Local](./diagram%2050%2523.png?v=2#preview)', ...Array.from({ length: 80 }, (_, i) => 'Paragraph ' + i), 'Before update'].join('\n\n');
  await fs.copyFile('demo/icon48.png', path.join(folder, 'diagram 50%23.png'));
  await fs.writeFile(file, body);
  const state = path.join(root, 'state');
  // Detect even short-lived CLI processes while exercising the in-pane exporters.
  const spawnLog = path.join(root, 'spawn.log');
  const probe = path.join(root, 'record-spawn.cjs');
  await fs.writeFile(probe, `
    const { ChildProcess } = require('node:child_process');
    const { appendFileSync } = require('node:fs');
    const spawn = ChildProcess.prototype.spawn;
    ChildProcess.prototype.spawn = function(options) {
      appendFileSync(process.env.DOCU_TEST_SPAWN_LOG, options.file + '\\n');
      return spawn.call(this, options);
    };
  `);
  const server = startMcpServer(t, {
    ...process.env, DOCU_MD_STATE_DIR: state, DOCU_TEST_SPAWN_LOG: spawnLog,
    NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require ' + JSON.stringify(probe)].filter(Boolean).join(' '),
  });
  await server.send('initialize', uiInit);
  const preview = await server.send('tools/call', { name: 'docu_preview', arguments: { file_path: file, workspace_root: folder } });
  const html = (await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as { contents: { text: string }[] };
  const calls: Array<{ type: string; payload: Record<string, unknown> }> = [];
  await page.exposeFunction('__mcpCallTool', async (name: string, args: typeof calls[number]) => {
    calls.push(args);
    return (await server.send('tools/call', { name, arguments: args })).result;
  });
  await mountAux(page, html.contents[0].text, preview.result);
  const frame = page.frameLocator('#app');
  const content = frame.locator('#markdown-content');
  await content.getByRole('heading', { name: 'Example' }).waitFor();
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  await t.test('atomic save reaches the DOM within 300 ms and preserves scroll', async () => {
    // The heading appears before READ_LOCAL_IMAGE_CHUNK completes. Establish
    // the initial layout before measuring the effect of the document update.
    const localImageReady = `() => {
      const img = document.querySelector('#markdown-content img[alt="Local"]');
      return img?.complete && img.naturalWidth === 48 && img.getBoundingClientRect().height > 0;
    }`;
    await waitFor(appFrame, localImageReady, 5000);
    const scroll = await evalJs<number>(appFrame, `() => {
      const wrapper = document.querySelector('#markdown-wrapper');
      wrapper.scrollTop = 450;
      const content = document.querySelector('#markdown-content');
      const observer = new MutationObserver(() => {
        if (content.textContent.includes('After update')) {
          content.dataset.updatedAt = String(Date.now());
          observer.disconnect();
        }
      });
      observer.observe(content, { childList: true, subtree: true, characterData: true });
      return wrapper.scrollTop;
    }`);
    assert.ok(scroll > 0);
    const lists = () => calls.filter(call => call.type === 'LIST_DOCS').length;
    const before = lists();
    await fs.writeFile(file + '.tmp', body.replace('Before update', 'After update'));
    const start = Date.now();
    await fs.rename(file + '.tmp', file);
    await waitFor(appFrame, "() => document.querySelector('#markdown-content').dataset.updatedAt", 5000);
    const latency = Number(await content.getAttribute('data-updated-at')) - start;
    t.diagnostic('Atomic save to DOM: ' + latency + ' ms');
    assert.ok(latency < 300, 'Atomic save took ' + latency + ' ms');
    assert.equal(lists(), before);
    assert.equal(await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop), scroll);
    await waitFor(appFrame, localImageReady, 5000);
    assert.equal(await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop), scroll);
  });

  await t.test('panel exports preserve content, local images, and overwrite in place by default', async () => {
    const png = await fs.readFile(path.join(folder, 'diagram 50%23.png'));
    const start = calls.length;
    for (const format of ['docx', 'epub', 'html']) {
      for (const pass of [1, 2]) {
        const name = 'Example.' + format;
        await frame.locator('#export').click();
        await frame.getByRole('menuitem', { name: 'Export to ' + format.toUpperCase(), exact: true }).click();
        await frame.locator('#status button').filter({ hasText: name }).waitFor();
        const output = path.join(folder, name);
        const duplicate = path.join(folder, 'Example (1).' + format);
        assert.equal(fsSync.existsSync(duplicate), false, `default overwrite must not create ${duplicate}`);
        if (pass === 2) {
          if (format === 'html') {
            const html = await fs.readFile(output, 'utf8');
            assert.match(html, /After update/);
            assert.ok(html.includes('data:image/png;base64,' + png.toString('base64')));
            continue;
          }
          const entries = execFileSync('unzip', ['-Z1', output], { encoding: 'utf8' }).split('\n');
          const read = (entry: string) => execFileSync('unzip', ['-p', output, entry], { maxBuffer: 8 * 1024 * 1024 });
          const chapters = format === 'docx' ? ['word/document.xml'] : entries.filter(entry => entry.endsWith('.xhtml'));
          assert.ok(chapters.some(entry => read(entry).includes('After update')));
          assert.ok(entries.filter(entry => entry.endsWith('.png')).some(entry => read(entry).equals(png)));
          if (format === 'epub') {
            assert.equal(read('mimetype').toString(), 'application/epub+zip');
            assert.match(read('OEBPS/style.css').toString(), /data:font\/woff2;base64,/);
          }
        }
      }
    }
    assert.equal(fsSync.existsSync(spawnLog), false, 'in-pane export started a child process');
    assert.equal(calls.slice(start).filter(call => call.type === 'SAVE_EXPORT').length, 6);
  });

  const added = path.join(folder, 'Added.md');
  await fs.writeFile(added, '# Added');
  await frame.locator('#drawer-list [data-doc-name="Added.md"]').waitFor();
  await fs.rename(file, path.join(folder, 'Renamed.md'));
  await frame.locator('#drawer-list [data-doc-name="Example.md"]').waitFor({ state: 'detached' });
  await frame.locator('#drawer-list [data-doc-name="Renamed.md"]').waitFor();
  await fs.unlink(added);
  await fs.unlink(path.join(folder, 'Renamed.md'));
  await waitFor(appFrame, "() => document.querySelector('#export').disabled && !document.querySelector('#markdown-content').textContent.trim()");
  assert.equal(await frame.locator('#drawer-list [role="option"]').count(), 0);
  await fs.writeFile(added, '# Added again');
  await content.getByRole('heading', { name: 'Added again' }).waitFor();
});

test('Slidev presentations render with themes and diagrams under strict CSP without unsafe-eval', { timeout: 120000 }, async t => {
  const page = await browserPage(t, { width: 1100, height: 800 });
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-slidev-e2e-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const slidesFile = path.join(root, 'deck.slides.md');
  const plainFile = path.join(root, 'notes.md');
  await fs.writeFile(slidesFile, [
    '---',
    'theme: seriph',
    'title: Strict CSP Deck',
    '---',
    '',
    '# Slide One Title',
    '',
    'Hello from Slidev!',
    '',
    '---',
    '',
    '# Architecture Slide',
    '',
    '```mermaid',
    'graph LR',
    '  Slide-->Worker',
    '```',
  ].join('\n'));
  await fs.writeFile(plainFile, '# Back To Markdown\n\nPlain body.');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const previewResult = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: slidesFile },
  })).result;

  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  const MOBILE_PROXY_LIMIT = 2 * 1024 * 1024;
  let maxSlidevRpcBytes = 0;
  await page.exposeFunction('__mcpCallTool', async (name: string, args: unknown) => {
    const result = (await server.send('tools/call', { name, arguments: args })).result;
    const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
    maxSlidevRpcBytes = Math.max(maxSlidevRpcBytes, bytes);
    if (bytes >= MOBILE_PROXY_LIMIT) {
      return { isError: true, content: [{ type: 'text', text: `Upstream proxy limit exceeded (${bytes} bytes)` }] };
    }
    return result;
  });

  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="app" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, toolResult }) => {
    const iframe = document.getElementById('app');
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
            hostInfo: { name: 'antigravity-test', version: '1.0.0' },
            hostContext: { theme: 'light' },
            hostCapabilities: { serverTools: {} },
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        iframe.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments);
        iframe.contentWindow.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, { html: withHostCsp(auxHtml), toolResult: previewResult });

  const slidevFrame = page.frameLocator('#app').frameLocator('#slidev-frame');
  await slidevFrame.getByRole('heading', { name: 'Slide One Title', exact: true }).waitFor({ timeout: 20000 });
  await slidevFrame.locator('.slidev-diagram img[src^="data:image/png;base64,"]').first().waitFor({ timeout: 45000 });

  const nested = page.frames().find(f => f.parentFrame() && f.parentFrame() !== page.mainFrame())!;
  const storage = await evalJs(nested, `() => {
    if (!Object.getOwnPropertyDescriptor(window, 'localStorage')?.value) throw new Error('Expected opaque-origin storage fallback');
    localStorage.setItem('same-key', 'local');
    sessionStorage.setItem('same-key', 'session');
    const values = [localStorage.getItem('same-key'), sessionStorage.getItem('same-key')];
    sessionStorage.clear();
    return [...values, localStorage.getItem('same-key'), sessionStorage.getItem('same-key')];
  }`);
  assert.deepEqual(storage, ['local', 'session', 'local', null]);
  const slidevState = await evalJs<{ hasThemeStyle: boolean; layoutCount: number }>(nested, `() => ({
    hasThemeStyle: Boolean(document.querySelector('style[data-slidev-theme="active"]')),
    layoutCount: document.querySelectorAll('.slidev-layout').length,
  })`);
  assert.equal(slidevState.hasThemeStyle, true, 'Slidev theme should load under strict CSP without unsafe-eval');
  assert.equal(slidevState.layoutCount, 2);
  assert.ok(maxSlidevRpcBytes < MOBILE_PROXY_LIMIT, `Slidev RPC response exceeded 2 MiB: ${maxSlidevRpcBytes} bytes`);
  assert.deepEqual(pageErrors, []);

  // Switching from Slidev to a regular Markdown file exits Slidev cleanly.
  const plainPreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: plainFile },
  })).result;
  await evalJs(page, `toolResult => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult
  }, '*')`, plainPreview);
  await page.frameLocator('#app').getByRole('heading', { name: 'Back To Markdown', exact: true }).waitFor({ timeout: 15000 });
});

test('panel preserves scroll on same-doc re-preview and watch expiry, skips preset preload, and renders Mermaid in-webview', { timeout: 120000 }, async t => {
  const page = await browserPage(t, { width: 1100, height: 800 });
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-smooth-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const docFile = path.join(root, 'LongReport.md');
  const body = [
    '# Long Report',
    '```mermaid\ngraph LR\n  Start["Start<br/>here"]-->Finish\n```',
    ...Array.from({ length: 70 }, (_, i) => `Paragraph ${i} with enough content to scroll.`),
    'Marker before edit',
  ].join('\n\n');
  await fs.writeFile(docFile, body);

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const preview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: docFile, theme: 'academic' },
  })).result;

  const rpcLog: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let simulateExpiredNextWait = false;
  let hostEvents: Array<{ method: string; params: unknown }> = [];
  await page.exposeFunction('__mcpCallTool', async (name: string, args: { type: string; docId: string; payload: Record<string, unknown> }) => {
    rpcLog.push({ type: args.type, payload: args.payload || {} });
    if (args.type === 'WAIT_FOR_CHANGE' && simulateExpiredNextWait) {
      simulateExpiredNextWait = false;
      // Simulate server returning expired watch (>30s hidden) while file rev is unchanged.
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { data: { rev: args.payload?.rev ?? null, listChanged: true, expired: true } },
      };
    }
    return (await server.send('tools/call', { name, arguments: args })).result;
  });
  await page.exposeFunction('__recordHostEvent', (method: string, params: unknown) => {
    hostEvents.push({ method, params });
    return {};
  });

  await mountAux(page, auxHtml, preview);
  const frame = page.frameLocator('#app');
  await frame.getByRole('heading', { name: 'Long Report', exact: true }).waitFor({ timeout: 20000 });
  await frame.locator('[data-plugin-type="mermaid"] img').first().waitFor({ timeout: 20000 });
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  const mermaidConfig = await evalJs(appFrame, `() => window.mermaid.mermaidAPI.getConfig().securityLevel`);
  assert.equal(mermaidConfig, 'strict');
  await waitFor(appFrame, `() => document.querySelector('[data-plugin-type="mermaid"] img')?.naturalWidth > 0`);

  // 1. Zero eager preset fetches (no 34-request queue jam), BOOT merged startup, zero server RENDER_DIAGRAM for Mermaid.
  const presetFetches = rpcLog.filter(r =>
    r.type === 'READ_ASSET_CHUNK' && String(r.payload.path || '').includes('themes/presets/'),
  );
  assert.equal(presetFetches.length, 0, 'startup must not preload 34 theme presets');
  assert.ok(rpcLog.some(r => r.type === 'BOOT'), 'startup should use merged BOOT RPC');
  assert.equal(
    rpcLog.filter(r => r.type === 'RENDER_DIAGRAM').length,
    0,
    'Mermaid should render in-webview without server RENDER_DIAGRAM RPC',
  );
  const startupRpcCount = rpcLog.filter(r => r.type !== 'WAIT_FOR_CHANGE').length;
  t.diagnostic(`Cold-start non-watch RPCs (including viewer.css/js + mermaid.min.js chunks): ${startupRpcCount}`);

  // 2. Scroll down and verify same-document docu_preview updates in place without resetting scroll.
  const scroll = await evalJs<number>(appFrame, `() => {
    const wrapper = document.querySelector('#markdown-wrapper');
    wrapper.scrollTop = 520;
    return wrapper.scrollTop;
  }`);
  assert.ok(scroll >= 400);
  await fs.writeFile(docFile, body.replace('Marker before edit', 'Marker after agent edit'));
  const rePreview = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: docFile, theme: 'academic' },
  })).result;
  await evalJs(page, `toolResult => document.getElementById('app').contentWindow.postMessage({
    jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: toolResult
  }, '*')`, rePreview);
  await waitFor(appFrame, "() => document.querySelector('#markdown-content').textContent.includes('Marker after agent edit')", 10000);
  assert.equal(
    await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop),
    scroll,
    'same-doc re-preview must preserve scrollTop',
  );

  // 3. Simulate watch expiry after >30s hidden: must rebuild watch without reopening or resetting scroll.
  const readsBeforeExpiry = rpcLog.filter(r => r.type === 'READ_DOC').length;
  simulateExpiredNextWait = true;
  await waitFor(appFrame, `() => true`, 1000);
  // Wait for at least one tree/list rebuild triggered by the simulated watch expiry.
  const hasListRefresh = () => rpcLog.some(r => r.type === 'LIST_ROOTS' || r.type === 'LIST_DOCS');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !hasListRefresh()) {
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(hasListRefresh(), 'expired watch should silently rebuild watch');
  assert.equal(
    rpcLog.filter(r => r.type === 'READ_DOC').length,
    readsBeforeExpiry,
    'unchanged file on watch expiry must not re-read or reopen document',
  );
  assert.equal(
    await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop),
    scroll,
    'watch expiry must preserve scrollTop',
  );

  // 4. Cite includes user-selected excerpt when text is highlighted.
  await evalJs(appFrame, `() => {
    const h1 = document.querySelector('#markdown-content h1');
    const range = document.createRange();
    range.selectNodeContents(h1);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }`);
  await frame.locator('#cite').click();
  await waitFor(appFrame, `() => document.querySelector('#status')?.textContent?.includes('Attached')`, 5000);
  const citeEvent = hostEvents.find(e => e.method === 'ui/update-model-context');
  assert.ok(JSON.stringify(citeEvent?.params || '').includes('Long Report'), 'cite should include selected excerpt');
});

test('agent contract: optional file_path, overwrite default, trimmed theme schema, and shared-browser batch export', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-contract-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const docFile = path.join(root, 'Spec.md');
  await fs.writeFile(docFile, '# Architecture Spec\n\n```mermaid\ngraph TD\n  A-->B\n```\n\nBody text.\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);
  const listedTools = ((await server.send('tools/list')).result as {
    tools: Array<{ name: string; inputSchema: { required?: string[]; properties?: Record<string, { enum?: unknown }> } }>;
  }).tools;

  // 1. Trimmed theme schema (no 34-entry inline enum) and optional file_path on docu_export.
  const previewTool = listedTools.find(x => x.name === 'docu_preview')!;
  const exportTool = listedTools.find(x => x.name === 'docu_export')!;
  assert.equal(previewTool.inputSchema.properties?.theme?.enum, undefined, 'theme enum should be trimmed from schema');
  assert.equal(exportTool.inputSchema.properties?.theme?.enum, undefined, 'theme enum should be trimmed from schema');
  assert.ok(!(exportTool.inputSchema.required || []).includes('file_path'), 'docu_export file_path should be optional');

  // 2. Preview sets active document for session; docu_export with omitted file_path exports it in a single shared-browser batch.
  const convMeta = { 'antigravity.google/conversation_id': 'conv-contract-1' };
  const previewRes = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: docFile },
    _meta: convMeta,
  })).result as { structuredContent?: { effectiveTheme?: string; doc?: { uri: string } } };
  assert.equal(previewRes.structuredContent?.effectiveTheme, 'default');

  const t0 = Date.now();
  const batchRes = (await server.send('tools/call', {
    name: 'docu_export',
    arguments: { formats: ['docx', 'pdf', 'html'], theme: 'academic' },
    _meta: convMeta,
  }, 120_000)).result as {
    isError?: boolean;
    content: Array<{ text: string }>;
    structuredContent?: { source: string; theme: string; overwrite: boolean; totalMs: number; results: Array<{ format: string; path: string }> };
  };
  const batchMs = Date.now() - t0;
  t.diagnostic(`Shared-browser docx+pdf+html export took ${batchMs} ms`);
  assert.ok(!batchRes.isError, batchRes.content?.[0]?.text);
  assert.equal(batchRes.structuredContent?.source, docFile);
  assert.equal(batchRes.structuredContent?.theme, 'academic');
  assert.equal(batchRes.structuredContent?.overwrite, true);
  assert.equal(batchRes.structuredContent?.results.length, 3);
  const firstPaths = batchRes.content[0].text.split('\n');
  assert.equal(firstPaths.length, 3);
  assert.ok(firstPaths[0].endsWith('Spec.docx') && firstPaths[1].endsWith('Spec.pdf') && firstPaths[2].endsWith('Spec.html'));

  const otherSession = (await server.send('tools/call', {
    name: 'docu_export', arguments: { formats: ['html'] },
    _meta: { 'antigravity.google/conversation_id': 'no-preview-yet' },
  })).result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(otherSession.isError, true);
  assert.match(otherSession.content[0].text, /pass file_path/);

  const otherFile = path.join(root, 'other.md');
  await fs.writeFile(otherFile, '# Other');
  const explicit = (await server.send('tools/call', {
    name: 'docu_export', arguments: { file_path: otherFile, formats: ['html'] }, _meta: convMeta,
  })).result as { structuredContent: { source: string } };
  assert.equal(explicit.structuredContent.source, otherFile);

  // 3. Re-exporting with default overwrite=true replaces Spec.html in place (no Spec (1).html).
  const secondHtml = (await server.send('tools/call', {
    name: 'docu_export',
    arguments: { formats: ['html'] },
    _meta: convMeta,
  })).result as { isError?: boolean; content: Array<{ text: string }> };
  assert.ok(!secondHtml.isError);
  assert.equal(secondHtml.content[0].text, path.join(root, 'Spec.html'));

  // 4. Explicit overwrite=false creates numbered copy Spec (1).html.
  const numberedHtml = (await server.send('tools/call', {
    name: 'docu_export',
    arguments: { formats: ['html'], overwrite: false },
    _meta: convMeta,
  })).result as { isError?: boolean; content: Array<{ text: string }> };
  assert.ok(!numberedHtml.isError);
  assert.equal(numberedHtml.content[0].text, path.join(root, 'Spec (1).html'));
});

test('Workbench Stages 1-3: deep git LIST_TREE, compact folders, breadcrumbs, state restore, fuzzy/keyboard nav, modified dot, and opaque file upgrade', { timeout: 120000 }, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-wb-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  const proj = path.join(root, 'proj');
  const guideDir = path.join(proj, 'docs', 'guide');
  const imgDir = path.join(proj, 'docs', 'images');
  await fs.mkdir(guideDir, { recursive: true });
  await fs.mkdir(imgDir, { recursive: true });
  await fs.copyFile('demo/icon48.png', path.join(imgDir, 'badge.png'));

  const installFile = path.join(guideDir, 'install.md');
  const designFile = path.join(guideDir, 'design.md');
  const readmeFile = path.join(proj, 'README.md');
  const archive = path.join(proj, 'archive');
  await fs.mkdir(archive);
  await fs.writeFile(path.join(archive, 'old.md'), '# Old');
  await fs.writeFile(installFile, [
    '# Install Guide',
    '![Badge](../images/badge.png)',
    ...Array.from({ length: 65 }, (_, i) => `Install paragraph ${i} with enough lines to scroll cleanly.`),
    'End of install guide.',
  ].join('\n\n'));
  await fs.writeFile(designFile, '# Architecture Design\n\nDesign details here.\n');
  await fs.writeFile(readmeFile, '# Project Readme\n\nSee [install](./docs/guide/install.md).\n');

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: state });
  await server.send('initialize', uiInit);

  // Stage 1 acceptance: unregistered LIST_TREE is rejected, while registered git repo LIST_TREE returns deep nested files (>3 levels)!
  const repoPath = await fs.realpath(process.cwd());
  const unregisteredTreeRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_TREE', payload: { root: repoPath, limit: 5000 } },
  })).result as { isError?: boolean };
  assert.equal(unregisteredTreeRes.isError, true, 'LIST_TREE must reject unregistered roots');
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'ADD_WATCH_DIR', payload: { path: repoPath } },
  });
  const gitTreeRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_TREE', payload: { root: repoPath, limit: 5000 } },
  })).result as { isError?: boolean; structuredContent?: { data?: { files: Array<{ rel: string }>; total: number } } };
  assert.ok(!gitTreeRes.isError);
  const repoFiles = gitTreeRes.structuredContent?.data?.files || [];
  assert.ok(
    repoFiles.some(f => f.rel === 'test/fixtures/book-nested/chapters/reference/06-identity.md'),
    `LIST_TREE on git repo should include 4-level deep file (got ${repoFiles.length} files)`,
  );
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'REMOVE_WATCH_DIR', payload: { path: repoPath } },
  });

  // Register our test project folder and open README.md.
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'ADD_WATCH_DIR', payload: { path: proj } },
  });
  const previewReadme = (await server.send('tools/call', {
    name: 'docu_preview',
    arguments: { file_path: readmeFile, workspace_root: proj },
  })).result;

  const auxHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/aux.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;
  const fileHtml = ((await server.send('resources/read', { uri: 'ui://docu-md/file.html' })).result as {
    contents: Array<{ text: string }>;
  }).contents[0].text;

  const page = await browserPage(t, { width: 1200, height: 800 });
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const rpcLog: Array<{ type: string; payload: Record<string, unknown> }> = [];
  let releaseTree!: () => void;
  const treeGate = new Promise<void>(resolve => { releaseTree = resolve; });
  await page.exposeFunction('__mcpCallTool', async (name: string, args: { type: string; docId: string; payload: Record<string, unknown> }) => {
    rpcLog.push({ type: args.type, payload: args.payload || {} });
    if (args.type === 'LIST_TREE') await treeGate;
    return (await server.send('tools/call', { name, arguments: args })).result;
  });
  await page.exposeFunction('__recordHostEvent', () => ({}));

  await mountAux(page, auxHtml, previewReadme);
  const frame = page.frameLocator('#app');
  try {
    await frame.getByRole('heading', { name: 'Project Readme', exact: true }).waitFor({ timeout: 20000 });
  } finally {
    releaseTree();
  }
  const appFrame = page.frames().find(f => f !== page.mainFrame())!;

  // Stage 1: Compact folder "docs/guide" is displayed cleanly!
  await frame.locator('.tree-folder', { hasText: 'docs/guide' }).waitFor({ timeout: 5000 });

  // Stage 1: Clicking a non-diagram file renders fast (< 300ms) without LIST_DOCS/LIST_ROOTS.
  const listCallsBefore = rpcLog.filter(r => r.type === 'LIST_DOCS' || r.type === 'LIST_ROOTS').length;
  const clickT0 = Date.now();
  await frame.locator('#drawer-list [role="option"][data-doc-name="install.md"]').click();
  await frame.getByRole('heading', { name: 'Install Guide', exact: true }).waitFor({ timeout: 5000 });
  const switchMs = Date.now() - clickT0;
  t.diagnostic(`Direct file-tree click switch took ${switchMs} ms`);
  assert.ok(switchMs < 300, `Tree switch took ${switchMs} ms`);
  assert.equal(
    rpcLog.filter(r => r.type === 'LIST_DOCS' || r.type === 'LIST_ROOTS').length,
    listCallsBefore,
    'direct tree click must not trigger full rescan',
  );

  // Stage 2: Breadcrumbs show root / docs / guide / install.md!
  const crumbText = await frame.locator('#breadcrumbs').innerText();
  assert.ok(crumbText.includes('docs') && crumbText.includes('guide') && crumbText.includes('install.md'), `Unexpected breadcrumbs: ${crumbText}`);

  // Stage 2: Scroll install.md, switch to README.md, switch back to install.md -> scroll line restored!
  await evalJs(appFrame, `() => {
    const w = document.querySelector('#markdown-wrapper');
    w.scrollTop = 650;
    w.dispatchEvent(new Event('scroll'));
  }`);
  await new Promise(r => setTimeout(r, 400));
  await frame.locator('#drawer-list [role="option"][data-doc-name="README.md"]').click();
  await frame.getByRole('heading', { name: 'Project Readme', exact: true }).waitFor({ timeout: 5000 });
  await frame.locator('#drawer-list [role="option"][data-doc-name="install.md"]').click();
  await frame.getByRole('heading', { name: 'Install Guide', exact: true }).waitFor({ timeout: 5000 });
  await waitFor(appFrame, '() => document.querySelector("#markdown-wrapper").scrollTop > 100', 5000);

  // Stage 2: Agent creates a new file -> appears in tree within 2s via per-root LIST_TREE, without re-reading install.md.
  const readsBeforeNew = rpcLog.filter(r => r.type === 'READ_DOC').length;
  const freshFile = path.join(guideDir, 'changelog.md');
  await fs.writeFile(freshFile, '# Changelog\n\nInitial release.\n');
  await frame.locator('#drawer-list [role="option"][data-doc-name="changelog.md"]').waitFor({ timeout: 2000 });
  assert.equal(
    rpcLog.filter(r => r.type === 'READ_DOC').length,
    readsBeforeNew,
    'adding another file must not re-read active document',
  );

  // Stage 3: Editing a non-active file lights up .tree-mod-dot, and opening it clears the dot.
  await fs.writeFile(designFile, '# Architecture Design\n\nUpdated by agent!\n');
  await frame.locator('#drawer-list [role="option"][data-doc-name="design.md"] .tree-mod-dot').waitFor({ timeout: 5000 });

  // Stage 3: Fuzzy filter "dsgn" hits design.md and pressing Enter opens it without mouse!
  const filter = frame.locator('#drawer-filter');
  await filter.fill('dsgn');
  await frame.locator('#drawer-list [role="option"][data-doc-name="design.md"]').waitFor({ timeout: 5000 });
  await filter.press('Enter');
  await frame.getByRole('heading', { name: 'Architecture Design', exact: true }).waitFor({ timeout: 5000 });
  await filter.press('Escape');
  assert.equal(await filter.inputValue(), '');
  assert.equal(await frame.locator('#drawer-list [role="option"][data-doc-name="design.md"] .tree-mod-dot').count(), 0);

  // Persist a collapsed sibling and make another file newer than the last preview.
  await frame.locator('.tree-folder', { hasText: 'archive' }).click();
  await waitFor(appFrame, `() => !document.querySelector('.tree-file[data-doc-name="old.md"]')`);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const saved = JSON.parse(await fs.readFile(path.join(state, 'settings.json'), 'utf8'));
    if (saved.docu_tree_expanded?.[proj] && !saved.docu_tree_expanded[proj].includes('archive')) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  await fs.writeFile(readmeFile, '# More recently modified');
  const globalResult = (await server.send('tools/call', { name: 'docu_preview', arguments: {} })).result;
  assert.equal((globalResult as { structuredContent: { doc: { name: string } } }).structuredContent.doc.name, 'design.md');
  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="global-app" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, globalResult }) => {
    const iframe = document.getElementById('global-app');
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
            hostInfo: { name: 'antigravity-global', version: '1.0.0' },
            hostContext: { theme: 'light' },
            hostCapabilities: { serverTools: {} },
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        iframe.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: globalResult }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, { html: withHostCsp(auxHtml), globalResult });
  const globalFrame = page.frameLocator('#global-app');
  await globalFrame.getByRole('heading', { name: 'Architecture Design', exact: true }).waitFor({ timeout: 20000 });
  await globalFrame.locator('.tree-folder', { hasText: 'archive' }).waitFor();
  assert.equal(await globalFrame.locator('.tree-file[data-doc-name="old.md"]').count(), 0);
  await globalFrame.locator('#doc-drawer').waitFor({ state: 'visible' });
  await globalFrame.locator('#more-btn').click();
  assert.equal(await globalFrame.locator('#copy-path').isVisible(), true, 'Global view should show Copy Path in More menu');

  // Stage 3: Opaque file mode two-tier trust — zero-click relative image + confirmation bar -> Confirm & Link binds workbench!
  const installContent = await fs.readFile(installFile, 'utf8');
  const opaqueBlob = Buffer.from(installContent, 'utf8').toString('base64');
  const opaqueFileArg = { name: 'install.md', resourceUri: 'antigravity-file://opaque-99/install.md' };
  const opaqueFileResult = (await server.send('tools/call', {
    name: 'docu_file_viewer',
    arguments: { file: opaqueFileArg },
  })).result;
  await page.setContent(`<!doctype html><html><body style="margin:0;height:100vh"><iframe id="file-app" style="width:100%;height:100%;border:0"></iframe></body></html>`);
  await evalJs(page, `({ html, blob, fileArg, fileResult }) => {
    const iframe = document.getElementById('file-app');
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
            hostInfo: { name: 'antigravity-file', version: '1.0.0' },
            hostContext: { theme: 'light' },
            hostCapabilities: { serverTools: {} },
          },
        }, '*');
      } else if (msg.method === 'ui/notifications/initialized') {
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-input',
          params: { arguments: { file: fileArg } },
        }, '*');
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: fileResult,
        }, '*');
      } else if (msg.method === 'resources/read') {
        iframe.contentWindow.postMessage({
          jsonrpc: '2.0',
          id: msg.id,
          result: { contents: [{ uri: msg.params.uri, mimeType: 'application/octet-stream', blob }] },
        }, '*');
      } else if (msg.method === 'tools/call') {
        const result = await window.__mcpCallTool(msg.params.name, msg.params.arguments);
        iframe.contentWindow?.postMessage({ jsonrpc: '2.0', id: msg.id, result }, '*');
      }
    });
    iframe.srcdoc = html;
  }`, { html: withHostCsp(fileHtml), blob: opaqueBlob, fileArg: opaqueFileArg, fileResult: opaqueFileResult });
  const fFrame = page.frameLocator('#file-app');
  await fFrame.getByRole('heading', { name: 'Install Guide', exact: true }).waitFor({ timeout: 20000 });
  const fileSubFrame = page.frames().find(f => f !== page.mainFrame())!;
  await waitFor(fileSubFrame, `() => {
    const img = document.querySelector('img[alt="Badge"]');
    return img && img.naturalWidth === 48 && img.naturalHeight === 48;
  }`, 15000);
  await fFrame.locator('#opaque-confirm-bar').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal((await fFrame.locator('#status').innerText()).trim(), '', 'Two-tier opaque view suppresses degraded image banner');
  await fFrame.locator('#opaque-confirm-btn').click();
  await fFrame.locator('#opaque-confirm-bar').waitFor({ state: 'hidden', timeout: 10000 });
  await fFrame.locator('#drawer-toggle').waitFor({ state: 'visible', timeout: 10000 });
  assert.equal(await fFrame.locator('#doc-drawer').isHidden(), true, 'Confirm & Link keeps drawer collapsed until opened');
  await fFrame.locator('#drawer-toggle').click();
  await fFrame.locator('#doc-drawer').waitFor({ state: 'visible', timeout: 5000 });
  await page.close();
  assert.deepEqual(pageErrors, []);
});

test('tree RPCs bound responses and enumerate every indexed file and exact match', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-tree-pages-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  let maxPageBytes = 0;
  let bootBytes = 0;
  async function rpc<T>(type: string, payload: Record<string, unknown>) {
    const reply = await server.send('tools/call', { name: 'docu_app_rpc', arguments: { type, payload } });
    const result = reply.result as { isError?: boolean; content: Array<{ text: string }>; structuredContent: { data: T } };
    assert.ok(!result.isError, result.content[0].text);
    const bytes = Buffer.byteLength(JSON.stringify(reply));
    if (type === 'BOOT') bootBytes = bytes;
    if (type === 'LIST_TREE') maxPageBytes = Math.max(maxPageBytes, bytes);
    assert.ok(bytes < 2 * 1024 * 1024, type + ' exceeds mobile response limit');
    return result.structuredContent.data;
  }
  const project = path.join(root, 'project');
  await fs.mkdir(project);
  const sections = Array.from({ length: 8 }, (_, i) => path.join(project, 'section-' + i));
  for (const section of sections) {
    await fs.mkdir(section);
    await rpc('ADD_WATCH_DIR', { path: section });
  }
  const count = 5001;
  for (let start = 0; start < count; start += 100) {
    await Promise.all(Array.from({ length: Math.min(100, count - start) }, (_, i) =>
      fs.writeFile(path.join(sections[(start + i) % sections.length], 'implementation-notes-'.repeat(7) + (start + i) + '.md'), '')));
  }
  for (let i = 0; i < 31; i++) {
    const sub = path.join(project, String(i).padStart(2, '0'));
    await fs.mkdir(sub);
    await fs.writeFile(path.join(sub, 'README.md'), i === 0 || i === 30 ? 'exact' : 'different');
  }
  await rpc('ADD_WATCH_DIR', { path: project });
  const boot = await rpc<{ workbench: { roots: unknown[]; watchId: string }; tree?: { pages?: unknown }; listing?: unknown }>(
    'BOOT', { mode: 'aux_pane', watch: true },
  );
  assert.equal(boot.workbench.roots.length, 10);
  assert.ok(!boot.tree?.pages && !boot.listing, 'BOOT must not embed file listings');

  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page: { files: Array<{ uri: string }>; cursor?: string; total: number } =
      await rpc('LIST_TREE', { root: project, limit: 5000, cursor, watchId: boot.workbench.watchId });
    assert.equal(page.total, count + 31);
    assert.ok(page.files.length > 0);
    for (const file of page.files) {
      assert.ok(!seen.has(file.uri));
      seen.add(file.uri);
    }
    cursor = page.cursor;
  } while (cursor);
  assert.equal(seen.size, count + 31);
  const result = await rpc<{ complete: boolean; matches: Array<{ uri: string }> }>('MATCH_OPAQUE_FILE', { name: 'README.md', content: 'exact' });
  assert.equal(result.complete, true);
  t.diagnostic(`BOOT ${bootBytes} bytes, largest tree page ${maxPageBytes} bytes`);
  assert.deepEqual(result.matches.map(m => m.uri).sort(), ['00', '30'].map(dir => pathToFileURL(path.join(project, dir, 'README.md')).href));
});

test('safeFilename blocks traversal and reserved names, git LIST_TREE blocks symlink escapes, and ViewWatch throttles unavailable refreshes', async t => {
  assert.equal(safeFilename('..', 'document.md'), 'document.md');
  assert.equal(safeFilename('.', 'document.md'), 'document.md');
  assert.equal(safeFilename('foo/..', 'document.md'), 'document.md');
  assert.equal(safeFilename('CON.md', 'document.md'), 'document.md');
  assert.equal(safeFilename('nul', 'document.md'), 'document.md');
  assert.equal(safeFilename('Report.pdf', 'document.md'), 'Report.pdf');

  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-p0-sec-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const outsideFile = path.join(root, 'secret.md');
  await fs.writeFile(outsideFile, '# Secret Outside');
  const gitRepo = path.join(root, 'repo');
  await fs.mkdir(gitRepo);
  execFileSync('git', ['init', '-q'], { cwd: gitRepo });
  await fs.writeFile(path.join(gitRepo, 'inside.md'), '# Inside');
  await fs.symlink(outsideFile, path.join(gitRepo, 'escape.md'));

  const server = startMcpServer(t, { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state') });
  await server.send('initialize', uiInit);
  await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'ADD_WATCH_DIR', payload: { path: gitRepo } },
  });
  const treeRes = (await server.send('tools/call', {
    name: 'docu_app_rpc',
    arguments: { type: 'LIST_TREE', payload: { root: gitRepo } },
  })).result as { isError?: boolean; structuredContent: { data: { files: Array<{ rel: string }> } } };
  assert.ok(!treeRes.isError);
  assert.deepEqual(treeRes.structuredContent.data.files.map(f => f.rel), ['inside.md']);

  // ViewWatch unavailable fallback must throttle instead of returning listChanged: true on every poll.
  const watchInstance = new ViewWatch({ waitMs: 25, unavailableRefreshMs: 5000 });
  t.after(() => watchInstance.close());
  // Trigger unavailable via ENOTDIR (watching a path under a regular file).
  watchInstance.observe(path.join(outsideFile, 'child'), () => true, 'r1');
  const firstPoll = await watchInstance.wait('', null);
  const secondPoll = await watchInstance.wait('', null);
  assert.equal(firstPoll.listChanged, true);
  assert.equal(secondPoll.listChanged, false);
});
