import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, BrowserType } from 'playwright-core';
import { stateDir, readState } from './state-store';
import { InputError, publish, resolveBoundaryRoot, type ExportFormat, type OutputExtension } from './path-guard';
import { DEFAULT_SETTINGS, normalizeSetting, type SettingTypes } from '../../../src/config/settings.generated';
import { EXTENSION_TO_FILE_TYPE } from '../../../src/types/formats';
import { toFencedCode } from '../../../src/utils/code-preview';
import { boundaryRoots } from './context-discovery';
import registry from '../../../src/themes/registry.json';

export const themes = registry.themes.map(entry => entry.id);
export function themeFor(value?: unknown) {
  const saved = readState<{ markdownViewerSettings?: Partial<SettingTypes> }>('settings', {}).markdownViewerSettings;
  const theme = value ?? (saved?.themeId && themes.includes(saved.themeId) ? saved.themeId : DEFAULT_SETTINGS.themeId);
  if (typeof theme !== 'string' || !themes.includes(theme)) {
    throw new InputError(`Unknown theme "${String(theme)}". Available: ${themes.join(', ')}`);
  }
  return theme;
}

async function runCli(args: string[], documentDir: string, documentRoot: string) {
  const entry = fileURLToPath(import.meta.url);
  const cli = resolve(dirname(entry), entry.endsWith('server.mjs') ? 'cli/documd.js' : '../../mcp/cli/documd.js');
  await new Promise<void>((done, fail) => {
    const child = spawn(process.execPath, [cli, ...args], { detached: process.platform !== 'win32',
      env: { ...process.env, DOCUMD_DOCUMENT_DIR: documentDir, DOCUMD_DOCUMENT_ROOT: documentRoot }, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr = (stderr + data).slice(-4096); });
    const stop = () => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => child.kill());
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }
    };
    const timeout = setTimeout(stop, 120000);
    process.once('exit', stop);
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      process.off('exit', stop);
      fn();
    };
    child.once('error', error => settle(() => fail(error)));
    child.once('close', code => settle(() => {
      if (process.platform !== 'win32') stop();
      if (code === 0) done();
      else fail(new Error(stderr.trim() || 'Export process stopped'));
    }));
  });
}

export async function saveExport(
  source: string,
  dir: string,
  format: OutputExtension,
  generate: (temp: string) => Promise<void>,
  filename = source,
  overwrite = false,
) {
  const temp = await mkdtemp(join(stateDir, 'export-'));
  try {
    const output = join(temp, 'document.' + format);
    await generate(output);
    return await publish(output, filename, dir, format, overwrite);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

function buildCommonCliFlags(theme: string) {
  const saved = readState<{ markdownViewerSettings?: Partial<SettingTypes> }>('settings', {}).markdownViewerSettings || {};
  const locale = normalizeSetting('preferredLocale', saved.preferredLocale);
  return [
    '--theme', theme,
    '--frontmatter', normalizeSetting('frontmatterDisplay', saved.frontmatterDisplay),
    '--table-layout', normalizeSetting('tableLayout', saved.tableLayout),
    '--image-layout', normalizeSetting('imageLayout', saved.imageLayout),
    '--diagram-layout', normalizeSetting('diagramLayout', saved.diagramLayout),
    '--first-line-indent', String(normalizeSetting('firstLineIndent', saved.firstLineIndent)),
    normalizeSetting('tableMergeEmpty', saved.tableMergeEmpty) ? '--merge-empty-cells' : '--no-merge-empty-cells',
    ...(locale && locale !== 'auto' ? ['--language', locale] : []),
  ];
}

async function prepareCliInput(source: string, tempDir: string) {
  const diagram = EXTENSION_TO_FILE_TYPE[extname(source).slice(1).toLowerCase()];
  if (diagram && diagram !== 'markdown' && diagram !== 'slidev') {
    const input = join(tempDir, 'source.md');
    await writeFile(input, toFencedCode(await readFile(source, 'utf8'), diagram));
    return input;
  }
  return source;
}

export function exportHeadless(
  source: string, dir: string, format: ExportFormat, theme: string,
  documentRoot = resolveBoundaryRoot(dirname(source), boundaryRoots()),
  overwrite = false,
) {
  return saveExport(source, dir, format, async output => {
    const input = await prepareCliInput(source, dirname(output));
    const args = [input, output, '--format', format, ...buildCommonCliFlags(theme)];
    await runCli(args, dirname(source), documentRoot);
  }, source, overwrite);
}

export async function exportHeadlessBatch(
  source: string,
  dir: string,
  formats: ExportFormat[],
  theme: string,
  documentRoot = resolveBoundaryRoot(dirname(source), boundaryRoots()),
  overwrite = false,
): Promise<Array<{ format: ExportFormat; path: string }>> {
  if (formats.length === 1) {
    const target = await exportHeadless(source, dir, formats[0], theme, documentRoot, overwrite);
    return [{ format: formats[0], path: target }];
  }
  const temp = await mkdtemp(join(stateDir, 'export-batch-'));
  try {
    const input = await prepareCliInput(source, temp);
    const staged = formats.map(format => ({ format, output: join(temp, 'document.' + format) }));
    const args = [
      input,
      ...staged.flatMap(item => ['--batch-output', `${item.format}=${item.output}`]),
      ...buildCommonCliFlags(theme),
    ];
    await runCli(args, dirname(source), documentRoot);
    const results: Array<{ format: ExportFormat; path: string }> = [];
    for (const item of staged) {
      const target = await publish(item.output, source, dir, item.format, overwrite);
      results.push({ format: item.format, path: target });
    }
    return results;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

const BOOK_PDF_LAUNCH_TIMEOUT_MS = 60_000;
const BOOK_PDF_BROWSER_MISSING = /Executable doesn't exist|is not installed|playwright install|ENOENT/i;
const MAX_BOOK_HTML_BYTES = 64 * 1024 * 1024;

function loadPlaywrightChromium(): BrowserType {
  const req = createRequire(import.meta.url);
  const entry = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(entry, 'cli/node_modules/playwright-core'),
    resolve(entry, '../../mcp/cli/node_modules/playwright-core'),
    'playwright-core',
  ];
  for (const id of candidates) {
    try {
      const mod = req(id) as { chromium?: BrowserType };
      if (mod?.chromium) return mod.chromium;
    } catch { /* try next */ }
  }
  throw new Error('playwright-core is not available for book PDF export');
}

function bookPdfBrowserLaunchPlan(): Array<{ label: string; options: Record<string, unknown> }> {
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
    options: { headless: true, timeout: BOOK_PDF_LAUNCH_TIMEOUT_MS, args, ...c.options },
  }));
}

async function renderStandaloneHtmlToPdf(html: string, outputPath: string): Promise<void> {
  if (typeof html !== 'string' || !html.trim()) {
    throw new InputError('Missing standalone book HTML content');
  }
  if (Buffer.byteLength(html, 'utf8') > MAX_BOOK_HTML_BYTES) {
    throw new InputError('Book HTML exceeds maximum allowed size', 413);
  }
  const chromium = loadPlaywrightChromium();
  const plan = bookPdfBrowserLaunchPlan();
  const failures: string[] = [];
  let launched: Browser | null = null;
  for (const attempt of plan) {
    try {
      launched = await chromium.launch(attempt.options);
      break;
    } catch (error) {
      const msg = error instanceof Error ? error.message.split('\n')[0] : String(error);
      if (!BOOK_PDF_BROWSER_MISSING.test(msg)) failures.push(`${attempt.label}: ${msg}`);
    }
  }
  if (!launched) {
    const detail = failures.length ? ` (${failures.join('; ')})` : '';
    throw new Error(
      `Book PDF export requires Chrome, Chromium, or Edge on the host (set DOCUMD_CHROME_PATH to specify a browser)${detail}`,
    );
  }
  try {
    const context = await launched.newContext({
      viewport: { width: 1200, height: 900 },
      serviceWorkers: 'block',
      offline: true,
    });
    await context.routeWebSocket('**/*', socket => socket.close());
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith('data:') || url.startsWith('about:') || url.startsWith('blob:')) {
        return route.continue();
      }
      return route.abort('blockedbyclient');
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load', timeout: 60_000 });
    await page.evaluate(async () => {
      if (document.fonts?.ready) {
        await Promise.race([
          document.fonts.ready,
          new Promise<void>(r => setTimeout(r, 3000)),
        ]);
      }
    }).catch(() => {});
    await page.emulateMedia({ media: 'print' });
    await page.pdf({
      path: outputPath,
      format: 'A4',
      printBackground: true,
      preferCSSPageSize: true,
    });
  } finally {
    await launched.close().catch(() => {});
  }
}

export function exportBookPdf(
  source: string,
  dir: string,
  html: string,
  filename = source,
  overwrite = true,
): Promise<string> {
  return saveExport(
    source,
    dir,
    'pdf',
    output => renderStandaloneHtmlToPdf(html, output),
    filename,
    overwrite,
  );
}
