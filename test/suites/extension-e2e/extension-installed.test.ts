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
    if (owner && owner.id === 'markdown-viewer-preload') continue;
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
        const m = await measure(mode, ['.katex-display', '.katex']);
        const display = firstOf(m, '.katex-display');
        assert.ok(px(display.marginTop) > 0 && px(display.marginBottom) > 0, ctx('display math should keep block margins'));
        assert.equal(firstOf(m, '.katex').fontSize, '18.6667px', ctx('KaTeX should follow the body font size'));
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
          // Theme CSS is injected asynchronously — wait for the dynamic style
          // that declares --md-page-bg before sampling backgrounds.
          await waitFor(modeTarget(mode), `() => {
            const s = document.getElementById('theme-dynamic-style');
            return Boolean(s && s.textContent.includes('--md-page-bg'));
          }`);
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
