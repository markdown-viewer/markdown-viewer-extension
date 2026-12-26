/**
 * Font-config contract tests.
 *
 * The shared content CSS derives its font stacks from font-config.json. The
 * stacks must pair Western serif fonts (Latin text) with the Chinese font
 * family (CJK text) — mirroring the DOCX ascii/eastAsia split — and keep
 * cross-platform CJK fallbacks (PingFang SC / Noto Sans CJK / Microsoft
 * YaHei) so exported artifacts (HTML / EPUB / PDF) render Chinese text
 * consistently on iOS/Android readers where the classic Windows/macOS fonts
 * (FangSong, SimSun, ...) do not exist.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

const CONFIG_PATH = path.resolve('src/themes/font-config.json');

interface FontEntry {
  name: string;
  webFallback: string;
}

function fontConfig(): Record<string, FontEntry> {
  const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) as { fonts: Record<string, FontEntry> };
  return parsed.fonts;
}

const CROSS_PLATFORM_CJK = ['PingFang SC', 'Hiragino Sans GB', 'Noto Sans CJK SC', 'Microsoft YaHei'];

describe('Font-config CJK fallback contract', () => {
  it('FangSong pairs Western serif fonts (Latin) with the FangSong family (CJK) and keeps cross-platform CJK fallbacks', () => {
    const entry = fontConfig()['FangSong'];
    assert.ok(entry, 'FangSong should be configured');
    // Western serif first: Latin text renders in Times New Roman / Georgia
    assert.ok(entry.webFallback.startsWith("'Times New Roman', Georgia,"),
      'Western serif fonts must lead the stack so Latin text renders in the DOCX-matching serif');
    // FangSong family still present for CJK text
    assert.ok(entry.webFallback.includes('FangSong,'), 'FangSong must stay in the stack for CJK text');
    // Cross-platform CJK fallbacks for iOS/Android readers
    for (const candidate of CROSS_PLATFORM_CJK) {
      assert.ok(entry.webFallback.includes(candidate),
        `FangSong stack should include ${candidate} for iOS/Android readers`);
    }
  });

  it('FangSong keeps the bundled Zhuque Fangsong preview fallback between system FangSong and sans fallbacks', () => {
    const stack = fontConfig()['FangSong'].webFallback;
    const zhuqueIndex = stack.indexOf("'Zhuque Fangsong'");
    assert.ok(zhuqueIndex !== -1, 'Zhuque Fangsong (bundled preview fallback) must stay in the FangSong stack');
    assert.ok(stack.indexOf('FangSong,') < zhuqueIndex,
      'system FangSong must be preferred over the bundled fallback');
    assert.ok(zhuqueIndex < stack.indexOf("'PingFang SC'"),
      'bundled Zhuque Fangsong must come before the sans-serif PingFang fallback');
  });

  it('CJK fallbacks precede the generic serif keyword', () => {
    const entry = fontConfig()['FangSong'];
    const serifIndex = entry.webFallback.indexOf('serif');
    assert.ok(serifIndex !== -1, 'stack must end with the generic serif fallback');
    for (const candidate of CROSS_PLATFORM_CJK) {
      const candidateIndex = entry.webFallback.indexOf(candidate);
      assert.ok(candidateIndex !== -1 && candidateIndex < serifIndex,
        `${candidate} should come before the generic serif keyword`);
    }
  });
});
