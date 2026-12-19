/**
 * Line-based scroll sync — settle behavior.
 *
 * A user scroll must mark the scroll settled so a later streaming-complete
 * event does not pull the viewport back to a programmatic target.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createScrollSyncController,
  type LineMapper,
} from '../../../src/core/line-based-scroll.ts';

function createHarness() {
  const scrollToCalls: number[] = [];
  let scrollListener: (() => void) | null = null;
  const scrollContainer = {
    scrollTop: 0,
    getBoundingClientRect() {
      return { top: 0, left: 0, width: 600, height: 600 };
    },
    scrollTo(options: { top: number }) {
      scrollToCalls.push(options.top);
      scrollContainer.scrollTop = options.top;
    },
    addEventListener(type: string, listener: () => void) {
      if (type === 'scroll') scrollListener = listener;
    },
    removeEventListener() {
      scrollListener = null;
    },
  };
  const block = {
    getAttribute(name: string) {
      return name === 'data-block-id' ? 'b1' : null;
    },
    getBoundingClientRect() {
      return {
        top: 100 - scrollContainer.scrollTop,
        left: 0,
        width: 600,
        height: 1000,
      };
    },
    querySelectorAll() {
      return [];
    },
  };
  const container = {
    querySelectorAll() {
      return [block];
    },
    querySelector(selector: string) {
      return selector === '[data-block-id="b1"]' ? block : null;
    },
  };
  const mapper: LineMapper = {
    getLineFromBlockId(blockId, progress) {
      return blockId === 'b1' ? progress * 100 : null;
    },
    getBlockPositionFromLine(line) {
      // Line 60 has no target block, so setTargetLine cannot settle.
      if (line === 60) return null;
      return { blockId: 'b1', progress: line > 0 ? Math.min(1, line / 100) : 0 };
    },
  };
  const userScrollLines: number[] = [];
  const controller = createScrollSyncController({
    container: container as unknown as HTMLElement,
    scrollContainer: scrollContainer as unknown as HTMLElement,
    getLineMapper: () => mapper,
    onUserScroll: (line) => userScrollLines.push(line),
  });
  controller.start();
  return {
    controller,
    scrollContainer,
    scrollToCalls,
    userScrollLines,
    fireScroll() {
      scrollListener?.();
    },
  };
}

describe('line-based scroll sync settle behavior', () => {
  it('settles after a user scroll so streaming completion does not re-scroll', async () => {
    const harness = createHarness();
    try {
      // Target line 60 has no block: setTargetLine leaves scrollSettled false.
      harness.controller.setTargetLine(60);
      assert.equal(harness.scrollToCalls.length, 0);
      // Wait out the 200ms programmatic-scroll suppression window.
      await new Promise((resolve) => setTimeout(resolve, 220));

      harness.scrollContainer.scrollTop = 500;
      harness.fireScroll();
      assert.deepEqual(harness.userScrollLines, [40]);

      const scrollCallsAfterUserScroll = harness.scrollToCalls.length;
      harness.controller.onStreamingComplete();
      assert.equal(
        harness.scrollToCalls.length,
        scrollCallsAfterUserScroll,
        'streaming completion must not scroll after the user scrolled',
      );
    } finally {
      harness.controller.dispose();
    }
  });
});
