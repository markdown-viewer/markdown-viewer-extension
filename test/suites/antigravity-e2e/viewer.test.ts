import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { evalJs, installPageDiagnostics, waitFor } from '../../helpers/page-driver';
import { chromium } from 'playwright-core';

const plugin = path.resolve('dist/antigravity');
const viewer = path.join(plugin, 'sidecars/viewer/main.mjs');
const mcp = path.join(plugin, 'mcp/server.mjs');

function mcpRequest(env: NodeJS.ProcessEnv, name: string, args: object, checkPing = false) {
  const batch = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    { id: 2, method: 'tools/list' }, { id: 3, method: 'tools/call', params: { name, arguments: args } }];
  if (checkPing) batch.push({ id: 4, method: 'ping' });
  const input = batch.map(req => JSON.stringify({ ...req, jsonrpc: '2.0' })).join('\n') + '\n';
  const replies = execFileSync(process.execPath, [mcp], { input, encoding: 'utf8', env, timeout: 90000 }).trim().split('\n').map(line => JSON.parse(line));
  if (checkPing) assert.deepEqual(replies.map(msg => msg.id), [1, 2, 4, 3], 'ping replies before export completion');
  return replies.sort((a,b) => a.id - b.id).map(msg => msg.result);
}

async function startViewer(env: NodeJS.ProcessEnv, args: string[] = []) {
  const server = spawn(process.execPath, [...args, viewer, '--standalone'], {
    env, stdio: ['ignore', 'pipe', 'inherit'],
  });
  const stopped = once(server, 'exit');
  const first = await createInterface({ input: server.stdout })[Symbol.asyncIterator]().next();
  const origin = String(first.value);
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  return { origin, async stop() { server.kill(); await stopped; } };
}

async function browserPage(t: TestContext) {
  const executablePath = process.env.MV_CHROME_EXECUTABLE || process.env.DOCUMD_CHROME_PATH;
  const browser = await chromium.launch(executablePath ? { executablePath } : { channel: 'chrome' });
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1200, height: 800 } });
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

test('built auxiliary pane, document changes and exports', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-test-'));
  const cleanups: (() => Promise<unknown>)[] = [() => fs.rm(root, { recursive: true, force: true })];
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const state = path.join(root, 'state');
  const conv = '12345678-abcd';
  const docDir = path.join(root, 'app/brain', conv);
  const file = path.join(docDir, 'Example.md');
  const imageDir = path.join(docDir, 'assets');
  await fs.mkdir(imageDir, { recursive: true });
  await fs.copyFile('demo/icon48.png', path.join(imageDir, 'diagram 50%23.png'));
  const body = ['# Example', '![Local](./assets/diagram%2050%2523.png?v=2#preview)', '[Related](Related%20notes.md#details)', '$x^2$', '```mermaid\ngraph LR\n A-->B\n```',
    ...Array.from({ length: 80 }, (_, i) => 'Paragraph ' + i), 'Before update'].join('\n\n');
  const env = { ...process.env, DOCU_MD_STATE_DIR: state,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(root, 'app/sidecar_data/docu-md/viewer/data') };
  // For the pane's in-process exports, even a short-lived child must be detected.
  const log = path.join(root, 'children');
  const probe = path.join(root, 'child-probe.cjs');
  await fs.writeFile(probe, `const cp = require('node:child_process'), fs = require('node:fs');
const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function(options) {
  fs.appendFileSync(process.env.DOCU_TEST_CHILDREN, options.file + "\\n");
  return spawn.call(this, options);
};`);
  const { origin, stop } = await startViewer({ ...env, DOCU_TEST_CHILDREN: log }, ['--require', probe]);
  cleanups.push(stop);
  const page = await browserPage(t);
  const errors: string[] = [];
  await page.addInitScript(`document.addEventListener('securitypolicyviolation', e => {
    (window.cspViolations ||= []).push(e.effectiveDirective);
  });`);
  page.on('pageerror', error => errors.push(String(error)));
  let bundles = 0;
  page.on('request', req => { if (req.url().endsWith('/webview/bundle.js')) bundles++; });
  await page.route(origin + '/fixture', route => route.fulfill({ contentType: 'text/html',
    body: '<iframe style="width:0;height:0;border:0" src="/?conversationId=' + conv + '"></iframe>' }));
  await page.goto(origin + '/fixture');
  const frame = page.frames().find(f => f.url().includes('conversationId='))!;
  await frame.waitForFunction('document.readyState === "complete" && innerWidth === 0 && innerHeight === 0');
  assert.equal(bundles, 0);
  await evalJs(page, "() => { const el = document.querySelector('iframe'); el.style.width = '1120px'; el.style.height = '720px'; }");
  await frame.waitForFunction("document.querySelector('#status').textContent && document.querySelector('#export').disabled");
  // The renderer publishes the PNG before its asynchronous cache write finishes.
  const [cacheWrite] = await Promise.all([
    page.waitForResponse(response => {
      if (response.url() !== origin + '/api/rpc' || response.request().method() !== 'POST') return false;
      const { type, payload } = response.request().postDataJSON();
      return type === 'CACHE_OPERATION' && payload.operation === 'set' && payload.dataType === 'MERMAID_PNG';
    }),
    fs.writeFile(file, body),
    frame.locator('#markdown-content h1').waitFor({ timeout: 5000 }),
  ]);
  assert.equal(cacheWrite.ok(), true);
  assert.equal(bundles, 1);
  assert.equal(await frame.locator('#markdown-content h1').innerText(), 'Example');
  await frame.waitForFunction('document.querySelector("img[alt=Local]")?.naturalWidth > 0');
  assert.equal(new URL(await evalJs<string>(frame, '() => document.querySelector("img[alt=Local]").src')).hash, '#preview');
  const sourceImage = await fs.readFile(path.join(imageDir, 'diagram 50%23.png'));
  await frame.locator('img[alt=Local]').click({ button: 'right' });
  await frame.getByText('Save Image As', { exact: false }).last().click();
  await frame.locator('#status button').waitFor();
  const savedImage = await frame.locator('#status button').innerText();
  assert.equal(path.dirname(savedImage), await fs.realpath(docDir));
  assert.equal(path.basename(savedImage), 'diagram 50%23.png');
  assert.deepEqual((await fs.readFile(savedImage)).subarray(0, 8), sourceImage.subarray(0, 8));
  await frame.locator('.katex').first().waitFor();
  await frame.waitForFunction('document.querySelector("[data-plugin-type=mermaid] img")?.naturalWidth > 0');
  const cached = await fs.readdir(path.join(state, 'cache'));
  const diagrams = await Promise.all(cached.map(async name => JSON.parse(await fs.readFile(path.join(state, 'cache', name), 'utf8'))));
  assert.ok(diagrams.some(result => /<svg[\s>]/.test(result.svg) && result.svg.includes('</svg>')), 'Mermaid generated SVG');
  const id = await frame.locator('#documents').inputValue();
  await fs.symlink(path.join(root, 'outside.png'), path.join(imageDir, 'link.png'));
  await fs.copyFile('demo/icon48.png', path.join(root, 'outside.png'));
  for (const rel of ['../../outside.png', './assets/link.png']) {
    const denied = await fetch(origin + '/api/doc-asset?' + new URLSearchParams({ docId: id, rel }));
    assert.ok([403,404].includes(denied.status));
  }
  await t.test('atomic save updates the DOM within 300 ms and preserves scroll', async () => {
    await evalJs(frame, "() => document.querySelector('#markdown-wrapper').scrollTop = 450");
    const scroll = await evalJs<number>(frame, "() => document.querySelector('#markdown-wrapper').scrollTop");
    assert.ok(scroll > 0);
    // Timestamp the DOM mutation in the page, independently of Playwright polling.
    await evalJs(frame, `() => {
      const content = document.querySelector('#markdown-content');
      const observer = new MutationObserver(() => {
        if (!content.textContent?.includes('After update')) return;
        content.dataset.updatedAt = String(Date.now());
        observer.disconnect();
      });
      observer.observe(content, { childList: true, characterData: true, subtree: true });
    }`);
    let contextRescans = 0;
    const onRequest = (req: { url: () => string }) => {
      if (new URL(req.url()).pathname === '/api/context') contextRescans++;
    };
    page.on('request', onRequest);
    try {
      await fs.writeFile(file + '.tmp', body.replace('Before update', 'After update'));
      const start = Date.now();
      await fs.rename(file + '.tmp', file);
      await frame.waitForFunction("document.querySelector('#markdown-content').dataset.updatedAt");
      const latency = Number(await frame.locator('#markdown-content').getAttribute('data-updated-at')) - start;
      t.diagnostic('Atomic save to DOM: ' + latency + ' ms');
      assert.ok(latency < 300, 'Atomic save reached DOM in ' + latency + ' ms');
      assert.equal(contextRescans, 0, 'atomic save should not trigger a context directory rescan');
      assert.equal(await evalJs<number>(frame, "() => document.querySelector('#markdown-wrapper').scrollTop"), scroll);
    } finally {
      page.off('request', onRequest);
    }
  });

  await t.test('in-pane document exports and duplicate filenames', async () => {
    for (const suffix of ['', ' (1)']) {
      await frame.locator('#export').click();
      await frame.getByRole('menuitem', { name: 'Export to DOCX', exact: true }).click();
      const output = path.join(docDir, 'Example' + suffix + '.docx');
      await frame.locator('#status button').filter({ hasText: path.basename(output) }).waitFor();
      const bytes = await fs.readFile(output);
      assert.equal(bytes.subarray(0,2).toString(), 'PK');
      assert.match(execFileSync('unzip', ['-p', output, 'word/document.xml'], { encoding: 'utf8' }), /After update/);
      const media = execFileSync('unzip', ['-Z1', output], { encoding: 'utf8' }).split('\n')
        .filter(name => name.startsWith('word/media/') && name.endsWith('.png'));
      assert.ok(media.some(name => execFileSync('unzip', ['-p', output, name]).equals(sourceImage)), 'DOCX embeds the local PNG');
    }
    for (const format of ['HTML', 'EPUB']) {
      await frame.locator('#export').click();
      await frame.getByRole('menuitem', { name: 'Export to ' + format, exact: true }).click();
      const name = 'Example.' + format.toLowerCase();
      await frame.locator('#status button').filter({ hasText: name }).waitFor();
      const output = path.join(docDir, name);
      if (format === 'HTML') {
        const html = await fs.readFile(output, 'utf8');
        assert.match(html, /After update/);
        assert.match(html, /data:image\/png;base64,/);
      } else {
        assert.equal(execFileSync('unzip', ['-p', output, 'mimetype'], { encoding: 'utf8' }), 'application/epub+zip');
      }
    }
    assert.equal(await fs.stat(log).catch(() => null), null, 'webview export started a child process');
  });

  await frame.locator('#settings').click();
  await waitFor(frame, "() => document.querySelector('[data-setting=theme]')?.querySelector('option[value=dracula]') != null");
  await frame.locator('#settings').click();
  await fs.writeFile(path.join(docDir, 'Related notes.md'), '# Related notes\n\n' + 'Paragraph\n\n'.repeat(70) + '## Details');
  await frame.getByRole('link', { name: 'Related' }).click();
  await frame.getByRole('heading', { name: 'Related notes', exact: true }).waitFor();
  await frame.waitForFunction("document.querySelector('#markdown-wrapper').scrollTop > 0");
  // A clean development build can omit the optional Slidev shell.
  let shellRequests = 0;
  await page.route('**/webview/slidev-shell-inline.html', route => {
    shellRequests++;
    return route.fulfill({ status: 404 });
  });
  const slides = path.join(root, 'Talk.slides.md');
  await fs.writeFile(slides, '# Slide without shell');
  await frame.locator('#open').click();
  await frame.locator('#path').fill(slides);
  await frame.locator('#submit-path').click();
  await frame.getByRole('heading', { name: 'Slide without shell', exact: true }).waitFor();
  assert.equal(shellRequests, 1);
  if (await fs.stat(path.join(plugin, 'sidecars/viewer/webview/slidev-shell-inline.html')).catch(() => null)) {
    await page.unroute('**/webview/slidev-shell-inline.html');
    await fs.writeFile(slides, '# Slide with shell');
    await frame.frameLocator('#slidev-frame').getByRole('heading', { name: 'Slide with shell', exact: true }).first().waitFor();
  }
  assert.deepEqual(await evalJs(frame, '() => window.cspViolations || []'), []);
  const policy = await frame.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
  assert.match(policy || '', /script-src 'nonce-[^']+'/);
  assert.doesNotMatch(policy || '', /script-src[^;]*'unsafe-inline'/);
  const other = path.join(root, 'Pinned.md');
  await fs.writeFile(other, '# Pinned document');
  const themeWrite = page.waitForResponse(response => {
    if (response.url() !== origin + '/api/rpc' || response.request().method() !== 'POST') return false;
    const { type, payload } = response.request().postDataJSON();
    return type === 'SAVE_SETTING' && payload.key === 'themeId' && payload.value === 'academic';
  });
  const [init, list, pin] = mcpRequest(env, 'docu_pin_preview', { file_path: pathToFileURL(other).href, theme: 'academic', conversation_id: conv });
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), ['docu_export', 'docu_pin_preview']);
  assert.match(pin.content[0].text, /sidecar:\/\/docu-md\/viewer\//);
  await frame.getByRole('heading', { name: 'Pinned document', exact: true }).waitFor();
  const settingsFile = path.join(state, 'settings.json');
  assert.equal((await themeWrite).ok(), true);
  assert.equal(await evalJs(frame, "() => window.platform.settings.get('themeId')"), 'academic');
  assert.equal(JSON.parse(await fs.readFile(settingsFile, 'utf8')).markdownViewerSettings.themeId, 'academic');
  const folder = path.join(root, 'watched');
  await fs.mkdir(path.join(folder, 'one', 'two'), { recursive: true });
  await fs.writeFile(path.join(folder, 'one', 'Watched.md'), '# Watched');
  await fs.writeFile(path.join(folder, 'one', 'two', 'Deep.md'), '# Too deep');
  await fs.writeFile(path.join(folder, '.Hidden.md'), '# Hidden');
  await frame.locator('#folder').click();
  await frame.locator('#path').fill(folder);
  await frame.locator('#submit-path').click();
  await frame.waitForFunction("Array.from(document.querySelector('#documents').options).some(o => o.text === 'Watched.md')");
  await evalJs(frame, `async () => {
    await Promise.all([
      window.platform.settings.set('firstLineIndent', 0),
      window.platform.settings.set('tableLayout', 'left'),
    ]);
  }`);
  const stored = JSON.parse(await fs.readFile(settingsFile, 'utf8')).markdownViewerSettings;
  assert.equal(stored.firstLineIndent, 0);
  assert.equal(stored.tableLayout, 'left');
  const listed = await frame.locator('#documents option').allTextContents();
  assert.ok(!listed.includes('Deep.md') && !listed.includes('.Hidden.md'));
  assert.equal(mcpRequest(env, 'docu_pin_preview', { file_path: [other] })[2].isError, true);
  assert.equal(mcpRequest(env, 'docu_export', { file_path: other, formats: null })[2].isError, true);
  const exported = mcpRequest(env, 'docu_export', { file_path: other, formats: ['pdf'], output_dir: root }, true)[2];
  assert.ok(!exported.isError, exported.content[0].text);
  assert.equal((await fs.readFile(path.join(root, 'Pinned.pdf'))).subarray(0,4).toString(), '%PDF');
  const diagram = path.join(root, 'Flow.mmd');
  await fs.writeFile(diagram, 'graph LR\n A-->B');
  const diagramExport = mcpRequest(env, 'docu_export', { file_path: diagram, formats: ['html'] })[2];
  assert.ok(!diagramExport.isError, diagramExport.content[0].text);
  assert.match(await fs.readFile(path.join(root, 'Flow.html'), 'utf8'), /data:image\/png;base64,/);
  if (process.platform !== 'win32') {
    assert.equal((await fs.stat(state)).mode & 0o777, 0o700);
    const shared = path.join(root, 'shared');
    await fs.mkdir(shared);
    await fs.chmod(shared, 0o755);
    assert.throws(() => execFileSync(process.execPath, [mcp], {
      input: '', env: { ...env, DOCU_MD_STATE_DIR: shared }, stdio: ['pipe','pipe','pipe'],
    }), /requires a private directory/);
    assert.equal((await fs.stat(shared)).mode & 0o777, 0o755);
  }
  assert.deepEqual(errors, []);
});

test('headless exports preserve Markdown structure and saved layout', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-export-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const state = path.join(root, 'state');
  await fs.mkdir(state, { mode: 0o700 });
  await fs.writeFile(path.join(state, 'settings.json'), JSON.stringify({
    markdownViewerSettings: { frontmatterDisplay: 'table', firstLineIndent: 0, tableLayout: 'left' },
  }));
  const file = path.join(root, 'Paper.markdown');
  await fs.writeFile(file, '---\nproject: LayoutProof\n---\n\n# Review Heading\n\nA **bold phrase**.');
  const [, , reply] = mcpRequest({ ...process.env, DOCU_MD_STATE_DIR: state }, 'docu_export',
    { file_path: file, formats: ['html', 'epub', 'docx', 'pdf'] });
  assert.ok(!reply.isError, reply.content[0].text);
  const html = await fs.readFile(path.join(root, 'Paper.html'), 'utf8');
  assert.ok(/<h1\b[^>]*>Review Heading<\/h1>/.test(html), 'HTML contains the rendered heading');
  assert.ok(html.includes('<strong>bold phrase</strong>'), 'HTML preserves emphasis');
  assert.match(html, /LayoutProof/);
  const epub = path.join(root, 'Paper.epub');
  const chapter = execFileSync('unzip', ['-Z1', epub], { encoding: 'utf8' }).split('\n').find(n => /\/00-.*\.xhtml$/.test(n));
  assert.ok(chapter);
  assert.match(execFileSync('unzip', ['-p', epub, chapter], { encoding: 'utf8' }), /<h1\b[^>]*>Review Heading<\/h1>/);
  const xml = execFileSync('unzip', ['-p', path.join(root, 'Paper.docx'), 'word/document.xml'], { encoding: 'utf8' });
  assert.match(xml, /<w:t[^>]*>Review Heading<\/w:t>/);
  const pdf = execFileSync('pdftotext', [path.join(root, 'Paper.pdf'), '-'], { encoding: 'utf8' });
  assert.match(pdf, /Review Heading/);
  assert.doesNotMatch(pdf, /# Review Heading|\*\*bold phrase\*\*/);
});

test('visible pane reconnects after sidecar restart and watches newly created artifact directories', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-restart-'));
  const conv = '12345678-abcd';
  const data = path.join(root, 'app');
  await fs.mkdir(data);
  const env = { ...process.env, DOCU_MD_STATE_DIR: path.join(root, 'state'),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(data, 'sidecar_data/docu-md/viewer/data') };
  const original = await startViewer(env);
  let backend = original;
  t.after(async () => { await backend.stop(); await fs.rm(root, { recursive: true, force: true }); });
  const page = await browserPage(t);
  // Keep the host page alive while the SDK's backend process changes.
  await page.route('**/api/**', async route => {
    if (backend === original) return route.continue();
    const request = route.request();
    const url = new URL(request.url());
    try {
      const response = await route.fetch({ url: backend.origin + url.pathname + url.search,
        headers: { ...request.headers(), host: new URL(backend.origin).host, origin: backend.origin } });
      await route.fulfill({ response });
    } catch { await route.abort().catch(() => {}); }
  });
  await page.goto(original.origin + '/?conversationId=' + conv);
  await waitFor(page, "() => document.querySelector('#status').textContent && document.querySelector('#export').disabled");
  const folder = path.join(data, 'brain', conv);
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'First.md'), '# First');
  await page.getByRole('heading', { name: 'First', exact: true }).waitFor({ timeout: 5000 });
  const id = await page.locator('#documents').inputValue();
  await fs.writeFile(path.join(folder, 'Second.md'), '# Second');
  await waitFor(page, "() => document.querySelector('#documents').options.length === 2", 5000);
  backend = await startViewer(env);
  await original.stop();
  await waitFor(page, `() => {
    const menu = document.querySelector('#documents');
    return menu.value && menu.value !== ${JSON.stringify(id)} && menu.selectedOptions[0].text === 'First.md';
  }`, 10000);
  await fs.writeFile(path.join(folder, 'First.md'), '# Reconnected');
  await page.getByRole('heading', { name: 'Reconnected', exact: true }).waitFor();
});

test('pane sessions honor early SDK cancellation and directory changes in another pane', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docu-md-watch-')));
  const conv = '12345678-abcd';
  const artifactDir = path.join(root, 'app/brain', conv);
  await fs.mkdir(artifactDir, { recursive: true });
  const { origin, stop } = await startViewer({
    ...process.env,
    DOCU_MD_STATE_DIR: path.join(root, 'state'),
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: path.join(root, 'app/sidecar_data/docu-md/viewer/data'),
  });
  t.after(async () => { await stop(); await fs.rm(root, { recursive: true, force: true }); });
  async function rpc(type: string, payload = {}) {
    const res = await fetch(origin + '/api/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, payload }) });
    assert.equal(res.status, 200);
    return res.json();
  }
  const access = await rpc('CONTEXT_ACCESS');
  const context = () => fetch(origin + '/api/context?' + new URLSearchParams({ access, conversationId: conv }));
  await (await context()).json();
  const watch = (watchId: string) => fetch(origin + '/api/watch?' + new URLSearchParams({ access, watchId }),
    { signal: AbortSignal.timeout(3000) });
  await rpc('CANCEL_WATCH', { access, watchId: '1' });
  assert.equal((await (await watch('1')).json()).contextChanged, false);

  const folder = path.join(root, 'watched');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'New.md'), '# New');
  await rpc('ADD_WATCH_DIR', { path: folder });
  assert.equal((await (await watch('2')).json()).contextChanged, true);
  const listed = await (await context()).json();
  assert.deepEqual(listed.docs.map(d => d.name), ['New.md']);
  // Opening an already-listed document updates MRU without triggering a spurious rescan.
  const opened = await (await fetch(origin + '/api/document?' + new URLSearchParams({ docId: listed.docs[0].id, open: '1' }))).json();
  const settle = await (await fetch(origin + '/api/watch?' + new URLSearchParams({
    access, watchId: '3', docId: listed.docs[0].id, rev: opened.rev, waitMs: '150',
  }), { signal: AbortSignal.timeout(3000) })).json();
  assert.equal(settle.contextChanged, false);
  // Adding the conversation artifact directory to watchDirs must preserve depth-2 observation.
  await rpc('ADD_WATCH_DIR', { path: artifactDir });
  assert.equal((await (await watch('4')).json()).contextChanged, true);
  await (await context()).json();
  const nestedWatch = watch('5');
  await fs.mkdir(path.join(artifactDir, 'nested'));
  await fs.writeFile(path.join(artifactDir, 'nested', 'missed.md'), '# Nested');
  assert.equal((await (await nestedWatch).json()).contextChanged, true);
  assert.ok((await (await context()).json()).docs.some(d => d.name === 'missed.md'));
  await rpc('CLOSE_CONTEXT', { access });
  assert.equal((await watch('6')).status, 409);
});
