/**
 * ViewerHost - Unified utilities for viewer WebView across all platforms
 *
 * This module provides shared functionality for Chrome, VSCode, and Mobile platforms.
 * Each function is designed to be independently usable, allowing incremental adoption.
 *
 * Step 1: Basic utility functions
 * - createViewerScrollSync: Scroll sync controller with unified state persistence
 * - createPluginRenderer: Plugin renderer for diagrams (Mermaid, Vega, etc.)
 * - getFrontmatterDisplay: Read frontmatter display setting
 * - applyZoom: Apply zoom level with scroll position preservation
 *
 * Step 2: Unified render flow
 * - renderMarkdownFlow: Main render function used by all platforms
 */

import { createScrollSyncController, type ScrollSyncController } from '../line-based-scroll';
import { getDocument, renderMarkdownDocument } from './viewer-controller';
import { AsyncTaskManager } from '../markdown-processor';
import { renderSourceView, setSourceViewActive } from './source-view';
import { mountOpenapiDocument } from './openapi-view';
import { toMarkdownFilename } from '../document-utils';
import type { PluginRenderer, PlatformAPI } from '../../types/index';
import { normalizeSetting, DEFAULT_SETTINGS } from '../../config/settings.generated';
import type { FrontmatterDisplay } from './viewer-controller';
import type { MountedViewer } from '../../integration/types';

// ============================================================================
// File Key Management (for scroll position persistence)
// ============================================================================

let currentFileKey = '';

/**
 * Set the current file key for scroll position persistence.
 * Call this when loading a new file.
 *
 * @param key - File identifier (URL for Chrome, filename for VSCode, filePath for Mobile)
 */
export function setCurrentFileKey(key: string): void {
  currentFileKey = key;
}

/**
 * Get the current file key.
 */
export function getCurrentFileKey(): string {
  return currentFileKey;
}

// ============================================================================
// Scroll Sync Controller
// ============================================================================

export interface ViewerScrollSyncOptions {
  /** Container element ID (default: 'markdown-content') */
  containerId?: string;
  /** Optional scroll container element ID */
  scrollContainerId?: string;
  /** Platform API instance */
  platform: PlatformAPI;
  /**
   * Custom callback for user scroll events.
   * If not provided, defaults to saving scroll position to FileStateService.
   */
  onUserScroll?: (line: number) => void;
  /** Offset from viewport top (e.g., fixed toolbar height) */
  topOffset?: number;
  /** Optional callback for exposing current scroll line to host/UI layers */
  onScrollLineChange?: (line: number) => void;
}

/**
 * Create a scroll sync controller with unified state persistence.
 *
 * By default, the controller saves scroll position to FileStateService
 * using the key set via setCurrentFileKey().
 *
 * For VSCode, pass a custom onUserScroll to send REVEAL_LINE messages instead.
 *
 * @example
 * ```typescript
 * // Chrome/Mobile: auto-save to FileStateService
 * setCurrentFileKey(documentUrl);
 * const scrollController = createViewerScrollSync({ platform });
 *
 * // VSCode: custom behavior
 * const scrollController = createViewerScrollSync({
 *   platform,
 *   onUserScroll: (line) => vscodeBridge.postMessage('REVEAL_LINE', { line }),
 * });
 * ```
 */
export function createViewerScrollSync(options: ViewerScrollSyncOptions): ScrollSyncController {
  const {
    containerId = 'markdown-content',
    scrollContainerId,
    platform,
    onUserScroll,
    topOffset,
    onScrollLineChange,
  } = options;

  const container = document.getElementById(containerId);
  if (!container) {
    throw new Error(`[ViewerHost] Container '${containerId}' not found`);
  }

  const scrollContainer = scrollContainerId
    ? document.getElementById(scrollContainerId) as HTMLElement | null
    : null;

  if (scrollContainerId && !scrollContainer) {
    throw new Error(`[ViewerHost] Scroll container '${scrollContainerId}' not found`);
  }

  // Default behavior: save to FileStateService
  const defaultOnUserScroll = (line: number) => {
    if (currentFileKey) {
      platform.fileState.set(currentFileKey, { scrollLine: line });
    }
  };

  const effectiveOnUserScroll = (line: number) => {
    onScrollLineChange?.(line);
    (onUserScroll ?? defaultOnUserScroll)(line);
  };

  return createScrollSyncController({
    container,
    scrollContainer: scrollContainer ?? undefined,
    getLineMapper: getDocument,
    onUserScroll: effectiveOnUserScroll,
    topOffset,
  });
}

export interface MountedViewerRenderOptions {
  fileChanged?: boolean;
  forceRender?: boolean;
  targetLine?: number;
  zoomLevel?: number;
  /** Show `content` on the independent source surface instead of rendering markdown. */
  sourceView?: {
    content: string;
    language: string;
  };
  /**
   * Mount the rendered OpenAPI reference for `content` into the container. A
   * document whose rendered face is a reference never enters the markdown
   * pipeline (see openapi-view.ts).
   */
  openapiView?: {
    content: string;
  };
}

export interface MountedViewerOptions {
  container: HTMLElement;
  scrollContainer?: HTMLElement;
  platform: PlatformAPI;
  renderer: PluginRenderer;
  translate: TranslateFn;
  topOffset?: number;
  initialZoomLevel?: number;
  onHeadingPresenceKnown?: (hasHeadings: boolean) => void;
  onHeadings?: (headings: Array<{ level: number; text: string; id: string }>) => void;
  onProgress?: (completed: number, total: number) => void;
  beforeProcessAll?: () => void;
  afterProcessAll?: () => void;
  afterRender?: () => void;
  onScrollLineChange?: (line: number) => void;
  applyTheme?: (themeId: string) => Promise<void>;
  saveTheme?: (themeId: string) => Promise<void>;
  /**
   * External scroll sync controller (hosts with editor↔preview sync such as
   * VS Code provide their own createViewerScrollSync instance). When omitted
   * the mounted viewer creates an internal one.
   */
  scrollController?: ScrollSyncController | null;
  /** Passed through to renderMarkdownFlow (first-screen responsiveness). */
  deferAsyncRenderUntilFirstPaint?: boolean;
}

export interface MountedViewerController extends MountedViewer {
  render(markdown: string, options?: MountedViewerRenderOptions): Promise<void>;
  setScrollLine(line: number): void;
  scrollToLine(line: number, options?: { topOffset?: number; behavior?: ScrollBehavior }): boolean;
  setScrollContainer(scrollContainer?: HTMLElement): void;
  getCurrentLine(): number | null;
  setZoomLevel(zoomLevel: number): void;
  getZoomLevel(): number;
  scrollToAnchor(anchor: string): boolean;
  switchTheme(themeId: string): Promise<void>;
}

/**
 * Create a mounted viewer runtime instance without touching existing entrypoints.
 * This is an incremental abstraction over renderMarkdownFlow + scroll sync + theme flow.
 */
export function createMountedViewer(options: MountedViewerOptions): MountedViewerController {
  const {
    container,
    scrollContainer,
    platform,
    renderer,
    translate,
    topOffset,
    initialZoomLevel = 1,
    onHeadingPresenceKnown,
    onHeadings,
    onProgress,
    beforeProcessAll,
    afterProcessAll,
    afterRender,
    onScrollLineChange,
    applyTheme,
    saveTheme,
    deferAsyncRenderUntilFirstPaint = false,
  } = options;

  const currentTaskManagerRef: { current: AsyncTaskManager | null } = { current: null };

  /**
   * Every render that is still streaming, not just the newest one.
   *
   * Aborting only `currentTaskManagerRef.current` cancels the *newest* render's
   * predecessor, which is not the same thing once renders overlap: a stale
   * document open, a hand-over retry and the user's click can have three
   * renders in flight, and the oldest one — whose task manager was displaced
   * from the slot by the second — kept streaming and appended its blocks after
   * the newest render had finished. The pane then showed the *previous* file
   * while the toolbar and the resolved mode already showed the new one (the
   * workspace suite pinned it as `lets a file clicked while an HTML preview is
   * preparing win`).
   */
  const activeRenderTasks = new Set<AsyncTaskManager>();

  const abortActiveRenders = (): void => {
    for (const task of activeRenderTasks) {
      task.abort();
    }
    activeRenderTasks.clear();
    currentTaskManagerRef.current = null;
  };
  let currentMarkdown = '';
  let zoomLevel = initialZoomLevel;
  let activeScrollContainer = scrollContainer;

  const scrollController = options.scrollController ?? createScrollSyncController({
    container,
    scrollContainer,
    getLineMapper: getDocument,
    onUserScroll: (line) => {
      onScrollLineChange?.(line);
      if (currentFileKey) {
        platform.fileState.set(currentFileKey, { scrollLine: line });
      }
    },
    topOffset,
  });
  if (!options.scrollController) {
    scrollController.start();
  }

  const render = async (markdown: string, renderOptions?: MountedViewerRenderOptions): Promise<void> => {
    currentMarkdown = markdown;
    if (renderOptions?.zoomLevel !== undefined) {
      zoomLevel = renderOptions.zoomLevel;
    }

    const markdownFlow = {
      markdown,
      container,
      fileChanged: renderOptions?.fileChanged ?? false,
      forceRender: renderOptions?.forceRender ?? false,
      zoomLevel,
      scrollController,
      renderer,
      translate,
      platform,
      currentTaskManagerRef,
      activeRenderTasks,
      abortActiveRenders,
      targetLine: renderOptions?.targetLine,
      deferAsyncRenderUntilFirstPaint,
      onHeadingPresenceKnown,
      onHeadings,
      onProgress,
      beforeProcessAll,
      afterProcessAll,
      afterRender,
    };

    if (renderOptions?.openapiView) {
      abortActiveRenders();
      setSourceViewActive(false);
      await mountOpenapiDocument(container, renderOptions.openapiView.content);
      return;
    }

    if (renderOptions?.sourceView) {
      abortActiveRenders();

      // A source-only document (a code file) still renders its markdown
      // representation — the fenced block — into the content root. That copy is
      // what print and the DOM-serialising exporters read, and rendering it
      // replaces the previous document's DOM. Markdown *source* mode has no
      // such representation (its rendered form is the mounted page itself) and
      // leaves the content root untouched, so switching modes on a document
      // keeps it exportable.
      if (markdown) {
        await renderMarkdownFlow(markdownFlow);
      }

      renderSourceView(renderOptions.sourceView);
      setSourceViewActive(true);
      return;
    }

    setSourceViewActive(false);

    await renderMarkdownFlow(markdownFlow);
  };

  return {
    render,
    setScrollLine(line: number) {
      scrollController.setTargetLine(line);
    },
    scrollToLine(line: number, lineOptions?: { topOffset?: number; behavior?: ScrollBehavior }): boolean {
      return scrollController.scrollToLine(line, lineOptions);
    },
    setScrollContainer(nextScrollContainer?: HTMLElement): void {
      activeScrollContainer = nextScrollContainer;
      scrollController.setScrollContainer(nextScrollContainer);
    },
    getCurrentLine(): number | null {
      return scrollController.getCurrentLine();
    },
    setZoomLevel(nextZoomLevel: number): void {
      zoomLevel = nextZoomLevel;
    },
    getZoomLevel(): number {
      return zoomLevel;
    },
    scrollToAnchor(anchor: string): boolean {
      return scrollToAnchor(anchor, container, activeScrollContainer);
    },
    async switchTheme(themeId: string): Promise<void> {
      if (!applyTheme) return;

      await handleThemeSwitchFlow({
        themeId,
        scrollController,
        applyTheme,
        saveTheme,
        rerender: currentMarkdown
          ? async (line) => render(currentMarkdown, { forceRender: true, targetLine: line })
          : undefined,
      });
    },
    destroy(): void {
      abortActiveRenders();
      scrollController.dispose();
    },
  };
}

/**
 * Scroll to a heading anchor inside the rendered markdown container.
 *
 * @returns true if anchor was found and scroll was performed, false otherwise.
 */
export function scrollToAnchor(
  anchor: string,
  container: HTMLElement,
  scrollContainer?: HTMLElement,
  behavior: ScrollBehavior = 'smooth',
): boolean {
  const normalized = decodeURIComponent(anchor || '').replace(/^#/, '').trim();
  if (!normalized) return false;

  const escaped = typeof CSS !== 'undefined' && CSS.escape
    ? CSS.escape(normalized)
    : normalized.replace(/([\\"'\]\[])/g, '\\$1');

  const target = container.querySelector<HTMLElement>(`#${escaped}`)
    ?? container.querySelector<HTMLElement>(`[id="${escaped}"]`);

  if (!target) return false;

  if (scrollContainer) {
    const containerRect = scrollContainer.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = targetRect.top - containerRect.top + scrollContainer.scrollTop;

    scrollContainer.scrollTo({
      top: Math.max(0, targetTop),
      behavior,
    });
    return true;
  }

  const targetTop = target.getBoundingClientRect().top + (window.scrollY || window.pageYOffset || 0);
  window.scrollTo({ top: Math.max(0, targetTop), behavior });
  return true;
}

// ============================================================================
// Plugin Renderer
// ============================================================================

/**
 * Create a plugin renderer for diagrams (Mermaid, Vega, GraphViz, etc.).
 *
 * This wraps the platform's renderer API in the PluginRenderer interface
 * expected by the markdown processor.
 *
 * @example
 * ```typescript
 * const pluginRenderer = createPluginRenderer(platform);
 * const result = await pluginRenderer.render('mermaid', 'graph TD; A-->B');
 * ```
 */
export function createPluginRenderer(platform: PlatformAPI): PluginRenderer {
  return {
    render: async (type: string, content: string | object) => {
      const result = await platform.renderer.render(type, content);
      return {
        base64: result.base64,
        width: result.width,
        height: result.height,
        format: result.format,
        error: undefined,
        svg: result.svg,
        drawioXml: result.drawioXml,
      };
    },
  };
}

// ============================================================================
// Settings
// ============================================================================

/**
 * Get the frontmatter display setting.
 * Uses platform.settings service exclusively.
 *
 * @returns 'hide' | 'table' | 'raw' (default: 'hide')
 */
export async function getFrontmatterDisplay(platform: PlatformAPI): Promise<FrontmatterDisplay> {
  try {
    return await platform.settings.get('frontmatterDisplay');
  } catch {
    return DEFAULT_SETTINGS.frontmatterDisplay;
  }
}

/**
 * Get the table merge empty setting.
 * Uses platform.settings service exclusively.
 *
 * @returns boolean (default: true)
 */
export async function getTableMergeEmpty(platform: PlatformAPI): Promise<boolean> {
  try {
    return await platform.settings.get('tableMergeEmpty');
  } catch {
    return DEFAULT_SETTINGS.tableMergeEmpty;
  }
}

/**
 * Get the table layout setting.
 * Uses platform.settings service exclusively.
 *
 * @returns 'left' | 'center' | 'center-full-width' (default: 'center')
 */
export async function getTableLayout(platform: PlatformAPI): Promise<'left' | 'center' | 'center-full-width'> {
  try {
    return normalizeSetting('tableLayout', await platform.settings.get('tableLayout'));
  } catch {
    return DEFAULT_SETTINGS.tableLayout;
  }
}

/**
 * Get the standalone image layout setting.
 * Uses platform.settings service exclusively.
 *
 * @returns 'left' | 'center' (default: 'center')
 */
export async function getImageLayout(platform: PlatformAPI): Promise<'left' | 'center'> {
  try {
    return normalizeSetting('imageLayout', await platform.settings.get('imageLayout'));
  } catch {
    return DEFAULT_SETTINGS.imageLayout;
  }
}

/**
 * Get the diagram/chart layout setting.
 * Uses platform.settings service exclusively.
 *
 * @returns 'left' | 'center' (default: 'center')
 */
export async function getDiagramLayout(platform: PlatformAPI): Promise<'left' | 'center'> {
  try {
    return normalizeSetting('diagramLayout', await platform.settings.get('diagramLayout'));
  } catch {
    return DEFAULT_SETTINGS.diagramLayout;
  }
}

// ============================================================================
// Zoom
// ============================================================================

export interface ApplyZoomOptions {
  /** Zoom level as percentage (e.g., 100, 150, 200) */
  zoom: number;
  /** Container element ID (default: 'markdown-content') */
  containerId?: string;
  /** Scroll controller to lock during zoom (optional) */
  scrollController?: ScrollSyncController | null;
}

/**
 * Apply zoom level to the container with scroll position preservation.
 *
 * @returns The applied zoom level as a decimal (e.g., 1.0, 1.5, 2.0)
 *
 * @example
 * ```typescript
 * const zoomLevel = applyZoom({ zoom: 150, scrollController });
 * // zoomLevel = 1.5
 * ```
 */
export function applyZoom(options: ApplyZoomOptions): number {
  const {
    zoom,
    containerId = 'markdown-content',
    scrollController,
  } = options;

  const zoomLevel = zoom / 100;

  // Lock scroll position before zoom change
  // No scroll lock needed in simplified scroll controller.

  const container = document.getElementById(containerId);
  if (container) {
    applyZoomToElement(container as HTMLElement, zoomLevel);
  }

  return zoomLevel;
}

/**
 * Apply zoom to an element using CSS zoom or transform: scale() fallback.
 * iOS WKWebView does not support CSS zoom, so we use transform: scale()
 * with width compensation to avoid horizontal overflow.
 */
function applyZoomToElement(el: HTMLElement, zoomLevel: number): void {
  if (supportsCSSZoom()) {
    el.style.zoom = String(zoomLevel);
  } else {
    // Use transform: scale() for iOS WKWebView
    // transform doesn't affect layout size, so we must compensate height
    // on the parent to avoid blank space (zoom < 1) or clipping (zoom > 1).
    const parent = el.parentElement;
    if (zoomLevel === 1) {
      el.style.transform = '';
      el.style.transformOrigin = '';
      el.style.width = '';
      if (parent) parent.style.height = '';
    } else {
      el.style.transform = `scale(${zoomLevel})`;
      el.style.transformOrigin = 'top left';
      // Compensate width so scaled content doesn't overflow
      el.style.width = `${100 / zoomLevel}%`;
      // Compensate parent height: layout height stays original,
      // but visual height = scrollHeight * zoomLevel
      if (parent) {
        const updateHeight = () => {
          parent.style.height = `${el.scrollHeight * zoomLevel}px`;
        };
        updateHeight();
        // Re-measure after content may have reflowed
        requestAnimationFrame(updateHeight);
      }
    }
  }
}

/** Detect CSS zoom support (iOS WKWebView claims support but doesn't scale text correctly) */
function supportsCSSZoom(): boolean {
  const ua = navigator.userAgent;
  // iOS WKWebView reports CSS.supports('zoom') = true but zoom only affects
  // replaced elements (images), not text. Detect iOS specifically.
  if (/iPad|iPhone|iPod/.test(ua) || (ua.includes('Macintosh') && 'ontouchend' in document)) {
    return false;
  }
  return true;
}

// ============================================================================
// Render Markdown Flow
// ============================================================================

/**
 * Translate function type for localization
 */
export type TranslateFn = (key: string, subs?: string | string[]) => string;

/**
 * Options for the unified render markdown flow.
 * 
 * This abstracts the common rendering logic across Chrome/VSCode/Mobile,
 * with platform-specific behavior controlled via callbacks.
 */
export interface RenderMarkdownFlowOptions {
  /** Markdown content to render */
  markdown: string;
  
  /** Container element to render into */
  container: HTMLElement;
  
  /** Whether the file has changed (new file loaded) */
  fileChanged: boolean;
  
  /** Force re-render even if file hasn't changed (e.g., theme change) */
  forceRender: boolean;
  
  /** Current zoom level as decimal (1.0 = 100%) */
  zoomLevel: number;
  
  /** Scroll sync controller (optional) */
  scrollController: ScrollSyncController | null;
  
  /** Plugin renderer for diagrams */
  renderer: PluginRenderer;
  
  /** Translate function for localization */
  translate: TranslateFn;
  
  /** Platform API */
  platform: PlatformAPI;
  
  /** 
   * Reference to current task manager for abort handling.
   * The function will set currentTaskManagerRef.current during rendering.
   */
  currentTaskManagerRef: { current: AsyncTaskManager | null };

  /**
   * Every render still streaming, and the owner's abort-all helper (see
   * `activeRenderTasks` in the host adapter): aborting only the *newest*
   * render's predecessor lets an older one keep writing into the pane.
   *
   * Optional because hosts outside `createViewerHostAdapter` call this flow
   * directly (the mobile WebView page does) and own their own abort
   * bookkeeping; without them the flow falls back to the single-slot behaviour
   * those hosts have always used.
   */
  activeRenderTasks?: Set<AsyncTaskManager>;
  abortActiveRenders?: () => void;
  
  /**
   * Target line for scroll sync.
   * - Chrome/Mobile: Pass the saved scroll line
   * - VSCode: Pass undefined (uses message-driven targetLine set before render)
   */
  targetLine?: number;
  
  /**
    * Callback once before rendering starts, based on block splitting, to predict TOC presence.
    */
    onHeadingPresenceKnown?: (hasHeadings: boolean) => void;

    /**
   * Callback when headings are extracted during render.
   * - Chrome: Update TOC progressively
   * - VSCode/Mobile: Send to host
   */
  onHeadings?: (headings: Array<{ level: number; text: string; id: string }>) => void;
  
  /**
   * Callback for async task progress (diagrams, charts).
   * - VSCode/Mobile: Send RENDER_PROGRESS to host
   * - Chrome: Update progress indicator
   */
  onProgress?: (completed: number, total: number) => void;
  
  /**
   * Called before processing async tasks.
   * - Chrome: Show processing indicator
   */
  beforeProcessAll?: () => void;
  
  /**
   * Called after processing async tasks.
   * - Chrome: Hide processing indicator
   */
  afterProcessAll?: () => void;

  /**
   * Delay async task processing until the first visual paint has happened.
   * Intended for heavy initial renders where first-screen responsiveness matters more.
   */
  deferAsyncRenderUntilFirstPaint?: boolean;
  
  /**
   * Called after render completes successfully.
   * - Chrome: Update active TOC item
   */
  afterRender?: () => void;
}

/**
 * Unified markdown rendering flow for all platforms.
 * 
 * This function handles:
 * 1. Task manager lifecycle (create, abort previous, cleanup)
 * 2. Container clearing and scroll reset logic
 * 3. Zoom application
 * 4. Markdown rendering with streaming
 * 5. Async task processing (diagrams, charts)
 * 
 * Platform-specific behavior is controlled via callbacks.
 * 
 * @example
 * ```typescript
 * // Chrome
 * await renderMarkdownFlow({
 *   markdown,
 *   container,
 *   fileChanged: true,
 *   forceRender: false,
 *   zoomLevel: 1.5,
 *   scrollController,
 *   renderer: pluginRenderer,
 *   translate: Localization.translate,
 *   platform,
 *   currentTaskManagerRef: { current: currentTaskManager },
 *   targetLine: savedScrollLine,
 *   onHeadings: () => generateTOC(),
 *   beforeProcessAll: showProcessingIndicator,
 *   afterProcessAll: hideProcessingIndicator,
 *   afterRender: updateActiveTocItem,
 * });
 * 
 * // VSCode (targetLine undefined - set via message)
 * await renderMarkdownFlow({
 *   markdown,
 *   container,
 *   fileChanged,
 *   forceRender,
 *   zoomLevel: currentZoomLevel,
 *   scrollController,
 *   renderer: pluginRenderer,
 *   translate: Localization.translate,
 *   platform,
 *   currentTaskManagerRef: { current: currentTaskManager },
 *   onHeadings: (h) => vscodeBridge.postMessage('HEADINGS_UPDATED', h),
 *   onProgress: (c, t) => vscodeBridge.postMessage('RENDER_PROGRESS', { completed: c, total: t }),
 * });
 * ```
 */
export async function renderMarkdownFlow(options: RenderMarkdownFlowOptions): Promise<void> {
  const {
    markdown,
    container,
    fileChanged,
    forceRender,
    zoomLevel,
    scrollController,
    renderer,
    translate,
    platform,
    currentTaskManagerRef,
    targetLine,
    onHeadingPresenceKnown,
    onHeadings,
    onProgress,
    beforeProcessAll,
    afterProcessAll,
    deferAsyncRenderUntilFirstPaint,
    afterRender,
    activeRenderTasks,
    abortActiveRenders,
  } = options;

  // Hosts that call this flow directly (the mobile WebView page) keep their own
  // task-manager slot and pass neither option: fall back to what they expect —
  // the one render they track — instead of assuming the tracking exists.
  const abortRenders = abortActiveRenders ?? ((): void => {
    currentTaskManagerRef.current?.abort();
    currentTaskManagerRef.current = null;
  });
  const liveRenderTasks = activeRenderTasks ?? new Set<AsyncTaskManager>();

  const hasRenderableContent = markdown.trim().length > 0;

  const waitForNextPaint = async (): Promise<void> => {
    await new Promise<void>((resolve) => {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
        return;
      }
      setTimeout(() => resolve(), 16);
    });
  };

  // Abort any previous rendering task
  abortRenders();

  // Declared outside the try so the cleanup in `catch` can drop it from the
  // live-render registry even when the render throws mid-way.
  const taskManager = new AsyncTaskManager(translate);

  try {
    // Register it for abort handling
    liveRenderTasks.add(taskManager);
    currentTaskManagerRef.current = taskManager;

    const hadContentBeforeRender = container.childNodes.length > 0;

    // Determine if we need to clear container
    const shouldClear = fileChanged || forceRender;

    if (shouldClear) {
      // Check if this is a real file switch (has existing content) vs initial load
      const isRealFileSwitch = container.childNodes.length > 0;

      // Clear container
      container.innerHTML = '';

      // Only reset scroll state on real file switch, not initial load
      if (isRealFileSwitch && fileChanged) {
        scrollController?.reset();
      }
    }

    // Set target line for scroll sync
    // VSCode: targetLine is undefined, uses message-driven value (setTargetLine called from events)
    // Chrome/Mobile: targetLine is passed BUT we do NOT scroll yet — wait for processAll.
    //   Scrolling before diagrams render gives wrong pixel position (block heights differ).
    //   The single correct scroll happens after processAll below.
    if (targetLine === undefined) {
      // VSCode-driven: message handler already called setTargetLine; nothing to do here.
    }
    // (Chrome/Mobile: intentionally skip pre-render setTargetLine)

    // Apply zoom level before rendering
    if (zoomLevel !== 1) {
      applyZoomToElement(container, zoomLevel);
    }

    // Get frontmatter/table/image/diagram settings in ONE read. Each
    // settings.get() on Chrome is a chrome.runtime.sendMessage round trip to
    // the background service worker (slow on a cold worker), and the render
    // hot path previously paid five of them sequentially before the first
    // block could stream in. getAll() collapses that to a single round trip;
    // the layout keys are normalized exactly like the individual getters.
    let settingsSnapshot: Record<string, unknown>;
    try {
      settingsSnapshot = await platform.settings.getAll() as unknown as Record<string, unknown>;
    } catch {
      settingsSnapshot = {};
    }
    const frontmatterDisplay = (settingsSnapshot.frontmatterDisplay ?? DEFAULT_SETTINGS.frontmatterDisplay) as FrontmatterDisplay;
    const tableMergeEmpty = Boolean(settingsSnapshot.tableMergeEmpty ?? DEFAULT_SETTINGS.tableMergeEmpty);
    const tableLayout = normalizeSetting('tableLayout', settingsSnapshot.tableLayout ?? DEFAULT_SETTINGS.tableLayout);
    const imageLayout = normalizeSetting('imageLayout', settingsSnapshot.imageLayout ?? DEFAULT_SETTINGS.imageLayout);
    const diagramLayout = normalizeSetting('diagramLayout', settingsSnapshot.diagramLayout ?? DEFAULT_SETTINGS.diagramLayout);

    // Apply table/image/diagram layout classes to the RENDER TARGET only.
    // Hosts either render directly into #markdown-content or into a child
    // .markdown-viewer-content (content-script takeover, embed, custom
    // elements); the shared layout rules are dual-root, so a single layer of
    // classes hits every host (see layout-rules-dual-root change card).
    container.classList.remove(
      'table-layout-left', 'table-layout-center', 'table-layout-center-full-width',
      'image-layout-left', 'image-layout-center',
      'diagram-layout-left', 'diagram-layout-center'
    );
    container.classList.add(`table-layout-${tableLayout}`, `image-layout-${imageLayout}`, `diagram-layout-${diagramLayout}`);

    // Render markdown
    const { taskManager: renderedTaskManager } = await renderMarkdownDocument({
      markdown,
      container,
      renderer,
      translate,
      taskManager,
      clearContainer: false, // Already cleared above if needed
      onHeadingPresenceKnown,
      frontmatterDisplay,
      tableMergeEmpty,
      tableLayout,
      onHeadings,
      // onChunkComplete / onStreamingComplete: used for event-driven scroll retries
      // (when setTargetLine is called from a SCROLL_TO_LINE event, onStreamingComplete
      //  retries the scroll after each chunk until the target block enters the DOM).
      // When targetLine is passed directly (anchor navigation, theme switch),
      // call setTargetLine as soon as streaming finishes so the scroll happens
      // immediately — before waiting for diagrams to render.
      onChunkComplete: () => {
        scrollController?.onStreamingComplete();
      },
      onStreamingComplete: () => {
        if (targetLine !== undefined && scrollController) {
          scrollController.setTargetLine(targetLine);
        }
        scrollController?.onStreamingComplete();
      },
    });

    // Platform-specific: called after streaming, before async tasks
    // Chrome uses this to update TOC active state
    if (afterRender) {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => afterRender());
      } else {
        queueMicrotask(afterRender);
      }
    }

    const shouldDeferAsyncQueue =
      deferAsyncRenderUntilFirstPaint
      && hasRenderableContent
      && !hadContentBeforeRender
      && renderedTaskManager.hasPendingTasks();
    if (shouldDeferAsyncQueue) {
      await waitForNextPaint();
    }

    // Process async tasks (diagrams, charts).
    // When targetLine is set, scroll as soon as all diagrams UP TO targetLine are done —
    // no need to wait for diagrams further down the page.
    let scrolledToTarget = false;
    const tryScrollToTarget = (): void => {
      if (scrolledToTarget || targetLine === undefined || !scrollController) return;
      // Check if all blocks at or before targetLine still have pending placeholders.
      // Tasks run in parallel, so some earlier blocks may finish before later ones.
      const blocks = container.querySelectorAll<HTMLElement>('[data-block-id][data-line]');
      for (const block of Array.from(blocks)) {
        const blockLine = Number(block.getAttribute('data-line'));
        if (blockLine > targetLine) break;
        if (block.querySelector('.async-placeholder')) return; // still pending
      }
      // All blocks up to targetLine have rendered their diagrams
      scrolledToTarget = true;
      scrollController.setTargetLine(targetLine);
    };

    beforeProcessAll?.();
    try {
      await renderedTaskManager.processAll((completed, total) => {
        if (!taskManager.isAborted()) {
          onProgress?.(completed, total);
          tryScrollToTarget();
        }
      });
    } finally {
      afterProcessAll?.();
    }

    // Final scroll: either targetLine wasn't reached above (no diagrams before it,
    // or targetLine is undefined), or we need to land accurately after all content settles.
    if (!taskManager.isAborted() && targetLine !== undefined && !scrolledToTarget) {
      scrollController?.setTargetLine(targetLine);
    }

    // After async tasks (diagrams etc.) may have changed content height,
    // re-compensate parent height for transform: scale() on iOS
    if (!supportsCSSZoom() && zoomLevel !== 1) {
      const parent = container.parentElement;
      if (parent) {
        requestAnimationFrame(() => {
          parent.style.height = `${container.scrollHeight * zoomLevel}px`;
        });
      }
    }

    // Clear task manager reference
    liveRenderTasks.delete(taskManager);
    if (currentTaskManagerRef.current === taskManager) {
      currentTaskManagerRef.current = null;
    }

  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('[ViewerHost] Render failed:', error);
    liveRenderTasks.delete(taskManager);
  }
}

// ============================================================================
// Theme Switch Flow
// ============================================================================

/**
 * Options for the unified theme switch flow.
 */
export interface ThemeSwitchFlowOptions {
  /** New theme ID */
  themeId: string;
  
  /** Scroll sync controller (optional) */
  scrollController: ScrollSyncController | null;
  
  /**
   * Apply theme callback - called to load and apply CSS.
   * Typically: loadAndApplyTheme(themeId)
   */
  applyTheme: (themeId: string) => Promise<void>;
  
  /**
   * Save theme callback - called after successful apply.
   * Typically: themeManager.saveSelectedTheme(themeId)
   */
  saveTheme?: (themeId: string) => Promise<void>;
  
  /**
   * Re-render callback - called to re-render content with new theme.
   * Receives the saved scroll line to restore position.
   */
  rerender?: (scrollLine: number) => Promise<void>;
}

/**
 * Unified theme switch flow for all platforms (Chrome, VSCode, Mobile).
 * 
 * This function handles:
 * 1. Save current scroll position
 * 2. Reset scroll controller and set target line
 * 3. Apply the new theme
 * 4. Optionally save the theme selection
 * 5. Re-render content if needed
 * 
 * @example
 * ```typescript
 * await handleThemeSwitchFlow({
 *   themeId: 'github-dark',
 *   scrollController,
 *   applyTheme: (id) => loadAndApplyTheme(id),
 *   saveTheme: (id) => themeManager.saveSelectedTheme(id),
 *   rerender: (line) => handleUpdateContent({ content, filename, forceRender: true }),
 * });
 * ```
 */
export async function handleThemeSwitchFlow(options: ThemeSwitchFlowOptions): Promise<void> {
  const {
    themeId,
    scrollController,
    applyTheme,
    saveTheme,
    rerender,
  } = options;

  // Save current reading position before reset
  let savedLine = 0;
  try {
    savedLine = scrollController?.getCurrentLine() ?? 0;
  } catch {
    savedLine = 0;
  }
  
  // Only reset scroll controller - don't call setTargetLine here
  // because DOM hasn't been updated yet. Let renderMarkdownFlow handle
  // setTargetLine after the DOM is updated with new theme.
  try {
    scrollController?.reset();
  } catch {
    // Ignore early lifecycle scroll state errors before content is rendered.
  }

  // Load and apply theme
  await applyTheme(themeId);

  // Save theme selection if callback provided
  if (saveTheme) {
    await saveTheme(themeId);
  }

  // Re-render content if callback provided
  if (rerender) {
    await rerender(savedLine);
  }
}

// ============================================================================
// DOCX Export Flow
// ============================================================================

/**
 * Options for the unified DOCX export flow.
 */
export interface DocxExportFlowOptions {
  /** Markdown content to export */
  markdown: string;
  
  /** Original filename (will be converted to .docx) */
  filename: string;
  
  /** Plugin renderer for diagrams */
  renderer: PluginRenderer;
  
  /**
   * Progress callback during export.
   * @param completed - Number of completed items
   * @param total - Total number of items
   */
  onProgress?: (completed: number, total: number) => void;
  
  /**
   * Success callback with the generated filename.
   */
  onSuccess?: (filename: string) => void;
  
  /**
   * Error callback with error message.
   */
  onError?: (error: string) => void;
}

/**
 * Convert filename to .docx extension.
 * Handles .md, .markdown, and other extensions.
 */
export function toDocxFilename(filename: string): string {
  let docxFilename = filename || 'document.docx';
  if (docxFilename.toLowerCase().endsWith('.md')) {
    docxFilename = docxFilename.slice(0, -3) + '.docx';
  } else if (docxFilename.toLowerCase().endsWith('.markdown')) {
    docxFilename = docxFilename.slice(0, -9) + '.docx';
  } else if (!docxFilename.toLowerCase().endsWith('.docx')) {
    docxFilename = docxFilename + '.docx';
  }
  return docxFilename;
}

/**
 * Unified DOCX export flow for VSCode and Mobile.
 * 
 * This function handles:
 * 1. Convert filename to .docx
 * 2. Create exporter with plugin renderer
 * 3. Export with progress reporting
 * 4. Call success/error callbacks
 * 
 * @example
 * ```typescript
 * await exportDocxFlow({
 *   markdown: currentMarkdown,
 *   filename: currentFilename,
 *   renderer: pluginRenderer,
 *   onProgress: (c, t) => bridge.postMessage('EXPORT_PROGRESS', { completed: c, total: t }),
 *   onSuccess: (f) => bridge.postMessage('EXPORT_DOCX_RESULT', { success: true, filename: f }),
 *   onError: (e) => bridge.postMessage('EXPORT_DOCX_RESULT', { success: false, error: e }),
 * });
 * ```
 */
export async function exportDocxFlow(options: DocxExportFlowOptions): Promise<void> {
  const {
    markdown,
    filename,
    renderer,
    onProgress,
    onSuccess,
    onError,
  } = options;

  try {
    const docxFilename = toDocxFilename(filename);

    // Dynamically import DocxExporter to avoid circular dependencies
    const DocxExporterModule = await import('../../exporters/docx-exporter');
    const DocxExporter = DocxExporterModule.default;
    const exporter = new DocxExporter(renderer);

    const result = await exporter.exportToDocx(markdown, docxFilename, onProgress);

    if (!result.success) {
      throw new Error(result.error || 'Export failed');
    }

    onSuccess?.(docxFilename);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    // Silently ignore user cancellation
    if (errMsg === 'Download cancelled by user') return;
    // eslint-disable-next-line no-console
    console.error('[ViewerHost] DOCX export failed:', errMsg);
    onError?.(errMsg);
  }
}

// ============================================================================
// HTML Export Flow
// ============================================================================

/**
 * Options for the unified HTML export flow.
 */
export interface HtmlExportFlowOptions {
  /** Rendered container to serialize (typically #markdown-page). */
  container: HTMLElement;

  /** Original filename (will be converted to .html). */
  filename: string;

  /** Optional document title for exported HTML. */
  title?: string;

  /** Optional platform override (defaults to global platform). */
  platform?: PlatformAPI;

  /** Progress callback during export. */
  onProgress?: (completed: number, total: number, phase?: 'processing' | 'saving') => void;

  /** Success callback with generated filename. */
  onSuccess?: (filename: string) => void;

  /** Error callback with error message. */
  onError?: (error: string) => void;
}

// ============================================================================
// EPUB Export Flow
// ============================================================================

export interface EpubExportFlowOptions {
  /** Rendered container to serialize (typically #markdown-page). */
  container: HTMLElement;
  /** Original filename (will be converted to .epub). */
  filename: string;
  /** Optional EPUB title/chapter title. */
  title?: string;
  /** Optional platform override (defaults to global platform). */
  platform?: PlatformAPI;
  /** Progress callback during export. */
  onProgress?: (completed: number, total: number, phase?: 'processing' | 'saving') => void;
  /** Success callback with generated filename. */
  onSuccess?: (filename: string) => void;
  /** Error callback with error message. */
  onError?: (error: string) => void;
}

export async function exportEpubFlow(options: EpubExportFlowOptions): Promise<void> {
  const {
    container,
    filename,
    title,
    platform,
    onProgress,
    onSuccess,
    onError,
  } = options;

  try {
    onProgress?.(0, 100, 'processing');

    const effectivePlatform = platform || (globalThis.platform as PlatformAPI | undefined);
    if (!effectivePlatform?.file) {
      throw new Error('File service is not available');
    }

    const EpubExporterModule = await import('../../exporters/epub-exporter');
    const epubTitle = title || filename || document.title || 'Markdown Viewer';
    const result = await EpubExporterModule.exportToEpub({
      container,
      title: epubTitle,
      filename,
      documentService: effectivePlatform.document,
      onProgress: (phase, done, total) => {
        let percent = 0;
        if (phase === 'render') {
          percent = total > 0 ? Math.round((done / total) * 50) : 0;
        } else if (phase === 'convert') {
          percent = total > 0 ? 50 + Math.round((done / total) * 35) : 50;
        } else if (phase === 'pack') {
          percent = total > 0 ? 85 + Math.round((done / total) * 15) : 85;
        }
        onProgress?.(Math.max(0, Math.min(100, percent)), 100, phase === 'pack' ? 'saving' : 'processing');
      },
    });

    if (!result.success || !result.filename) {
      throw new Error(result.error || 'Export failed');
    }

    onProgress?.(100, 100, 'saving');
    onSuccess?.(result.filename);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errMsg === 'Download cancelled by user') return;
    // eslint-disable-next-line no-console
    console.error('[ViewerHost] EPUB export failed:', errMsg);
    onError?.(errMsg);
  }
}

/**
 * Unified HTML single-file export flow.
 */
export async function exportHtmlFlow(options: HtmlExportFlowOptions): Promise<void> {
  const {
    container,
    filename,
    title,
    platform,
    onProgress,
    onSuccess,
    onError,
  } = options;

  try {
    onProgress?.(0, 100, 'processing');

    const effectivePlatform = platform || (globalThis.platform as PlatformAPI | undefined);
    if (!effectivePlatform?.file) {
      throw new Error('File service is not available');
    }

    const HtmlExporterModule = await import('../../exporters/html-exporter');
    const result = await HtmlExporterModule.exportToHtml({
      container,
      filename,
      title,
      documentService: effectivePlatform.document,
      includeKatexCdn: true,
      onProgress: (completed: number, total: number) => {
        const percent = total > 0 ? Math.max(0, Math.min(80, Math.round((completed / total) * 80))) : 0;
        onProgress?.(percent, 100, 'processing');
      },
    });

    if (!result.success || !result.html || !result.filename) {
      throw new Error(result.error || 'Export failed');
    }

    const blob = new Blob([result.html], { type: 'text/html;charset=utf-8' });
    onProgress?.(90, 100, 'saving');

    // Local-file pages can lose ephemeral upload sessions in extension background,
    // so prefer direct anchor download (same strategy as DOCX fallback path).
    if (
      typeof window !== 'undefined'
      && window.location?.protocol === 'file:'
      && effectivePlatform.platform !== 'mobile'
    ) {
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = result.filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        document.body.removeChild(a);
        URL.revokeObjectURL(objectUrl);
      }, 100);
      onProgress?.(100, 100, 'saving');
      onSuccess?.(result.filename);
      return;
    }

    await effectivePlatform.file.download(blob, result.filename, { mimeType: 'text/html' });
    onProgress?.(100, 100, 'saving');
    onSuccess?.(result.filename);
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    if (errMsg === 'Download cancelled by user') return;
    // eslint-disable-next-line no-console
    console.error('[ViewerHost] HTML export failed:', errMsg);
    onError?.(errMsg);
  }
}

// ============================================================================
// Unified programmatic export command (docx | epub | html | pdf | save)
// ============================================================================

/**
 * Export format for the unified programmatic export command. Mirrors the
 * standalone preview toolbar's export menu:
 * - 'docx' — Export to DOCX
 * - 'epub' — Export to EPUB
 * - 'html' — Export to HTML (single self-contained file)
 * - 'pdf'  — Print to PDF (browser print dialog → Save as PDF)
 * - 'save' — Save the raw markdown file
 */
export type ViewerExportFormat = 'docx' | 'epub' | 'html' | 'pdf' | 'save';

export interface ViewerExportOptions {
  /** Target export format (see ViewerExportFormat). */
  format: ViewerExportFormat;
  /** Raw markdown content (used by 'docx' and 'save'). */
  markdown: string;
  /** Base filename; the extension is normalized per format. */
  filename: string;
  /** Optional document title (used by 'html', 'epub' and 'pdf'). */
  title?: string;
  /** Rendered content root to serialize (required by 'epub', 'html' and 'pdf'). */
  container?: HTMLElement | null;
  /** Plugin renderer for diagram rendering ('docx'). */
  renderer: PluginRenderer;
  /** Platform override (defaults to globalThis.platform). */
  platform?: PlatformAPI;
}

function stripDocumentExtension(filename: string): string {
  const base = (filename || 'document').replace(/\.(md|markdown|docx|epub|html?)$/i, '');
  return base || 'document';
}

function anchorDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = objectUrl;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(objectUrl);
  }, 100);
}

/**
 * Unified programmatic export command shared by the <markdown-viewer> element
 * (inline mode) and the embedded viewer iframe (iframe mode). Behaves exactly
 * like the standalone preview toolbar's export menu: DOCX / EPUB / HTML / PDF
 * (print) / save raw file.
 *
 * @returns The final exported filename.
 * @throws If the export fails, the rendered container is missing, or the
 *         format is unsupported.
 */
export async function exportViewerDocument(options: ViewerExportOptions): Promise<string> {
  const {
    format,
    markdown,
    filename,
    title,
    container,
    renderer,
    platform,
  } = options;
  const effectivePlatform = platform || (globalThis.platform as PlatformAPI | undefined);
  const baseName = stripDocumentExtension(filename);
  let exportedFilename = '';
  let exportError: string | null = null;

  const onSuccess = (name: string): void => {
    exportedFilename = name;
  };
  const onError = (error: string): void => {
    exportError = error;
  };

  if (format === 'docx') {
    await exportDocxFlow({
      markdown,
      filename,
      renderer,
      onSuccess,
      onError,
    });
    exportedFilename = exportedFilename || toDocxFilename(filename);
  } else if (format === 'epub') {
    if (!container) {
      throw new Error('Rendered content is not available');
    }
    await exportEpubFlow({
      container,
      filename: baseName,
      title: title || filename,
      platform: effectivePlatform,
      onSuccess,
      onError,
    });
  } else if (format === 'html') {
    if (!container) {
      throw new Error('Rendered content is not available');
    }
    await exportHtmlFlow({
      container,
      filename: baseName,
      title: title || filename,
      platform: effectivePlatform,
      onSuccess,
      onError,
    });
  } else if (format === 'pdf') {
    if (!container) {
      throw new Error('Rendered content is not available');
    }
    const { printElement } = await import('../../ui/print-utils');
    await printElement(container, title || filename || document.title);
    exportedFilename = title || filename;
  } else if (format === 'save') {
    exportedFilename = toMarkdownFilename(filename);
    const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
    // Local-file pages lose ephemeral upload sessions in the extension
    // background, so prefer a direct anchor download (same strategy as the
    // DOCX/HTML fallback paths). Everywhere else use the platform file
    // service (chrome.downloads etc.), falling back to the anchor download.
    if (
      typeof window !== 'undefined'
      && window.location?.protocol === 'file:'
      && effectivePlatform?.platform !== 'mobile'
    ) {
      anchorDownload(blob, exportedFilename);
    } else if (effectivePlatform?.file?.download) {
      await effectivePlatform.file.download(blob, exportedFilename, { mimeType: 'text/markdown' });
    } else {
      anchorDownload(blob, exportedFilename);
    }
  } else {
    throw new Error(`Unsupported export format: ${String(format)}`);
  }

  if (exportError) {
    throw new Error(exportError);
  }

  return exportedFilename;
}
