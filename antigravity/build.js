import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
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

await build({
  ...browser,
  define: { ...define, MV_RUNTIME: '"webview"' },
  entryPoints: ['antigravity/src/webview/mcp-app-viewer.ts'],
  outfile: path.join(web, 'viewer.js'),
});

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

await cp(path.join(cli, 'stencils'), path.join(web, 'stencils'), { recursive: true });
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
