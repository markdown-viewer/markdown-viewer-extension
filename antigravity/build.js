import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { dagreShimPlugin } from '../scripts/dagre-shim-plugin.js';
import { generateThemeBundles, writeRenderFrame, writeSlidevShell } from '../scripts/shared/panel-assets.js';
import syncFormats from '../scripts/sync-formats.js';
import syncSettings from '../scripts/sync-settings.js';
import { checkI18nKeys, printI18nKeyReport } from '../test/gates/i18n-keys.js';

const repo = path.resolve(import.meta.dirname, '..');
process.chdir(repo);
if (syncFormats({ check: true })) throw new Error('Generated format files are out of date. Run `npm run sync:formats`.');
if (syncSettings({ check: true })) throw new Error('Generated settings files are out of date. Run `npm run sync:settings`.');
if (printI18nKeyReport(checkI18nKeys())) throw new Error('Locale validation failed');
const output = path.join(repo, 'dist/antigravity');
const viewer = path.join(output, 'sidecars/viewer');
const web = path.join(viewer, 'webview');
const pkg = JSON.parse(await readFile('package.json', 'utf8'));
const manifest = JSON.parse(await readFile('antigravity/manifest/plugin.json', 'utf8'));
await rm(output, { recursive: true, force: true });
await mkdir(web, { recursive: true });
await writeFile(path.join(output, 'plugin.json'), JSON.stringify({ ...manifest, version: pkg.version }, null, 2) + '\n');
await writeFile(path.join(viewer, 'package.json'), JSON.stringify({ name: 'docu-md-viewer-sidecar', type: 'module', private: true }));
for (const [src, dest] of [
  ['LICENSE', 'LICENSE'], ['antigravity/README.md', 'README.md'], ['antigravity/manifest/logo.svg', 'assets/logo.svg'],
  ['antigravity/manifest/skills', 'skills'], ['antigravity/manifest/mcp_config.json', 'mcp_config.json'],
  ['antigravity/manifest/sidecar.json', 'sidecars/viewer/sidecar.json'],
  ['antigravity/src/webview/index.html', 'sidecars/viewer/index.html'],
]) await cp(src, path.join(output, dest), { recursive: true });
for (const name of ['_locales','themes']) await cp('src/' + name, path.join(web, name), { recursive: true });
for (const css of ['vscode/src/webview/settings-panel.css','vscode/src/webview/search-panel.css','src/ui/toc-panel.css']) {
  await cp(css, path.join(web, path.basename(css)));
}
generateThemeBundles(viewer);
writeSlidevShell(viewer);
for (const [entry, file] of [['mcp/server','mcp/server.mjs'], ['sidecar/main','sidecars/viewer/main.mjs']]) {
  await build({ entryPoints: ['antigravity/src/' + entry + '.ts'], outfile: path.join(output, file), bundle: true,
    format: 'esm', platform: 'node', target: 'node22', external: ['sidecar_sdk'] });
}
const browser = { bundle: true, platform: 'browser', target: 'chrome120', format: 'iife', minify: true,
  inject: ['scripts/buffer-shim.js'], plugins: [dagreShimPlugin],
  loader: { '.css': 'empty', '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' } };
const define = { 'process.env.NODE_ENV': '"production"', MV_PLATFORM: '"antigravity"', global: 'globalThis' };
await build({ ...browser, define: { ...define, MV_RUNTIME: '"webview"' }, entryPoints: ['antigravity/src/webview/main.ts'], outfile: path.join(web, 'bundle.js') });
await build({ entryPoints: ['antigravity/src/webview/bootstrap.ts'], outfile: path.join(viewer, 'bootstrap.js'), minify: true, bundle: true, platform: 'browser', format: 'iife', target: 'chrome120' });
await build({ ...browser, define: { ...define, MV_RUNTIME: '"worker"' }, external: ['mermaid','web-worker'],
  entryPoints: ['mobile/src/webview/iframe-render-worker.ts'], outfile: path.join(web, 'iframe-render-worker.js') });
writeRenderFrame(viewer);
execFileSync(process.execPath, ['scripts/build-cli.js', '--antigravity'], { stdio: 'inherit' });
const cli = path.join(output, 'mcp/cli');
await cp(path.join(cli, 'styles.css'), path.join(web, 'styles.css'));
await cp(path.join(cli, 'stencils'), path.join(web, 'stencils'), { recursive: true });
await cp('node_modules/playwright-core', path.join(cli, 'node_modules/playwright-core'), {
  recursive: true, filter: source => path.basename(source) !== '.local-browsers',
});
if (process.argv.includes('--pack')) {
  const archive = path.join(repo, 'dist', 'antigravity-v' + pkg.version + '.zip');
  await rm(archive, { force: true });
  execFileSync('zip', ['-qr', archive, '.'], { cwd: output });
}
console.log('Built ' + output);
