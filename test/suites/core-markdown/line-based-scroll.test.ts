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
  getLineForScrollPosition,
  scrollToLine,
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

interface GeometryBlockConfig {
  id: string;
  line: number;
  lineCount: number;
  top: number;
  height: number;
  pre?: { top: number; height: number };
}

function createGeometryHarness() {
  const listeners = new Map<string, Array<() => void>>();
  const scrollToCalls: number[] = [];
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
      const list = listeners.get(type) ?? [];
      list.push(listener);
      listeners.set(type, list);
    },
    removeEventListener(type: string, listener: () => void) {
      const list = listeners.get(type) ?? [];
      listeners.set(type, list.filter((entry) => entry !== listener));
    },
  };

  const makeRect = (layoutTop: number, height: number) => ({
    top: layoutTop - scrollContainer.scrollTop,
    left: 0,
    width: 600,
    height,
  });

  const configs: GeometryBlockConfig[] = [
    { id: 'b0', line: 0, lineCount: 1, top: 50, height: 40 },
    { id: 'b1', line: 2, lineCount: 1, top: 100, height: 60 },
    { id: 'b2', line: 4, lineCount: 3, top: 180, height: 60, pre: { top: 190, height: 40 } },
    { id: 'b3', line: 8, lineCount: 1, top: 260, height: 40 },
  ];

  const blocks = configs.map((cfg) => {
    const pre = cfg.pre
      ? {
          __pre: true,
          getBoundingClientRect: () => makeRect(cfg.pre!.top, cfg.pre!.height),
        }
      : null;
    return {
      getAttribute(name: string) {
        if (name === 'data-block-id') return cfg.id;
        if (name === 'data-line') return String(cfg.line);
        if (name === 'data-line-count') return String(cfg.lineCount);
        return null;
      },
      getBoundingClientRect: () => makeRect(cfg.top, cfg.height),
      querySelector(selector: string) {
        return selector === 'pre' ? pre : null;
      },
      querySelectorAll() {
        return [];
      },
    };
  });

  const container = {
    querySelectorAll(selector: string) {
      return selector === '[data-block-id]' ? blocks : [];
    },
    querySelector(selector: string) {
      if (selector === '.mv-source-line') return null;
      const match = /^\[data-block-id="(.+)"\]$/.exec(selector);
      if (!match) return null;
      return blocks.find((block) => block.getAttribute('data-block-id') === match[1]) ?? null;
    },
  };

  const mapper: LineMapper = {
    getLineFromBlockId() {
      return null;
    },
    getBlockPositionFromLine() {
      return null;
    },
  };

  return {
    container: container as unknown as HTMLElement,
    scrollContainer: scrollContainer as unknown as HTMLElement,
    scrollController: scrollContainer,
    mapper,
    scrollToCalls,
    fire(type: string) {
      for (const listener of listeners.get(type) ?? []) {
        listener();
      }
    },
  };
}

function withPaddingStyle<T>(fn: () => T): T {
  const globalObject = globalThis as unknown as Record<string, unknown>;
  const previous = globalObject.getComputedStyle;
  globalObject.getComputedStyle = (el: { __pre?: boolean }) => ({
    paddingTop: el && el.__pre ? '5px' : '0px',
    paddingBottom: el && el.__pre ? '5px' : '0px',
  });
  try {
    return fn();
  } finally {
    if (previous === undefined) {
      delete globalObject.getComputedStyle;
    } else {
      globalObject.getComputedStyle = previous;
    }
  }
}

function assertClose(actual: number | null, expected: number, epsilon = 0.01): void {
  assert.ok(actual !== null && Math.abs(actual - expected) < epsilon,
    `expected ${expected}, got ${actual}`);
}

describe('line-based scroll fractional geometry mapping', () => {
  it('maps rendered element bounds and gaps to fractional source lines', () => {
    withPaddingStyle(() => {
      const harness = createGeometryHarness();
      const options = {
        container: harness.container,
        scrollContainer: harness.scrollContainer,
      };
      const samples: Array<[number, number]> = [
        [10, 0],
        [70, 0.5],
        [95, 1.5],
        [130, 2.5],
        [160, 3],
        [170, 3.5],
        [180, 4],
        [195, 4],
        [210, 5],
        [220, 5 + 2 / 3],
        [225, 6],
        [242.5, 7],
        [260, 8],
        [280, 8.5],
      ];
      for (const [scrollTop, expectedLine] of samples) {
        harness.scrollController.scrollTop = scrollTop;
        assertClose(getLineForScrollPosition(harness.mapper, options), expectedLine);
      }
    });
  });

  it('scrolls to fractional source lines and round-trips through element geometry', () => {
    withPaddingStyle(() => {
      const harness = createGeometryHarness();
      const options = {
        container: harness.container,
        scrollContainer: harness.scrollContainer,
      };
      const samples: Array<[number, number]> = [
        [0, 0],
        [0.5, 70],
        [1.5, 95],
        [2.5, 130],
        [3.5, 170],
        [4, 195],
        [5, 210],
        [5 + 2 / 3, 220],
        [6, 225],
        [7, 242.5],
        [8.5, 280],
      ];
      for (const [line, expectedTop] of samples) {
        harness.scrollController.scrollTop = 0;
        assert.equal(scrollToLine(line, harness.mapper, options), true);
        assertClose(harness.scrollController.scrollTop, expectedTop);
        if (line > 0) {
          assertClose(getLineForScrollPosition(harness.mapper, options), line);
        }
      }
    });
  });

  it('reports fractional line changes and lets real user input cancel programmatic suppression', () => {
    withPaddingStyle(() => {
      const harness = createGeometryHarness();
      const reported: number[] = [];
      const controller = createScrollSyncController({
        container: harness.container,
        scrollContainer: harness.scrollContainer,
        getLineMapper: () => harness.mapper,
        onUserScroll: (line) => reported.push(line),
      });
      controller.start();
      try {
        // Initial resting sample at the top is ignored.
        harness.fire('scroll');
        assert.deepEqual(reported, []);

        // Programmatic target scroll suppresses its own scroll event echo.
        controller.setTargetLine(2.5);
        assertClose(harness.scrollController.scrollTop, 130);
        harness.fire('scroll');
        assert.deepEqual(reported, []);

        // Real user input immediately cancels the suppression window.
        harness.fire('wheel');
        harness.scrollController.scrollTop = 140;
        harness.fire('scroll');
        assert.equal(reported.length, 1);
        assertClose(reported[0], 2 + 40 / 60);

        // A sub-line change on the same integer line is still reported.
        harness.scrollController.scrollTop = 150;
        harness.fire('scroll');
        assert.equal(reported.length, 2);
        assertClose(reported[1], 2 + 50 / 60);
      } finally {
        controller.dispose();
      }
    });
  });

  it('scrolls with per-call topOffset and rebinds the scroll container listeners', () => {
    withPaddingStyle(() => {
      const harness = createGeometryHarness();
      const controller = createScrollSyncController({
        container: harness.container,
        scrollContainer: harness.scrollContainer,
        getLineMapper: () => harness.mapper,
      });
      controller.start();
      try {
        assert.equal(controller.scrollToLine(4, { topOffset: 20 }), true);
        assertClose(harness.scrollController.scrollTop, 175);

        const listeners = new Set<() => void>();
        const scrollCalls: number[] = [];
        const nextContainer = {
          scrollTop: 0,
          getBoundingClientRect() {
            return { top: 0, left: 0, width: 600, height: 600 };
          },
          scrollTo(options: { top: number }) {
            scrollCalls.push(options.top);
            nextContainer.scrollTop = options.top;
          },
          addEventListener(type: string, listener: () => void) {
            if (type === 'scroll') listeners.add(listener);
          },
          removeEventListener(type: string, listener: () => void) {
            if (type === 'scroll') listeners.delete(listener);
          },
        };

        controller.setScrollContainer(nextContainer as unknown as HTMLElement);
        assert.equal(harness.scrollController.scrollTop, 175, 'old container must not be scrolled after rebind');
        controller.scrollToLine(8);
        assert.equal(scrollCalls.length, 1, 'rebound container must receive the programmatic scroll');

        controller.dispose();
        assert.equal(listeners.size, 0, 'dispose must detach listeners from the rebound container');
      } finally {
        controller.dispose();
      }
    });
  });

  it('honors topOffset when locating line 0', () => {
    withPaddingStyle(() => {
      const harness = createGeometryHarness();
      const options = {
        container: harness.container,
        scrollContainer: harness.scrollContainer,
      };

      harness.scrollController.scrollTop = 0;
      assert.equal(scrollToLine(0, harness.mapper, { ...options, topOffset: 20 }), true);
      // b0 contentTop = 50 → 50 - 20 = 30 when a top offset is requested.
      assertClose(harness.scrollController.scrollTop, 30);

      harness.scrollController.scrollTop = 0;
      assert.equal(scrollToLine(0, harness.mapper, options), true);
      // Plain line 0 without offset keeps the legacy scroll-to-top behavior.
      assertClose(harness.scrollController.scrollTop, 0);
    });
  });
});
