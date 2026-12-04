import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  if (typeof theme !== 'string' || !themes.includes(theme)) throw new InputError('Unknown theme');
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

export async function saveExport(source: string, dir: string, format: OutputExtension, generate: (temp: string) => Promise<void>, filename = source) {
  const temp = await mkdtemp(join(stateDir, 'export-'));
  try {
    const output = join(temp, 'document.' + format);
    await generate(output);
    return await publish(output, filename, dir, format);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

export function exportHeadless(
  source: string, dir: string, format: ExportFormat, theme: string,
  documentRoot = resolveBoundaryRoot(dirname(source), boundaryRoots()),
) {
  return saveExport(source, dir, format, async output => {
    let input = source;
    const diagram = EXTENSION_TO_FILE_TYPE[extname(source).slice(1).toLowerCase()];
    if (diagram && diagram !== 'markdown' && diagram !== 'slidev') {
      input = join(dirname(output), 'source.md');
      await writeFile(input, toFencedCode(await readFile(source, 'utf8'), diagram));
    }
    const saved = readState<{ markdownViewerSettings?: Partial<SettingTypes> }>('settings', {}).markdownViewerSettings || {};
    const locale = normalizeSetting('preferredLocale', saved.preferredLocale);
    const args = [input, output, '--theme', theme, '--format', format,
      '--frontmatter', normalizeSetting('frontmatterDisplay', saved.frontmatterDisplay),
      '--table-layout', normalizeSetting('tableLayout', saved.tableLayout),
      '--image-layout', normalizeSetting('imageLayout', saved.imageLayout),
      '--diagram-layout', normalizeSetting('diagramLayout', saved.diagramLayout),
      '--first-line-indent', String(normalizeSetting('firstLineIndent', saved.firstLineIndent)),
      normalizeSetting('tableMergeEmpty', saved.tableMergeEmpty) ? '--merge-empty-cells' : '--no-merge-empty-cells',
      ...(locale && locale !== 'auto' ? ['--language', locale] : []),
    ];
    await runCli(args, dirname(source), documentRoot);
  });
}
