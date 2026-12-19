import fs from 'node:fs';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dirname, '../..');

export function generateThemeBundles(outdir) {
  const themesRoot = path.join(projectRoot, 'src', 'themes');
  const registryPath = path.join(themesRoot, 'registry.json');
  if (!fs.existsSync(registryPath)) {
    return 0;
  }

  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
  const bundlesDir = path.join(outdir, 'webview', 'themes', 'bundles');
  fs.mkdirSync(bundlesDir, { recursive: true });

  let bundleCount = 0;
  const enrichedThemes = [];
  for (const entry of registry.themes || []) {
    const presetPath = path.join(themesRoot, 'presets', entry.file);
    if (!fs.existsSync(presetPath)) {
      enrichedThemes.push(entry);
      continue;
    }

    const theme = JSON.parse(fs.readFileSync(presetPath, 'utf8'));
    enrichedThemes.push({
      ...entry,
      name: theme.name,
      name_en: theme.name_en,
    });
    const bundle = {
      theme,
      layoutScheme: JSON.parse(fs.readFileSync(path.join(themesRoot, 'layout-schemes', `${theme.layoutScheme}.json`), 'utf8')),
      colorScheme: JSON.parse(fs.readFileSync(path.join(themesRoot, 'color-schemes', `${theme.colorScheme}.json`), 'utf8')),
      tableStyle: JSON.parse(fs.readFileSync(path.join(themesRoot, 'table-styles', `${theme.tableStyle}.json`), 'utf8')),
      codeTheme: JSON.parse(fs.readFileSync(path.join(themesRoot, 'code-themes', `${theme.codeTheme}.json`), 'utf8')),
    };

    fs.writeFileSync(
      path.join(bundlesDir, `${theme.id}.json`),
      JSON.stringify(bundle)
    );
    bundleCount += 1;
  }

  // Enrich the built registry.json with theme display names so webview settings
  // can populate the theme list in 1 fetch instead of N preset fetches.
  const outRegistryPath = path.join(outdir, 'webview', 'themes', 'registry.json');
  if (fs.existsSync(outRegistryPath)) {
    fs.writeFileSync(outRegistryPath, JSON.stringify({ ...registry, themes: enrichedThemes }));
  }

  return bundleCount;
}

export function writeRenderFrame(outdir) {
  // Create iframe-render.html with inlined JS (for diagram rendering)
  // Mermaid is inlined first, then the worker script
  const mermaidJs = fs.readFileSync(path.join(projectRoot, 'node_modules/mermaid/dist/mermaid.min.js'), 'utf8');
  const iframeWorkerJs = fs.readFileSync(path.join(outdir, 'webview', 'iframe-render-worker.js'), 'utf8');
  const iframeHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src data: https://fonts.gstatic.com; connect-src https://fonts.googleapis.com https://fonts.gstatic.com;">
  <title>Render Frame</title>
  <style>
    * { margin: 0; padding: 0; }
    html, body { background: transparent; width: 1400px; min-height: 600px; }
  </style>
</head>
<body>
  <div id="render-container"></div>
  <canvas id="png-canvas"></canvas>
  <script>${mermaidJs}</script>
  <script>${iframeWorkerJs}</script>
</body>
</html>`;
  fs.writeFileSync(path.join(outdir, 'webview', 'iframe-render.html'), iframeHtml);
  // Remove standalone worker JS file since it's now inlined
  fs.unlinkSync(path.join(outdir, 'webview', 'iframe-render-worker.js'));
  console.log('  • iframe-render.html');
}

export function writeSlidevShell(outdir) {
  // Create self-contained Slidev Shell HTML
  // Single JS + single CSS from Vite build, inlined into one HTML file.
  // Loaded by main webview as a blob URL or srcdoc iframe.
  const slidevVscodeDir = path.join(projectRoot, 'dist', 'slidev-shell-vscode');
  if (fs.existsSync(slidevVscodeDir)) {
    const shellJs = fs.readFileSync(path.join(slidevVscodeDir, 'slidev-shell.js'), 'utf8');
    const shellCss = fs.readFileSync(path.join(slidevVscodeDir, 'assets', 'style.css'), 'utf8');

    // Read theme bundles and write as separate JSON file for webview to fetch
    const themesDir = path.join(projectRoot, 'dist', 'themes');
    if (fs.existsSync(themesDir)) {
      const manifest = JSON.parse(fs.readFileSync(path.join(themesDir, 'themes.json'), 'utf8'));
      const bundles = {};
      for (const [name, entry] of Object.entries(manifest)) {
        const themeFile = path.join(themesDir, /** @type {string} */ (entry.file));
        if (fs.existsSync(themeFile)) {
          bundles[name] = { code: fs.readFileSync(themeFile, 'utf8'), fonts: entry.fonts || {}, fontUrl: entry.fontUrl, colorSchema: entry.colorSchema };
        }
      }
      fs.writeFileSync(path.join(outdir, 'webview', 'slidev-theme-bundles.json'), JSON.stringify(bundles));
      console.log(`  • ${Object.keys(bundles).length} theme bundles (slidev-theme-bundles.json)`);
    } else {
      console.warn('  ⚠️  dist/themes not found — run "npx tsx slidev-shell/build-themes.ts" first');
    }

    // Guard window.localStorage / sessionStorage on opaque origins (e.g. srcdoc inside
    // a sandboxed iframe), where merely reading the getter throws SecurityError
    // before @slidev/client module imports finish initializing.
    function installStorageFallbacks() {
      for (const key of ['localStorage', 'sessionStorage']) {
        try { void window[key]; continue; } catch { /* opaque origin */ }
        const items = new Map();
        const storage = {
          get length() { return items.size; },
          clear() { items.clear(); },
          getItem(name) { return items.get(String(name)) ?? null; },
          key(index) { return Array.from(items.keys())[index] ?? null; },
          removeItem(name) { items.delete(String(name)); },
          setItem(name, value) { items.set(String(name), String(value)); },
        };
        try { Object.defineProperty(window, key, { value: storage, configurable: true }); } catch { /* read-only host */ }
      }
    }

    const slidevInlineHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Slidev Shell</title>
  <style>${shellCss}</style>
</head>
<body>
  <div id="app"></div>
  <script nonce="__SLIDEV_NONCE__">(${installStorageFallbacks.toString()})()<\/script>
  <script type="module" nonce="__SLIDEV_NONCE__">${shellJs}<\/script>
</body>
</html>`;

    fs.writeFileSync(path.join(outdir, 'webview', 'slidev-shell-inline.html'), slidevInlineHtml);
    console.log('  • slidev-shell-inline.html');
  } else {
    console.warn('  ⚠️  dist/slidev-shell-vscode not found — run "npm run build:slidev" first');
  }
}
