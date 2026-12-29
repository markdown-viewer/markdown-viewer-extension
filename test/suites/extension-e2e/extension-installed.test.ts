/**
 * Installed-extension tests: load the REAL built Chrome extension
 * (dist/chrome) in a persistent Chromium context and verify the export
 * stylesheet collection contract + the FULL fixture matrix across the
 * three file-opening modes:
 *
 *   standalone — file:// direct browse (content-script takeover)
 *   workspace  — workspace.html directory picker + file tree + iframe preview
 *   embed      — viewer-embed.html?embed=1 fed via OPEN_DOCUMENT postMessage
 *
 * Assertions mirror the Web baseline semantics (exact computed values,
 * symmetry/zero geometry, fixed params). On top of that, each mode must
 * expose the shared content stylesheet to the export CSS collectors
 * (document.styleSheets enumeration) — this is the regression guard for the
 * insertCSS bug that silently dropped every structural rule (diagram
 * centering etc.) from exported HTML/EPUB on file:// pages.
 *
 * Runs headless via Playwright's new headless mode (chromium channel + MV3
 * extension loading are supported since the headed/new-headless merge;
 * verified against channel 'chromium' + --load-extension). Skip with
 * MV_SKIP_EXT_TESTS=1. Run `node chrome/build.js` first so dist/chrome is
 * up to date.
 *
 * IMPORTANT: all page-executed code is passed as STRINGS and arguments are
 * inlined via JSON — tsx/esbuild injects a `__name` helper into compiled
 * functions, so serializing compiled functions into the browser page fails,
 * and Playwright rejects strings with arguments.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { type Page, type Frame } from 'playwright-core';

import {
  FIXED_SETTINGS,
  POST_OPEN_DOCUMENT_JS,
  SET_STORAGE_JS,
  WAIT_RENDERED_JS,
  WAIT_STANDALONE_READY_JS,
  VIEWER_EMBED_READY_JS,
  MOCK_DIRECTORY_PICKER_JS,
  evalJs,
  installPageDiagnostics,
  launchExtensionContext,
  waitFor,
  waitForFrame,
  waitForStable,
  waitImagesJs,
  type E2ETarget as Target,
  type ExtensionContextHarness,
} from '../../helpers/extension-e2e.ts';

const SKIP_EXT = process.env.MV_SKIP_EXT_TESTS === '1';

const LAYOUT_DIR = path.resolve('test/fixtures/layout');

function px(value: string): number {
  return parseFloat(value);
}

function firstOf(measurements: Array<{ selector: string; elements: any[] }>, selector: string) {
  const item = measurements.find((m) => m.selector === selector);
  assert.ok(item, `No measurement for selector "${selector}"`);
  assert.ok(item.elements.length > 0, `Selector "${selector}" matched no elements`);
  return item.elements[0];
}

const MEASURE_JS = `(selectors) => selectors.map((selector) => {
  const nodes = Array.from(document.querySelectorAll(selector));
  return {
    selector,
    count: nodes.length,
    elements: nodes.map((node) => {
      const element = node;
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        left: rect.left, top: rect.top, width: rect.width, height: rect.height,
        marginTop: style.marginTop, marginRight: style.marginRight,
        marginBottom: style.marginBottom, marginLeft: style.marginLeft,
        paddingTop: style.paddingTop, paddingRight: style.paddingRight,
        paddingBottom: style.paddingBottom, paddingLeft: style.paddingLeft,
        borderTopWidth: style.borderTopWidth, borderRightWidth: style.borderRightWidth,
        borderBottomWidth: style.borderBottomWidth, borderLeftWidth: style.borderLeftWidth,
        fontFamily: style.fontFamily, fontSize: style.fontSize, lineHeight: style.lineHeight,
        fontWeight: style.fontWeight, fontStyle: style.fontStyle, color: style.color,
        textDecorationLine: style.textDecorationLine, textAlign: style.textAlign,
        textIndent: style.textIndent, display: style.display,
        backgroundColor: style.backgroundColor, overflowX: style.overflowX, overflowY: style.overflowY,
      };
    }),
  };
})`;

const COLLECT_CSS_JS = `() => {
  const CONTENT_TOKENS = ['#markdown-content', '#markdown-page', '.katex', '.hljs', '.mermaid', '.markmap', '.graphviz', '.plantuml', '.diagram'];
  const shouldKeep = (sel) => CONTENT_TOKENS.some((t) => sel.toLowerCase().includes(t));
  const chunks = [];
  for (const ss of Array.from(document.styleSheets)) {
    const owner = ss.ownerNode;
    if (owner && (owner.id === 'markdown-viewer-preload' || owner.id === 'mv-preview-fonts')) continue;
    try {
      const text = Array.from(ss.cssRules)
        .filter((r) => (r.type === 1 && shouldKeep(r.selectorText)) || r.type === 5 /* FONT_FACE_RULE */)
        .map((r) => r.cssText)
        .join('\\n');
      if (text) chunks.push(text);
    } catch { /* skip inaccessible sheets — like the exporter collector */ }
  }
  const theme = document.getElementById('theme-dynamic-style')?.textContent || '';
  if (theme) chunks.push(theme);
  return chunks.join('\\n');
}`;

// The viewer can be interactive before its theme stylesheet has been injected.
const WAIT_THEME_CSS_JS = `() => document.getElementById('theme-dynamic-style')?.textContent.includes('--md-page-bg')`;

/**
 * Sample the theme background coverage contract in the LIVE page:
 *  - `expected`  — the theme's page background resolved from its CSS variable
 *                  (--md-page-bg) through a probe element, so the test never
 *                  hardcodes palette values;
 *  - `contentBg` — computed background of the content root;
 *  - `pageBg`    — computed background of the #markdown-page card (the
 *                  container whose 20px gutter wraps the content).
 *
 * Invariant (standalone web preview): `pageBg` must equal `contentBg` so the
 * themed background covers the WHOLE reading sheet. If the card keeps the
 * frame surface color (pure white in light mode) the assertion fails — that
 * is the regression where the background only paints the text strip and the
 * gutter between content and container shows white.
 */
const READ_BG_COVERAGE_JS = `() => {
  const cssOf = (el) => (el ? getComputedStyle(el).backgroundColor : null);
  const content = document.querySelector('#markdown-content, .markdown-viewer-content');
  const page = document.getElementById('markdown-page');
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;background:var(--md-page-bg);';
  document.body.appendChild(probe);
  const expected = cssOf(probe);
  probe.remove();
  return {
    expected,
    contentBg: cssOf(content),
    pageBg: cssOf(page),
    hasPage: Boolean(page),
  };
}`;

describe('installed Chrome extension (three open modes × full fixture matrix)', { skip: SKIP_EXT }, () => {
  let harness: ExtensionContextHarness | undefined;
  let extensionId = '';
  let standalonePage: Page;
  let embedPage: Page;
  let workspacePage: Page;
  let inlinePage: Page;

  before(async () => {
    harness = await launchExtensionContext('mv-installed-');
    extensionId = harness.extensionId;

    standalonePage = await harness.context.newPage();
    embedPage = await harness.context.newPage();

    // Inline <markdown-viewer> element mode: the demo page hosts the element;
    // the background injects the element runtime after content detection.
    inlinePage = await harness.context.newPage();
    for (const [label, page] of [
      ['standalone', standalonePage],
      ['embed', embedPage],
      ['inline', inlinePage],
    ] as const) {
      installPageDiagnostics(page, `installed:${label}`);
    }
    await inlinePage.goto('file://' + path.resolve('demo/demo.html'), { waitUntil: 'load' });
    await waitFor(inlinePage, `() => Boolean(customElements.get('markdown-viewer'))`);
    await waitFor(inlinePage, `() => Boolean(document.querySelector('#viewer[data-mv-ready]'))`);

    // Workspace page: mock the directory picker with ALL layout fixtures so
    // the tree contains every fixture and tests switch files by clicking.
    const fixtureContents: Record<string, string> = {};
    for (const name of fs.readdirSync(LAYOUT_DIR)) {
      if (name.endsWith('.md')) {
        fixtureContents[name] = fs.readFileSync(path.join(LAYOUT_DIR, name), 'utf8');
      }
    }
    workspacePage = await harness.context.newPage();
    installPageDiagnostics(workspacePage, 'installed:workspace');
    await workspacePage.addInitScript(`(${MOCK_DIRECTORY_PICKER_JS})(${JSON.stringify(fixtureContents)})`);

    // Pin the settings used by every render.
    await embedPage.goto(`chrome-extension://${extensionId}/ui/workspace/viewer-embed.html?embed=1`);
    await waitFor(embedPage, VIEWER_EMBED_READY_JS);
    await evalJs(embedPage, SET_STORAGE_JS, { ...FIXED_SETTINGS });

    // Warm up the diagram pipeline once, outside the per-case budget. The first
    // diagram render is the expensive one: it creates the offscreen document and
    // parses the inlined ~3 MB mermaid bundle, and on a contended CI runner that
    // cold start has stalled past the per-case waitFor budget (the intermittent
    // "renders fixture: diagram-center" failure). Best effort on purpose — if it
    // cannot render here, the fixture cases below report it with real context.
    try {
      const started = Date.now();
      await openFixture('embed', 'diagram-center.md');
      await waitForContent('embed', '.diagram-block');
      // eslint-disable-next-line no-console
      console.log(`[warmup] first diagram render took ${Date.now() - started}ms`);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.log('[warmup] diagram pre-render failed:', String(error).slice(0, 300));
    }
  });

  after(async () => {
    await harness?.close();
  });

  // ── Mode plumbing ────────────────────────────────────────────────────────

  const ensureSettings = async (overrides: Record<string, unknown> = {}) => {
    await evalJs(embedPage, SET_STORAGE_JS, { ...FIXED_SETTINGS, ...overrides });
  };

  const openStandalone = async (fixtureName: string) => {
    await standalonePage.goto('file://' + path.join(LAYOUT_DIR, fixtureName), { waitUntil: 'load' });
    await waitFor(standalonePage, WAIT_STANDALONE_READY_JS);
    await evalJs(standalonePage, waitImagesJs('#markdown-content'));
  };

  const openEmbed = async (fixtureName: string) => {
    const content = fs.readFileSync(path.join(LAYOUT_DIR, fixtureName), 'utf8');
    await embedPage.goto(`chrome-extension://${extensionId}/ui/workspace/viewer-embed.html?embed=1`, { waitUntil: 'load' });
    await waitFor(embedPage, VIEWER_EMBED_READY_JS);
    await evalJs(embedPage, POST_OPEN_DOCUMENT_JS, {
      type: 'OPEN_DOCUMENT',
      content,
      filename: fixtureName,
      fileDir: '',
    });
    await waitFor(embedPage, WAIT_RENDERED_JS);
    await evalJs(embedPage, waitImagesJs('#markdown-content'));
  };

  const workspaceFrame = (): Frame => {
    const frame = workspacePage.frames().find((f) => f.url().includes('viewer-embed'));
    assert.ok(frame, 'workspace preview iframe not found');
    return frame;
  };

  /** Wait until the preview iframe finishes navigating (frame list is Node-side). */
  const waitForWorkspaceFrame = (): Promise<Frame> => waitForFrame(workspacePage, 'viewer-embed');

  const openWorkspace = async (fixtureName: string) => {
    const treeVisible = await evalJs<boolean>(workspacePage, `() => Boolean(document.querySelector('.tree-item'))`);
    if (!treeVisible) {
      await workspacePage.goto(`chrome-extension://${extensionId}/ui/workspace/workspace.html`, { waitUntil: 'load' });
      await evalJs(workspacePage, `() => { (document.querySelector('#pick-directory')).click(); return true; }`);
      await workspacePage.waitForSelector('.tree-item', { timeout: 30000 });
    }
    const clicked = await evalJs<boolean>(workspacePage, `(name) => {
      const item = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.textContent.includes(name));
      if (item) item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return Boolean(item);
    }`, fixtureName);
    assert.ok(clicked, `workspace fixture tree item not found: ${fixtureName}`);
    // The preview iframe is created lazily by the workspace bridge.
    const frame = await waitForWorkspaceFrame();
    // Ensure the click actually switched the preview to the requested file
    // before waiting for render signals — otherwise a stale render of the
    // PREVIOUS fixture can satisfy WAIT_RENDERED_JS (its content is still in
    // the DOM until the next render pass clears it).
    await waitFor(frame, VIEWER_EMBED_READY_JS);
    await waitFor(frame, `() => document.documentElement.dataset.viewerFilename === ${JSON.stringify(fixtureName)}`, 30000);
    await waitFor(frame, WAIT_RENDERED_JS);
    await evalJs(frame, waitImagesJs('#markdown-content'));
  };

  const modeTarget = (mode: string): Target => {
    if (mode === 'standalone') return standalonePage;
    if (mode === 'embed') return embedPage;
    if (mode === 'inline') return inlinePage;
    return workspaceFrame();
  };

  const openFixture = async (mode: string, fixtureName: string, overrides: Record<string, unknown> = {}) => {
    await ensureSettings(overrides);
    if (mode === 'standalone') await openStandalone(fixtureName);
    else if (mode === 'embed') await openEmbed(fixtureName);
    else if (mode === 'inline') await openInline(fixtureName);
    else await openWorkspace(fixtureName);
  };

  const openInline = async (fixtureName: string) => {
    const content = fs.readFileSync(path.join(LAYOUT_DIR, fixtureName), 'utf8');
    await evalJs(inlinePage, `(markdown) => {
      const el = document.getElementById('viewer');
      return el.render(markdown).then(() => true);
    }`, content);
    await waitFor(inlinePage, `() => {
      const c = document.querySelector('#viewer .markdown-viewer-content, #viewer #markdown-content');
      return Boolean(c && c.children.length > 0);
    }`);
    await waitFor(inlinePage, waitImagesJs('.markdown-viewer-content'));
  };

  const measure = (mode: string, selectors: string[]) => evalJs(modeTarget(mode), MEASURE_JS, selectors);

  /** Selector for the content root in the given mode. */
  const contentSel = (mode: string) => (mode === 'inline' ? '.markdown-viewer-content' : '#markdown-content');

  /**
   * Wait until a selector exists inside the content root AND stays present
   * across a short stability window. Rendering replaces #markdown-content in
   * one async pass; on a slow CI runner a measurement that lands between
   * “selector present” and a subsequent re-render pass can observe an empty
   * container, so single-shot waits are not enough.
   *
   * The wait is given the whole remaining budget rather than waitFor's default
   * 30s cap: the first mermaid render of a mode is a cold start (offscreen
   * document + inlined mermaid bundle) and has been seen to stall past 30s on a
   * contended runner while the very next diagram rendered in under 2s.
   */
  const waitForContent = async (mode: string, selector: string): Promise<void> => {
    const target = modeTarget(mode);
    const js = `() => Boolean(document.querySelector('${contentSel(mode)} ${selector}'))`;
    await waitForStable(target, js, 250, 60000);
  };

  const collectCss = (mode: string) => evalJs<string>(modeTarget(mode), COLLECT_CSS_JS);

  // ── Fixture matrix (same semantics as the Web baseline) ──────────────────

  // Each fixture renders as its OWN it() per mode (registered in the
  // mode describes below) so one broken fixture fails in isolation.

  interface MatrixFixtureCase {
    name: string;
    overrides?: Record<string, unknown>;
    run: (mode: string) => Promise<void>;
  }

  const MATRIX_FIXTURES: MatrixFixtureCase[] = [
    {
      name: "image-center-data",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] image-center-data: ${n}`;
        await waitForContent(mode, 'img');
        const m = await measure(mode, [`${contentSel(mode)} img`]);
        const img = firstOf(m, `${contentSel(mode)} img`);
        assert.equal(img.display, 'block', ctx('centered image should be block'));
        assert.equal(img.marginLeft, img.marginRight, ctx('centered image needs symmetric margins'));
        assert.ok(px(img.marginLeft) > 0, ctx('centered image needs a positive centering margin'));
      },
    },
    {
      name: "image-left-data",
      overrides: { imageLayout: 'left' },
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] image-left-data: ${n}`;
        await waitForContent(mode, 'img');
        const m = await measure(mode, [`${contentSel(mode)} img`]);
        const img = firstOf(m, `${contentSel(mode)} img`);
        assert.equal(img.marginLeft, '0px', ctx('left image must have zero margin-left'));
        assert.equal(img.display, 'block', ctx('left image should be block'));
      },
    },
    {
      name: "diagram-center",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] diagram-center: ${n}`;
        await waitForContent(mode, '.diagram-block');
        const m = await measure(mode, ['.diagram-block']);
        const block = firstOf(m, '.diagram-block');
        assert.equal(block.marginLeft, block.marginRight, ctx('centered diagram needs symmetric margins'));
        assert.ok(px(block.marginLeft) > 0, ctx('centered diagram needs a positive centering margin'));
      },
    },
    {
      name: "diagram-left",
      overrides: { diagramLayout: 'left' },
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] diagram-left: ${n}`;
        await waitForContent(mode, '.diagram-block');
        const m = await measure(mode, ['.diagram-block']);
        const block = firstOf(m, '.diagram-block');
        assert.equal(block.marginLeft, '0px', ctx('left diagram must have zero margin-left'));
        assert.equal(block.textAlign, 'left', ctx('left diagram container should be text-align:left'));
      },
    },
    {
      name: "table-center",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] table-center: ${n}`;
        await waitForContent(mode, 'table');
        const m = await measure(mode, [`${contentSel(mode)} table`]);
        const table = firstOf(m, `${contentSel(mode)} table`);
        assert.ok(Math.abs(px(table.marginLeft) - px(table.marginRight)) < 1, ctx('centered table margins symmetric within 1px'));
        assert.ok(px(table.marginLeft) > 0, ctx('centered table needs a positive centering margin'));
      },
    },
    {
      name: "table-left",
      overrides: { tableLayout: 'left' },
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] table-left: ${n}`;
        await waitForContent(mode, 'table');
        const m = await measure(mode, [`${contentSel(mode)} table`]);
        const table = firstOf(m, `${contentSel(mode)} table`);
        assert.equal(table.marginLeft, '0px', ctx('left table must have zero margin-left'));
      },
    },
    {
      name: "table-full",
      overrides: { tableLayout: 'center-full-width' },
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] table-full: ${n}`;
        await waitForContent(mode, 'table');
        const m = await measure(mode, [`${contentSel(mode)} table`]);
        const table = firstOf(m, `${contentSel(mode)} table`);
        assert.equal(table.display, 'table', ctx('full-width table should be a real table layout box'));
        // Workspace preview iframe is narrower than the 1440px baseline; the
        // semantic is "spans the content width", so require a wide table but
        // not the desktop baseline width.
        assert.ok(table.width > 400, ctx(`full-width table should span the content width (got ${table.width}px)`));
      },
    },
    {
      name: "table-cells",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] table-cells: ${n}`;
        await waitForContent(mode, 'table');
        const m = await measure(mode, ['table th', 'table td']);
        const th = firstOf(m, 'table th');
        const td = firstOf(m, 'table td');
        assert.equal(th.fontWeight, '700', ctx('table header should be bold'));
        assert.equal(td.fontWeight, '400', ctx('table body cells should be regular'));
        assert.notEqual(th.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('table header should have a background'));
        assert.ok(px(td.paddingTop) > 0 && px(td.paddingLeft) > 0, ctx('cells should keep padding'));
        assert.ok(px(td.borderTopWidth) > 0 && px(td.borderLeftWidth) > 0, ctx('cells should keep borders'));
      },
    },
    {
      name: "blockquote-body",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] blockquote-body: ${n}`;
        await waitForContent(mode, 'blockquote');
        const m = await measure(mode, ['blockquote']);
        const quote = firstOf(m, 'blockquote');
        assert.ok(px(quote.borderLeftWidth) > 0, ctx('blockquote should keep a left border'));
        assert.ok(px(quote.paddingLeft) > 0, ctx('blockquote should keep left padding'));
        assert.notEqual(quote.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('blockquote should keep a themed background'));
      },
    },
    {
      name: "body-text",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] body-text: ${n}`;
        await waitForContent(mode, 'p');
        const m = await measure(mode, [`${contentSel(mode)} p`]);
        const p = firstOf(m, `${contentSel(mode)} p`);
        // 14pt body theme: 14pt = 18.6667px, line-height 1.7 = 31.7333px.
        assert.equal(p.fontSize, '18.6667px', ctx('body font size should stay 18.6667px'));
        assert.equal(p.lineHeight, '31.7333px', ctx('body line-height should stay 1.7 (31.7333px)'));
        assert.notEqual(p.color, 'rgba(0, 0, 0, 0)', ctx('body text color should be set'));
        assert.ok(p.fontFamily.includes('FangSong'), ctx('body font stack should keep FangSong first'));
      },
    },
    {
      name: "headings",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] headings: ${n}`;
        await waitForContent(mode, 'h1');
        // The renderer streams block groups asynchronously. The h1 is an
        // early signal, so wait for the second heading explicitly before
        // taking the shared measurement snapshot.
        await waitFor(modeTarget(mode), `() => Boolean(document.querySelector('${contentSel(mode)} h2'))`, 60000);
        const m = await measure(mode, [`${contentSel(mode)} h1`, `${contentSel(mode)} h2`]);
        const h1 = firstOf(m, `${contentSel(mode)} h1`);
        const h2 = firstOf(m, `${contentSel(mode)} h2`);
        assert.ok(px(h1.marginTop) > 0 && px(h1.marginBottom) > 0, ctx('h1 should keep block spacing'));
        assert.ok(px(h2.marginTop) > 0 && px(h2.marginBottom) > 0, ctx('h2 should keep block spacing'));
        // 14pt body theme (db81b3c): h1 20pt = 26.6667px, h2 18pt = 24px.
        assert.equal(h1.fontSize, '26.6667px', ctx('h1 should stay 26.6667px'));
        assert.equal(h2.fontSize, '24px', ctx('h2 should stay 24px'));
      },
    },
    {
      name: "hr",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] hr: ${n}`;
        await waitForContent(mode, 'hr');
        const m = await measure(mode, ['hr']);
        const hr = firstOf(m, 'hr');
        assert.ok(px(hr.marginTop) > 0 && px(hr.marginBottom) > 0, ctx('hr should keep vertical margins'));
        assert.notEqual(hr.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('hr should render a visible rule'));
      },
    },
    {
      name: "text-format",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] text-format: ${n}`;
        await waitForContent(mode, 'strong');
        const m = await measure(mode, ['strong', 'em', 'del', 'a', `${contentSel(mode)} code`]);
        assert.equal(firstOf(m, 'strong').fontWeight, '700', ctx('strong should render bold'));
        assert.equal(firstOf(m, 'em').fontStyle, 'italic', ctx('em should render italic'));
        assert.equal(firstOf(m, 'del').textDecorationLine, 'line-through', ctx('del should render struck through'));
        const link = firstOf(m, 'a');
        assert.notEqual(link.color, 'rgb(23, 23, 23)', ctx('links should use an accent color, not body color'));
        assert.equal(link.textDecorationLine, 'none', ctx('links should not be underlined'));
        const code = firstOf(m, `${contentSel(mode)} code`);
        assert.notEqual(code.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('inline code should have a background'));
        assert.ok(px(code.paddingLeft) > 0, ctx('inline code should keep horizontal padding'));
        assert.ok(px(code.fontSize) < 18.6667, ctx('inline code should be smaller than the 14pt body text'));
      },
    },
    {
      name: "list",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] list: ${n}`;
        await waitForContent(mode, 'ul');
        const m = await measure(mode, ['ul', 'ol', 'ul li']);
        assert.ok(px(firstOf(m, 'ul').paddingLeft) > 0, ctx('unordered list should keep indentation padding'));
        assert.ok(px(firstOf(m, 'ol').paddingLeft) > 0, ctx('ordered list should keep indentation padding'));
        const li = firstOf(m, 'ul li');
        assert.equal(li.fontSize, '18.6667px', ctx('list items should use the body font size'));
        assert.ok(px(li.marginBottom) > 0, ctx('list items should keep bottom spacing'));
      },
    },
    {
      name: "code-block",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] code-block: ${n}`;
        await waitForContent(mode, 'pre');
        const m = await measure(mode, [`${contentSel(mode)} pre`, `${contentSel(mode)} pre.shiki`]);
        const pre = firstOf(m, `${contentSel(mode)} pre`);
        assert.equal(pre.overflowX, 'visible', ctx('pre must not be a horizontal scroll container (pagination)'));
        assert.equal(pre.overflowY, 'visible', ctx('pre must not be a vertical scroll container (pagination)'));
        assert.notEqual(pre.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('pre should have a background'));
        // ```markdown fences are rendered by Shiki (better tokenizer than
        // highlight.js); Shiki used to inline its own white/black pre
        // background, which beat the theme rule and left the fence without the
        // code surface every other block sits on.
        const fence = firstOf(m, `${contentSel(mode)} pre.shiki`);
        assert.notEqual(fence.backgroundColor, 'rgba(0, 0, 0, 0)', ctx('markdown fence should have a background'));
        assert.equal(
          fence.backgroundColor,
          pre.backgroundColor,
          ctx('markdown fence should share the code background with other code blocks'),
        );
      },
    },
    {
      name: "footnotes",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] footnotes: ${n}`;
        await waitForContent(mode, 'section.footnotes');
        const m = await measure(mode, ['section.footnotes', 'sup']);
        const section = firstOf(m, 'section.footnotes');
        assert.ok(px(section.fontSize) > 0, ctx('footnotes section should have typography'));
        firstOf(m, 'sup');
      },
    },
    {
      name: "math",
      run: async (mode) => {
        const ctx = (n: string) => `[${mode}] math: ${n}`;
        await waitForContent(mode, '.katex-display');
        const m = await measure(mode, ['.katex-display', '.katex', '.katex .msupsub .mord']);
        const display = firstOf(m, '.katex-display');
        assert.ok(px(display.marginTop) > 0 && px(display.marginBottom) > 0, ctx('display math should keep block margins'));
        assert.equal(firstOf(m, '.katex').fontSize, '18.6667px', ctx('KaTeX should follow the body font size'));
        assert.ok(px(firstOf(m, '.katex .msupsub .mord').fontSize) < px(firstOf(m, '.katex').fontSize), ctx('superscripts should be smaller than the formula'));
      },
    },
  ];

  const runCollectionContract = async (mode: string) => {
    await openFixture(mode, 'diagram-center.md');
    const css = await collectCss(mode);

    assert.ok(
      /#markdown-content \.diagram-block[^{]*\{[^}]*margin\s*:\s*20px\s+auto/.test(css),
      `[${mode}] collected stylesheet must carry the diagram centering rule`,
    );
    assert.ok(
      /#markdown-content img\s*\{[^}]*max-width\s*:\s*100%/.test(css),
      `[${mode}] collected stylesheet must carry the shared img sizing rule`,
    );
    assert.ok(
      /#markdown-content svg\s*\{[^}]*max-width\s*:\s*100%/.test(css),
      `[${mode}] collected stylesheet must carry the shared svg sizing rule`,
    );
    assert.ok(css.includes('.katex'), `[${mode}] collected stylesheet must carry KaTeX rules`);
    assert.ok(css.includes('#markdown-page'), `[${mode}] collected stylesheet must carry page-level rules`);
    // standalone/inline host pages load a FILTERED stylesheet (no @font-face)
    // while workspace/embed load the full ui/styles.css (same-origin fonts).
    if (mode === 'workspace' || mode === 'embed') {
      assert.ok(css.includes('@font-face'), `[${mode}] collected stylesheet must keep @font-face (same-origin fonts)`);
    }
  };

  for (const mode of ['standalone', 'workspace', 'embed', 'inline']) {
    describe(mode, () => {
      it('layout classes live on the render target only (single layer)', async () => {
        await openFixture(mode, 'image-center-data.md');
        await waitForContent(mode, 'img');
        const result = await evalJs<{ targetHasLayout: boolean; holders: number; single: boolean }>(modeTarget(mode), `() => {
          const root = document.querySelector('#markdown-content, .markdown-viewer-content');
          const cls = (el) => Array.from((el.className || '').split(' ')).filter((x) => x.includes('-layout-'));
          // Hosts either render into the content root itself or into a child
          // .markdown-viewer-content (content-script takeover, embed, etc.).
          const target = root.querySelector(':scope > .markdown-viewer-content') || root;
          const holders = [root, ...Array.from(root.querySelectorAll('*'))]
            .filter((el) => cls(el).length > 0);
          return {
            targetHasLayout: cls(target).length > 0,
            holders: holders.length,
            single: holders.length === 1 && holders[0] === target,
          };
        }`);
        assert.ok(
          result.targetHasLayout,
          `[${mode}] the render target must carry the layout classes`,
        );
        assert.ok(
          result.single,
          `[${mode}] layout classes must live on the render target only (single layer; got ${result.holders} holders)`,
        );
      });

      it('collects the full shared export stylesheet (diagram rule present)', async () => {
        await runCollectionContract(mode);
      });

      // One it() per fixture so a broken fixture fails in isolation and the
      // failure names the exact markdown case (slow-CI friendly).
      for (const fixture of MATRIX_FIXTURES) {
        it(`renders fixture: ${fixture.name}`, async () => {
          const runCase = async () => {
            await openFixture(mode, `${fixture.name}.md`, fixture.overrides);
            await fixture.run(mode);
          };

          try {
            await runCase();
          } catch (error) {
            // Known intermittent stall: the first render of a page can miss its
            // async slot (no console error, no plugin failure — and the next
            // fixture of the same mode renders in under 2s). Re-open the fixture
            // once; a real regression still fails on the second attempt. The
            // retry is logged, so the stall stays visible in the CI output.
            if (!/timed out/i.test(String(error))) throw error;
            // eslint-disable-next-line no-console
            console.log(`[retry] ${mode}/${fixture.name}: ${String(error).slice(0, 160)}`);
            await runCase();
          }
        });
      }
    });
  }

  for (const mode of ['workspace', 'standalone']) {
    it(`[${mode}] toolbar theme picker previews and applies a saved theme`, async (t) => {
      const viewport = standalonePage.viewportSize();
      if (mode === 'standalone' && viewport) {
        t.after(() => standalonePage.setViewportSize(viewport));
        await standalonePage.setViewportSize({ width: 390, height: 480 });
      }
      await openFixture(mode, 'body-text.md', { themeId: 'default', preferredLocale: 'zh_CN' });
      const target = modeTarget(mode);
      assert.ok(await evalJs(target, `() => document.querySelector('#download-btn').getBoundingClientRect().right <= innerWidth`));
      const readBackground = `() => getComputedStyle(document.querySelector('#markdown-content')).backgroundColor`;
      await waitFor(target, WAIT_THEME_CSS_JS);
      const originalBackground = await evalJs<string>(target, readBackground);
      await target.click('.toolbar-center #theme-btn');
      const picker = target.locator('#theme-picker');
      const midnight = picker.locator('[data-theme="midnight"]');
      await midnight.waitFor({ timeout: 5000 });
      assert.ok(await evalJs(target, `() => {
        const button = document.querySelector('#theme-btn').getBoundingClientRect();
        const menu = document.querySelector('#theme-picker').getBoundingClientRect();
        return menu.top >= button.bottom && menu.left >= 0 && menu.right <= innerWidth
          && menu.left <= button.left && menu.right >= button.right;
      }`));
      assert.equal(await picker.locator('[aria-pressed="true"]').getAttribute('data-theme'), 'default');
      const preview = await evalJs<string>(target, `() => {
        const sample = document.querySelector('[data-theme="midnight"] .theme-sample');
        return getComputedStyle(sample).backgroundColor;
      }`);
      assert.equal(await evalJs(target, readBackground), originalBackground, 'previewing themes must not restyle the document');
      assert.notEqual(preview, originalBackground);
      await midnight.click();
      await picker.waitFor({ state: 'hidden' });
      await waitFor(target, `() => getComputedStyle(document.querySelector('#markdown-content')).backgroundColor === ${JSON.stringify(preview)}`, 5000);
      await waitFor(embedPage, `async () => (await chrome.storage.local.get('markdownViewerSettings')).markdownViewerSettings.themeId === 'midnight'`, 5000);
      await target.click('#theme-btn');
      await picker.locator('[data-theme="midnight"][aria-pressed="true"]').waitFor({ timeout: 3000 });
      await midnight.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      assert.equal(await evalJs(target, readBackground), preview);

      // Restore the shared viewer and its saved preference for subsequent cases.
      await target.click('#theme-btn');
      await picker.locator('[data-theme="default"]').click();
      await waitFor(target, `() => (${readBackground})() === ${JSON.stringify(originalBackground)}`, 5000);
      await waitFor(embedPage, `async () => (await chrome.storage.local.get('markdownViewerSettings')).markdownViewerSettings.themeId === 'default'`, 5000);
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Theme background coverage (web preview)
  //
  // A theme with its own page background (typewriter → sepia tint, midnight →
  // dark blue-black) must paint the WHOLE content area. Regression: the card
  // (#markdown-page) kept the frame surface color (pure white in light mode),
  // so the 20px gutter between the content strip and the container edge
  // showed WHITE around tinted content.
  //
  // Detection is pure computed-style comparison on the live DOM: content root
  // and card must both resolve to the theme's own --md-page-bg (sampled via a
  // probe element — never a hardcoded palette value). mv-embed modes make the
  // card transparent by design; there the content root IS the reading surface
  // and must carry the theme color, which the same contentBg assertion covers.
  // ──────────────────────────────────────────────────────────────────────────
  describe('themed background covers the whole content area', () => {
    const themeCases = [
      { themeId: 'typewriter', label: 'light tinted (sepia)' },
      { themeId: 'midnight', label: 'dark' },
    ];
    for (const mode of ['standalone', 'embed', 'workspace']) {
      for (const { themeId, label } of themeCases) {
        it(`[${mode}] ${label} theme (${themeId}): no white gutter between content and container`, async () => {
          const ctx = (n: string) => `[${mode}/${themeId}] ${n}`;
          await openFixture(mode, 'body-text.md', { themeId });
          await waitFor(modeTarget(mode), WAIT_THEME_CSS_JS);
          const bg = await evalJs<{ expected: string | null; contentBg: string | null; pageBg: string | null; hasPage: boolean }>(
            modeTarget(mode),
            READ_BG_COVERAGE_JS,
          );
          assert.ok(
            bg.expected && bg.expected !== 'rgba(0, 0, 0, 0)',
            ctx(`theme --md-page-bg must resolve to a color (got ${bg.expected})`),
          );
          assert.equal(bg.contentBg, bg.expected, ctx('the content root must carry the theme page background'));
          if (bg.hasPage && bg.pageBg !== 'rgba(0, 0, 0, 0)') {
            // Card mode (standalone preview, workspace preview iframe): the
            // #markdown-page card wraps the content in a 20px gutter. Its
            // background must follow the theme page color — the regression
            // left it on the frame surface color (pure white in light mode),
            // so the gutter showed white around tinted content.
            assert.equal(
              bg.pageBg,
              bg.expected,
              ctx('the card background must follow the theme page color — the gutter between content and container must not show the frame color (white)'),
            );
          } else {
            // mv-embed: card is transparent by design; the content root fills
            // the whole reading surface (asserted above via contentBg).
            assert.equal(bg.pageBg, 'rgba(0, 0, 0, 0)', ctx('the embedded card must stay transparent by design'));
          }
        });
      }
    }
  });

  // Inline-specific concerns on top of the shared matrix above: the host page
  // must receive the shared content stylesheet in FILTERED form only.
  it('inline mode injects a filtered content stylesheet (host page untouched)', async () => {
    await openFixture('inline', 'diagram-center.md');
    const hasStyles = await evalJs<boolean>(inlinePage, `() => {
      const style = document.getElementById('mv-content-styles');
      return Boolean(style && style.textContent.includes('.diagram-block'));
    }`);
    assert.ok(hasStyles, 'inline mode must inject the shared content styles (diagram rule present)');
    // The host page itself must not be restyled by global rules.
    const hostClean = await evalJs<boolean>(inlinePage, `() => {
      const wrap = document.querySelector('.viewer-wrap');
      return Boolean(wrap && getComputedStyle(wrap).overflowY !== 'hidden');
    }`);
    assert.ok(hostClean, 'the filtered stylesheet must not leak global body rules into the host page');
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Footnote-only race (fresh <markdown-viewer> element, pre-set value)
  //
  // Regression guard for: "a document with footnotes rendered through a
  // <markdown-viewer> element sometimes shows ONLY the footnote section".
  //
  // Root cause (fixed in viewer-controller.ts): at attach time the element
  // starts the initial render (applyCurrentAttributes) while switchTheme('')
  // concurrently runs the theme apply + rerender flow. The rerender
  // (forceRender) aborts the initial render; the aborted render's streaming
  // bailed out BUT its applyFootnotes still appended the footnote section
  // into the new render's container. The new render then saw a non-empty
  // container, took the incremental path, found zero diffs (identical
  // content) and never rebuilt the body — leaving ONLY footnotes.
  //
  // Fix: aborted renders must not touch the container further (skip
  // applyFootnotes + block appends after the abort), and the incremental
  // path must fall back to a full rebuild when the container no longer
  // mirrors the document's block list.
  //
  // The fixture (test/fixtures/regression/footnote-race.md) is the original
  // repro document (temp/test.md): it is large enough that the race window
  // (settings reads + chunked streaming) reliably overlaps the attach-time
  // theme rerender. Pre-fix this failed ~60% of the time per iteration; the
  // loop below makes a regression essentially certain to fail.
  it('fresh element with pre-set value renders the body (no footnote-only state)', async () => {
    const content = fs.readFileSync(path.resolve('test/fixtures/regression/footnote-race.md'), 'utf8');
    for (let i = 0; i < 8; i++) {
      // Create a FRESH element and set value in the same task, before the
      // runtime attaches — the exact pattern that raced the initial render
      // against the attach-time theme rerender.
      await evalJs(inlinePage, `(md) => {
        const old = document.getElementById('mv-race-probe');
        if (old) old.remove();
        const probe = document.createElement('div');
        probe.id = 'mv-race-probe';
        document.body.appendChild(probe);
        const el = document.createElement('markdown-viewer');
        el.setAttribute('mode', 'inline');
        probe.appendChild(el);
        el.setAttribute('value', md);
        return true;
      }`, content);
      await waitFor(inlinePage, `() => {
        const c = document.querySelector('#mv-race-probe .markdown-viewer-content');
        return Boolean(c && c.children.length > 0);
      }`, 20000);
      // The footnote section is appended at the END of the render pipeline, so
      // its presence marks the render as settled (mid-stream samples have no
      // footnotes yet). On the buggy build it also appears — but as the ONLY
      // child (body never rebuilt) — the body assertion below catches that.
      await waitFor(inlinePage, `() => Boolean(
        document.querySelector('#mv-race-probe .md-footnotes-container')
      )`, 20000);
      // The attach-time theme switch can re-render (clear + rebuild) right
      // after the first render finishes — let the container settle before
      // sampling so a mid-rebuild snapshot is not mistaken for a bug.
      await waitForStable(inlinePage, `() => {
        const c = document.querySelector('#mv-race-probe .markdown-viewer-content');
        return Boolean(c && c.querySelectorAll('.md-block').length > 1);
      }`, 500, 20000);
      const state = await evalJs<{ body: number; foot: number; blocks: number }>(inlinePage, `() => {
        const c = document.querySelector('#mv-race-probe .markdown-viewer-content');
        const blocks = Array.from(c.children).filter((n) => n.classList && n.classList.contains('md-block'));
        const foot = blocks.filter((b) => b.classList.contains('md-footnotes-container'));
        const body = blocks.filter((b) => !b.classList.contains('md-footnotes-container'));
        return { body: body.length, foot: foot.length, blocks: blocks.length };
      }`);
      assert.ok(state.foot >= 1, `iteration ${i}: footnote section must be present (blocks=${state.blocks})`);
      assert.ok(
        state.body > 0,
        `iteration ${i}: body must be rendered — footnote-only state (body=${state.body}, foot=${state.foot})`,
      );
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Real element runtime: locateLine() (inline <markdown-viewer>)
  // ──────────────────────────────────────────────────────────────────────────

  it('inline element locateLine() maps lines, scrolls the host container, highlights and reports not-found reasons', async () => {
    const outcome = await evalJs<{
      first: { status: string; blockId?: string; blockIds?: string[]; precision?: string; endLine?: number };
      last: { status: string };
      validContainer: { status: string };
      noBlock: { status: string; reason?: string };
      outOfRange: { status: string; reason?: string };
      negative: { status: string; reason?: string };
      badContainer: { status: string; reason?: string };
      highlightFalse: { status: string };
      markersFirst: Array<{ line: string | null; end: string | null }>;
      markersAfterSecond: Array<{ line: string | null; end: string | null }>;
      markersAfterNoBlock: number;
      markersAfterOutOfRange: number;
      markersAfterBadContainer: number;
      markersAfterClear: number;
      markersAfterHighlightFalse: number;
      topOffsetDelta: number | null;
      scrollTopLast: number;
      outlineColor: string;
    }>(inlinePage, `
      async () => {
        const host = document.createElement('div');
        host.id = 'mv-locate-basic';
        document.body.appendChild(host);
        const scroller = document.createElement('div');
        scroller.className = 'mv-locate-scroller';
        scroller.style.cssText = 'height:180px;max-height:180px;overflow-y:auto;';
        host.appendChild(scroller);
        const el = document.createElement('markdown-viewer');
        el.setAttribute('mode', 'inline');
        scroller.appendChild(el);
        for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const lines = ['# Heading', '', 'Paragraph start', 'Paragraph line two', 'Paragraph line three', ''];
        for (let i = 0; i < 45; i += 1) {
          lines.push('Para ' + i + ' a');
          lines.push('Para ' + i + ' b');
          lines.push('');
        }
        lines.push('Tail line');
        const md = lines.join('\\n');
        const lastLine = lines.length - 1;
        await el.render(md);

        const first = await el.locateLine(2, { topOffset: 12 });
        const hit = el.querySelector('.md-block[data-mv-locate-hit="true"]');
        const block = el.querySelector('.md-block[data-line="2"]');
        const markersFirst = Array.from(el.querySelectorAll('.md-block[data-mv-locate-hit="true"]')).map((b) => ({
          line: b.getAttribute('data-mv-locate-line'),
          end: b.getAttribute('data-mv-locate-end-line'),
        }));
        const topOffsetDelta = hit && block
          ? Number((block.getBoundingClientRect().top - scroller.getBoundingClientRect().top).toFixed(2))
          : null;
        const outlineColor = hit ? getComputedStyle(hit).outlineColor : '';

        await el.locateLine(4);
        const markersAfterSecond = Array.from(el.querySelectorAll('.md-block[data-mv-locate-hit="true"]')).map((b) => ({
          line: b.getAttribute('data-mv-locate-line'),
          end: b.getAttribute('data-mv-locate-end-line'),
        }));

        const last = await el.locateLine(lastLine, { topOffset: 10 });
        const scrollTopLast = scroller.scrollTop;

        const noBlock = await el.locateLine(1);
        const markersAfterNoBlock = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;
        const outOfRange = await el.locateLine(999999);
        const markersAfterOutOfRange = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;
        const negative = await el.locateLine(-1);

        const highlightFalse = await el.locateLine(lastLine, { highlight: false });
        const markersAfterHighlightFalse = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;

        el.setAttribute('scroll-container', '#definitely-missing');
        await new Promise((r) => setTimeout(r, 60));
        const badContainer = await el.locateLine(lastLine);
        const markersAfterBadContainer = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;

        el.setAttribute('scroll-container', '.mv-locate-scroller');
        await new Promise((r) => setTimeout(r, 60));
        const validContainer = await el.locateLine(lastLine);
        el.clearLocate();
        await new Promise((r) => setTimeout(r, 40));
        const markersAfterClear = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;

        host.remove();
        return {
          first,
          last,
          validContainer,
          noBlock,
          outOfRange,
          negative,
          badContainer,
          highlightFalse,
          markersFirst,
          markersAfterSecond,
          markersAfterNoBlock,
          markersAfterOutOfRange,
          markersAfterBadContainer,
          markersAfterClear,
          markersAfterHighlightFalse,
          topOffsetDelta,
          scrollTopLast,
          outlineColor,
        };
      }
    `);
    assert.equal(outcome.first.status, 'located');
    assert.equal(outcome.first.precision, 'block');
    assert.ok(outcome.first.blockId, 'located result must carry blockId');
    assert.equal(outcome.markersFirst.length, 1);
    assert.deepEqual(outcome.markersFirst[0], { line: '2', end: '2' });
    assert.ok(outcome.topOffsetDelta !== null && Math.abs(outcome.topOffsetDelta - 12) <= 2,
      `topOffset should place the block ~12px below the scroller top (got ${outcome.topOffsetDelta})`);
    assert.ok(outcome.outlineColor && outcome.outlineColor !== 'rgb(0, 0, 0)' && outcome.outlineColor !== 'none',
      `highlight outline must be visible (got ${outcome.outlineColor})`);
    assert.deepEqual(outcome.markersAfterSecond, [{ line: '2', end: '4' }]);
    assert.equal(outcome.last.status, 'located');
    assert.ok(outcome.scrollTopLast > 0, 'host scroll container must be scrolled');
    assert.equal(outcome.noBlock.status, 'not-found');
    assert.equal(outcome.noBlock.reason, 'no-block');
    assert.equal(outcome.markersAfterNoBlock, 0, 'not-found must clear old markers');
    assert.equal(outcome.outOfRange.reason, 'line-out-of-range');
    assert.equal(outcome.markersAfterOutOfRange, 0);
    assert.equal(outcome.negative.reason, 'line-out-of-range');
    assert.equal(outcome.highlightFalse.status, 'located');
    assert.equal(outcome.markersAfterHighlightFalse, 0, 'highlight:false must not leave markers');
    assert.equal(outcome.badContainer.reason, 'scroll-container-not-found');
    assert.equal(outcome.markersAfterBadContainer, 0, 'scroll-container-not-found must clear old markers');
    assert.equal(outcome.validContainer.status, 'located');
    assert.equal(outcome.markersAfterClear, 0, 'clearLocate() must clear markers');
  });

  it('inline element locateLine() waits for render/placeholders, times out, and cancels stale requests', async () => {
    const outcome = await evalJs<{
      immediate: { status: string };
      firstCancelled: { status: string; reason?: string };
      secondLocated: { status: string };
      cleared: { status: string; reason?: string };
      locatedAfterPlaceholder: { status: string };
      timedOut: { status: string; reason?: string };
      newer: { status: string };
      laterCancelled: { status: string; reason?: string };
      markers: Array<{ line: string | null }>;
    }>(inlinePage, `
      async () => {
        const host = document.createElement('div');
        host.id = 'mv-locate-await';
        document.body.appendChild(host);

        const el1 = document.createElement('markdown-viewer');
        el1.setAttribute('mode', 'inline');
        el1.setAttribute('value', '# A\\n\\nline a\\nline b\\n\\nline c');
        host.appendChild(el1);
        const immediate = await el1.locateLine(5);

        const el2 = document.createElement('markdown-viewer');
        el2.setAttribute('mode', 'inline');
        el2.setAttribute('value', '# B\\n\\nfirst\\nsecond\\n\\nthird');
        host.appendChild(el2);
        const p1 = el2.locateLine(2);
        const p2 = el2.locateLine(5);
        const firstCancelled = await p1;
        const secondLocated = await p2;

        const el3 = document.createElement('markdown-viewer');
        el3.setAttribute('mode', 'inline');
        el3.setAttribute('value', '# C\\n\\nfoo\\nbar');
        host.appendChild(el3);
        const p3 = el3.locateLine(2);
        el3.clearLocate();
        const cleared = await p3;

        for (let i = 0; i < 600 && !el1.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await el1.render('# A\\n\\nline a\\nline b\\n\\nline c');
        el1.scrollIntoView();

        const block2 = el1.querySelector('.md-block[data-line="2"]');
        const ph = document.createElement('span');
        ph.className = 'async-placeholder';
        ph.textContent = 'pending';
        block2.appendChild(ph);
        const waitPromise = el1.locateLine(2, { timeoutMs: 1500 });
        setTimeout(() => ph.remove(), 120);
        const locatedAfterPlaceholder = await waitPromise;

        const ph2 = document.createElement('span');
        ph2.className = 'async-placeholder';
        ph2.textContent = 'pending';
        block2.appendChild(ph2);
        const timedOut = await el1.locateLine(2, { timeoutMs: 120 });
        ph2.remove();

        const block5 = el1.querySelector('.md-block[data-line="5"]');
        const ph3 = document.createElement('span');
        ph3.className = 'async-placeholder';
        ph3.textContent = 'pending';
        block5.appendChild(ph3);
        const laterPromise = el1.locateLine(5, { timeoutMs: 1500 });
        await new Promise((r) => setTimeout(r, 80));
        const newer = await el1.locateLine(2);
        const laterCancelled = await laterPromise;
        await new Promise((r) => setTimeout(r, 60));
        const markers = Array.from(el1.querySelectorAll('.md-block[data-mv-locate-hit="true"]')).map((b) => ({
          line: b.getAttribute('data-mv-locate-line'),
        }));
        ph3.remove();

        host.remove();
        return {
          immediate,
          firstCancelled,
          secondLocated,
          cleared,
          locatedAfterPlaceholder,
          timedOut,
          newer,
          laterCancelled,
          markers,
        };
      }
    `);
    assert.equal(outcome.immediate.status, 'located', 'locateLine must wait for a pending value render');
    assert.equal(outcome.firstCancelled.status, 'not-found');
    assert.equal(outcome.firstCancelled.reason, 'cancelled');
    assert.equal(outcome.secondLocated.status, 'located');
    assert.equal(outcome.cleared.status, 'not-found');
    assert.equal(outcome.cleared.reason, 'cancelled');
    assert.equal(outcome.locatedAfterPlaceholder.status, 'located',
      'placeholders before the target line must be waited for, not rejected as block-not-rendered');
    assert.equal(outcome.timedOut.status, 'not-found');
    assert.equal(outcome.timedOut.reason, 'timeout');
    assert.equal(outcome.newer.status, 'located');
    assert.equal(outcome.laterCancelled.status, 'not-found');
    assert.equal(outcome.laterCancelled.reason, 'cancelled');
    assert.deepEqual(outcome.markers, [{ line: '2' }],
      'cancelling an older locate must not clear the newer locate markers');
  });

  it('inline element reconnect preserves DOM, rebinds the scroll container, and keeps host TOC ids isolated', async () => {
    const outcome = await evalJs<{
      hitBefore: boolean;
      preserved: boolean;
      addedBlocks: number;
      afterReconnect: { status: string };
      scrollB: number;
      hostWrapperScroll: number;
      hostTocText: string | null;
      hostContentText: string | null;
      iframeHasIframe: boolean;
      iframeHasBlocks: boolean;
      iframeLocate: { status: string };
    }>(inlinePage, `
      async () => {
        const hostToc = document.createElement('div');
        hostToc.id = 'table-of-contents';
        hostToc.textContent = 'host-toc';
        const hostWrap = document.createElement('div');
        hostWrap.id = 'markdown-wrapper';
        hostWrap.style.cssText = 'height:80px;overflow-y:auto;';
        hostWrap.textContent = 'host-wrapper';
        const hostContent = document.createElement('div');
        hostContent.id = 'markdown-content';
        hostContent.textContent = 'host-content';
        document.body.append(hostWrap, hostToc, hostContent);

        const host = document.createElement('div');
        host.id = 'mv-locate-reconnect';
        document.body.appendChild(host);
        const scrollerA = document.createElement('div');
        scrollerA.id = 'mv-scroller-a';
        scrollerA.style.cssText = 'height:120px;overflow-y:auto;';
        host.appendChild(scrollerA);
        const el = document.createElement('markdown-viewer');
        el.setAttribute('mode', 'inline');
        scrollerA.appendChild(el);
        for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const lines = ['# Reconnect'];
        for (let i = 0; i < 30; i += 1) {
          lines.push('');
          lines.push('para ' + i);
        }
        const md = lines.join('\\n');
        await el.render(md);
        await el.locateLine(30);
        const hitBefore = Boolean(el.querySelector('.md-block[data-mv-locate-hit="true"]'));
        const beforeNode = el.querySelector('.md-block');
        if (beforeNode) beforeNode.dataset.probe = 'keep';

        let addedBlocks = 0;
        const mo = new MutationObserver((records) => {
          for (const record of records) {
            record.addedNodes.forEach((n) => {
              if (n instanceof HTMLElement && (n.classList?.contains('md-block') || n.querySelector?.('.md-block'))) {
                addedBlocks += 1;
              }
            });
          }
        });
        mo.observe(el, { childList: true, subtree: true });

        const scrollerB = document.createElement('div');
        scrollerB.id = 'mv-scroller-b';
        scrollerB.style.cssText = 'height:100px;overflow-y:auto;';
        host.appendChild(scrollerB);
        el.remove();
        scrollerB.appendChild(el);
        await new Promise((r) => setTimeout(r, 120));
        mo.disconnect();

        const afterNode = el.querySelector('.md-block');
        const preserved = Boolean(beforeNode && afterNode === beforeNode && afterNode.dataset.probe === 'keep');
        const afterReconnect = await el.locateLine(lines.length - 1, { topOffset: 8 });
        const scrollB = scrollerB.scrollTop;
        const hostWrapperScroll = hostWrap.scrollTop;
        const hostTocText = hostToc.textContent;
        const hostContentText = hostContent.textContent;

        const iframeEl = document.createElement('markdown-viewer');
        iframeEl.setAttribute('mode', 'iframe');
        iframeEl.setAttribute('value', '# Iframe Compat\\n\\nbody');
        host.appendChild(iframeEl);
        for (let i = 0; i < 600 && !iframeEl.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const iframeHasIframe = Boolean(iframeEl.querySelector('iframe'));
        const iframeHasBlocks = Boolean(iframeEl.querySelector('.markdown-viewer-content .md-block'));
        const iframeLocate = await iframeEl.locateLine(2);

        host.remove();
        hostWrap.remove();
        hostToc.remove();
        hostContent.remove();
        return {
          hitBefore,
          preserved,
          addedBlocks,
          afterReconnect,
          scrollB,
          hostWrapperScroll,
          hostTocText,
          hostContentText,
          iframeHasIframe,
          iframeHasBlocks,
          iframeLocate,
        };
      }
    `);
    assert.equal(outcome.hitBefore, true);
    assert.equal(outcome.preserved, true, 'reconnecting the element must preserve the rendered DOM nodes');
    assert.equal(outcome.addedBlocks, 0, 'reconnecting must not re-render blocks');
    assert.equal(outcome.afterReconnect.status, 'located');
    assert.ok(outcome.scrollB > 0, 'locateLine must scroll the new scroll container after reconnect');
    assert.equal(outcome.hostWrapperScroll, 0, 'host #markdown-wrapper must never be scrolled');
    assert.equal(outcome.hostTocText, 'host-toc', 'host #table-of-contents must stay untouched');
    assert.equal(outcome.hostContentText, 'host-content', 'host #markdown-content must stay untouched');
    assert.equal(outcome.iframeHasIframe, false, 'mode="iframe" must render inline (no iframe element)');
    assert.equal(outcome.iframeHasBlocks, true);
    assert.equal(outcome.iframeLocate.status, 'located');
  });

  it('inline element locateLine() keeps the 0-based CRLF/blank/frontmatter line contract', async () => {
    const baseOutcome = await evalJs<{
      title: { status: string; blockIds?: string[] };
      blank: { status: string; reason?: string };
      multiStart: { status: string; blockId?: string };
      multiSecond: { status: string; blockId?: string; endLine?: number };
      hidden: { status: string; reason?: string };
      heading: { status: string };
      markerAfterTitle: Array<{ line: string | null }>;
      markerAfterBlank: number;
    }>(inlinePage, `
      async () => {
        const host = document.createElement('div');
        host.id = 'mv-locate-lines';
        document.body.appendChild(host);
        const el = document.createElement('markdown-viewer');
        el.setAttribute('mode', 'inline');
        host.appendChild(el);
        for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const crlf = '\\n\\n# Title\\r\\n\\r\\nfirst\\r\\nsecond\\r\\n';
        await el.render(crlf);
        const title = await el.locateLine(2);
        const markerAfterTitle = Array.from(el.querySelectorAll('.md-block[data-mv-locate-hit="true"]')).map((b) => ({
          line: b.getAttribute('data-mv-locate-line'),
        }));
        const blank = await el.locateLine(1);
        const markerAfterBlank = el.querySelectorAll('.md-block[data-mv-locate-hit]').length;
        const multiStart = await el.locateLine(4);
        const multiSecond = await el.locateLine(5);

        const fm = '---\\ntitle: hidden\\n---\\n\\n# After\\n\\nbody';
        await el.render(fm);
        const hidden = await el.locateLine(0);
        const heading = await el.locateLine(4);
        host.remove();
        return { title, blank, multiStart, multiSecond, hidden, heading, markerAfterTitle, markerAfterBlank };
      }
    `);
    assert.equal(baseOutcome.title.status, 'located');
    assert.deepEqual(baseOutcome.markerAfterTitle, [{ line: '2' }]);
    assert.equal(baseOutcome.blank.reason, 'no-block');
    assert.equal(baseOutcome.markerAfterBlank, 0);
    assert.equal(baseOutcome.multiStart.status, 'located');
    assert.equal(baseOutcome.multiSecond.status, 'located');
    assert.equal(baseOutcome.multiSecond.blockId, baseOutcome.multiStart.blockId);
    assert.equal(baseOutcome.multiSecond.endLine, 5);
    assert.equal(baseOutcome.hidden.reason, 'hidden-block');
    assert.equal(baseOutcome.heading.status, 'located');

    // Frontmatter visible (raw/table) is locatable at block precision.
    const settingsPage = await harness!.context.newPage();
    try {
      await settingsPage.goto(
        `chrome-extension://${harness!.extensionId}/ui/workspace/viewer-embed.html?embed=1`,
        { waitUntil: 'load' },
      );
      for (const mode of ['raw', 'table']) {
        await evalJs(settingsPage, SET_STORAGE_JS, { ...FIXED_SETTINGS, frontmatterDisplay: mode });
        const locatable = await evalJs<{ status: string; precision?: string; blockIds?: string[] }>(inlinePage, `
          async () => {
            const host = document.createElement('div');
            host.id = 'mv-locate-frontmatter-${mode}';
            document.body.appendChild(host);
            const el = document.createElement('markdown-viewer');
            el.setAttribute('mode', 'inline');
            host.appendChild(el);
            for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
              await new Promise((r) => setTimeout(r, 10));
            }
            await el.render('---\\ntitle: shown\\n---\\n\\n# After');
            const result = await el.locateLine(0);
            host.remove();
            return result;
          }
        `);
        assert.equal(locatable.status, 'located', `frontmatterDisplay=${mode} must make frontmatter locatable`);
        assert.equal(locatable.precision, 'block');
        assert.ok(locatable.blockIds && locatable.blockIds.length === 1);
      }
    } finally {
      await evalJs(settingsPage, SET_STORAGE_JS, { ...FIXED_SETTINGS, frontmatterDisplay: 'hide' }).catch(() => undefined);
      await settingsPage.close();
    }
  });

  it('inline element locateLine() maps list/code/table blocks, multi-block ranges and window fallback', async () => {
    const outcome = await evalJs<{
      list: { status: string; blockId?: string };
      code: { status: string; blockId?: string };
      table: { status: string; blockId?: string };
      multi: { status: string; blockIds?: string[] };
      windowLocate: { status: string };
      blockIds: { list: string | null; code: string | null; table: string | null };
      markers: Array<{ line: string | null; end: string | null }>;
      listMarker: Array<{ line: string | null; end: string | null }>;
      codeMarker: Array<{ line: string | null; end: string | null }>;
      tableMarker: Array<{ line: string | null; end: string | null }>;
      multiMarkers: Array<{ line: string | null; end: string | null }>;
      windowScrollY: number;
      lastLine: number;
    }>(inlinePage, `
      async () => {
        window.scrollTo(0, 0);
        const host = document.createElement('div');
        host.id = 'mv-locate-blocks';
        document.body.appendChild(host);
        const el = document.createElement('markdown-viewer');
        el.setAttribute('mode', 'inline');
        host.appendChild(el);
        for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        const fence = String.fromCharCode(96, 96, 96);
        const lines = [
          '# Heading',
          '',
          '- item a',
          '- item b',
          '',
          fence + 'js',
          'const x = 1;',
          'const y = 2;',
          fence,
          '',
          '| a | b |',
          '| - | - |',
          '| 1 | 2 |',
          '| 3 | 4 |',
          '',
        ];
        for (let i = 0; i < 70; i += 1) {
          lines.push('');
          lines.push('Para ' + i);
        }
        const md = lines.join('\\n');
        await el.render(md);

        const blockIdFor = (startLine) => {
          const block = el.querySelector('.md-block[data-line="' + startLine + '"]');
          return block ? block.getAttribute('data-block-id') : null;
        };
        const blockIds = { list: blockIdFor(2), code: blockIdFor(5), table: blockIdFor(10) };
        const collectMarkers = () => Array.from(el.querySelectorAll('.md-block[data-mv-locate-hit="true"]')).map((b) => ({
          line: b.getAttribute('data-mv-locate-line'),
          end: b.getAttribute('data-mv-locate-end-line'),
        }));

        const list = await el.locateLine(3);
        const listMarker = collectMarkers();
        const code = await el.locateLine(7);
        const codeMarker = collectMarkers();
        const table = await el.locateLine(12);
        const tableMarker = collectMarkers();
        const multi = await el.locateLine(2, { endLine: 12 });
        const multiMarkers = collectMarkers();
        const windowLocate = await el.locateLine(lines.length - 1, { topOffset: 10 });
        const windowScrollY = window.scrollY;
        const markers = collectMarkers();
        host.remove();
        window.scrollTo(0, 0);
        return {
          list,
          code,
          table,
          multi,
          windowLocate,
          blockIds,
          markers,
          listMarker,
          codeMarker,
          tableMarker,
          multiMarkers,
          windowScrollY,
          lastLine: lines.length - 1,
        };
      }
    `);
    assert.equal(outcome.list.status, 'located');
    assert.equal(outcome.list.blockId, outcome.blockIds.list);
    assert.deepEqual(outcome.listMarker, [{ line: '2', end: '3' }]);
    assert.equal(outcome.code.status, 'located');
    assert.equal(outcome.code.blockId, outcome.blockIds.code);
    assert.deepEqual(outcome.codeMarker, [{ line: '5', end: '7' }]);
    assert.equal(outcome.table.status, 'located');
    assert.equal(outcome.table.blockId, outcome.blockIds.table);
    assert.deepEqual(outcome.tableMarker, [{ line: '10', end: '12' }]);
    assert.equal(outcome.multi.status, 'located');
    assert.equal(outcome.multi.blockIds?.length, 3, 'cross-block endLine must report all intersecting blocks');
    assert.deepEqual(outcome.multiMarkers, [
      { line: '2', end: '3' },
      { line: '5', end: '8' },
      { line: '10', end: '12' },
    ]);
    assert.equal(outcome.windowLocate.status, 'located');
    assert.ok(outcome.windowScrollY > 0, 'without an ancestor scroll container locateLine must scroll the window/document');
    assert.deepEqual(outcome.markers, [{ line: String(outcome.lastLine), end: String(outcome.lastLine) }]);
  });

  it('inline element invalid scroll-container warns and falls back for scroll-line/scrollToAnchor, and rebinds reverse sync', async () => {
    const warnings: string[] = [];
    const onConsole = (message: { type: () => string; text: () => string }) => {
      const type = message.type();
      if (type === 'warning' || type === 'error') warnings.push(message.text());
    };
    inlinePage.on('console', onConsole as never);
    try {
      const outcome = await evalJs<{
        headingId: string;
        scrollAfterLine: number;
        scrollAfterAnchor: number;
        beforeRebind: number;
        beforeSecond: number;
        afterSecond: number;
      }>(inlinePage, `
        async () => {
          const host = document.createElement('div');
          host.id = 'mv-locate-sync';
          document.body.appendChild(host);
          const scrollerA = document.createElement('div');
          scrollerA.id = 'mv-sync-a';
          scrollerA.style.cssText = 'height:140px;overflow-y:auto;';
          host.appendChild(scrollerA);
          const el = document.createElement('markdown-viewer');
          el.setAttribute('mode', 'inline');
          scrollerA.appendChild(el);
          for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          const lines = ['# Top', ''];
          for (let i = 0; i < 25; i += 1) {
            lines.push('para ' + i + ' one');
            lines.push('para ' + i + ' two');
            lines.push('');
          }
          lines.push('## Target Section', '');
          for (let i = 0; i < 25; i += 1) {
            lines.push('after ' + i);
            lines.push('');
          }
          await el.render(lines.join('\\n'));
          await new Promise((r) => setTimeout(r, 300));
          const headingId = el.querySelector('h2') ? el.querySelector('h2').id : '';

          el.setAttribute('scroll-container', '#missing-sync-scroller');
          await new Promise((r) => setTimeout(r, 80));
          el.setAttribute('scroll-line', '20');
          await new Promise((r) => setTimeout(r, 150));
          const scrollAfterLine = scrollerA.scrollTop;

          scrollerA.scrollTop = 0;
          await new Promise((r) => setTimeout(r, 400));
          el.scrollToAnchor(headingId);
          await new Promise((r) => setTimeout(r, 500));
          const scrollAfterAnchor = scrollerA.scrollTop;

          await new Promise((r) => setTimeout(r, 400));
          const linesSeen = [];
          const onLine = (event) => linesSeen.push(event.detail.line);
          el.addEventListener('scrolllinechange', onLine);
          scrollerA.scrollTop = 220;
          scrollerA.dispatchEvent(new Event('scroll'));
          await new Promise((r) => setTimeout(r, 80));
          const beforeRebind = linesSeen.length;

          const scrollerB = document.createElement('div');
          scrollerB.id = 'mv-sync-b';
          scrollerB.style.cssText = 'height:140px;overflow-y:auto;';
          host.appendChild(scrollerB);
          el.setAttribute('scroll-container', '#mv-sync-b');
          scrollerA.removeChild(el);
          scrollerB.appendChild(el);
          await new Promise((r) => setTimeout(r, 300));
          const beforeSecond = linesSeen.length;
          scrollerB.scrollTop = 180;
          scrollerB.dispatchEvent(new Event('scroll'));
          await new Promise((r) => setTimeout(r, 80));
          const afterSecond = linesSeen.length;
          el.removeEventListener('scrolllinechange', onLine);
          host.remove();
          return { headingId, scrollAfterLine, scrollAfterAnchor, beforeRebind, beforeSecond, afterSecond };
        }
      `);
      assert.ok(outcome.headingId, 'heading id must exist for scrollToAnchor');
      assert.ok(outcome.scrollAfterLine > 0, 'scroll-line must fall back to auto-detected container');
      assert.ok(outcome.scrollAfterAnchor > 0, 'scrollToAnchor must fall back to auto-detected container');
      assert.ok(outcome.beforeRebind > 0, 'reverse scrolllinechange must fire before rebind');
      assert.ok(outcome.afterSecond > outcome.beforeSecond,
        'reverse scrolllinechange must fire on the rebound container');
      assert.ok(
        warnings.some((text) => text.includes('scroll-container selector not found')),
        `expected an invalid scroll-container warning, got: ${JSON.stringify(warnings.slice(0, 5))}`,
      );
    } finally {
      inlinePage.off('console', onConsole as never);
    }
  });

  it('inline element locateLine() waits through theme rerenders, clears markers, re-syncs offline theme and cleans up removed controllers', async () => {
    const settingsPage = await harness!.context.newPage();
    try {
      await settingsPage.goto(
        `chrome-extension://${harness!.extensionId}/ui/workspace/viewer-embed.html?embed=1`,
        { waitUntil: 'load' },
      );
      const broadcastTheme = (themeId: string) => evalJs<{ sent: number }>(settingsPage, `
        (themeId) => new Promise((resolve) => {
          chrome.tabs.query({ url: 'file://*/*' }, (tabs) => {
            const list = (tabs || []).filter((tab) => (tab.url || '').includes('/demo/demo.html'));
            for (const tab of list) {
              chrome.tabs.sendMessage(tab.id, {
                id: 'e2e-theme',
                type: 'SETTING_CHANGED',
                payload: { key: 'themeId', value: themeId },
              }, () => void chrome.runtime.lastError);
            }
            resolve({ sent: list.length });
          });
        })
      `, themeId);

      const setup = await evalJs<{ line: number }>(inlinePage, `
        async () => {
          const host = document.createElement('div');
          host.id = 'mv-locate-theme';
          document.body.appendChild(host);
          const scroller = document.createElement('div');
          scroller.id = 'mv-theme-scroller';
          scroller.style.cssText = 'height:140px;overflow-y:auto;';
          host.appendChild(scroller);
          const el = document.createElement('markdown-viewer');
          el.id = 'mv-theme-el';
          el.setAttribute('mode', 'inline');
          scroller.appendChild(el);
          for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          const lines = ['# Theme'];
          for (let i = 0; i < 40; i += 1) {
            lines.push('');
            lines.push('theme para ' + i);
          }
          await el.render(lines.join('\\n'));
          const locate = await el.locateLine(30);
          return { line: locate.line };
        }
      `);
      assert.equal(setup.line, 30);

      const broadcast = await broadcastTheme('midnight');
      assert.ok(broadcast.sent > 0, 'theme broadcast must reach the demo page tab');
      await waitFor(inlinePage, `() => document.documentElement.classList.contains('dark')`, 15000);
      await waitFor(inlinePage, `() => {
        const el = document.getElementById('mv-theme-el');
        return Boolean(el && el.querySelectorAll('.md-block[data-mv-locate-hit]').length === 0);
      }`, 15000);

      // Hold locateLine on a pending placeholder, then switch themes while it
      // is waiting: the theme rerender must be awaited and the locate must end
      // up located on the rerendered DOM (not cancelled / not block-not-rendered).
      const placeholderInjected = await evalJs<boolean>(inlinePage, `
        () => {
          const el = document.getElementById('mv-theme-el');
          const block = el.querySelector('.md-block[data-line="30"]');
          if (block) {
            const placeholder = document.createElement('span');
            placeholder.className = 'async-placeholder';
            placeholder.textContent = 'pending';
            block.appendChild(placeholder);
          }
          window.__pendingLocate = el.locateLine(30, { timeoutMs: 8000 });
          return Boolean(block);
        }
      `);
      assert.equal(placeholderInjected, true);

      const back = await broadcastTheme('default');
      assert.ok(back.sent > 0);
      await waitFor(inlinePage, `() => !document.documentElement.classList.contains('dark')`, 15000);

      const duringSwitch = await evalJs<{ status: string }>(inlinePage, `
        async () => window.__pendingLocate
      `);
      assert.equal(duringSwitch.status, 'located');
      await waitFor(inlinePage, `() => {
        const el = document.getElementById('mv-theme-el');
        return Boolean(el && el.querySelectorAll('.md-block[data-mv-locate-hit]').length > 0);
      }`, 15000);

      // Offline theme change while the element is detached, then reconnect within the grace window.
      await evalJs(settingsPage, SET_STORAGE_JS, { ...FIXED_SETTINGS, themeId: 'midnight' });
      const offlineChange = await evalJs<{ darkBeforeReconnect: boolean; darkAfterReconnect: boolean }>(inlinePage, `
        async () => {
          const el = document.getElementById('mv-theme-el');
          const scroller = document.getElementById('mv-theme-scroller');
          el.remove();
          const darkBeforeReconnect = document.documentElement.classList.contains('dark');
          await new Promise((r) => setTimeout(r, 120));
          scroller.appendChild(el);
          await new Promise((r) => setTimeout(r, 500));
          return { darkBeforeReconnect, darkAfterReconnect: document.documentElement.classList.contains('dark') };
        }
      `);
      // storage change alone may not have repainted any element; after reconnect the
      // element must sync the selected theme from settings.
      assert.equal(offlineChange.darkAfterReconnect, true,
        'reconnecting element must catch up on a theme change that happened while offline');

      // Long-removed element controllers are cleaned up after the grace window.
      const cleanup = await evalJs<{
        readyWhileOffline: boolean;
        domPreserved: boolean;
        readyAfterReconnect: boolean;
        blocksAfterReconnect: boolean;
        renderOnlyHadValueAttr: boolean;
        renderOnlyReadyAfterReconnect: boolean;
        renderOnlyRestored: boolean;
        renderOnlyHasBlocks: boolean;
        renderOnlyLocateStatus: string;
      }>(inlinePage, `
        async () => {
          const host = document.createElement('div');
          host.id = 'mv-locate-cleanup';
          document.body.appendChild(host);
          const el = document.createElement('markdown-viewer');
          el.setAttribute('mode', 'inline');
          el.setAttribute('value', '# Cleanup\\n\\nbody line');
          host.appendChild(el);
          for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          await el.render('# Cleanup\\n\\nbody line');
          el.remove();
          await new Promise((r) => setTimeout(r, 1300));
          const readyWhileOffline = el.hasAttribute('data-mv-ready');
          const domPreserved = Boolean(el.querySelector('.md-block'));
          host.appendChild(el);
          for (let i = 0; i < 600 && !el.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          await new Promise((r) => setTimeout(r, 250));
          const readyAfterReconnect = el.hasAttribute('data-mv-ready');
          const blocksAfterReconnect = Boolean(el.querySelector('.markdown-viewer-content .md-block'));
          host.remove();

          // Content set only through render() (no value attribute) must also
          // survive the grace-window cleanup and rebuild.
          const host2 = document.createElement('div');
          host2.id = 'mv-locate-cleanup-render-only';
          document.body.appendChild(host2);
          const el2 = document.createElement('markdown-viewer');
          el2.setAttribute('mode', 'inline');
          host2.appendChild(el2);
          for (let i = 0; i < 600 && !el2.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          await el2.render('# Render only\\n\\nsecond body line');
          const renderOnlyHadValueAttr = el2.hasAttribute('value');
          el2.remove();
          await new Promise((r) => setTimeout(r, 1300));
          host2.appendChild(el2);
          for (let i = 0; i < 600 && !el2.hasAttribute('data-mv-ready'); i += 1) {
            await new Promise((r) => setTimeout(r, 10));
          }
          const renderOnlyReadyAfterReconnect = el2.hasAttribute('data-mv-ready');
          const renderOnlyLocate = await el2.locateLine(2, { timeoutMs: 5000 });
          const renderOnlyText = el2.textContent || '';
          const renderOnlyRestored = renderOnlyText.includes('Render only')
            && renderOnlyText.includes('second body line');
          const renderOnlyHasBlocks = Boolean(el2.querySelector('.markdown-viewer-content .md-block'));
          host2.remove();
          return {
            readyWhileOffline,
            domPreserved,
            readyAfterReconnect,
            blocksAfterReconnect,
            renderOnlyHadValueAttr,
            renderOnlyReadyAfterReconnect,
            renderOnlyRestored,
            renderOnlyHasBlocks,
            renderOnlyLocateStatus: renderOnlyLocate.status,
          };
        }
      `);
      assert.equal(cleanup.readyWhileOffline, false, 'cleanup must detach the runtime ready marker');
      assert.equal(cleanup.domPreserved, true, 'cleanup must not delete the rendered DOM');
      assert.equal(cleanup.readyAfterReconnect, true, 'reattaching must attach a fresh runtime');
      assert.equal(cleanup.blocksAfterReconnect, true);
      assert.equal(cleanup.renderOnlyHadValueAttr, false, 'render() must not need a value attribute');
      assert.equal(cleanup.renderOnlyReadyAfterReconnect, true, 'render()-only element must reattach');
      assert.equal(cleanup.renderOnlyRestored, true, 'render()-set markdown must be restored after cleanup reconnect');
      assert.equal(cleanup.renderOnlyHasBlocks, true, 'restored render()-set markdown must render blocks');
      assert.equal(cleanup.renderOnlyLocateStatus, 'located', 'locateLine must work after render()-only rebuild');
    } finally {
      await evalJs(settingsPage, SET_STORAGE_JS, { ...FIXED_SETTINGS, themeId: 'default' }).catch(() => undefined);
      await evalJs(settingsPage, `
        () => new Promise((resolve) => {
          chrome.tabs.query({ url: 'file://*/*' }, (tabs) => {
            const list = (tabs || []).filter((tab) => (tab.url || '').includes('/demo/demo.html'));
            for (const tab of list) {
              chrome.tabs.sendMessage(tab.id, {
                id: 'e2e-theme-reset',
                type: 'SETTING_CHANGED',
                payload: { key: 'themeId', value: 'default' },
              }, () => void chrome.runtime.lastError);
            }
            resolve(true);
          });
        })
      `).catch(() => undefined);
      await settingsPage.close();
    }
  });
});

// ────────────────────────────────────────────────────────────────────────────
// Nested-directory previews (workspace mode)
//
// Regression guards: opening a file in a subdirectory of the workspace and
// previewing it must resolve relative images against THAT file's directory.
// The browser serializes non-ASCII `src` attributes percent-encoded
// (`06-01-%E8%AF%81...png`), so the File System Access lookup must decode the
// path before resolving — otherwise every Chinese-named image is "not found".
// ────────────────────────────────────────────────────────────────────────────

const NESTED_BOOK_DIR = path.resolve('test/fixtures/book-nested');

// 1x1 red PNG (base64) so `naturalWidth` assertions are meaningful.
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/**
 * Mock picker with a NESTED directory tree plus binary-safe PNG fixtures.
 * File content: `{ text: '...' }` for markdown, `{ base64: '...' }` for PNGs.
 */
const NESTED_PICKER_JS = `(fixtures) => {
  const decodeEntry = (value) => {
    if (typeof value === 'string') return value;
    if (value && typeof value.base64 === 'string') {
      return Uint8Array.from(atob(value.base64), (c) => c.charCodeAt(0));
    }
    if (value && typeof value.text === 'string') return value.text;
    return String(value);
  };
  const makeFileHandle = (name, value) => ({
    name,
    kind: 'file',
    getFile: async () => new File([decodeEntry(value)], name),
  });
  const makeDirHandle = (name, entries) => {
    const children = {};
    for (const [childName, value] of Object.entries(entries)) {
      if (value && typeof value === 'object' && !value.base64 && !value.text && typeof value.getFileHandle !== 'function') {
        children[childName] = makeDirHandle(childName, value);
      } else {
        children[childName] = makeFileHandle(childName, value);
      }
    }
    return {
      name,
      kind: 'directory',
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFileHandle: async (childName) => {
        const h = children[childName];
        if (!h || h.kind !== 'file') throw new DOMException('Not found', 'NotFoundError');
        return h;
      },
      getDirectoryHandle: async (childName) => {
        const h = children[childName];
        if (!h || h.kind !== 'directory') throw new DOMException('Not found', 'NotFoundError');
        return h;
      },
      [Symbol.asyncIterator]: async function* () {
        for (const [n, h] of Object.entries(children)) yield [n, h];
      },
    };
  };
  window.showDirectoryPicker = async () => makeDirHandle('book-nested', fixtures);
}`;

describe('installed Chrome extension — workspace preview of nested-directory files', { skip: SKIP_EXT }, () => {
  let harness: ExtensionContextHarness | undefined;
  let extensionId = '';
  let workspacePage: Page;

  before(async () => {
    harness = await launchExtensionContext('mv-nested-workspace-');
    extensionId = harness.extensionId;

    const nestedFixture = {
      'SUMMARY.md': { text: fs.readFileSync(path.join(NESTED_BOOK_DIR, 'SUMMARY.md'), 'utf8') },
      'README.md': { text: fs.readFileSync(path.join(NESTED_BOOK_DIR, 'README.md'), 'utf8') },
      // Issue #123: same-directory image whose name mixes CJK and parens,
      // referenced with the angle-bracket destination syntax.
      'issue-123.md': {
        text: '# Issue 123 reproduction\n\n![alt text](<./中文图片(测试).png>)\n',
      },
      '中文图片(测试).png': { base64: PNG_BASE64 },
      chapters: {
        reference: {
          '06-identity.md': {
            text: fs.readFileSync(path.join(NESTED_BOOK_DIR, 'chapters/reference/06-identity.md'), 'utf8'),
          },
        },
      },
      assets: {
        images: {
          'logo.png': { base64: PNG_BASE64 },
          'f06-identity': {
            '06-01-证书管理.png': { base64: PNG_BASE64 },
          },
        },
      },
    };

    workspacePage = await harness.context.newPage();
    installPageDiagnostics(workspacePage, 'nested-workspace');
    await workspacePage.addInitScript(`(${NESTED_PICKER_JS})(${JSON.stringify(nestedFixture)})`);
    await workspacePage.goto(`chrome-extension://${extensionId}/ui/workspace/workspace.html`, { waitUntil: 'load' });
    await evalJs(workspacePage, `() => { (document.querySelector('#pick-directory')).click(); return true; }`);
    await workspacePage.waitForSelector('.tree-item', { timeout: 30000 });
  });

  after(async () => {
    await harness?.close();
  });

  const clickTreeItem = async (name: string) => {
    const clicked = await evalJs<boolean>(workspacePage, `(name) => {
      const item = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.textContent.trim().startsWith(name));
      if (item) item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return Boolean(item);
    }`, name);
    assert.ok(clicked, `workspace tree item not found: ${name}`);
  };

  const waitForTreeItem = (name: string) => waitFor(
    workspacePage,
    `() => Array.from(document.querySelectorAll('.tree-item')).some((el) => (el.textContent || '').trim().startsWith(${JSON.stringify(name)}))`,
  );

  it('previews images in a nested-directory file (incl. non-ASCII names)', async () => {
    // Expand chapters → reference
    await clickTreeItem('chapters');
    await waitForTreeItem('reference');
    await clickTreeItem('reference');
    await waitForTreeItem('06-identity.md');
    // Open the chapter file in the subdirectory
    await evalJs(workspacePage, `(name) => {
      const item = Array.from(document.querySelectorAll('.tree-item')).find((el) => el.textContent.includes(name));
      if (item) item.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      return Boolean(item);
    }`, '06-identity.md');

    const frame = await waitForFrame(workspacePage, 'viewer-embed');

    await waitFor(frame, VIEWER_EMBED_READY_JS);
    await waitFor(frame, WAIT_RENDERED_JS);
    // Wait until the image resolution round-trip replaced src with a blob URL.
    await waitFor(frame, `() => {
      const img = document.querySelector('#markdown-content img');
      return Boolean(img && img.getAttribute('src') && img.getAttribute('src').startsWith('blob:'));
    }`, 15000);
    // A blob URL is not a loaded image: the bytes still have to arrive and
    // decode. Without this wait the decodability assertion below races the
    // load (measured on Chrome 120 in CI: naturalWidth=0 on a slow runner).
    // The helper resolves once every image has settled, so a real load failure
    // still fails the assertion instead of being waited away.
    await evalJs(frame, waitImagesJs('#markdown-content'));

    const report = await evalJs<Array<{ src: string; naturalWidth: number }>>(frame, `() => {
      return Array.from(document.querySelectorAll('#markdown-content img')).map((img) => ({
        src: (img.getAttribute('src') || '').slice(0, 60),
        naturalWidth: img.naturalWidth,
      }));
    }`);
    assert.ok(report.length >= 2, `nested chapter must render both images (got ${report.length})`);
    for (const img of report) {
      assert.ok(img.src.startsWith('blob:'), `workspace preview must resolve relative images to blob URLs (got "${img.src}")`);
      assert.ok(img.naturalWidth > 0, `resolved image must be decodable (got naturalWidth=${img.naturalWidth})`);
    }
  });

  it('previews a same-directory image with CJK + parens in its name (issue #123)', async () => {
    // https://github.com/markdown-viewer/markdown-viewer-extension/issues/123
    // `![alt text](<./中文图片(测试).png>)` in a top-level workspace file must
    // resolve through the File System Access API like any ASCII-named image.
    await clickTreeItem('issue-123.md');
    const frame = await waitForFrame(workspacePage, 'viewer-embed');

    await waitFor(frame, VIEWER_EMBED_READY_JS);
    await waitFor(frame, WAIT_RENDERED_JS);

    // Wait for the RESOLVE_IMAGE round-trip to swap in a blob URL. When the
    // bug reproduces, the img keeps its unresolved relative src (or stays
    // broken) and this times out.
    await waitFor(frame, `() => {
      const img = document.querySelector('#markdown-content img');
      return Boolean(img && img.getAttribute('src')?.startsWith('blob:'));
    }`, 15000);
    // Same as above: the blob must also have loaded and decoded before the
    // assertion, otherwise a slow runner fails a healthy render.
    await evalJs(frame, waitImagesJs('#markdown-content'));
    const state = await evalJs<{ src: string; naturalWidth: number }>(frame, `() => {
      const img = document.querySelector('#markdown-content img');
      return img ? { src: img.getAttribute('src') || '', naturalWidth: img.naturalWidth } : { src: '', naturalWidth: 0 };
    }`);
    assert.ok(state.naturalWidth > 0, `resolved image must be decodable (got naturalWidth=${state.naturalWidth})`);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// SUMMARY (GitBook panel) preview of nested-directory chapters
//
// Clicking a chapter in the summary panel navigates IN PAGE (the page URL
// stays on SUMMARY.md), so relative images inside subdirectory chapters must
// be absolutized against the chapter's own URL before rendering — otherwise
// `../../assets/...` resolves against the SUMMARY directory and every image
// breaks.
// ────────────────────────────────────────────────────────────────────────────

describe('installed Chrome extension — SUMMARY panel preview of nested chapters', { skip: SKIP_EXT }, () => {
  let harness: ExtensionContextHarness | undefined;
  let extensionId = '';
  let summaryPage: Page;

  before(async () => {
    harness = await launchExtensionContext('mv-nested-summary-');
    extensionId = harness.extensionId;

    summaryPage = await harness.context.newPage();
    installPageDiagnostics(summaryPage, 'nested-summary');
    await summaryPage.goto('file://' + path.join(NESTED_BOOK_DIR, 'SUMMARY.md'), { waitUntil: 'load' });
    // Wait for the viewer takeover AND the gitbook panel with chapter links.
    await waitFor(summaryPage, WAIT_STANDALONE_READY_JS);
    await waitFor(summaryPage, `() => Boolean(document.querySelector('#gitbook-panel a[data-href*="06-identity"]'))`);
  });

  after(async () => {
    await harness?.close();
  });

  it('loads relative images of a subdirectory chapter clicked in the panel', async () => {
    // Click the chapter link in the summary panel (in-page navigation).
    await evalJs(summaryPage, `() => {
      const link = document.querySelector('#gitbook-panel a[data-href*="06-identity"]');
      link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return true;
    }`);
    await waitFor(summaryPage, `() => {
      const img = document.querySelector('#markdown-content img');
      return Boolean(img && img.naturalWidth > 0);
    }`, 20000);

    const report = await evalJs<Array<{ src: string; naturalWidth: number }>>(summaryPage, `() => {
      return Array.from(document.querySelectorAll('#markdown-content img')).map((img) => ({
        src: (img.getAttribute('src') || '').slice(0, 120),
        naturalWidth: img.naturalWidth,
      }));
    }`);
    assert.ok(report.length >= 2, `chapter must render both images (got ${report.length})`);
    for (const img of report) {
      assert.ok(img.naturalWidth > 0, `image must load against the chapter directory (got "${img.src}" naturalWidth=${img.naturalWidth})`);
    }
  });

  it('keeps responding when further chapters are clicked after the first one', async () => {
    // Regression guard: clicking a chapter must never leave the panel dead —
    // every subsequent click has to re-render the preview. Covers both
    // subdirectories and a second pass over an already-opened chapter.
    const chapters = [
      { needle: '06-identity', text: '证书' },
      { needle: 'README.md', text: '首页' },
      { needle: '06-identity', text: '证书' },
    ];

    for (const { needle, text } of chapters) {
      const clicked = await evalJs<boolean>(summaryPage, `(needle) => {
        const link = Array.from(document.querySelectorAll('#gitbook-panel a')).find(
          (a) => (a.getAttribute('data-href') || '').includes(needle),
        );
        if (!link) return false;
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return true;
      }`, needle);
      assert.ok(clicked, `panel must contain a link for "${needle}"`);

      await waitFor(summaryPage, `() => {
        const c = document.getElementById('markdown-content');
        return Boolean(c && c.textContent && c.textContent.includes('${text}'));
      }`, 20000);
    }
  });

  it('navigates markdown links INSIDE the rendered content in place (no page reload)', async () => {
    // Regression guard: chapter-internal relative links are absolutized
    // against the chapter URL, so clicking one natively would reload the
    // whole page (janky). The viewer must intercept them and re-render in
    // place — the page URL stays on SUMMARY.md.
    const summaryUrl = 'file://' + path.join(NESTED_BOOK_DIR, 'SUMMARY.md');

    // Open the chapter that contains a cross-chapter link.
    await evalJs(summaryPage, `() => {
      const link = Array.from(document.querySelectorAll('#gitbook-panel a')).find(
        (a) => (a.getAttribute('data-href') || '').includes('06-identity'),
      );
      if (link) link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return Boolean(link);
    }`);
    await waitFor(summaryPage, `() => {
      const c = document.getElementById('markdown-content');
      return Boolean(c && c.textContent && c.textContent.includes('证书'));
    }`, 20000);

    // Click the in-content link to the tutorial chapter. The previous test in
    // this describe leaves the page on 06-identity, so the panel click above
    // re-renders the SAME chapter; on a slow CI runner a single-shot lookup
    // can land between the render clear and fill passes and miss the link.
    // Wait until the link is present AND stable across a re-render window,
    // then dispatch the click.
    await waitForStable(summaryPage, `() => Array.from(document.querySelectorAll('#markdown-content a'))
      .some((a) => (a.getAttribute('href') || '').includes('t01-tutorial'))`, 350, 20000);
    const clicked = await evalJs<boolean>(summaryPage, `() => {
      const link = Array.from(document.querySelectorAll('#markdown-content a')).find(
        (a) => (a.getAttribute('href') || '').includes('t01-tutorial'),
      );
      if (link) link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      return Boolean(link);
    }`);
    assert.ok(clicked, 'rendered chapter must contain the cross-chapter link');

    await waitFor(summaryPage, `() => {
      const c = document.getElementById('markdown-content');
      return Boolean(c && c.textContent && c.textContent.includes('教程正文内容'));
    }`, 20000);

    // The page must NOT have navigated — in-place switch keeps the URL.
    assert.equal(
      summaryPage.url().split('#')[0],
      summaryUrl,
      `in-content link navigation must stay in place (URL unchanged)`,
    );
  });
});

// ────────────────────────────────────────────────────────────────────────────
// SUMMARY panel started from a CHAPTER file (not SUMMARY.md)
//
// Regression guard for the double file:// prefix bug: gitbook navigation
// calls document.setDocumentPath(chapterUrl) with a FULL file:// URL, and the
// Chrome document service used to derive `_baseUrl = file://<dir>` from the
// URL — producing `file://file:///...`, an invalid base. The first panel
// click still worked (baseUrl from page init was intact), but every later
// click threw "Invalid base URL" in readRelativeFile, and on browsers where
// fetch(file://) fails the panel fell back to a full page navigation.
// ────────────────────────────────────────────────────────────────────────────

describe('installed Chrome extension — SUMMARY panel started from a chapter file', { skip: SKIP_EXT }, () => {
  let harness: ExtensionContextHarness | undefined;
  let extensionId = '';
  let chapterPage: Page;

  before(async () => {
    harness = await launchExtensionContext('mv-chapter-start-');
    extensionId = harness.extensionId;

    chapterPage = await harness.context.newPage();
    installPageDiagnostics(chapterPage, 'chapter-start');
    chapterPage.on('console', (msg) => {
      if (msg.text().includes('Invalid base URL')) {
        console.log('[chapter-start] console:', msg.text().slice(0, 200));
      }
    });
    // Open a CHAPTER inside a subdirectory — the panel discovers SUMMARY.md
    // by walking up from the page URL (the user's tpbaas scenario).
    await chapterPage.goto(
      'file://' + path.join(NESTED_BOOK_DIR, 'chapters/reference/06-identity.md'),
      { waitUntil: 'load' },
    );
    await waitFor(chapterPage, WAIT_STANDALONE_READY_JS);
    await waitFor(chapterPage, `() => document.querySelectorAll('#gitbook-panel a').length >= 3`);
  });

  after(async () => {
    await harness?.close();
  });

  it('keeps navigating in place on the SECOND panel click (no Invalid base URL)', async () => {
    const startUrl = 'file://' + path.join(NESTED_BOOK_DIR, 'chapters/reference/06-identity.md');
    const errors: string[] = [];
    const onConsole = (msg: { text: string }) => {
      const t = msg.text();
      if (t.includes('Invalid base URL') || t.includes('Failed to construct')) {
        errors.push(t.slice(0, 200));
      }
    };
    chapterPage.on('console', onConsole);
    try {
      // First click (works even with the old bug: baseUrl survived page init).
      await evalJs(chapterPage, `(needle) => {
        const link = Array.from(document.querySelectorAll('#gitbook-panel a')).find(
          (a) => (a.getAttribute('data-href') || '').includes(needle),
        );
        if (link) link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return Boolean(link);
      }`, 't01-tutorial');
      await waitFor(chapterPage, `() => {
        const c = document.getElementById('markdown-content');
        return Boolean(c && c.textContent && c.textContent.includes('教程正文内容'));
      }`, 20000);
      assert.equal(
        chapterPage.url().split('#')[0],
        startUrl,
        'first click must stay in place',
      );

      // Second click — the bug corrupted _baseUrl after the first navigation.
      await evalJs(chapterPage, `(needle) => {
        const link = Array.from(document.querySelectorAll('#gitbook-panel a')).find(
          (a) => (a.getAttribute('data-href') || '').includes('README'),
        );
        if (link) link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        return Boolean(link);
      }`, 'README.md');
      await waitFor(chapterPage, `() => {
        const c = document.getElementById('markdown-content');
        return Boolean(c && c.textContent && c.textContent.includes('首页'));
      }`, 20000);

      assert.equal(
        chapterPage.url().split('#')[0],
        startUrl,
        'second click must also stay in place (no full page navigation)',
      );
      assert.deepEqual(
        errors,
        [],
        `readRelativeFile must not throw "Invalid base URL" on the second click (got: ${errors.join(' | ')})`,
      );
    } finally {
      chapterPage.off('console', onConsole);
    }
  });
});
