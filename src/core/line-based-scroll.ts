/**
 * Line-Based Scroll Manager
 * 
 * Scroll synchronization based on block IDs and source line numbers.
 * Uses MarkdownDocument for line mapping, DOM only for pixel calculations.
 */

/**
 * Interface for document line mapping (provided by MarkdownDocument)
 */
export interface LineMapper {
  /** Convert blockId + progress to source line number */
  getLineFromBlockId(blockId: string, progress: number): number | null;
  /** Convert source line to blockId + progress */
  getBlockPositionFromLine(line: number): { blockId: string; progress: number } | null;
}

/**
 * Options for scroll operations
 */
export interface ScrollOptions {
  /** Content container element */
  container: HTMLElement;
  /** Optional scroll container; defaults to window */
  scrollContainer?: HTMLElement;
  /** Scroll behavior */
  behavior?: ScrollBehavior;
  /** Offset from viewport top (e.g., fixed toolbar height) */
  topOffset?: number;
}

function getScrollTop(scrollContainer?: HTMLElement): number {
  return scrollContainer ? scrollContainer.scrollTop : (window.scrollY || window.pageYOffset || 0);
}

function scrollToPosition(top: number, behavior: ScrollBehavior, scrollContainer?: HTMLElement): void {
  if (scrollContainer) {
    scrollContainer.scrollTo({ top, behavior });
    return;
  }

  window.scrollTo({ top, behavior });
}

function getBlockTop(block: HTMLElement, scrollContainer?: HTMLElement): number {
  if (!scrollContainer) {
    return block.getBoundingClientRect().top + getScrollTop();
  }

  const containerRect = scrollContainer.getBoundingClientRect();
  return block.getBoundingClientRect().top - containerRect.top + scrollContainer.scrollTop;
}

function getSourceLineElements(block: HTMLElement): HTMLElement[] {
  return Array.from(block.querySelectorAll<HTMLElement>(':scope .mv-source-line'));
}

function getSourceLogicalLine(
  block: HTMLElement,
  effectiveScrollTop: number,
  scrollContainer?: HTMLElement,
): number | null {
  const lineElements = getSourceLineElements(block);
  if (lineElements.length === 0) {
    return null;
  }

  let targetIndex = 0;
  for (let i = 0; i < lineElements.length; i++) {
    const lineTop = getBlockTop(lineElements[i], scrollContainer);
    if (lineTop > effectiveScrollTop) {
      break;
    }
    targetIndex = i;
  }

  const lineElement = lineElements[targetIndex];
  const lineTop = getBlockTop(lineElement, scrollContainer);
  const lineHeight = Math.max(lineElement.getBoundingClientRect().height, 1);
  const lineProgress = Math.max(0, Math.min(1, (effectiveScrollTop - lineTop) / lineHeight));

  return targetIndex + lineProgress;
}

function getProgressFromSourceLines(
  block: HTMLElement,
  effectiveScrollTop: number,
  scrollContainer?: HTMLElement,
): number | null {
  const logicalLine = getSourceLogicalLine(block, effectiveScrollTop, scrollContainer);
  const lineElements = getSourceLineElements(block);
  if (logicalLine === null || lineElements.length === 0) {
    return null;
  }

  return Math.max(0, Math.min(1, logicalLine / lineElements.length));
}

function scrollToSourceLogicalLine(
  block: HTMLElement,
  logicalLine: number,
  options: ScrollOptions,
): boolean {
  const lineElements = getSourceLineElements(block);
  if (lineElements.length === 0) {
    return false;
  }

  const { behavior = 'auto', scrollContainer, topOffset = 0 } = options;
  const clampedLogicalLine = Math.max(0, Math.min(logicalLine, lineElements.length - 0.000001));
  const lineIndex = Math.min(lineElements.length - 1, Math.floor(clampedLogicalLine));
  const lineProgress = clampedLogicalLine - lineIndex;
  const lineElement = lineElements[lineIndex];
  const lineTop = getBlockTop(lineElement, scrollContainer);
  const lineHeight = lineElement.getBoundingClientRect().height;
  const scrollTo = lineTop + lineHeight * lineProgress - topOffset;

  scrollToPosition(Math.max(0, scrollTo), behavior, scrollContainer);
  return true;
}

function scrollToSourceLine(
  block: HTMLElement,
  progress: number,
  options: ScrollOptions,
): boolean {
  const lineElements = getSourceLineElements(block);
  if (lineElements.length === 0) {
    return false;
  }

  const { behavior = 'auto', scrollContainer, topOffset = 0 } = options;
  const logicalLine = Math.max(0, Math.min(progress, 0.999999)) * lineElements.length;
  const lineIndex = Math.min(lineElements.length - 1, Math.floor(logicalLine));
  const lineProgress = logicalLine - lineIndex;
  const lineElement = lineElements[lineIndex];
  const lineTop = getBlockTop(lineElement, scrollContainer);
  const lineHeight = lineElement.getBoundingClientRect().height;
  const scrollTo = lineTop + lineHeight * lineProgress - topOffset;

  scrollToPosition(Math.max(0, scrollTo), behavior, scrollContainer);
  return true;
}

interface BlockGeometry {
  lineStart: number;
  lineSpan: number;
  endLine: number;
  top: number;
  contentTop: number;
  contentBottom: number;
  contentHeight: number;
}

/**
 * Measure rendered blocks carrying source line metadata.
 *
 * Mapping is piecewise-continuous and fractional:
 * - inside a block, its content bounds map linearly from lineStart to endLine
 *   (lineSpan lines; single-line blocks span exactly one source line)
 * - gaps between blocks map linearly from the previous endLine to the next
 *   block's lineStart
 * - fenced code blocks use the code content bounds, excluding <pre> padding
 */
function collectBlockGeometries(
  container: HTMLElement,
  scrollContainer?: HTMLElement,
): BlockGeometry[] {
  const geometries: BlockGeometry[] = [];
  const blocks = container.querySelectorAll<HTMLElement>('[data-block-id]');

  for (const block of Array.from(blocks)) {
    const lineAttr = block.getAttribute('data-line');
    if (!block.getAttribute('data-block-id') || lineAttr === null || lineAttr.trim() === '') {
      continue;
    }

    const lineStart = Number(lineAttr);
    if (!Number.isFinite(lineStart)) {
      continue;
    }

    const lineCountAttr = block.getAttribute('data-line-count');
    const parsedLineCount = lineCountAttr ? parseInt(lineCountAttr, 10) : 1;
    const lineCount = Number.isFinite(parsedLineCount) && parsedLineCount > 0
      ? parsedLineCount
      : 1;
    const lineSpan = lineCount > 1 ? lineCount - 1 : 1;

    const rect = block.getBoundingClientRect();
    const top = getBlockTop(block, scrollContainer);
    const height = Math.max(rect.height, 0);

    let contentTop = top;
    let contentHeight = Math.max(1, height);
    const pre = block.querySelector<HTMLElement>('pre');
    if (pre) {
      const preRect = pre.getBoundingClientRect();
      const style = typeof getComputedStyle === 'function' ? getComputedStyle(pre) : null;
      const paddingTop = style ? parseFloat(style.paddingTop) || 0 : 0;
      const paddingBottom = style ? parseFloat(style.paddingBottom) || 0 : 0;
      contentTop = getBlockTop(pre, scrollContainer) + paddingTop;
      contentHeight = Math.max(1, preRect.height - paddingTop - paddingBottom);
    }

    geometries.push({
      lineStart,
      lineSpan,
      endLine: lineStart + lineSpan,
      top,
      contentTop,
      contentBottom: contentTop + contentHeight,
      contentHeight,
    });
  }

  return geometries;
}

function getLineForGeometry(geometries: BlockGeometry[], y: number): number | null {
  if (geometries.length === 0) return null;
  if (y < geometries[0].top) return 0;

  let previous: BlockGeometry | null = null;
  let next: BlockGeometry | null = null;
  for (const geometry of geometries) {
    if (geometry.top <= y) {
      previous = geometry;
    } else {
      next = geometry;
      break;
    }
  }
  if (!previous) return 0;

  if (y <= previous.contentTop) {
    return previous.lineStart;
  }

  if (y < previous.contentBottom) {
    const progress = (y - previous.contentTop) / previous.contentHeight;
    return previous.lineStart + Math.max(0, Math.min(1, progress)) * previous.lineSpan;
  }

  // Past the block content: interpolate through the gap to the next block.
  if (next) {
    if (next.lineStart <= previous.endLine || next.top <= previous.contentBottom) {
      return previous.endLine;
    }
    const progress = (y - previous.contentBottom) / (next.top - previous.contentBottom);
    return previous.endLine
      + Math.max(0, Math.min(1, progress)) * (next.lineStart - previous.endLine);
  }

  return previous.endLine;
}

function getGeometryScrollTop(
  geometries: BlockGeometry[],
  line: number,
  topOffset: number,
): number | null {
  if (geometries.length === 0) return null;

  let previous: BlockGeometry | null = null;
  let next: BlockGeometry | null = null;
  for (const geometry of geometries) {
    if (geometry.lineStart <= line) {
      previous = geometry;
    } else {
      next = geometry;
      break;
    }
  }

  if (!previous) {
    return 0;
  }

  if (line <= previous.endLine) {
    const progress = Math.max(0, Math.min(1, (line - previous.lineStart) / previous.lineSpan));
    const y = previous.contentTop + progress * previous.contentHeight;
    return Math.max(0, y - topOffset);
  }

  // In the gap between this block and the next block.
  if (next && next.lineStart > previous.endLine && next.top > previous.contentBottom) {
    const progress = Math.max(
      0,
      Math.min(1, (line - previous.endLine) / (next.lineStart - previous.endLine)),
    );
    const y = previous.contentBottom + progress * (next.top - previous.contentBottom);
    return Math.max(0, y - topOffset);
  }

  return Math.max(0, previous.contentBottom - topOffset);
}

/**
 * Find the block element at current scroll position
 * @returns blockId and progress (0-1) within that block
 */
export function getBlockAtScrollPosition(options: ScrollOptions): { blockId: string; progress: number } | null {
  const { container, scrollContainer, topOffset = 0 } = options;
  
  // Get all block elements
  const blocks = container.querySelectorAll<HTMLElement>('[data-block-id]');
  if (blocks.length === 0) return null;
  
  const scrollTop = getScrollTop(scrollContainer);
  // Account for fixed elements (e.g., toolbar) covering the viewport top
  const effectiveScrollTop = scrollTop + topOffset;
  
  // Find the block containing current scroll position
  let targetBlock: HTMLElement | null = null;
  
  for (const block of Array.from(blocks)) {
    const blockTop = getBlockTop(block, scrollContainer);
    
    if (blockTop > effectiveScrollTop) {
      break;
    }
    targetBlock = block;
  }
  
  if (!targetBlock) {
    targetBlock = blocks[0] as HTMLElement;
  }
  
  const blockId = targetBlock.getAttribute('data-block-id');
  if (!blockId) return null;

  const sourceProgress = getProgressFromSourceLines(targetBlock, effectiveScrollTop, scrollContainer);
  if (sourceProgress !== null) {
    return { blockId, progress: sourceProgress };
  }
  
  // Calculate progress within block
  const blockTop = getBlockTop(targetBlock, scrollContainer);
  const blockHeight = targetBlock.getBoundingClientRect().height;
  
  const pixelOffset = effectiveScrollTop - blockTop;
  const progress = blockHeight > 0 ? Math.max(0, Math.min(1, pixelOffset / blockHeight)) : 0;
  
  return { blockId, progress };
}

/**
 * Scroll to a specific block with progress
 * @returns true if scroll was performed
 */
export function scrollToBlock(
  blockId: string, 
  progress: number, 
  options: ScrollOptions
): boolean {
  const { container, scrollContainer, behavior = 'auto', topOffset = 0 } = options;
  
  // Find the block element
  const block = container.querySelector<HTMLElement>(`[data-block-id="${blockId}"]`);
  if (!block) return false;

  if (scrollToSourceLine(block, progress, options)) {
    return true;
  }
  
  // Calculate target scroll position
  const blockTop = getBlockTop(block, scrollContainer);
  const blockHeight = block.getBoundingClientRect().height;
  
  const clampedProgress = Math.max(0, Math.min(1, progress));
  // Subtract topOffset so content appears below fixed elements (e.g., toolbar)
  const scrollTo = blockTop + clampedProgress * blockHeight - topOffset;
  
  // Perform scroll
  scrollToPosition(Math.max(0, scrollTo), behavior, scrollContainer);
  
  return true;
}

/**
 * Get current scroll position as source line number
 * Returns null if no blocks in DOM or lineMapper unavailable
 */
export function getLineForScrollPosition(
  lineMapper: LineMapper | null | undefined,
  options: ScrollOptions
): number | null {
  if (!lineMapper) return null;

  const effectiveScrollTop = getScrollTop(options.scrollContainer) + (options.topOffset ?? 0);

  // Preserve source-view logical line mapping when source line elements exist.
  if (typeof options.container.querySelector === 'function' && options.container.querySelector('.mv-source-line')) {
    const blocks = options.container.querySelectorAll<HTMLElement>('[data-block-id]');
    let targetBlock: HTMLElement | null = null;
    for (const block of Array.from(blocks)) {
      const blockTop = getBlockTop(block, options.scrollContainer);
      if (blockTop > effectiveScrollTop) {
        break;
      }
      targetBlock = block;
    }

    if (!targetBlock && blocks.length > 0) {
      targetBlock = blocks[0] as HTMLElement;
    }

    if (targetBlock) {
      const sourceLogicalLine = getSourceLogicalLine(targetBlock, effectiveScrollTop, options.scrollContainer);
      if (sourceLogicalLine !== null) {
        return sourceLogicalLine;
      }
    }
  }

  const geometries = collectBlockGeometries(options.container, options.scrollContainer);
  if (geometries.length > 0) {
    return getLineForGeometry(geometries, effectiveScrollTop);
  }

  const pos = getBlockAtScrollPosition(options);
  if (!pos) return null;
  
  const line = lineMapper.getLineFromBlockId(pos.blockId, pos.progress);
  
  return line;
}

/**
 * Scroll to reveal a specific source line
 * @returns true if scroll was performed
 */
export function scrollToLine(
  line: number, 
  lineMapper: LineMapper | null | undefined,
  options: ScrollOptions
): boolean {
  const { behavior = 'auto' } = options;
  const topOffset = options.topOffset ?? 0;

  // Plain "scroll to top" keeps the legacy zero position. When a top offset is
  // requested (host sticky chrome), line 0 must still go through block geometry
  // so the first block lands below that offset instead of being pinned to the
  // viewport top.
  if (line <= 0 && topOffset <= 0) {
    scrollToPosition(0, behavior, options.scrollContainer);
    return true;
  }

  const geometries = collectBlockGeometries(options.container, options.scrollContainer);
  if (geometries.length > 0) {
    const top = getGeometryScrollTop(geometries, Math.max(0, line), topOffset);
    if (top !== null) {
      scrollToPosition(top, behavior, options.scrollContainer);
      return true;
    }
  }
  if (line <= 0) {
    scrollToPosition(0, behavior, options.scrollContainer);
    return true;
  }
  
  // If no lineMapper, can't scroll to line
  if (!lineMapper) {
    return false;
  }
  
  const pos = lineMapper.getBlockPositionFromLine(line);
  if (!pos) {
    return false;
  }

  const block = options.container.querySelector<HTMLElement>(`[data-block-id="${pos.blockId}"]`);
  if (block) {
    const sourceLineCount = getSourceLineElements(block).length;
    if (sourceLineCount > 0) {
      return scrollToSourceLogicalLine(block, line, options);
    }
  }
  
  return scrollToBlock(pos.blockId, pos.progress, options);
}

/**
 * Scroll sync controller interface
 */
export interface ScrollSyncController {
  /** Set target line from source (e.g., editor or restore) */
  setTargetLine(line: number): void;
  /** Scroll to a source line with per-call geometry options and suppress echo reporting. */
  scrollToLine(line: number, options?: { topOffset?: number; behavior?: ScrollBehavior }): boolean;
  /** Re-bind scroll listeners to a different scroll container (undefined = window). */
  setScrollContainer(scrollContainer?: HTMLElement): void;
  /** Get current scroll position as line number */
  getCurrentLine(): number | null;
  /** Notify that a streaming chunk is done — attempts scroll if not yet settled */
  onStreamingComplete(): void;
  /** Force a final re-scroll after async content (diagrams) finishes rendering */
  onRenderComplete(): void;
  /** Reset to initial state (call when document changes) */
  reset(): void;
  /** Start the controller */
  start(): void;
  /** Stop and cleanup */
  dispose(): void;
}

/**
 * Options for scroll sync controller
 */
export interface ScrollSyncControllerOptions {
  /** Content container element */
  container: HTMLElement;
  /** Optional scroll container; defaults to window */
  scrollContainer?: HTMLElement;
  /** Line mapper getter (called each time to get latest document state) */
  getLineMapper: () => LineMapper;
  /** Callback when user scrolls (for reverse sync) */
  onUserScroll?: (line: number) => void;
  /** Offset from viewport top (e.g., fixed toolbar height) */
  topOffset?: number;
}

/**
 * Create a scroll sync controller.
 *
 * Content mutations start a short settle window that suppresses reverse-sync
 * reports, mirroring VS Code's built-in preview. Programmatic scrolls are
 * suppressed for a short window too; real user input cancels both windows so
 * fast direction reversals are never swallowed.
 */
export function createScrollSyncController(options: ScrollSyncControllerOptions): ScrollSyncController {
  const {
    container,
    scrollContainer,
    getLineMapper,
    onUserScroll,
    topOffset,
  } = options;

  // Mirror VS Code's built-in markdown preview: content updates settle for
  // 200ms and programmatic scrolls suppress echo reporting for 200ms. Real
  // user input cancels both immediately so fast reversals are never swallowed.
  const PROGRAMMATIC_SUPPRESS_MS = 200;
  const CONTENT_SETTLE_MS = 200;
  const LINE_CHANGE_EPSILON = 0.001;

  let targetLine: number | undefined;
  let disposed = false;
  let started = false;

  // Once we successfully scroll to targetLine, stop re-scrolling in onStreamingComplete.
  // This prevents fighting browser scroll anchoring while later chunks/diagrams are loading.
  // onRenderComplete() resets this for the final post-processAll re-scroll.
  let scrollSettled = false;

  // Scroll events caused by our own programmatic scroll, and by DOM/layout
  // changes (streaming, async diagrams, fonts).
  let programmaticScrollUntilMs = 0;
  let contentSettlingUntilMs = 0;

  // Reduce noisy reverse-sync messages by only emitting when the line meaningfully changes.
  let lastReportedLine: number | null = null;

  let mutationObserver: MutationObserver | null = null;
  let inputTarget: EventTarget | null = null;
  let attachedScrollTarget: EventTarget | null = null;

  const scrollOptions: ScrollOptions = {
    container,
    scrollContainer,
    topOffset,
  };

  /**
   * Perform scroll to target line, returns true if block was found and scrolled to
   */
  const doScroll = (line: number): boolean => {
    const result = scrollToLine(line, getLineMapper(), scrollOptions);
    if (result) {
      programmaticScrollUntilMs = Date.now() + PROGRAMMATIC_SUPPRESS_MS;
    }
    return result;
  };

  const handleUserInput = (): void => {
    programmaticScrollUntilMs = 0;
    contentSettlingUntilMs = 0;
  };

  const handleContentMutation = (): void => {
    contentSettlingUntilMs = Date.now() + CONTENT_SETTLE_MS;
  };

  /**
   * Update targetLine from current scroll position and report to host
   */
  const handleUserScroll = (): void => {
    if (Date.now() < contentSettlingUntilMs) {
      return;
    }
    if (Date.now() < programmaticScrollUntilMs) {
      return;
    }

    const currentLine = getLineForScrollPosition(getLineMapper(), scrollOptions);
    if (currentLine === null || !Number.isFinite(currentLine)) return;

    const line = Math.max(0, currentLine);

    // Ignore the initial resting sample at the top of the document so initial
    // rendering does not report a bogus reverse-sync event.
    if (lastReportedLine === null && line <= 0) {
      lastReportedLine = 0;
      return;
    }

    if (
      lastReportedLine !== null
      && Math.abs(line - lastReportedLine) < LINE_CHANGE_EPSILON
    ) {
      targetLine = line;
      scrollSettled = true;
      return;
    }

    targetLine = line;
    scrollSettled = true;
    lastReportedLine = line;

    if (onUserScroll) {
      onUserScroll(line);
    }
  };

  /**
   * Handle scroll event based on current state
   */
  const handleScroll = (): void => {
    if (disposed) return;
    handleUserScroll();
  };

  const scrollEventTarget = (): EventTarget =>
    ((scrollOptions.scrollContainer ?? window) as EventTarget);

  const setupListeners = (): void => {
    const target = scrollEventTarget();
    attachedScrollTarget = target;
    target.addEventListener('scroll', handleScroll, { passive: true });

    if (
      typeof window !== 'undefined'
      && typeof window.addEventListener === 'function'
      && window !== target
    ) {
      inputTarget = window;
    } else {
      inputTarget = target;
    }

    if (inputTarget) {
      for (const eventName of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
        inputTarget.addEventListener(eventName, handleUserInput, true);
      }
    }

    if (
      typeof MutationObserver !== 'undefined'
      && container
      && (container as unknown as { nodeType?: number }).nodeType === 1
    ) {
      mutationObserver = new MutationObserver(handleContentMutation);
      mutationObserver.observe(container, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  };

  const removeListeners = (): void => {
    if (attachedScrollTarget) {
      attachedScrollTarget.removeEventListener('scroll', handleScroll);
      attachedScrollTarget = null;
    }

    if (inputTarget) {
      for (const eventName of ['wheel', 'pointerdown', 'touchstart', 'keydown']) {
        inputTarget.removeEventListener(eventName, handleUserInput, true);
      }
      inputTarget = null;
    }

    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
  };

  return {
    setTargetLine(line: number): void {
      targetLine = line;
      scrollSettled = false;
      if (doScroll(line)) {
        scrollSettled = true;
      }
    },

    scrollToLine(line: number, lineOptions?: { topOffset?: number; behavior?: ScrollBehavior }): boolean {
      targetLine = line;
      const result = scrollToLine(line, getLineMapper(), {
        ...scrollOptions,
        behavior: lineOptions?.behavior ?? 'auto',
        topOffset: lineOptions?.topOffset ?? scrollOptions.topOffset ?? 0,
      });
      if (result) {
        scrollSettled = true;
        programmaticScrollUntilMs = Date.now() + PROGRAMMATIC_SUPPRESS_MS;
      }
      return result;
    },

    setScrollContainer(nextScrollContainer?: HTMLElement): void {
      if ((scrollOptions.scrollContainer ?? null) === (nextScrollContainer ?? null)) {
        return;
      }
      scrollOptions.scrollContainer = nextScrollContainer;
      if (started && !disposed) {
        removeListeners();
        setupListeners();
      }
    },

    getCurrentLine(): number | null {
      return getLineForScrollPosition(getLineMapper(), scrollOptions);
    },

    onStreamingComplete(): void {
      if (targetLine === undefined) {
        return;
      }

      // Once scroll has settled (target block found and scrolled to), stop re-scrolling.
      // Repeated doScrolls fight browser scroll anchoring and cause visible position jumps
      // as scroll anchoring adjusts for content changes (font load, early diagram render).
      if (scrollSettled) return;

      if (doScroll(targetLine)) {
        scrollSettled = true;
      }
    },

    onRenderComplete(): void {
      if (targetLine === undefined) {
        return;
      }

      // Force one final re-scroll after async rendering (diagrams etc.) finishes.
      // At this point all block heights are final, so the position is accurate.
      scrollSettled = false;
      if (doScroll(targetLine)) {
        scrollSettled = true;
      }
    },

    reset(): void {
      targetLine = undefined;
      scrollSettled = false;
      lastReportedLine = null;
      programmaticScrollUntilMs = 0;
      contentSettlingUntilMs = 0;
    },

    start(): void {
      if (disposed || started) return;
      started = true;
      setupListeners();
    },

    dispose(): void {
      disposed = true;
      if (started) {
        removeListeners();
        started = false;
      }
    },
  };
}
