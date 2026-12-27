/**
 * markdown-viewer custom element contract tests.
 *
 * The extension injects `core/element-runtime-main.js` (MAIN world) into HTML
 * pages that contain a <markdown-viewer> tag (see content-detector.ts). This
 * suite loads the REAL built bundle into a plain page and verifies the full
 * element contract the demo page (demo/demo.html) exercises:
 *  - custom element registration,
 *  - attribute reflection (value / mode / scroll-line getters+setters),
 *  - render() request/response protocol (mv:render-request → mv:response),
 *  - scrollToAnchor() / getCurrentLine().
 *
 * No extension is required: the page itself plays the role of the webview
 * runtime by answering the request events.
 *
 * IMPORTANT: all page-executed code is passed as STRINGS (IIFE form) —
 * tsx/esbuild injects a `__name` helper into compiled functions, so
 * serializing compiled functions into the browser page fails.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import path from 'node:path';

import { chromium, type Browser, type Page } from 'playwright-core';

const ELEMENT_RUNTIME_MAIN = path.resolve('dist/chrome/core/element-runtime-main.js');

type MarkdownViewerLocateResultLike = {
  status: string;
  line: number;
  endLine?: number;
  blockId?: string;
  blockIds?: string[];
  precision?: string;
  reason?: string;
};

async function evalJs<T>(page: Page, jsBody: string): Promise<T> {
  return page.evaluate(`(${jsBody})()`) as Promise<T>;
}

describe('markdown-viewer custom element contract (element-runtime-main.js)', () => {
  let browser: Browser;
  let page: Page;
  let pageErrors: string[];

  before(async () => {
    await fs.promises.access(ELEMENT_RUNTIME_MAIN).catch(() => {
      throw new Error('Chrome build artifacts are missing. Run "npm run build:chrome" first.');
    });
    browser = await chromium.launch({ channel: 'chrome' });
    page = await browser.newPage();
    pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto('about:blank');
    await page.addScriptTag({ path: ELEMENT_RUNTIME_MAIN });

    // Play the webview runtime role: answer render requests and record
    // anchor requests, exactly like chrome/src/webview/element-runtime.ts.
    await evalJs(page, `
      () => {
        const requests = [];
        window.__elementRequests = requests;
        window.__failNextRender = false;
        window.__failNextExport = false;
        window.__failNextLocate = false;
        window.__deferRender = false;
        window.__deferredRenders = [];
        window.__deferLocate = false;
        window.__deferredLocates = [];
        document.addEventListener('mv:render-request', (event) => {
          const detail = event.detail || {};
          requests.push({ type: 'render', markdown: detail.markdown });
          const fail = window.__failNextRender;
          window.__failNextRender = false;
          const respond = () => {
            event.target.dispatchEvent(new CustomEvent('mv:response', {
              detail: { requestId: detail.requestId, ok: !fail, error: fail ? 'boom' : undefined },
            }));
          };
          if (window.__deferRender) {
            window.__deferredRenders.push({ markdown: detail.markdown, respond });
            return;
          }
          respond();
        });
        document.addEventListener('mv:export-request', (event) => {
          const detail = event.detail || {};
          requests.push({
            type: 'export',
            format: detail.format,
            filename: detail.filename,
            title: detail.title,
            requestId: detail.requestId,
          });
          const fail = window.__failNextExport;
          window.__failNextExport = false;
          event.target.dispatchEvent(new CustomEvent('mv:response', {
            detail: { requestId: detail.requestId, ok: !fail, error: fail ? 'export-boom' : undefined },
          }));
        });
        document.addEventListener('mv:scroll-to-anchor-request', (event) => {
          const detail = event.detail || {};
          requests.push({ type: 'anchor', anchor: detail.anchor });
        });
        document.addEventListener('mv:locate-request', (event) => {
          const detail = event.detail || {};
          requests.push({
            type: 'locate',
            line: detail.line,
            options: detail.options,
            requestId: detail.requestId,
          });
          const fail = window.__failNextLocate;
          window.__failNextLocate = false;
          const result = fail
            ? undefined
            : (window.__nextLocateResult || {
                status: 'located',
                line: detail.line,
                endLine: detail.line,
                blockId: 'block-1',
                blockIds: ['block-1'],
                precision: 'block',
              });
          const respond = () => {
            event.target.dispatchEvent(new CustomEvent('mv:response', {
              detail: {
                requestId: detail.requestId,
                ok: !fail,
                error: fail ? 'locate-boom' : undefined,
                result,
              },
            }));
          };
          if (window.__deferLocate) {
            window.__deferredLocates.push({ line: detail.line, respond });
            return;
          }
          respond();
        });
        document.addEventListener('mv:clear-locate-request', () => {
          requests.push({ type: 'clear-locate' });
        });
      }
    `);
  });

  after(async () => {
    await browser.close();
  });

  it('registers the markdown-viewer custom element', async () => {
    const defined = await evalJs<boolean>(page, `
      () => Boolean(customElements.get('markdown-viewer'))
    `);
    assert.equal(defined, true, 'element-runtime-main.js must define markdown-viewer');
  });

  it('defines the element contract attributes and methods', async () => {
    const contract = await evalJs<{
      observed: string[];
      hasRender: boolean;
      hasScrollToAnchor: boolean;
      hasGetCurrentLine: boolean;
      hasExport: boolean;
      hasLocateLine: boolean;
      hasClearLocate: boolean;
    }>(page, `
      () => {
        const el = document.createElement('markdown-viewer');
        return {
          observed: el.constructor.observedAttributes || [],
          hasRender: typeof el.render === 'function',
          hasScrollToAnchor: typeof el.scrollToAnchor === 'function',
          hasGetCurrentLine: typeof el.getCurrentLine === 'function',
          hasExport: typeof el.export === 'function',
          hasLocateLine: typeof el.locateLine === 'function',
          hasClearLocate: typeof el.clearLocate === 'function',
        };
      }
    `);
    assert.deepEqual(contract.observed, ['value', 'scroll-line', 'mode', 'scroll-container', 'data-mv-ready']);
    assert.equal(contract.hasRender, true);
    assert.equal(contract.hasScrollToAnchor, true);
    assert.equal(contract.hasGetCurrentLine, true);
    assert.equal(contract.hasExport, true, 'export() must be part of the element contract');
    assert.equal(contract.hasLocateLine, true, 'locateLine() must be part of the element contract');
    assert.equal(contract.hasClearLocate, true, 'clearLocate() must be part of the element contract');
  });

  it('reflects the value / mode / scroll-line / scroll-container properties onto attributes', async () => {
    const result = await evalJs<{
      afterSet: { value: string | null; mode: string | null; scrollLine: string | null; scrollContainer: string | null };
      readBack: { value: string | undefined; mode: string | undefined; scrollLine: number | undefined; scrollContainer: string | undefined };
      cleared: { value: string | null; scrollLine: string | null; scrollContainer: string | null };
    }>(page, `
      () => {
        const el = document.createElement('markdown-viewer');
        el.value = '# hello';
        el.mode = 'iframe';
        el.scrollLine = 42;
        el.scrollContainer = '.preview-scroll';
        const afterSet = {
          value: el.getAttribute('value'),
          mode: el.getAttribute('mode'),
          scrollLine: el.getAttribute('scroll-line'),
          scrollContainer: el.getAttribute('scroll-container'),
        };
        const readBack = {
          value: el.value,
          mode: el.mode,
          scrollLine: el.scrollLine,
          scrollContainer: el.scrollContainer,
        };
        el.value = undefined;
        el.scrollLine = NaN;
        el.scrollContainer = undefined;
        return {
          afterSet,
          readBack,
          cleared: {
            value: el.getAttribute('value'),
            scrollLine: el.getAttribute('scroll-line'),
            scrollContainer: el.getAttribute('scroll-container'),
          },
        };
      }
    `);
    assert.deepEqual(result.afterSet, {
      value: '# hello',
      mode: 'iframe',
      scrollLine: '42',
      scrollContainer: '.preview-scroll',
    });
    assert.deepEqual(result.readBack, {
      value: '# hello',
      mode: 'iframe',
      scrollLine: 42,
      scrollContainer: '.preview-scroll',
    });
    assert.equal(result.cleared.value, null, 'value=undefined must remove the attribute');
    assert.equal(result.cleared.scrollLine, null, 'scrollLine=NaN must remove the attribute');
    assert.equal(result.cleared.scrollContainer, null, 'scrollContainer=undefined must remove the attribute');
  });

  it('render() forwards the markdown via mv:render-request and resolves on mv:response', async () => {
    const requests = await evalJs<Array<{ type: string; markdown?: string }>>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        // Play the runtime's role: signal attachment before rendering.
        el.setAttribute('data-mv-ready', '1');
        await el.render('# demo');
        return window.__elementRequests.slice();
      }
    `);
    assert.equal(requests.length, 1, 'exactly one render request');
    assert.equal(requests[0].type, 'render');
    assert.equal(requests[0].markdown, '# demo');
  });

  it('render() queues requests made before the runtime attaches and flushes them on data-mv-ready', async () => {
    const requests = await evalJs<{ queuedBeforeReady: boolean; requests: Array<{ type: string; markdown?: string }> }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        // Requests accumulate across tests; track the delta instead.
        const before = window.__elementRequests.length;
        // render() called BEFORE the runtime signals attachment: must be
        // queued, then flushed once data-mv-ready arrives (the isolated-world
        // runtime attaches asynchronously after this proxy is defined).
        const pending = el.render('# queued');
        let settled = false;
        void pending.then(() => { settled = true; });
        await new Promise((r) => setTimeout(r, 30));
        const queuedBeforeReady = !settled && window.__elementRequests.length === before;
        el.setAttribute('data-mv-ready', '1');
        await pending;
        return {
          queuedBeforeReady,
          requests: window.__elementRequests.slice(before),
        };
      }
    `);
    assert.equal(requests.queuedBeforeReady, true, 'render() must not dispatch before the runtime is ready');
    assert.equal(requests.requests.length, 1, 'the queued render must flush exactly one request');
    assert.equal(requests.requests[0].type, 'render');
    assert.equal(requests.requests[0].markdown, '# queued');
  });

  it('render() rejects when the runtime answers with ok:false', async () => {
    const error = await evalJs<string | null>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        window.__failNextRender = true;
        try {
          await el.render('x');
          return null;
        } catch (err) {
          return err.message;
        }
      }
    `);
    assert.equal(error, 'boom', 'render() must reject with the runtime error');
  });

  it('scrollToAnchor() forwards the anchor via mv:scroll-to-anchor-request', async () => {
    const anchors = await evalJs<Array<string | undefined>>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        el.scrollToAnchor('section-1');
        // The anchor dispatch is queued until ready; wait a tick for the flush.
        await new Promise((r) => setTimeout(r, 10));
        return window.__elementRequests.filter((r) => r.type === 'anchor').map((r) => r.anchor);
      }
    `);
    assert.deepEqual(anchors, ['section-1']);
  });

  it('getCurrentLine() reads the data-mv-current-line attribute', async () => {
    const lines = await evalJs<{ before: number | null; after: number | null }>(page, `
      () => {
        const el = document.createElement('markdown-viewer');
        const before = el.getCurrentLine();
        el.setAttribute('data-mv-current-line', '7');
        const after = el.getCurrentLine();
        return { before, after };
      }
    `);
    assert.equal(lines.before, null, 'no attribute → null');
    assert.equal(lines.after, 7, 'attribute value must be parsed as a number');
  });

  it('export() forwards the format via mv:export-request and resolves on mv:response', async () => {
    const requests = await evalJs<Array<{ type: string; format?: string; filename?: string; title?: string }>>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        await el.export('docx', { filename: 'lesson-1.md', title: 'Lesson 1' });
        return window.__elementRequests.filter((r) => r.type === 'export');
      }
    `);
    assert.equal(requests.length, 1, 'exactly one export request');
    assert.equal(requests[0].format, 'docx');
    assert.equal(requests[0].filename, 'lesson-1.md', 'options.filename must be forwarded');
    assert.equal(requests[0].title, 'Lesson 1', 'options.title must be forwarded');
    assert.ok(requests[0].requestId, 'a requestId must be attached for the response correlation');
  });

  it('export() forwards each supported format and the docs alias', async () => {
    const formats = await evalJs<Array<{ format?: string }>>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        // Requests accumulate across tests; track the delta instead.
        const before = window.__elementRequests.filter((r) => r.type === 'export').length;
        for (const format of ['docx', 'epub', 'html', 'pdf', 'save', 'docs']) {
          await el.export(format);
        }
        return window.__elementRequests
          .filter((r) => r.type === 'export')
          .slice(before)
          .map((r) => ({ format: r.format }));
      }
    `);
    assert.deepEqual(
      formats,
      [
        { format: 'docx' },
        { format: 'epub' },
        { format: 'html' },
        { format: 'pdf' },
        { format: 'save' },
        { format: 'docs' },
      ],
      'all toolbar export formats (and the docs alias) must be forwarded',
    );
  });

  it('export() rejects when the runtime answers with ok:false', async () => {
    const error = await evalJs<string | null>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        window.__failNextExport = true;
        try {
          await el.export('epub');
          return null;
        } catch (err) {
          return err.message;
        }
      }
    `);
    assert.equal(error, 'export-boom', 'export() must reject with the runtime error');
  });

  it('export() queues requests made before the runtime attaches and flushes them on data-mv-ready', async () => {
    const queued = await evalJs<{ queuedBeforeReady: boolean; requests: Array<{ type: string; format?: string }> }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        const before = window.__elementRequests.filter((r) => r.type === 'export').length;
        const pending = el.export('html');
        let settled = false;
        void pending.then(() => { settled = true; });
        await new Promise((r) => setTimeout(r, 30));
        const queuedBeforeReady = !settled
          && window.__elementRequests.filter((r) => r.type === 'export').length === before;
        el.setAttribute('data-mv-ready', '1');
        await pending;
        return {
          queuedBeforeReady,
          requests: window.__elementRequests.filter((r) => r.type === 'export').slice(before),
        };
      }
    `);
    assert.equal(queued.queuedBeforeReady, true, 'export() must not dispatch before the runtime is ready');
    assert.equal(queued.requests.length, 1, 'the queued export must flush exactly one request');
    assert.equal(queued.requests[0].format, 'html');
  });

  it('locateLine() forwards line/options via mv:locate-request and resolves with the result payload', async () => {
    const outcome = await evalJs<{
      result: {
        status: string;
        line: number;
        endLine?: number;
        blockId?: string;
        blockIds?: string[];
        precision?: string;
      };
      request: { type: string; line?: number; options?: Record<string, unknown>; requestId?: string } | undefined;
    }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        const before = window.__elementRequests.length;
        const result = await el.locateLine(7, { endLine: 9, topOffset: 12, behavior: 'smooth', highlight: false, timeoutMs: 500 });
        const request = window.__elementRequests.slice(before).find((r) => r.type === 'locate');
        return { result, request };
      }
    `);
    assert.deepEqual(outcome.result, {
      status: 'located',
      line: 7,
      endLine: 7,
      blockId: 'block-1',
      blockIds: ['block-1'],
      precision: 'block',
    });
    assert.ok(outcome.request, 'a locate request must be dispatched');
    assert.equal(outcome.request?.line, 7);
    assert.deepEqual(outcome.request?.options, {
      endLine: 9,
      topOffset: 12,
      behavior: 'smooth',
      highlight: false,
      timeoutMs: 500,
    });
    assert.ok(outcome.request?.requestId, 'a requestId must be attached for the response correlation');
  });

  it('locateLine() queues requests before the runtime attaches and flushes them on data-mv-ready', async () => {
    const queued = await evalJs<{ queuedBeforeReady: boolean; requestCount: number }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        const before = window.__elementRequests.filter((r) => r.type === 'locate').length;
        const pending = el.locateLine(3);
        let settled = false;
        void pending.then(() => { settled = true; });
        await new Promise((r) => setTimeout(r, 30));
        const queuedBeforeReady = !settled
          && window.__elementRequests.filter((r) => r.type === 'locate').length === before;
        el.setAttribute('data-mv-ready', '1');
        await pending;
        const requestCount = window.__elementRequests.filter((r) => r.type === 'locate').length - before;
        return { queuedBeforeReady, requestCount };
      }
    `);
    assert.equal(queued.queuedBeforeReady, true, 'locateLine() must not dispatch before the runtime is ready');
    assert.equal(queued.requestCount, 1, 'the queued locate must flush exactly one request');
  });

  it('locateLine() rejects when the runtime answers with ok:false', async () => {
    const error = await evalJs<string | null>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        window.__failNextLocate = true;
        try {
          await el.locateLine(1);
          return null;
        } catch (err) {
          return err.message;
        }
      }
    `);
    assert.equal(error, 'locate-boom', 'locateLine() must reject with the runtime error');
  });

  it('clearLocate() dispatches mv:clear-locate-request (queued until ready)', async () => {
    const requestTypes = await evalJs<string[]>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        const before = window.__elementRequests.length;
        el.clearLocate();
        el.setAttribute('data-mv-ready', '1');
        await new Promise((r) => setTimeout(r, 10));
        return window.__elementRequests.slice(before).map((r) => r.type);
      }
    `);
    assert.ok(requestTypes.includes('clear-locate'), 'clearLocate() must dispatch mv:clear-locate-request');
  });

  it('a newer locateLine()/clearLocate() cancels locate requests queued before ready', async () => {
    const outcome = await evalJs<{
      first: MarkdownViewerLocateResultLike;
      second: MarkdownViewerLocateResultLike;
      locateRequests: number[];
      thirdCancelled?: boolean;
      clearDispatched: boolean;
      el2LocateRequests?: number;
    }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        const before = window.__elementRequests.length;
        const p1 = el.locateLine(1);
        const p2 = el.locateLine(2);
        const first = await p1;
        el.setAttribute('data-mv-ready', '1');
        const second = await p2;
        const requests = window.__elementRequests.slice(before);

        const el2 = document.createElement('markdown-viewer');
        document.body.appendChild(el2);
        const before2 = window.__elementRequests.length;
        const p3 = el2.locateLine(3);
        el2.clearLocate();
        const third = await p3;
        el2.setAttribute('data-mv-ready', '1');
        await new Promise((r) => setTimeout(r, 10));
        const requests2 = window.__elementRequests.slice(before2);
        return {
          first,
          second,
          locateRequests: requests.filter((r) => r.type === 'locate').map((r) => r.line),
          thirdCancelled: third.reason === 'cancelled',
          clearDispatched: requests2.some((r) => r.type === 'clear-locate'),
          el2LocateRequests: requests2.filter((r) => r.type === 'locate').length,
        };
      }
    `);
    assert.equal(outcome.first.status, 'not-found');
    assert.equal(outcome.first.reason, 'cancelled');
    assert.equal(outcome.second.status, 'located');
    assert.deepEqual(outcome.locateRequests, [2], 'only the newest queued locate request is dispatched');
    assert.equal(outcome.thirdCancelled, true);
    assert.equal(outcome.clearDispatched, true);
    assert.equal(outcome.el2LocateRequests, 0, 'a locate cancelled before ready must not dispatch');
  });

  it('render()/value updates cancel an in-flight locateLine()', async () => {
    const outcome = await evalJs<{
      cancelledByRender: MarkdownViewerLocateResultLike;
      cancelledByValue: MarkdownViewerLocateResultLike;
    }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        window.__deferLocate = true;
        const p1 = el.locateLine(1);
        await new Promise((r) => setTimeout(r, 20));
        await el.render('# render');
        const cancelledByRender = await p1;
        const p2 = el.locateLine(2);
        await new Promise((r) => setTimeout(r, 20));
        el.value = '# value';
        const cancelledByValue = await p2;
        window.__deferLocate = false;
        window.__deferredLocates.length = 0;
        return { cancelledByRender, cancelledByValue };
      }
    `);
    assert.equal(outcome.cancelledByRender.status, 'not-found');
    assert.equal(outcome.cancelledByRender.reason, 'cancelled');
    assert.equal(outcome.cancelledByValue.status, 'not-found');
    assert.equal(outcome.cancelledByValue.reason, 'cancelled');
  });

  it('removing data-mv-ready settles in-flight requests and queues later calls until reattach', async () => {
    const outcome = await evalJs<{
      renderError: string | null;
      queuedWhileDetached: boolean;
      requestsWhileDetached: number;
      requestsAfterReattach: Array<{ type: string; markdown?: string; line?: number }>;
      locateStatus: string;
    }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        const before = window.__elementRequests.length;
        window.__deferRender = true;
        window.__deferredRenders.length = 0;

        const inFlight = el.render('# in-flight');
        await new Promise((r) => setTimeout(r, 20));
        el.removeAttribute('data-mv-ready');
        let renderError = null;
        try {
          await inFlight;
        } catch (err) {
          renderError = err.message;
        }

        // Later calls must queue (no dispatch, no immediate rejection/hang).
        const queuedRender = el.render('# queued-after-detach');
        const queuedLocate = el.locateLine(5);
        let queuedRenderSettled = false;
        let queuedLocateSettled = false;
        void queuedRender.then(() => { queuedRenderSettled = true; }, () => { queuedRenderSettled = true; });
        void queuedLocate.then(() => { queuedLocateSettled = true; }, () => { queuedLocateSettled = true; });
        await new Promise((r) => setTimeout(r, 40));
        const queuedWhileDetached = !queuedRenderSettled && !queuedLocateSettled;
        const requestsWhileDetached = window.__elementRequests.length - before;

        window.__deferRender = false;
        window.__deferredRenders.length = 0;
        el.setAttribute('data-mv-ready', '1');
        await queuedRender;
        const locateResult = await queuedLocate;
        window.__deferredRenders.length = 0;
        return {
          renderError,
          queuedWhileDetached,
          requestsWhileDetached,
          requestsAfterReattach: window.__elementRequests.slice(before).map((r) => (
            r.type === 'render'
              ? { type: r.type, markdown: r.markdown }
              : { type: r.type, line: r.line }
          )),
          locateStatus: locateResult.status,
        };
      }
    `);
    assert.ok(outcome.renderError?.includes('detached'), 'in-flight render must reject once the runtime detaches');
    assert.equal(outcome.queuedWhileDetached, true, 'calls made while detached must queue until reattach');
    assert.equal(outcome.requestsWhileDetached, 1, 'only the in-flight request may have been dispatched before detach');
    assert.deepEqual(outcome.requestsAfterReattach, [
      { type: 'render', markdown: '# in-flight' },
      { type: 'render', markdown: '# queued-after-detach' },
      { type: 'locate', line: 5 },
    ]);
    assert.equal(outcome.locateStatus, 'located', 'queued locate must resolve after the runtime reattaches');
  });

  it('removing data-mv-ready resolves an in-flight locateLine() as cancelled', async () => {
    const outcome = await evalJs<{ result: MarkdownViewerLocateResultLike; settledQuickly: boolean }>(page, `
      async () => {
        const el = document.createElement('markdown-viewer');
        document.body.appendChild(el);
        el.setAttribute('data-mv-ready', '1');
        window.__deferLocate = true;
        window.__deferredLocates.length = 0;
        const pending = el.locateLine(2);
        await new Promise((r) => setTimeout(r, 20));
        el.removeAttribute('data-mv-ready');
        const started = Date.now();
        const result = await Promise.race([
          pending,
          new Promise((_, reject) => setTimeout(() => reject(new Error('locate hung after detach')), 500)),
        ]);
        const settledQuickly = Date.now() - started < 400;
        window.__deferLocate = false;
        window.__deferredLocates.length = 0;
        return { result, settledQuickly };
      }
    `);
    assert.equal(outcome.settledQuickly, true, 'detaching must not leave locateLine() hanging');
    assert.equal(outcome.result.status, 'not-found');
    assert.equal(outcome.result.reason, 'cancelled');
  });

  it('does not crash the page while defining and using the element', async () => {
    assert.deepEqual(pageErrors, [], 'element-runtime-main.js must not throw on load/use');
  });
});
