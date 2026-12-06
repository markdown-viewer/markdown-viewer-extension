import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { dagreShimPlugin } from '../scripts/dagre-shim-plugin.js';
import { generateThemeBundles, writeRenderFrame, writeSlidevShell } from '../scripts/shared/panel-assets.js';
import syncFormats from '../scripts/sync-formats.js';
import syncSettings from '../scripts/sync-settings.js';
import { checkI18nKeys, printI18nKeyReport } from '../test/gates/i18n-keys.js';

// Antigravity's mobile remote upstream proxy enforces a 2 MiB (2,097,152-byte)
// response reassembly cap; keep the initial MCP App HTML shell well below 1.5 MiB.
const MAX_MCP_APP_HTML_BYTES = 1.5 * 1024 * 1024;
const repo = path.resolve(import.meta.dirname, '..');
process.chdir(repo);
if (syncFormats({ check: true })) throw new Error('Generated format files are out of date. Run `npm run sync:formats`.');
if (syncSettings({ check: true })) throw new Error('Generated settings files are out of date. Run `npm run sync:settings`.');
if (printI18nKeyReport(checkI18nKeys())) throw new Error('Locale validation failed');

const output = path.join(repo, 'dist/antigravity');
const mcpDir = path.join(output, 'mcp');
const web = path.join(mcpDir, 'webview');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const manifest = JSON.parse(await readFile('antigravity/manifest/plugin.json', 'utf8'));

await rm(output, { recursive: true, force: true });
await mkdir(web, { recursive: true });
await writeFile(path.join(output, 'plugin.json'), JSON.stringify({ ...manifest, version: pkg.version }, null, 2) + '\n');

for (const [src, dest] of [
  ['LICENSE', 'LICENSE'],
  ['antigravity/README.md', 'README.md'],
  ['antigravity/manifest/logo.svg', 'assets/logo.svg'],
  ['antigravity/manifest/skills', 'skills'],
  ['antigravity/manifest/rules', 'rules'],
  ['antigravity/manifest/hooks.json', 'hooks.json'],
  ['antigravity/manifest/hooks', 'hooks'],
  ['antigravity/manifest/mcp_config.json', 'mcp_config.json'],
]) {
  await cp(src, path.join(output, dest), { recursive: true });
}

for (const name of ['_locales', 'themes']) {
  await cp('src/' + name, path.join(web, name), { recursive: true });
}
generateThemeBundles(mcpDir);
writeSlidevShell(mcpDir);

await build({
  entryPoints: ['antigravity/src/mcp/server.ts'],
  outfile: path.join(mcpDir, 'server.mjs'),
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  // Bundled CommonJS dependencies use require for Node built-ins.
  banner: { js: "import { createRequire as makeRequire } from 'node:module'; const require = makeRequire(import.meta.url);" },
  external: ['playwright-core'],
});

const browser = {
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  format: 'iife',
  minify: true,
  inject: ['scripts/buffer-shim.js'],
  plugins: [dagreShimPlugin],
  loader: { '.css': 'empty', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
};
const define = { 'process.env.NODE_ENV': '"production"', MV_PLATFORM: '"antigravity"', global: 'globalThis' };

const bootstrapBundle = await build({
  ...browser,
  write: false,
  define: { ...define, MV_RUNTIME: '"webview"' },
  entryPoints: ['antigravity/src/webview/mcp-app-bootstrap.ts'],
});
const bootstrapJs = bootstrapBundle.outputFiles[0].text;

const lazyChunkTargets = [
  {
    key: 'openapi',
    file: 'chunk-openapi.js',
    source: path.join(repo, 'src/ui/openapi-viewer.ts'),
    shim: `
      export async function mountOpenapiPreview(element) {
        const mod = await globalThis.__DOCU_LOAD_CHUNK__('chunk-openapi.js', 'openapi');
        return mod.mountOpenapiPreview(element);
      }
    `,
    entry: `
      import { mountOpenapiPreview } from './src/ui/openapi-viewer.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).openapi = { mountOpenapiPreview };
    `,
  },
  {
    key: 'slidev',
    file: 'chunk-slidev.js',
    source: path.join(repo, 'src/slidev/slidev-viewer.ts'),
    shim: `
      export async function initSlidevViewer(options) {
        const mod = await globalThis.__DOCU_LOAD_CHUNK__('chunk-slidev.js', 'slidev');
        return mod.initSlidevViewer(options);
      }
    `,
    entry: `
      import { initSlidevViewer } from './src/slidev/slidev-viewer.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).slidev = { initSlidevViewer };
    `,
  },
  {
    key: 'epub',
    file: 'chunk-epub.js',
    source: path.join(repo, 'src/exporters/epub-exporter.ts'),
    shim: `
      export async function exportToEpub(options) {
        const mod = await globalThis.__DOCU_LOAD_CHUNK__('chunk-epub.js', 'epub');
        return mod.exportToEpub(options);
      }
    `,
    entry: `
      import { exportToEpub } from './src/exporters/epub-exporter.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).epub = { exportToEpub };
    `,
  },
  {
    key: 'docx',
    file: 'chunk-docx.js',
    source: path.join(repo, 'src/exporters/docx-exporter.ts'),
    shim: `
      export default class LazyDocxExporter {
        constructor(renderer) { this._renderer = renderer; }
        async exportToDocx(...args) {
          const mod = await globalThis.__DOCU_LOAD_CHUNK__('chunk-docx.js', 'docx');
          const RealExporter = mod.default;
          return new RealExporter(this._renderer).exportToDocx(...args);
        }
      }
      export function convertPluginResultToDOCX(...args) {
        throw new Error('convertPluginResultToDOCX is only available in chunk-docx');
      }
      export function withBlockImageAlignment(...args) {
        throw new Error('withBlockImageAlignment is only available in chunk-docx');
      }
    `,
    entry: `
      import DocxExporter from './src/exporters/docx-exporter.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).docx = { default: DocxExporter };
    `,
  },
];

function resolveWithoutExt(baseDir, spec) {
  const raw = path.resolve(baseDir, spec);
  for (const cand of [raw, `${raw}.ts`, `${raw}.tsx`, `${raw}.js`, `${raw}.mjs`]) {
    if (existsSync(cand)) return cand;
  }
  return raw;
}

const antigravityLazyChunksPlugin = {
  name: 'antigravity-lazy-chunks',
  setup(b) {
    const byPath = new Map(lazyChunkTargets.map(t => [t.source, t]));
    b.onResolve({ filter: /(?:openapi-viewer|slidev-viewer|epub-exporter|docx-exporter)(?:\.[jt]s)?$/ }, args => {
      if (!args.resolveDir) return null;
      const resolved = resolveWithoutExt(args.resolveDir, args.path);
      const target = byPath.get(resolved);
      if (!target) return null;
      return { path: `docu-lazy:${target.key}`, namespace: 'docu-lazy' };
    });
    b.onLoad({ filter: /.*/, namespace: 'docu-lazy' }, args => {
      const key = args.path.slice('docu-lazy:'.length);
      const target = lazyChunkTargets.find(t => t.key === key);
      return { contents: target.shim, loader: 'js' };
    });
  },
};

const sharedSingletonsPlugin = {
  name: 'antigravity-shared-singletons',
  setup(b) {
    const themeMgrPath = path.join(repo, 'src/utils/theme-manager.ts');
    const locPath = path.join(repo, 'src/utils/localization.ts');
    b.onResolve({ filter: /(?:theme-manager|localization)(?:\.[jt]s)?$/ }, args => {
      if (!args.resolveDir) return null;
      const resolved = resolveWithoutExt(args.resolveDir, args.path);
      if (resolved === themeMgrPath) return { path: 'theme-manager', namespace: 'docu-shared' };
      if (resolved === locPath) return { path: 'localization', namespace: 'docu-shared' };
      return null;
    });
    b.onLoad({ filter: /.*/, namespace: 'docu-shared' }, args => {
      if (args.path === 'theme-manager') {
        return { contents: 'export default globalThis.__DOCU_THEME_MANAGER__;', loader: 'js' };
      }
      return { contents: 'export default globalThis.__DOCU_LOCALIZATION__;', loader: 'js' };
    });
  },
};

await build({
  ...browser,
  plugins: [...browser.plugins, antigravityLazyChunksPlugin],
  define: { ...define, MV_RUNTIME: '"webview"' },
  entryPoints: ['antigravity/src/webview/mcp-app-viewer.ts'],
  outfile: path.join(web, 'viewer.js'),
});

const standaloneChunkTargets = [
  {
    key: 'vega',
    file: 'chunk-vega.js',
    plugins: browser.plugins,
    entry: `
      import { VegaRenderer } from './src/renderers/vega-renderer.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).vega = { VegaRenderer };
    `,
  },
  {
    key: 'dot',
    file: 'chunk-dot.js',
    plugins: browser.plugins,
    entry: `
      import { DotRenderer } from './src/renderers/dot-renderer.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).dot = { DotRenderer };
    `,
  },
  {
    key: 'echarts',
    file: 'chunk-echarts.js',
    plugins: browser.plugins,
    entry: `
      import { EchartsRenderer } from './src/renderers/echarts-renderer.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).echarts = {
        EChartsRenderer: EchartsRenderer,
        EchartsRenderer,
      };
    `,
  },
  {
    key: 'book',
    file: 'chunk-book.js',
    plugins: [...browser.plugins, antigravityLazyChunksPlugin, sharedSingletonsPlugin],
    entry: `
      import {
        BOOK_PAGE_BREAK_MARKER,
        absolutizeMarkdownUrls,
        findFirstHeadingLevel,
        shiftHeadingLevels,
        preprocessPage,
        buildMergedMarkdown,
        buildBookDocumentMarkdown,
        exportBookToDocx,
        exportBookToEpub,
      } from './src/exporters/book-exporter.ts';
      import { renderBookForPrint } from './src/exporters/book-renderer.ts';
      import { collectContentCss } from './src/exporters/export-styles.ts';
      import { ResourceEmbedder } from './src/exporters/resource-embedder.ts';
      (globalThis.__DOCU_CHUNKS__ ||= {}).book = {
        BOOK_PAGE_BREAK_MARKER,
        absolutizeMarkdownUrls,
        findFirstHeadingLevel,
        shiftHeadingLevels,
        preprocessPage,
        buildMergedMarkdown,
        buildBookDocumentMarkdown,
        exportBookToDocx,
        exportBookToEpub,
        renderBookForPrint,
        collectContentCss,
        ResourceEmbedder,
      };
    `,
  },
];

for (const chunk of lazyChunkTargets) {
  await build({
    ...browser,
    plugins: chunk.key === 'docx' ? [...browser.plugins, sharedSingletonsPlugin] : browser.plugins,
    define: { ...define, MV_RUNTIME: '"webview"' },
    stdin: { contents: chunk.entry, resolveDir: repo, loader: 'ts' },
    outfile: path.join(web, chunk.file),
  });
}

for (const chunk of standaloneChunkTargets) {
  await build({
    ...browser,
    plugins: chunk.plugins,
    define: { ...define, MV_RUNTIME: '"webview"' },
    stdin: { contents: chunk.entry, resolveDir: repo, loader: 'ts' },
    outfile: path.join(web, chunk.file),
  });
}

await build({
  ...browser,
  define: { ...define, MV_RUNTIME: '"worker"' },
  external: ['mermaid', 'web-worker'],
  entryPoints: ['mobile/src/webview/iframe-render-worker.ts'],
  outfile: path.join(web, 'iframe-render-worker.js'),
});
writeRenderFrame(mcpDir);

execFileSync(process.execPath, ['scripts/build-cli.js', '--antigravity'], { stdio: 'inherit' });
const cli = path.join(mcpDir, 'cli');

// Electron/Chrome 120 supports woff2 natively; strip legacy woff/ttf fallbacks
// from the webview stylesheet (~1 MB savings, zero visual loss).
const rawStyles = await readFile(path.join(cli, 'styles.css'), 'utf8');
const trimmedStyles = rawStyles.replace(/,url\(data:font\/(?:woff|ttf);base64,[A-Za-z0-9+/=]+\)\s*format\("(?:woff|truetype)"\)/g, '');
const panelCss = await Promise.all([
  'vscode/src/webview/settings-panel.css',
  'vscode/src/webview/search-panel.css',
  'src/ui/toc-panel.css',
].map(file => readFile(file, 'utf8')));
const combinedCss = [trimmedStyles, ...panelCss].join('\n');
await writeFile(path.join(web, 'viewer.css'), combinedCss, 'utf8');
const safeScript = bootstrapJs.replace(/<\/script/gi, '<\\/script');

const htmlTemplate = await readFile('antigravity/src/webview/mcp-app-viewer.html', 'utf8');
const singleFileHtml = htmlTemplate
  .replace('/*__DOCU_SCRIPT__*/', () => safeScript);
const htmlBytes = Buffer.byteLength(singleFileHtml, 'utf8');
if (htmlBytes >= MAX_MCP_APP_HTML_BYTES) {
  throw new Error(`MCP App bootstrap HTML (${(htmlBytes / 1048576).toFixed(2)} MiB) exceeds 1.5 MiB mobile proxy limit`);
}
await writeFile(path.join(web, 'app.html'), singleFileHtml, 'utf8');
console.log(`  • app.html (${(htmlBytes / 1024).toFixed(1)} KiB mobile-safe MCP App shell)`);

await cp('node_modules/mermaid/dist/mermaid.min.js', path.join(web, 'mermaid.min.js'));
await cp(path.join(cli, 'stencils'), path.join(web, 'stencils'), { recursive: true });

// Pre-compress large static assets at build time so READ_ASSET_CHUNK never blocks the MCP server event loop.
const precompressFiles = [
  'viewer.js',
  'viewer.css',
  'mermaid.min.js',
  'slidev-shell-inline.html',
  'slidev-theme-bundles.json',
  ...lazyChunkTargets.map(t => t.file),
  ...standaloneChunkTargets.map(t => t.file),
];
for (const rel of precompressFiles) {
  const full = path.join(web, rel);
  if (!existsSync(full)) continue;
  const raw = await readFile(full);
  const gz = gzipSync(raw, { level: 9 });
  await writeFile(`${full}.gz`, gz);
  console.log(`  • ${rel} (${(raw.length / 1024).toFixed(1)} KiB raw / ${(gz.length / 1024).toFixed(1)} KiB gz)`);
}
await cp('node_modules/playwright-core', path.join(cli, 'node_modules/playwright-core'), {
  recursive: true,
  filter: source => path.basename(source) !== '.local-browsers',
});

if (process.argv.includes('--pack')) {
  const archive = path.join(repo, 'dist', 'antigravity-v' + pkg.version + '.zip');
  await rm(archive, { force: true });
  execFileSync('zip', ['-qr', archive, '.'], { cwd: output });
}
console.log('Built ' + output);
