/**
 * Remark Mode host-hook regressions in a real browser:
 *  - selecting text while a document switch is still loading must not create
 *    an annotation against the previous document's storage key;
 *  - ambiguous line-shift matches keep their saved lines, while a unique match
 *    still relocates and persists.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright-core';
import { launchBrowser } from '../../../scripts/documd.js';

let browser: Browser;
let bundleScript: string;

before(async () => {
  const bundled = await build({
    entryPoints: [path.resolve('src/ui/remark-mode.ts')],
    bundle: true,
    format: 'iife',
    globalName: 'RemarkMode',
    platform: 'browser',
    target: ['chrome120'],
    write: false,
  });
  bundleScript = bundled.outputFiles[0].text;
  browser = await launchBrowser({});
});

after(async () => {
  await browser?.close();
});

async function openPage(html: string): Promise<Page> {
  const page = await browser.newPage();
  await page.setContent(`<!doctype html><html><body>
    <div id="container">${html}</div>
    <aside id="remark-sidebar"></aside>
  </body></html>`);
  await page.addScriptTag({ content: bundleScript });
  return page;
}

describe('Remark Mode host hooks (browser)', () => {
  it('ignores edits while switching documents and never writes the old key', async () => {
    const page = await openPage(
      '<div data-line="1" data-line-count="1" data-block-id="b1">hello world</div>',
    );
    try {
      const result = await page.evaluate(async () => {
        const container = document.getElementById('container')!;
        const store: Record<string, unknown> = {
          'rmk:A': [{ id: 'a1', startLine: 1, endLine: 1, selectedText: 'alpha', note: 'note A', color: 'yellow', timestamp: 1 }],
          'rmk:B': [{ id: 'b1', startLine: 1, endLine: 1, selectedText: 'beta', note: 'note B', color: 'yellow', timestamp: 2 }],
        };
        const writes: Array<Record<string, unknown>> = [];
        let currentKey = 'rmk:A';
        let releaseB: (() => void) | undefined;
        const adapter = {
          async get(keys: string[]) {
            const loaded: Record<string, unknown> = {};
            for (const key of keys) {
              if (key === 'rmk:B') await new Promise<void>((resolve) => { releaseB = resolve; });
              loaded[key] = store[key] === undefined ? undefined : JSON.parse(JSON.stringify(store[key]));
            }
            return loaded;
          },
          async set(items: Record<string, unknown>) {
            writes.push(JSON.parse(JSON.stringify(items)));
            Object.assign(store, JSON.parse(JSON.stringify(items)));
          },
        };
        const controller = (window as any).RemarkMode.createRemarkMode({
          getContainer: () => container,
          getRawMarkdown: () => 'hello world',
          storageAdapter: adapter,
          getStorageKey: () => currentKey,
          translate: (key: string) => key,
        });
        controller.enter();
        await new Promise((resolve) => setTimeout(resolve, 10));
        await controller.loadAnnotations();
        const loadedA = controller.getAnnotations().map((a: { id: string }) => a.id);

        currentKey = 'rmk:B';
        const loadB = controller.loadAnnotations();
        const textNode = container.querySelector('[data-block-id="b1"]')!.firstChild!;
        const range = document.createRange();
        range.setStart(textNode, 0);
        range.setEnd(textNode, 5);
        const selection = window.getSelection()!;
        selection.removeAllRanges();
        selection.addRange(range);
        container.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));

        const duringLoadCount = controller.getAnnotations().length;
        const writesDuringLoad = writes.length;
        releaseB!();
        await loadB;
        const loadedB = controller.getAnnotations().map((a: { selectedText: string }) => a.selectedText);
        controller.dispose();
        return {
          loadedA,
          duringLoadCount,
          writesDuringLoad,
          loadedB,
          storeA: store['rmk:A'],
          storeB: store['rmk:B'],
        };
      });

      assert.deepEqual(result.loadedA, ['a1']);
      assert.equal(result.duringLoadCount, 0, 'selection during load must be ignored');
      assert.equal(result.writesDuringLoad, 0, 'no storage writes while loading');
      assert.deepEqual(result.loadedB, ['beta']);
      assert.deepEqual(result.storeA, [
        { id: 'a1', startLine: 1, endLine: 1, selectedText: 'alpha', note: 'note A', color: 'yellow', timestamp: 1 },
      ]);
      assert.deepEqual(result.storeB, [
        { id: 'b1', startLine: 1, endLine: 1, selectedText: 'beta', note: 'note B', color: 'yellow', timestamp: 2 },
      ]);
    } finally {
      await page.close();
    }
  });

  it('does not persist ambiguous line rewrites, but relocates a unique match', async () => {
    const page = await openPage('');
    try {
      const result = await page.evaluate(async () => {
        const container = document.getElementById('container')!;

        const createController = (html: string, key: string, ann: Record<string, unknown>) => {
          container.innerHTML = html;
          const writes: Array<Record<string, unknown>> = [];
          const adapter = {
            async get() {
              return { [key]: [JSON.parse(JSON.stringify(ann))] };
            },
            async set(items: Record<string, unknown>) {
              writes.push(JSON.parse(JSON.stringify(items)));
            },
          };
          const controller = (window as any).RemarkMode.createRemarkMode({
            getContainer: () => container,
            getRawMarkdown: () => '',
            storageAdapter: adapter,
            getStorageKey: () => key,
            translate: (k: string) => k,
          });
          controller.enter();
          return { controller, writes };
        };

        const run = async (html: string, key: string, ann: Record<string, unknown>) => {
          const { controller, writes } = createController(html, key, ann);
          await new Promise((resolve) => setTimeout(resolve, 10));
          await controller.loadAnnotations();
          const startLine = controller.getAnnotations()[0]?.startLine;
          const writeCount = writes.length;
          controller.dispose();
          return { startLine, writeCount };
        };

        const duplicateHtml = `<div data-line="10" data-line-count="5" data-block-id="t1">
          <table><thead><tr><th>Header</th></tr></thead>
          <tbody><tr><td>dup text</td></tr><tr><td>dup text</td></tr></tbody></table></div>`;
        const ambiguous = await run(duplicateHtml, 'rmk:amb', {
          id: 'amb1', startLine: 10, endLine: 10, selectedText: 'dup text',
          note: 'n', color: 'yellow', timestamp: 1,
        });

        const uniqueHtml = `<div data-line="10" data-line-count="5" data-block-id="t2">
          <table><thead><tr><th>Header</th></tr></thead>
          <tbody><tr><td>unique text</td></tr></tbody></table></div>`;
        const unique = await run(uniqueHtml, 'rmk:uniq', {
          id: 'u1', startLine: 10, endLine: 10, selectedText: 'unique text',
          note: 'n', color: 'yellow', timestamp: 1,
        });

        return { ambiguous, unique };
      });

      assert.equal(result.ambiguous.startLine, 10, 'ambiguous match must keep saved line');
      assert.equal(result.ambiguous.writeCount, 0, 'ambiguous match must not persist a rewrite');
      assert.equal(result.unique.startLine, 12, 'unique match should relocate to the table row');
      assert.equal(result.unique.writeCount, 1, 'unique relocation should persist');
    } finally {
      await page.close();
    }
  });
});
