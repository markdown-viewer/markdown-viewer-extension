import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const plugin = path.resolve('dist/antigravity');
const viewer = path.join(plugin, 'sidecars/viewer/main.mjs');
const mcp = path.join(plugin, 'mcp/server.mjs');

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
  const requests = (name: string, args: object, checkPing = false) => {
    const batch = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } },
      { id: 2, method: 'tools/list' }, { id: 3, method: 'tools/call', params: { name, arguments: args } }];
    if (checkPing) batch.push({ id: 4, method: 'ping' });
    const input = batch.map(req => JSON.stringify({ ...req, jsonrpc: '2.0' })).join('\n') + '\n';
    const replies = execFileSync(process.execPath, [mcp], { input, encoding: 'utf8', env, timeout: 90000 }).trim().split('\n').map(line => JSON.parse(line));
    if (checkPing) assert.deepEqual(replies.map(msg => msg.id), [1, 2, 4, 3], 'ping replies before export completion');
    return replies.sort((a,b) => a.id - b.id).map(msg => msg.result);
  };
  // For the pane's in-process exports, even a short-lived child must be detected.
  const log = path.join(root, 'children');
  const probe = path.join(root, 'child-probe.cjs');
  await fs.writeFile(probe, `const cp = require('node:child_process'), fs = require('node:fs');
const spawn = cp.ChildProcess.prototype.spawn;
cp.ChildProcess.prototype.spawn = function(options) {
  fs.appendFileSync(process.env.DOCU_TEST_CHILDREN, options.file + "\\n");
  return spawn.call(this, options);
};`);
  const server = spawn(process.execPath, ['--require', probe, viewer, '--standalone'], {
    env: { ...env, DOCU_TEST_CHILDREN: log }, stdio: ['ignore', 'pipe', 'inherit'] });
  const stopped = once(server, 'exit');
  cleanups.push(async () => { server.kill(); await stopped; });
  const lines = createInterface({ input: server.stdout });
  const first = await lines[Symbol.asyncIterator]().next();
  assert.match(String(first.value), /^http:\/\/127\.0\.0\.1:\d+$/);
  const origin = String(first.value);
  const browser = await chromium.launch({ channel: 'chrome' });
  cleanups.push(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1200, height: 800 } });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(String(error)));
  page.on('console', msg => { if (msg.type() === 'error') t.diagnostic(msg.text().slice(0, 400)); });
  let bundles = 0;
  page.on('request', req => { if (req.url().endsWith('/webview/bundle.js')) bundles++; });
  await page.route(origin + '/fixture', route => route.fulfill({ contentType: 'text/html',
    body: '<iframe style="width:0;height:0;border:0" src="/?conversationId=' + conv + '"></iframe>' }));
  await page.goto(origin + '/fixture');
  const frame = page.frames().find(f => f.url().includes('conversationId='))!;
  await frame.waitForFunction('document.readyState === "complete" && innerWidth === 0 && innerHeight === 0');
  assert.equal(bundles, 0);
  await page.locator('iframe').evaluate(el => { el.style.width = '1120px'; el.style.height = '720px'; });
  await frame.waitForFunction("document.querySelector('#status').textContent && document.querySelector('#export').disabled");
  // The renderer publishes the PNG before its asynchronous cache write finishes.
  const [cacheWrite] = await Promise.all([
    page.waitForResponse(response => {
      if (response.url() !== origin + '/api/rpc' || response.request().method() !== 'POST') return false;
      const { type, payload } = response.request().postDataJSON();
      return type === 'CACHE_OPERATION' && payload.operation === 'set' && payload.dataType === 'MERMAID_PNG';
    }),
    fs.writeFile(file, body),
    frame.locator('#markdown-content h1').waitFor(),
  ]);
  assert.equal(cacheWrite.ok(), true);
  assert.equal(bundles, 1);
  assert.equal(await frame.locator('#markdown-content h1').innerText(), 'Example');
  await frame.waitForFunction('document.querySelector("img[alt=Local]")?.naturalWidth > 0');
  assert.equal(new URL(await frame.locator('img[alt=Local]').evaluate(img => img.src)).hash, '#preview');
  const sourceImage = await fs.readFile(path.join(imageDir, 'diagram 50%23.png'));
  await frame.locator('img[alt=Local]').click({ button: 'right' });
  await frame.getByText('Save Image As', { exact: false }).last().click();
  await frame.locator('#status button').waitFor();
  const savedImage = await frame.locator('#status button').innerText();
  assert.equal(path.dirname(savedImage), await fs.realpath(docDir));
  assert.equal(path.extname(savedImage), '.png');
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
  await frame.evaluate("document.querySelector('#markdown-wrapper').scrollTop = 450");
  const scroll = await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop);
  assert.ok(scroll > 0);
  // Timestamp the DOM mutation in the page, independently of Playwright polling.
  await frame.evaluate(() => {
    const content = document.querySelector('#markdown-content')!;
    const observer = new MutationObserver(() => {
      if (!content.textContent?.includes('After update')) return;
      content.dataset.updatedAt = String(Date.now());
      observer.disconnect();
    });
    observer.observe(content, { childList: true, characterData: true, subtree: true });
  });
  await fs.writeFile(file + '.tmp', body.replace('Before update', 'After update'));
  const start = Date.now();
  await fs.rename(file + '.tmp', file);
  await frame.waitForFunction("document.querySelector('#markdown-content').dataset.updatedAt");
  const latency = Number(await frame.locator('#markdown-content').getAttribute('data-updated-at')) - start;
  t.diagnostic('Atomic save to DOM: ' + latency + ' ms');
  assert.ok(latency < 300, 'Atomic save reached DOM in ' + latency + ' ms');
  assert.equal(await frame.locator('#markdown-wrapper').evaluate(el => el.scrollTop), scroll);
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
  const other = path.join(root, 'Pinned.md');
  await fs.writeFile(other, '# Pinned document');
  const themeWrite = page.waitForResponse(response => {
    if (response.url() !== origin + '/api/rpc' || response.request().method() !== 'POST') return false;
    const { type, payload } = response.request().postDataJSON();
    return type === 'SAVE_SETTING' && payload.key === 'themeId' && payload.value === 'academic';
  });
  const [init, list, pin] = requests('docu_pin_preview', { file_path: pathToFileURL(other).href, theme: 'academic', conversation_id: conv });
  assert.equal(init.protocolVersion, '2025-06-18');
  assert.deepEqual(list.tools.map(tool => tool.name).sort(), ['docu_export', 'docu_pin_preview']);
  assert.match(pin.content[0].text, /sidecar:\/\/docu-md\/viewer\//);
  await frame.getByRole('heading', { name: 'Pinned document', exact: true }).waitFor();
  const settingsFile = path.join(state, 'settings.json');
  assert.equal((await themeWrite).ok(), true);
  assert.equal(await frame.evaluate(() => window.platform.settings.get('themeId')), 'academic');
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
  await frame.evaluate(async () => {
    await Promise.all([
      window.platform.settings.set('firstLineIndent', 0),
      window.platform.settings.set('tableLayout', 'left'),
    ]);
  });
  const stored = JSON.parse(await fs.readFile(settingsFile, 'utf8')).markdownViewerSettings;
  assert.equal(stored.firstLineIndent, 0);
  assert.equal(stored.tableLayout, 'left');
  const listed = await frame.locator('#documents option').allTextContents();
  assert.ok(!listed.includes('Deep.md') && !listed.includes('.Hidden.md'));
  assert.equal(requests('docu_pin_preview', { file_path: [other] })[2].isError, true);
  assert.equal(requests('docu_export', { file_path: other, formats: null })[2].isError, true);
  const exported = requests('docu_export', { file_path: other, formats: ['pdf'], output_dir: root }, true)[2];
  assert.ok(!exported.isError, exported.content[0].text);
  assert.equal((await fs.readFile(path.join(root, 'Pinned.pdf'))).subarray(0,4).toString(), '%PDF');
  const diagram = path.join(root, 'Flow.mmd');
  await fs.writeFile(diagram, 'graph LR\n A-->B');
  const diagramExport = requests('docu_export', { file_path: diagram, formats: ['html'] })[2];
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
