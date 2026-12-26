/**
 * Preview-only webfont gate.
 *
 * Desktop previews use the same bundled fallback font as the mobile app
 * (Zhuque Fangsong, SIL OFL 1.1) so FangSong themes keep a serif CJK face on
 * machines without system FangSong. The stylesheet is deliberately separate
 * from the shared content stylesheet and marked with a host-only style id so
 * exports stay byte-for-byte unchanged (no embedded webfont).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  buildPreviewFontCss,
  previewFontPlugin,
  resolvePreviewFontFile,
  PREVIEW_FONT_FAMILY,
  PREVIEW_FONT_STYLE_ID,
} from '../../../scripts/preview-fonts.js';
import { isHostOnlyStylesheetId, HOST_ONLY_STYLE_IDS, collectEpubCss } from '../../../src/exporters/export-styles.ts';

const FONT_FILENAME = 'ZhuqueFangsong-Regular.woff2';

function withTempFontDir(createFont: boolean, run: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-preview-font-'));
  try {
    if (createFont) {
      fs.writeFileSync(path.join(dir, FONT_FILENAME), Buffer.alloc(2048, 1));
    }
    run(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runPluginLoad(fontsDir: string): { contents: string; loader: string } {
  type LoadCallback = (args: unknown) => { contents: string; loader: string };
  let loadHandler: LoadCallback | null = null;
  const plugin = previewFontPlugin({ fontsDir });
  plugin.setup({
    onLoad(_options: unknown, callback: LoadCallback) {
      loadHandler = callback;
    },
  } as never);
  assert.ok(loadHandler, 'previewFontPlugin must register an onLoad handler');
  return (loadHandler as LoadCallback)({});
}

describe('preview webfont (Zhuque Fangsong) fallback', () => {
  it('generates a font-display: swap @font-face for the shared family name', () => {
    const css = buildPreviewFontCss({ filename: FONT_FILENAME, format: 'woff2' });
    assert.ok(css.includes('@font-face'), 'must emit an @font-face rule');
    assert.ok(css.includes(`font-family: '${PREVIEW_FONT_FAMILY}'`), 'family must match font-config.json stack');
    assert.ok(css.includes(`url('../fonts/${FONT_FILENAME}') format('woff2')`), 'url must resolve to src/fonts');
    assert.ok(css.includes('font-display: swap'), 'preview fallback should use swap');
    assert.equal(buildPreviewFontCss(null), '', 'missing font must produce no font-face');
  });

  it('resolves the woff2 from src/fonts and degrades cleanly when missing', () => {
    withTempFontDir(false, (dir) => {
      assert.equal(resolvePreviewFontFile(dir), null);
      const output = runPluginLoad(dir);
      assert.equal(output.loader, 'css');
      assert.ok(!output.contents.includes('@font-face'), 'missing font must not emit @font-face');
    });
    withTempFontDir(true, (dir) => {
      const resolved = resolvePreviewFontFile(dir);
      assert.ok(resolved, 'woff2 should resolve');
      assert.equal(resolved!.filename, FONT_FILENAME);
      const output = runPluginLoad(dir);
      assert.equal(output.loader, 'css');
      assert.ok(output.contents.includes(`'${PREVIEW_FONT_FAMILY}'`), 'plugin must inject the preview font-face');
    });
  });

  it('ships the converted woff2 fonts in the repository', () => {
    for (const font of [
      { filename: 'ZhuqueFangsong-Regular.woff2', minBytes: 1_000_000 },
      { filename: 'ComicNeue-Regular.woff2', minBytes: 10_000 },
    ]) {
      const fontPath = path.resolve('src/fonts', font.filename);
      assert.ok(fs.existsSync(fontPath), `src/fonts/${font.filename} must be committed`);
      const bytes = fs.readFileSync(fontPath);
      assert.ok(bytes.length >= font.minBytes, `${font.filename} payload looks truncated`);
      assert.equal(bytes.subarray(0, 4).toString('latin1'), 'wOF2', `${font.filename} must be a real woff2 file`);
    }
    assert.ok(resolvePreviewFontFile(), 'src/fonts/ZhuqueFangsong-Regular.woff2 must resolve for preview');
  });

  it('keeps the placeholder CSS free of @font-face (opt-in builds only)', () => {
    const placeholder = fs.readFileSync(path.resolve('src/ui/preview-fonts.css'), 'utf8');
    assert.ok(!/@font-face\s*\{/.test(placeholder), 'src/ui/preview-fonts.css must stay a placeholder');
    const styles = fs.readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
    assert.ok(!styles.includes('preview-fonts.css'),
      'preview fonts must not be imported into the shared content CSS (exports collect it)');
  });

  it('marks the preview stylesheet as host-only so exports never embed the font', () => {
    const expectedId = 'mv-preview-fonts';
    assert.equal(PREVIEW_FONT_STYLE_ID, expectedId);
    assert.ok(HOST_ONLY_STYLE_IDS.includes(expectedId), 'export collector must skip the preview font stylesheet id');
    assert.equal(isHostOnlyStylesheetId(expectedId), true);
    assert.equal(isHostOnlyStylesheetId('mv-content-styles'), false);
    assert.equal(isHostOnlyStylesheetId(undefined), false);
  });

  it('collectEpubCss skips the preview font stylesheet but keeps KaTeX @font-face rules', async () => {
    const globals = globalThis as unknown as {
      document?: unknown;
      CSSRule?: unknown;
    };
    const previousDocument = globals.document;
    const previousCSSRule = globals.CSSRule;
    globals.CSSRule = { STYLE_RULE: 1, FONT_FACE_RULE: 5, MEDIA_RULE: 4 };
    globals.document = {
      getElementById: () => null,
      styleSheets: [
        {
          ownerNode: { id: 'mv-preview-fonts' },
          cssRules: [{
            type: 5,
            cssText: '@font-face { font-family: "Zhuque Fangsong"; src: url("chrome-extension://id/ZhuqueFangsong-Regular.woff2") format("woff2"); }',
          }],
        },
        {
          ownerNode: { id: 'mv-content-styles' },
          cssRules: [{
            type: 5,
            cssText: '@font-face { font-family: KaTeX_Main; src: url("data:font/woff2;base64,AAAA") format("woff2"); }',
          }],
        },
      ],
    };
    try {
      const css = await collectEpubCss();
      assert.ok(!css.includes('Zhuque Fangsong'), 'EPUB CSS must not carry the preview-only bundled font');
      assert.ok(css.includes('KaTeX_Main'), 'EPUB CSS must keep offline KaTeX fonts as before');
    } finally {
      globals.document = previousDocument;
      globals.CSSRule = previousCSSRule;
    }
  });

  it('exposes preview-fonts.css as a web-accessible resource in the extension manifests', () => {
    for (const manifestPath of ['chrome/manifest.json', 'edge/manifest.json', 'firefox/manifest.json']) {
      const manifest = JSON.parse(fs.readFileSync(path.resolve(manifestPath), 'utf8'));
      const resources = (manifest.web_accessible_resources ?? [])
        .flatMap((entry: { resources?: string[] }) => entry.resources ?? []);
      assert.ok(resources.includes('ui/preview-fonts.css'),
        `${manifestPath} must expose ui/preview-fonts.css to content-script hosts`);
      assert.ok(resources.some((r: string) => r.includes('.woff2')),
        `${manifestPath} must expose woff2 font files`);
    }
  });
});
