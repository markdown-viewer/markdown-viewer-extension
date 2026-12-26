/**
 * Preview-only bundled webfont fallback (Zhuque Fangsong, SIL OFL 1.1).
 *
 * Themes that ask for FangSong (default / official / water / …) rely on the
 * system fonts FangSong / STFangsong. Machines without them (fresh macOS,
 * Linux, Android) would fall through to PingFang SC / Heiti, rendering the
 * body text sans-serif. The mobile app already bundles Zhuque Fangsong as a
 * fallback; desktop platforms use the same font here.
 *
 * How it is wired:
 *  - `src/ui/preview-fonts.css` is a placeholder; builds that enable the
 *    preview fallback pass `previewFontPlugin()`, which replaces it with the
 *    real @font-face pointing at src/fonts/ZhuqueFangsong-Regular.woff2.
 *  - Every preview surface loads that CSS as its own stylesheet with
 *    id="mv-preview-fonts" (a <style> injected by content scripts / Obsidian
 *    or a <link> in the webview HTML).
 *  - `src/exporters/export-styles.ts` skips stylesheets carrying that id, so
 *    HTML / EPUB exports never embed this font (preview-only by design).
 *  - The woff2 (`src/fonts/ZhuqueFangsong-Regular.woff2`, converted from the
 *    upstream v0.212 TTF) is committed in the repository and consumed directly
 *    by desktop and mobile builds (no download/convert step). If it is missing,
 *    the plugin emits an empty stylesheet so builds keep working with system
 *    fonts only.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const projectRoot = path.resolve(__dirname, '..');
export const PREVIEW_FONTS_DIR = path.join(projectRoot, 'src', 'fonts');
export const PREVIEW_FONT_STYLE_ID = 'mv-preview-fonts';
export const PREVIEW_FONT_FAMILY = 'Zhuque Fangsong';

/**
 * Desktop builds only use woff2 (the CSS loader maps .ttf/.woff/.eot to
 * 'empty'); the committed fallback font is a woff2 file.
 */
const PREVIEW_FONT_FILES = [
  { filename: 'ZhuqueFangsong-Regular.woff2', format: 'woff2' },
];

/**
 * Resolve the bundled preview font file inside `fontsDir`, if present.
 * @param {string} [fontsDir]
 * @returns {{ filename: string, format: string, path: string } | null}
 */
export function resolvePreviewFontFile(fontsDir = PREVIEW_FONTS_DIR) {
  for (const candidate of PREVIEW_FONT_FILES) {
    const filePath = path.join(fontsDir, candidate.filename);
    try {
      if (fs.statSync(filePath).size > 1000) {
        return { ...candidate, path: filePath };
      }
    } catch {
      // missing — try the next candidate
    }
  }
  return null;
}

/**
 * Build the @font-face CSS for the preview fallback.
 * `url()` is relative to src/ui/ (where the placeholder CSS lives) so esbuild
 * resolves and emits the font asset like any other CSS url().
 * @param {{ filename: string, format: string } | null} font
 * @param {string} [relativeDir]
 * @returns {string}
 */
export function buildPreviewFontCss(font, relativeDir = '../fonts') {
  if (!font) {
    return '';
  }
  return `/* Preview-only FangSong fallback bundled from src/fonts/${font.filename} (Zhuque Fangsong, SIL OFL 1.1). */
@font-face {
  font-family: '${PREVIEW_FONT_FAMILY}';
  src: url('${relativeDir}/${font.filename}') format('${font.format}');
  font-weight: 400;
  font-style: normal;
  font-display: swap;
}
`;
}

/**
 * esbuild plugin that fills src/ui/preview-fonts.css at build time.
 * @param {{ fontsDir?: string }} [options]
 * @returns {import('esbuild').Plugin}
 */
export function previewFontPlugin({ fontsDir = PREVIEW_FONTS_DIR } = {}) {
  return {
    name: 'mv-preview-font',
    setup(build) {
      build.onLoad({ filter: /src[\\/]ui[\\/]preview-fonts\.css$/ }, () => {
        const font = resolvePreviewFontFile(fontsDir);
        if (!font) {
          console.warn(
            '⚠️  Preview font missing (src/fonts/ZhuqueFangsong-Regular.woff2) — ' +
            'previews fall back to system fonts. Restore the committed woff2 ' +
            '(or regenerate it with `node scripts/download-fonts.js`).',
          );
          return { contents: '/* preview webfont unavailable */', loader: 'css' };
        }
        return { contents: buildPreviewFontCss(font), loader: 'css' };
      });
    },
  };
}

