/**
 * SlideV theme loader — CSP strategy tests.
 *
 * A nonce-bearing page should run the theme IIFE through the nonce'd inline
 * script without asking for eval; pages without a nonce keep the historical
 * eval-first path so eval-only CSPs do not log inline-script violations.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { loadThemeFromCode } from '../../../slidev-shell/theme-loader.ts';

const THEME_CODE = 'window.__SLIDEV_THEME__ = { layouts: {}, css: "" }; '
  + 'window.__runs = (window.__runs || 0) + 1;';

const g = globalThis as any;
const saved = { window: g.window, document: g.document, eval: g.eval };
const realEval = eval;

function installFakePage({ nonce = '', allowInline = false } = {}) {
  const appended: any[] = [];
  const win: any = {};
  const doc = {
    querySelector(selector: string) {
      return selector === 'script[nonce]' && nonce ? { nonce } : null;
    },
    createElement(tag: string) {
      return {
        tagName: String(tag).toUpperCase(),
        nonce: '',
        textContent: '',
        setAttribute() {},
        remove() {},
      };
    },
    head: {
      appendChild(node: any) {
        appended.push(node);
        if (node.tagName === 'SCRIPT' && allowInline) {
          (0, realEval)(String(node.textContent || ''));
        }
        return node;
      },
    },
  };
  g.window = win;
  g.document = doc;
  return { win, appended };
}

afterEach(() => {
  g.window = saved.window;
  g.document = saved.document;
  g.eval = saved.eval;
});

describe('slidev theme loader CSP strategy', () => {
  it('uses eval first without attempting an inline script when the page has no nonce', () => {
    const { win, appended } = installFakePage();
    const theme = loadThemeFromCode(THEME_CODE);
    assert.ok(theme, 'theme should load through eval');
    assert.equal(appended.length, 0, 'no inline script attempt should be made');
    assert.equal(win.__runs, 1);
  });

  it('runs an inline script with the copied nonce when the page exposes one', () => {
    const { win, appended } = installFakePage({ nonce: 'nonce-123', allowInline: true });
    const theme = loadThemeFromCode(THEME_CODE);
    assert.ok(theme, 'theme should load through the nonce inline script');
    assert.equal(appended.length, 1);
    assert.equal(appended[0].nonce, 'nonce-123');
    assert.equal(win.__runs, 1, 'a successful inline load must not also run eval');
  });

  it('falls back to eval when the inline script does not run', () => {
    const { win, appended } = installFakePage({ nonce: 'nonce-123', allowInline: false });
    const theme = loadThemeFromCode(THEME_CODE);
    assert.ok(theme, 'theme should fall back to eval');
    assert.equal(appended.length, 1);
    assert.equal(win.__runs, 1);
  });

  it('falls back to an inline script when eval is blocked', () => {
    const { win, appended } = installFakePage({ allowInline: true });
    g.eval = () => {
      throw new Error('eval blocked by CSP');
    };
    const theme = loadThemeFromCode(THEME_CODE);
    assert.ok(theme, 'theme should load through the inline fallback');
    assert.equal(appended.length, 1);
    assert.equal(win.__runs, 1);
  });
});
