/**
 * Same-world markdown-viewer element class contract tests
 * (`createMarkdownViewerElementClass` in src/integration/element.ts).
 *
 * The extension-injected MAIN-world proxy is covered by element-contract.test.ts;
 * this suite verifies the other element implementation used by same-world hosts
 * (viewer-bootstrap / defineMarkdownViewerElement):
 *  - public locate/clear API + scroll-container reflection,
 *  - queueing before connect (no fake block-not-rendered result),
 *  - cancellation on newer locateLine/clearLocate/value updates,
 *  - reconnect preserving rendered DOM without re-rendering,
 *  - scroll-container rebind on reconnect.
 *
 * Heavy viewer modules are replaced with small esbuild stubs so only the element
 * class wiring runs in a real browser DOM.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { build } from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import path from 'node:path';

async function buildElementClassBundle(): Promise<string> {
  const stubs: Record<string, string> = {
    'viewer-host': `
      export async function exportViewerDocument() {}
    `,
    'panel-viewer': `
      export function createPanelViewer(options) {
        const controller = {
          async openDocument(content) {
            window.__panelOpenCalls = (window.__panelOpenCalls || 0) + 1;
            options.container.innerHTML = '';
            const block = document.createElement('div');
            block.className = 'md-block';
            block.setAttribute('data-block-id', 'stub-block');
            block.setAttribute('data-line', '0');
            block.setAttribute('data-line-count', String(content.split('\\n').length));
            block.textContent = content;
            options.container.appendChild(block);
          },
          async updateContent(content) {
            window.__panelUpdateCalls = (window.__panelUpdateCalls || 0) + 1;
            await controller.openDocument(content);
          },
          async switchTheme() {},
          setScrollLine() { window.__panelScrollLineCalls = (window.__panelScrollLineCalls || 0) + 1; },
          scrollToLine() { window.__panelScrollLineCalls = (window.__panelScrollLineCalls || 0) + 1; return true; },
          setScrollContainer() { window.__panelSetScrollContainerCalls = (window.__panelSetScrollContainerCalls || 0) + 1; },
          scrollToAnchor() {},
          getCurrentLine() { return null; },
          destroy() { window.__panelDestroyCalls = (window.__panelDestroyCalls || 0) + 1; },
        };
        window.__panelViewer = controller;
        return controller;
      }
    `,
    'viewer-assembler': `
      export function createViewerAssembler(options) {
        return {
          async openDocument(input) {
            await options.surface.render({
              renderModel: { markdown: input.content },
              preserveViewport: false,
              targetLine: input.targetLine,
              revision: 1,
            });
            return options.session?.getSnapshot?.();
          },
          async updateContent(content, targetLine) {
            await options.surface.render({
              renderModel: { markdown: content },
              preserveViewport: true,
              targetLine,
              revision: 1,
            });
          },
          async setTheme() {},
          async requestAnchor() {},
          async requestTargetLine() {},
          async reportCurrentLine() {},
          async setTocVisibility() {},
          getSnapshot() { return { currentLine: null }; },
        };
      }
    `,
    'viewer-host-bridge': `
      export function createPersistedStateHostBridge() {
        return {
          readPersistedState: async () => ({}),
          writePersistedState: async () => {},
          emit() {},
        };
      }
    `,
    'viewer-session': `
      export function createViewerSession() {
        return { dispatch() { return []; }, getSnapshot() { return {}; } };
      }
    `,
    'viewer-surface-port': `
      export function createViewerSurfacePort(options) { return options; }
    `,
    'theme-manager': `
      export default {
        getCurrentTheme: () => ({ id: 'stub-theme' }),
        loadSelectedTheme: async () => 'stub-theme',
        saveSelectedTheme: async () => {},
      };
    `,
    'theme-to-css': `
      export async function loadAndApplyTheme() {}
    `,
  };
  const stubKeys = Object.keys(stubs);

  const result = await build({
    stdin: {
      contents: `
        import { createMarkdownViewerElementClass } from './src/integration/element.ts';
        window.__createMarkdownViewerElementClass = createMarkdownViewerElementClass;
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    plugins: [{
      name: 'element-class-stubs',
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /(core\/viewer\/|utils\/theme-)/ }, (args) => {
          const key = stubKeys.find((name) =>
            args.path.endsWith(name) && !(name === 'viewer-host' && args.path.endsWith('viewer-host-bridge')),
          );
          if (!key) return undefined;
          return { path: key, namespace: 'element-class-stub' };
        });
        pluginBuild.onLoad({ filter: /.*/, namespace: 'element-class-stub' }, (args) => ({
          contents: stubs[args.path],
          loader: 'js',
        }));
      },
    }],
  });
  return result.outputFiles[0].text;
}

async function evalJs<T>(page: Page, jsBody: string, arg?: unknown): Promise<T> {
  const source = arg === undefined ? `(${jsBody})()` : `(${jsBody})(${JSON.stringify(arg)})`;
  return page.evaluate(source) as Promise<T>;
}

type LocateResult = {
  status: string;
  line: number;
  endLine?: number;
  blockId?: string;
  blockIds?: string[];
  precision?: string;
  reason?: string;
};

describe('markdown-viewer same-world element class contract', () => {
  let browser: Browser;
  let page: Page;
  let pageErrors: string[];

  before(async () => {
    const bundle = await buildElementClassBundle();
    browser = await chromium.launch({ channel: 'chrome' });
    page = await browser.newPage();
    pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto('about:blank');
    await page.addScriptTag({ content: bundle });
    await evalJs(page, `
      () => {
        document.head.innerHTML = '<style id="mv-content-styles"></style><style id="theme-dynamic-style"></style>';
        const El = window.__createMarkdownViewerElementClass({
          platform: {},
          renderer: {},
          translate: (key) => key,
        });
        customElements.define('test-markdown-viewer', El);
      }
    `);
  });

  after(async () => {
    await browser.close();
  });

  it('exposes locateLine()/clearLocate()/scrollContainer and observedAttributes', async () => {
    const contract = await evalJs<{
      observed: string[];
      hasLocate: boolean;
      hasClear: boolean;
      hasScrollContainer: boolean;
      reflected: string | undefined;
    }>(page, `
      () => {
        const el = document.createElement('test-markdown-viewer');
        const observed = el.constructor.observedAttributes || [];
        el.scrollContainer = '.host-scroller';
        const reflected = el.scrollContainer;
        el.scrollContainer = undefined;
        return {
          observed,
          hasLocate: typeof el.locateLine === 'function',
          hasClear: typeof el.clearLocate === 'function',
          hasScrollContainer: typeof el.scrollContainer === 'string' || el.scrollContainer === undefined,
          reflected,
        };
      }
    `);
    assert.deepEqual(contract.observed, ['value', 'scroll-line', 'mode', 'scroll-container']);
    assert.equal(contract.hasLocate, true);
    assert.equal(contract.hasClear, true);
    assert.equal(contract.hasScrollContainer, true);
    assert.equal(contract.reflected, '.host-scroller');
  });

  it('locateLine() queues before connect and resolves after the runtime attaches', async () => {
    const outcome = await evalJs<{
      queuedBeforeConnect: boolean;
      result: LocateResult;
    }>(page, `
      async () => {
        const el = document.createElement('test-markdown-viewer');
        el.setAttribute('value', 'first line\\nsecond line');
        const before = window.__panelOpenCalls || 0;
        const pending = el.locateLine(1);
        let settled = false;
        void pending.then(() => { settled = true; });
        await new Promise((r) => setTimeout(r, 30));
        const queuedBeforeConnect = !settled && (window.__panelOpenCalls || 0) === before;
        document.body.appendChild(el);
        const result = await pending;
        el.remove();
        return { queuedBeforeConnect, result };
      }
    `);
    assert.equal(outcome.queuedBeforeConnect, true, 'commands must queue until connect, not fake failure');
    assert.equal(outcome.result.status, 'located');
    assert.equal(outcome.result.line, 1);
    assert.equal(outcome.result.blockId, 'stub-block');
    assert.equal(outcome.result.precision, 'block');
  });

  it('a newer locateLine()/clearLocate()/value update cancels pending locate requests', async () => {
    const outcome = await evalJs<{
      first: LocateResult;
      second: LocateResult;
      cleared: LocateResult;
      cancelledByValue: LocateResult;
    }>(page, `
      async () => {
        const el = document.createElement('test-markdown-viewer');
        el.setAttribute('value', 'first line\\nsecond line');
        const p1 = el.locateLine(0);
        const p2 = el.locateLine(1);
        const first = await p1;
        document.body.appendChild(el);
        const second = await p2;
        el.remove();

        const el2 = document.createElement('test-markdown-viewer');
        el2.setAttribute('value', 'a\\nb');
        const p3 = el2.locateLine(0);
        el2.clearLocate();
        const cleared = await p3;
        el2.remove();

        const el3 = document.createElement('test-markdown-viewer');
        document.body.appendChild(el3);
        await el3.render('one\\ntwo');
        const block = el3.querySelector('.md-block');
        const placeholder = document.createElement('span');
        placeholder.className = 'async-placeholder';
        placeholder.textContent = 'pending';
        block.appendChild(placeholder);
        const p4 = el3.locateLine(0, { timeoutMs: 1500 });
        await new Promise((r) => setTimeout(r, 40));
        el3.setAttribute('value', 'next\\nvalue');
        const cancelledByValue = await p4;
        el3.remove();
        return { first, second, cleared, cancelledByValue };
      }
    `);
    assert.equal(outcome.first.status, 'not-found');
    assert.equal(outcome.first.reason, 'cancelled');
    assert.equal(outcome.second.status, 'located');
    assert.equal(outcome.cleared.status, 'not-found');
    assert.equal(outcome.cleared.reason, 'cancelled');
    assert.equal(outcome.cancelledByValue.status, 'not-found');
    assert.equal(outcome.cancelledByValue.reason, 'cancelled');
  });

  it('reconnect preserves the rendered DOM and rebinds the scroll container without re-rendering', async () => {
    const outcome = await evalJs<{
      openCallsAfterFirst: number;
      openCallsAfterReconnect: number;
      updateCallsAfterReconnect: number;
      sameNode: boolean;
      probeKept: boolean;
      setScrollContainerCalls: number;
      locatedAfterReconnect: LocateResult;
    }>(page, `
      async () => {
        window.__panelOpenCalls = 0;
        window.__panelUpdateCalls = 0;
        window.__panelSetScrollContainerCalls = 0;
        const scrollerA = document.createElement('div');
        scrollerA.style.cssText = 'height:80px;overflow-y:auto;';
        const scrollerB = document.createElement('div');
        scrollerB.style.cssText = 'height:80px;overflow-y:auto;';
        const el = document.createElement('test-markdown-viewer');
        el.setAttribute('value', 'alpha\\nbeta\\ngamma');
        scrollerA.appendChild(el);
        document.body.appendChild(scrollerA);
        await new Promise((r) => setTimeout(r, 80));
        const openCallsAfterFirst = window.__panelOpenCalls;
        const node = el.querySelector('.md-block');
        node.dataset.probe = 'keep';

        document.body.appendChild(scrollerB);
        el.remove();
        scrollerB.appendChild(el);
        await new Promise((r) => setTimeout(r, 80));

        const openCallsAfterReconnect = window.__panelOpenCalls;
        const updateCallsAfterReconnect = window.__panelUpdateCalls;
        const afterNode = el.querySelector('.md-block');
        const sameNode = Boolean(node && afterNode === node);
        const probeKept = Boolean(afterNode && afterNode.dataset.probe === 'keep');
        const setScrollContainerCalls = window.__panelSetScrollContainerCalls;
        const locatedAfterReconnect = await el.locateLine(2);

        scrollerA.remove();
        scrollerB.remove();
        return {
          openCallsAfterFirst,
          openCallsAfterReconnect,
          updateCallsAfterReconnect,
          sameNode,
          probeKept,
          setScrollContainerCalls,
          locatedAfterReconnect,
        };
      }
    `);
    assert.equal(outcome.openCallsAfterFirst, 1);
    assert.equal(outcome.openCallsAfterReconnect, 1, 'reconnect must not re-open/re-render the document');
    assert.equal(outcome.updateCallsAfterReconnect, 0, 'reconnect must not update/re-render content');
    assert.equal(outcome.sameNode, true, 'rendered DOM node identity must be preserved across reconnect');
    assert.equal(outcome.probeKept, true);
    assert.ok(outcome.setScrollContainerCalls >= 2,
      'disconnect/connect must re-resolve/rebind the scroll container');
    assert.equal(outcome.locatedAfterReconnect.status, 'located');
  });

  it('destroys the controller after the disconnect grace window while keeping the DOM', async () => {
    const outcome = await evalJs<{
      destroyCallsBefore: number;
      destroyCallsAfter: number;
      contentPreserved: boolean;
    }>(page, `
      async () => {
        window.__panelDestroyCalls = 0;
        const el = document.createElement('test-markdown-viewer');
        el.setAttribute('value', 'alpha\\nbeta');
        document.body.appendChild(el);
        await new Promise((r) => setTimeout(r, 80));
        el.remove();
        const destroyCallsBefore = window.__panelDestroyCalls;
        await new Promise((r) => setTimeout(r, 1200));
        return {
          destroyCallsBefore,
          destroyCallsAfter: window.__panelDestroyCalls,
          contentPreserved: Boolean(el.querySelector('.md-block')),
        };
      }
    `);
    assert.equal(outcome.destroyCallsBefore, 0);
    assert.ok(outcome.destroyCallsAfter >= 1, 'long-removed element controllers must be destroyed');
    assert.equal(outcome.contentPreserved, true, 'cleanup must not remove the element rendered DOM');
  });

  it('restores render()-set markdown after disconnect cleanup and locate works on the rebuilt runtime', async () => {
    const outcome = await evalJs<{
      hadValueAttribute: boolean;
      destroyed: number;
      restoredText: string;
      openCalls: number;
      locate: LocateResult;
    }>(page, `
      async () => {
        window.__panelOpenCalls = 0;
        window.__panelDestroyCalls = 0;
        const el = document.createElement('test-markdown-viewer');
        document.body.appendChild(el);
        await el.render('rendered heading\\nrendered body line');
        const hadValueAttribute = el.hasAttribute('value');
        el.remove();
        await new Promise((r) => setTimeout(r, 1200));
        const destroyed = window.__panelDestroyCalls;
        document.body.appendChild(el);
        await new Promise((r) => setTimeout(r, 100));
        const locate = await el.locateLine(1);
        const restoredText = el.querySelector('.md-block')?.textContent || '';
        const openCalls = window.__panelOpenCalls;
        el.remove();
        return { hadValueAttribute, destroyed, restoredText, openCalls, locate };
      }
    `);
    assert.equal(outcome.hadValueAttribute, false, 'render() must not need a value attribute');
    assert.ok(outcome.destroyed >= 1, 'the old runtime must be destroyed after the grace window');
    assert.equal(outcome.locate.status, 'located', 'locateLine must work on the rebuilt runtime');
    assert.ok(outcome.restoredText.includes('rendered heading'), 'stored markdown must be re-rendered');
    assert.ok(outcome.restoredText.includes('rendered body line'));
    assert.ok(outcome.openCalls >= 2, 'reconnect after cleanup must render the stored markdown again');
  });

  it('does not throw during the same-world element contract run', async () => {
    assert.deepEqual(pageErrors, [], 'same-world element class must not throw');
  });
});
