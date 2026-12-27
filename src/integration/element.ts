import type { TranslateFn } from '../core/viewer/viewer-host';
import { exportViewerDocument, type ViewerExportFormat } from '../core/viewer/viewer-host';
import { createPanelViewer } from '../core/viewer/panel-viewer';
import { createViewerAssembler } from '../core/viewer/viewer-assembler';
import { createPersistedStateHostBridge } from '../core/viewer/viewer-host-bridge';
import { createViewerSession } from '../core/viewer/viewer-session';
import type {
  ViewerDocumentDescriptor,
  ViewerPersistedState,
} from '../core/viewer/viewer-session-contract';
import { createViewerSurfacePort } from '../core/viewer/viewer-surface-port';
import { splitMarkdownIntoBlocksWithLines } from '../core/markdown-block-splitter';
import themeManager from '../utils/theme-manager';
import { loadAndApplyTheme } from '../utils/theme-to-css';
import type { PluginRenderer, PlatformAPI } from '../types';

const OBSERVED_ATTRIBUTES = ['value', 'scroll-line', 'mode', 'scroll-container'] as const;
const RENDER_REQUEST_EVENT = 'mv:render-request';
const ANCHOR_REQUEST_EVENT = 'mv:scroll-to-anchor-request';
const EXPORT_REQUEST_EVENT = 'mv:export-request';
const LOCATE_REQUEST_EVENT = 'mv:locate-request';
const CLEAR_LOCATE_REQUEST_EVENT = 'mv:clear-locate-request';
const RESPONSE_EVENT = 'mv:response';
const ELEMENT_BASE_STYLE_ID = 'mdv-element-base-style';
const LOCATE_HIT_ATTRIBUTE = 'data-mv-locate-hit';
const LOCATE_LINE_ATTRIBUTE = 'data-mv-locate-line';
const LOCATE_END_LINE_ATTRIBUTE = 'data-mv-locate-end-line';
// Removed elements keep their runtime (and rendered DOM) for a short grace
// window so an intra-page move / SPA reparent preserves content without a
// re-render; controllers are destroyed afterwards to avoid retaining scroll
// listeners indefinitely.
const ELEMENT_DISCONNECT_CLEANUP_MS = 1000;

type MarkdownViewerRuntimeMode = 'inline' | 'iframe';

/**
 * Export formats accepted by the programmatic export command, mirroring the
 * standalone preview toolbar's export menu:
 * - 'docx' — Export to DOCX
 * - 'epub' — Export to EPUB
 * - 'html' — Export to HTML (single self-contained file)
 * - 'pdf'  — Print to PDF (browser print dialog)
 * - 'save' — Save the raw markdown file
 */
export type MarkdownViewerExportFormat = ViewerExportFormat;

/** Accepted aliases, e.g. 'docs' for 'docx'. */
export const MARKDOWN_VIEWER_EXPORT_FORMATS: readonly string[] = [
  'docx',
  'epub',
  'html',
  'pdf',
  'save',
];

export interface MarkdownViewerExportOptions {
  /** Base filename override (extension is normalized per format). */
  filename?: string;
  /** Document title override (used by 'html', 'epub' and 'pdf'). */
  title?: string;
}

export interface MarkdownViewerLocateOptions {
  /** End source line (0-based, inclusive); defaults to the start line. */
  endLine?: number;
  /** Scroll animation; defaults to 'auto'. */
  behavior?: 'auto' | 'smooth';
  /** Show hit highlight; defaults to true. */
  highlight?: boolean;
  /** Pixels reserved above the target (e.g. host sticky toolbar); defaults to 0. */
  topOffset?: number;
  /** Max ms to wait for rendering/blocks; defaults to 10000. */
  timeoutMs?: number;
}

export type MarkdownViewerLocateNotFoundReason =
  | 'line-out-of-range'
  | 'hidden-block'
  | 'no-block'
  | 'block-not-rendered'
  | 'timeout'
  | 'scroll-container-not-found'
  | 'cancelled';

export type MarkdownViewerLocateResult =
  | {
      status: 'located';
      line: number;
      endLine: number;
      /** Block containing the start line; equals blockIds[0]. */
      blockId: string;
      /** Every visible block intersecting [line, endLine]. */
      blockIds: string[];
      /** First version returns 'block'; 'line' is a future refinement. */
      precision: 'block' | 'line';
    }
  | {
      status: 'not-found';
      line: number;
      reason: MarkdownViewerLocateNotFoundReason;
    };

interface MarkdownViewerExportRequestDetail extends MarkdownViewerExportOptions {
  requestId?: string;
  format?: string;
}

export interface MarkdownViewerElementFactoryOptions {
  platform: PlatformAPI;
  renderer: PluginRenderer;
  translate: TranslateFn;
}

interface MarkdownViewerBridgeRequestDetail {
  requestId?: string;
  markdown?: string;
  anchor?: string;
}

interface MarkdownViewerLocateRequestDetail {
  requestId?: string;
  line?: number;
  options?: MarkdownViewerLocateOptions;
}

export interface MarkdownViewerElementRuntimeController {
  render(markdown: string): Promise<void>;
  switchTheme(themeId: string): Promise<void>;
  scrollToAnchor(anchor: string): void;
  getCurrentLine(): number | null;
  setScrollLine(line: number): void;
  locateLine(line: number, options?: MarkdownViewerLocateOptions): Promise<MarkdownViewerLocateResult>;
  clearLocate(): void;
  /** Re-resolve the scroll container after `scroll-container` changes. */
  refreshScrollContainer(): void;
  /** Re-sync the selected theme after an offline period / reconnect. */
  refreshTheme(): void;
  /** Run an export command (docx | epub | html | pdf | save). */
  export(format: MarkdownViewerExportFormat, options?: MarkdownViewerExportOptions): Promise<void>;
  destroy(): void;
}

function normalizeExportFormat(format: unknown): MarkdownViewerExportFormat | null {
  if (typeof format !== 'string') {
    return null;
  }
  const lower = format.toLowerCase();
  if (lower === 'docs') {
    return 'docx';
  }
  return MARKDOWN_VIEWER_EXPORT_FORMATS.includes(lower)
    ? (lower as MarkdownViewerExportFormat)
    : null;
}

interface IncomingBroadcastMessage {
  type?: string;
  payload?: unknown;
}

export function bindThemeSyncFromSettingsBroadcast(
  platform: PlatformAPI,
  controllers: Map<HTMLElement, MarkdownViewerElementRuntimeController>,
): void {
  platform.message.addListener((message: unknown) => {
    if (!message || typeof message !== 'object') {
      return;
    }

    const msg = message as IncomingBroadcastMessage;
    if (msg.type !== 'SETTING_CHANGED') {
      return;
    }

    const payload = msg.payload && typeof msg.payload === 'object'
      ? (msg.payload as Record<string, unknown>)
      : null;
    const key = payload?.key;
    const value = payload?.value;

    if (key === 'themeId' && typeof value === 'string') {
      controllers.forEach((controller, element) => {
        if (!element.isConnected) {
          // Keep the controller attached so reconnecting the element preserves
          // its rendered DOM instead of attaching a second runtime.
          return;
        }
        void controller.switchTheme(value).catch((error) => {
          console.error('[element-runtime] switchTheme failed on setting change', error);
        });
      });
    } else if (key === 'firstLineIndent') {
      const currentTheme = themeManager.getCurrentTheme();
      if (currentTheme) {
        controllers.forEach((controller, element) => {
          if (!element.isConnected) {
            return;
          }
          void controller.switchTheme(currentTheme.id).catch((error) => {
            console.error('[element-runtime] switchTheme failed on firstLineIndent change', error);
          });
        });
      }
    }
  });
}

function dispatchBridgeResponse(
  target: HTMLElement,
  requestId: string | undefined,
  ok: boolean,
  error?: unknown,
  result?: unknown,
): void {
  target.dispatchEvent(new CustomEvent(RESPONSE_EVENT, {
    detail: {
      requestId,
      ok,
      error: error instanceof Error ? error.message : (error ? String(error) : undefined),
      result,
    },
    bubbles: true,
    composed: true,
  }));
}

function ensureElementBaseStyle(): void {
  if (typeof document === 'undefined') return;
  if (document.getElementById(ELEMENT_BASE_STYLE_ID)) return;

  const style = document.createElement('style');
  style.id = ELEMENT_BASE_STYLE_ID;
  style.textContent = `
markdown-viewer {
  display: block;
  position: relative;
}

/* Locate hit highlight (locateLine). Uses the active theme tokens (with
   light/dark fallbacks) so it follows theme switches instead of a fixed
   color; the element renders in the host page light DOM. */
markdown-viewer .md-block[data-mv-locate-hit="true"] {
  position: relative;
  border-radius: 6px;
  outline: 2px solid var(--md-accent, var(--color-theme-accent, #f59e0b));
  outline-offset: 3px;
  background-color: var(--md-accent-bg, var(--color-theme-accent-bg, rgba(245, 158, 11, 0.14)));
  box-shadow: 0 0 0 4px var(--md-accent-subtle, rgba(245, 158, 11, 0.2));
}

:root.dark markdown-viewer .md-block[data-mv-locate-hit="true"] {
  outline-color: var(--md-accent, #fbbf24);
  background-color: var(--md-accent-bg, rgba(251, 191, 36, 0.16));
  box-shadow: 0 0 0 4px var(--md-accent-subtle, rgba(251, 191, 36, 0.24));
}

/* Embedded layout (no toolbar, no card, TOC docked in the container) lives
   in the shared stylesheet under .mv-embed — attachMarkdownViewerElementRuntime
   adds that class to the element. This style only covers the element box
   itself, which the shared CSS cannot express. */
`;
  document.head.appendChild(style);
}

function hasRenderableContent(markdown: string): boolean {
  return markdown.trim().length > 0;
}

interface ScrollContainerResolution {
  container?: HTMLElement;
  invalidSelector: boolean;
  selector?: string | null;
}

function findNearestScrollableAncestor(element: HTMLElement): HTMLElement | undefined {
  let ancestor = element.parentElement;
  while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(ancestor) : null;
    const overflowY = style?.overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return ancestor;
    }
    ancestor = ancestor.parentElement;
  }
  return undefined;
}

function parseLineNumber(raw: string | null): number | null {
  if (raw === null) return null;
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : null;
}

function isFrontmatterSourceBlock(content: string, startLine: number): boolean {
  if (startLine !== 0) return false;
  const lines = content.split('\n');
  if (lines.length < 2) return false;
  return lines[0].trim() === '---' && lines[lines.length - 1].trim() === '---';
}

export function attachMarkdownViewerElementRuntime(
  target: HTMLElement,
  options: MarkdownViewerElementFactoryOptions,
): MarkdownViewerElementRuntimeController {
  const { platform, renderer, translate } = options;

  ensureElementBaseStyle();
  // Embedded layout (no toolbar / card) is defined once in the shared
  // stylesheet under .mv-embed; the element just opts in.
  target.classList.add('mv-embed');

  const resolveThemeId = async (themeId: string): Promise<string> => {
    if (themeId === 'auto' || themeId === 'light' || themeId === 'dark' || !themeId) {
      return themeManager.loadSelectedTheme();
    }
    return themeId;
  };

  const saveElementState = (state: Record<string, unknown>): void => {
    const current = (target as unknown as { __mdvState?: Record<string, unknown> }).__mdvState || {};
    (target as unknown as { __mdvState?: Record<string, unknown> }).__mdvState = {
      ...current,
      ...state,
    };
  };

  const getElementState = async (): Promise<Record<string, unknown>> => {
    return (target as unknown as { __mdvState?: Record<string, unknown> }).__mdvState || {};
  };

  let container = target.querySelector(':scope > .markdown-viewer-content') as HTMLDivElement | null;
  // Inline elements do not render a TOC (toc-manager.ts addresses
  // #markdown-wrapper / #table-of-contents / #markdown-content with
  // document-wide id lookups, which must never touch a host page's nodes or
  // another element's nodes when multiple elements or same-name ids exist).

  let warnedModeDeprecation = false;
  const warnModeDeprecated = (): void => {
    if (warnedModeDeprecation) return;
    warnedModeDeprecation = true;
    console.warn('[markdown-viewer] mode="iframe" is deprecated; rendering inline instead.');
  };
  if (target.getAttribute('mode') === 'iframe') {
    warnModeDeprecated();
  }

  const resolveScrollContainer = (): ScrollContainerResolution => {
    const rawSelector = target.getAttribute('scroll-container');
    const selector = rawSelector && rawSelector.trim() ? rawSelector.trim() : null;
    if (selector) {
      let found: Element | null = null;
      try {
        found = document.querySelector(selector);
      } catch {
        found = null;
      }
      if (found instanceof HTMLElement) {
        return { container: found, invalidSelector: false, selector };
      }
      return { container: undefined, invalidSelector: true, selector };
    }
    return {
      container: findNearestScrollableAncestor(target),
      invalidSelector: false,
      selector: null,
    };
  };

  let warnedInvalidSelector: string | null = null;
  const initialResolution = resolveScrollContainer();
  if (initialResolution.invalidSelector && initialResolution.selector) {
    warnedInvalidSelector = initialResolution.selector;
    console.warn(
      `[markdown-viewer] scroll-container selector not found: ${initialResolution.selector}; falling back to auto detection`,
    );
  }
  const initialScrollContainer = initialResolution.invalidSelector
    ? findNearestScrollableAncestor(target)
    : initialResolution.container;

  if (!container) {
    container = document.createElement('div');
    container.className = 'markdown-viewer-content';
    target.appendChild(container);
  }
  // The content root KEEPS id="markdown-content" so every shared content rule
  // (#markdown-content ...) applies in inline mode too. The id lives inside
  // the element box, and viewer code addresses the container by reference
  // (not by document-wide id lookup), so it cannot collide with the host page.
  if (!container.id) {
    container.id = 'markdown-content';
  }

  const setMountedReaderVisible = (visible: boolean): void => {
    container.style.display = visible ? '' : 'none';
  };

  setMountedReaderVisible(false);

  const panelViewer = createPanelViewer({
    container,
    scrollContainer: initialScrollContainer,
    useContainerAsFallback: false,
    platform,
    renderer,
    translate,
    // The element manages its own scroll-line attribute; no fileState
    // persistence under a shared key (multiple elements on one page).
    persistScroll: false,
    onScrollLineChange: (line) => {
      void viewerAssembler.reportCurrentLine(line);
      target.setAttribute('data-mv-current-line', String(line));
      target.dispatchEvent(new CustomEvent('scrolllinechange', {
        detail: { line },
        bubbles: true,
        composed: true,
      }));
    },
    applyTheme: (themeId) => loadAndApplyTheme(themeId),
    saveTheme: (themeId) => themeManager.saveSelectedTheme(themeId),
  });

  let appliedScrollContainer: HTMLElement | undefined = initialScrollContainer;
  const applyResolvedScrollContainer = (warnOnInvalid = true): ScrollContainerResolution => {
    const resolution = resolveScrollContainer();
    const effective = resolution.invalidSelector
      ? findNearestScrollableAncestor(target)
      : resolution.container;
    if (effective !== appliedScrollContainer) {
      appliedScrollContainer = effective;
      panelViewer.setScrollContainer(effective);
    }
    if (resolution.invalidSelector && resolution.selector) {
      if (target.isConnected && warnOnInvalid && warnedInvalidSelector !== resolution.selector) {
        warnedInvalidSelector = resolution.selector;
        console.warn(
          `[markdown-viewer] scroll-container selector not found: ${resolution.selector}; falling back to auto detection`,
        );
      }
    } else {
      warnedInvalidSelector = null;
    }
    return resolution;
  };

  const clearLocateMarkers = (): void => {
    const hitBlocks = container.querySelectorAll<HTMLElement>(
      `.md-block[${LOCATE_HIT_ATTRIBUTE}], .md-block[${LOCATE_LINE_ATTRIBUTE}], .md-block[${LOCATE_END_LINE_ATTRIBUTE}]`,
    );
    hitBlocks.forEach((block) => {
      block.removeAttribute(LOCATE_HIT_ATTRIBUTE);
      block.removeAttribute(LOCATE_LINE_ATTRIBUTE);
      block.removeAttribute(LOCATE_END_LINE_ATTRIBUTE);
    });
  };

  let activeLocateCancel: (() => void) | null = null;
  const invalidateActiveLocate = (): void => {
    const cancel = activeLocateCancel;
    activeLocateCancel = null;
    cancel?.();
  };

  const mapElementStateToPersistedState = (state: Record<string, unknown>): ViewerPersistedState => {
    const persistedState: ViewerPersistedState = {};

    if (typeof state.scrollLine === 'number') {
      persistedState.scrollLine = state.scrollLine;
    }
    if (typeof state.zoom === 'number') {
      persistedState.zoomPercent = state.zoom;
    }
    if (typeof state.tocVisible === 'boolean') {
      persistedState.tocVisible = state.tocVisible;
    }
    if (typeof state.layoutMode === 'string'
      && (state.layoutMode === 'normal' || state.layoutMode === 'fullscreen' || state.layoutMode === 'narrow')) {
      persistedState.layoutMode = state.layoutMode;
    }

    return persistedState;
  };

  const mapPersistedStateToElementState = (state: Partial<ViewerPersistedState>): Record<string, unknown> => {
    const nextState: Record<string, unknown> = {};

    if (typeof state.scrollLine === 'number') {
      nextState.scrollLine = state.scrollLine;
    }
    if (typeof state.zoomPercent === 'number') {
      nextState.zoom = state.zoomPercent;
    }
    if (typeof state.tocVisible === 'boolean') {
      nextState.tocVisible = state.tocVisible;
    }
    if (typeof state.layoutMode === 'string') {
      nextState.layoutMode = state.layoutMode;
    }

    return nextState;
  };

  // Style-gated first reveal. The filtered content CSS (#mv-content-styles,
  // injected asynchronously by inject-element-styles) and the theme CSS
  // (#theme-dynamic-style, injected by loadAndApplyTheme) both arrive AFTER
  // the runtime attaches, so a first render that starts immediately can paint
  // before either lands — a visible flash of unstyled content that then jumps
  // to the themed look (the takeover/embed surfaces avoid this via the preload
  // opacity gate + theme-first init; the inline element needs its own gate).
  // Bounded: if the styles never arrive (e.g. a non-extension host where the
  // stylesheet fetch failed), reveal anyway after the deadline so the page
  // never stays blank.
  let stylingGate: Promise<void> | null = null;
  const waitForElementStyling = (): Promise<void> => {
    if (!stylingGate) {
      stylingGate = (async () => {
        const deadline = Date.now() + 1500;
        const ready = (): boolean =>
          Boolean(document.getElementById('mv-content-styles'))
          && Boolean(document.getElementById('theme-dynamic-style'));
        while (!ready() && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 16));
        }
      })();
    }
    return stylingGate;
  };

  const viewerSurface = createViewerSurfacePort({
    render: async (effect) => {
      const shouldShow = hasRenderableContent(effect.renderModel.markdown);
      if (shouldShow) {
        // Do not reveal (or render into the live DOM) until the styling
        // resources are present — the first paint must be themed, not a flash
        // of unstyled defaults that then jumps to the themed look.
        await waitForElementStyling();
      }
      setMountedReaderVisible(shouldShow);
      // The shared panel document state machine: a viewport-preserving
      // update vs a fresh document (same semantics as editor panels).
      const update = { scrollLine: effect.targetLine } as const;
      if (effect.preserveViewport) {
        await panelViewer.updateContent(effect.renderModel.markdown, 'document.md', update);
      } else {
        await panelViewer.openDocument(effect.renderModel.markdown, 'document.md', update);
      }
    },
    applyTheme: async (themeId) => {
      // Theme rerenders are tracked as in-flight work (see switchTheme), so a
      // pending locate waits for them instead of being cancelled. Old markers
      // are cleared here as a rerender may reuse DOM nodes.
      clearLocateMarkers();
      const resolvedThemeId = await resolveThemeId(themeId);
      await panelViewer.switchTheme(resolvedThemeId);
    },
    applyPresentation: () => {
      // Inline elements have no built-in TOC or shell UI to present; content
      // visibility is managed by setMountedReaderVisible() in render().
    },
    readCurrentLine: () => panelViewer.getCurrentLine(),
    scrollToLine: (line) => {
      panelViewer.setScrollLine(line);
    },
    scrollToAnchor: (anchor) => {
      panelViewer.scrollToAnchor(anchor);
    },
  });

  const viewerHostBridge = createPersistedStateHostBridge({
    readPersistedState: async () => mapElementStateToPersistedState(await getElementState()),
    writePersistedState: async (_documentKey, patch) => {
      saveElementState(mapPersistedStateToElementState(patch));
    },
  });

  const viewerAssembler = createViewerAssembler({
    session: createViewerSession(),
    surface: viewerSurface,
    host: viewerHostBridge,
  });

  let currentValue = '';
  let hasOpenedDocument = false;
  const inFlightRenders = new Set<Promise<void>>();
  let renderRunSeq = 0;
  let latestRenderRunId = 0;
  let lastCompletedRenderMarkdown: string | undefined;

  const buildElementDocumentDescriptor = (): ViewerDocumentDescriptor => ({
    documentKey: target.id || 'markdown-viewer-element',
    displayName: 'markdown-viewer',
    format: 'markdown',
    sourceToggleSupported: false,
    containerMode: 'embedded',
    embedded: true,
  });

  const render = async (markdown: string): Promise<void> => {
    invalidateActiveLocate();
    clearLocateMarkers();
    currentValue = markdown;
    // Remember the last rendered source on the element so a runtime rebuilt
    // after the disconnect cleanup window can restore content that was set via
    // render() without a `value` attribute (DOM alone has no source text).
    const renderedStore = target as unknown as {
      __mdvRenderedMarkdown?: string;
      __mdvRenderedValueAttr?: string | null;
    };
    renderedStore.__mdvRenderedMarkdown = markdown;
    renderedStore.__mdvRenderedValueAttr = target.getAttribute('value');
    const runId = ++renderRunSeq;
    latestRenderRunId = runId;
    const task = (async () => {
      if (!hasOpenedDocument) {
        const persistedState = mapElementStateToPersistedState(await getElementState());
        await viewerAssembler.openDocument({
          document: buildElementDocumentDescriptor(),
          content: markdown,
          persistedState,
          targetLine: typeof persistedState.scrollLine === 'number' ? persistedState.scrollLine : undefined,
        });
        hasOpenedDocument = true;
        return;
      }

      const targetLine = parseLineNumber(target.getAttribute('scroll-line')) ?? undefined;
      await viewerAssembler.updateContent(markdown, targetLine);
    })();
    inFlightRenders.add(task);
    try {
      await task;
    } finally {
      inFlightRenders.delete(task);
      if (runId === latestRenderRunId) {
        lastCompletedRenderMarkdown = markdown;
      }
    }
  };

  const switchTheme = (themeId: string): Promise<void> => {
    const task = (async () => {
      const resolvedThemeId = await resolveThemeId(themeId);
      // No-op when the resolved theme is already active AND its CSS is actually
      // in the DOM: skip the full apply+rerender cycle. The attach-time
      // switchTheme('') would otherwise re-render (forceRender) concurrently
      // with the initial render and race it — the aborted initial render could
      // still append its footnote section into the re-render's container (see
      // viewer-controller abort guards). The CSS-tag check keeps the guard
      // honest: if the styles were somehow removed, re-apply instead of leaving
      // the page unstyled.
      if (themeManager.getCurrentTheme()?.id === resolvedThemeId
        && document.getElementById('theme-dynamic-style')) {
        return;
      }
      await viewerAssembler.setTheme(resolvedThemeId);
    })();
    inFlightRenders.add(task);
    return task.finally(() => {
      inFlightRenders.delete(task);
    });
  };

  const refreshTheme = (): void => {
    void switchTheme('').catch((error) => {
      console.error('[element-runtime] theme refresh after reconnect failed', error);
    });
  };

  const scrollToAnchor = (anchor: string): void => {
    applyResolvedScrollContainer(true);
    void viewerAssembler.requestAnchor(anchor);
  };

  const setScrollLine = (line: number): void => {
    applyResolvedScrollContainer(true);
    void viewerAssembler.requestTargetLine(line);
  };

  interface SourceBlockRange {
    startLine: number;
    endLine: number;
    frontmatter: boolean;
  }

  const getSourceBlocks = (markdown: string): SourceBlockRange[] => {
    return splitMarkdownIntoBlocksWithLines(markdown).map((block) => {
      const lineCount = Math.max(block.content.split('\n').length, 1);
      return {
        startLine: block.startLine,
        endLine: block.startLine + lineCount - 1,
        frontmatter: isFrontmatterSourceBlock(block.content, block.startLine),
      };
    });
  };

  const findRenderedBlockByStartLine = (startLine: number): HTMLElement | null => {
    const candidates = container.querySelectorAll<HTMLElement>('.md-block[data-block-id][data-line]');
    for (const candidate of Array.from(candidates)) {
      if (Number(candidate.getAttribute('data-line')) === startLine) {
        return candidate;
      }
    }
    return null;
  };

  const hasPendingPlaceholdersBefore = (line: number): boolean => {
    const blocks = container.querySelectorAll<HTMLElement>('.md-block[data-line]');
    for (const block of Array.from(blocks)) {
      const blockLine = Number(block.getAttribute('data-line'));
      if (!Number.isFinite(blockLine) || blockLine > line) continue;
      if (block.querySelector('.async-placeholder')) {
        return true;
      }
    }
    return false;
  };

  const locateLine = (
    line: number,
    options?: MarkdownViewerLocateOptions,
  ): Promise<MarkdownViewerLocateResult> => {
    invalidateActiveLocate();
    // A new locate request must drop the previous hit immediately — including
    // when validation/waiting fails later — so no stale markers survive on any
    // not-found path or with highlight:false.
    clearLocateMarkers();
    // Hosts often set `value` and call locateLine in the same task, before the
    // MutationObserver microtask starts the render. Start it before registering
    // this locate so render()'s own invalidation cannot cancel the new request.
    const valueAttr = target.getAttribute('value');
    if (typeof valueAttr === 'string' && valueAttr !== currentValue) {
      void render(valueAttr).catch(() => undefined);
    }
    return new Promise<MarkdownViewerLocateResult>((resolve) => {
      let settled = false;
      let cancelled = false;
      let resolveCancel: (() => void) | null = null;
      const cancelPromise = new Promise<void>((res) => {
        resolveCancel = res;
      });
      let cancel: () => void = () => undefined;

      const finish = (result: MarkdownViewerLocateResult): void => {
        if (settled) return;
        settled = true;
        if (activeLocateCancel === cancel) {
          activeLocateCancel = null;
        }
        resolve(result);
      };

      cancel = (): void => {
        if (cancelled) return;
        cancelled = true;
        resolveCancel?.();
        finish({ status: 'not-found', line, reason: 'cancelled' });
      };
      activeLocateCancel = cancel;

      void (async () => {
        if (!Number.isInteger(line) || line < 0) {
          finish({ status: 'not-found', line, reason: 'line-out-of-range' });
          return;
        }

        const source = currentValue;
        const totalLines = source.split('\n').length;
        if (line >= totalLines) {
          finish({ status: 'not-found', line, reason: 'line-out-of-range' });
          return;
        }

        let endLine: number;
        if (options?.endLine === undefined) {
          endLine = line;
        } else if (!Number.isInteger(options.endLine) || options.endLine < line) {
          finish({ status: 'not-found', line, reason: 'line-out-of-range' });
          return;
        } else {
          endLine = Math.min(options.endLine, totalLines - 1);
        }

        if (applyResolvedScrollContainer(true).invalidSelector) {
          finish({ status: 'not-found', line, reason: 'scroll-container-not-found' });
          return;
        }

        const sourceBlocks = getSourceBlocks(source);
        const startBlock = sourceBlocks.find(
          (block) => line >= block.startLine && line <= block.endLine,
        );
        if (!startBlock) {
          finish({ status: 'not-found', line, reason: 'no-block' });
          return;
        }
        const intersectingBlocks = sourceBlocks.filter(
          (block) => block.startLine <= endLine && block.endLine >= line,
        );

        const timeoutMs = typeof options?.timeoutMs === 'number'
          && Number.isFinite(options.timeoutMs)
          && options.timeoutMs > 0
          ? options.timeoutMs
          : 10000;
        const deadline = Date.now() + timeoutMs;
        const sleep = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms));

        while (!cancelled) {
          if (inFlightRenders.size > 0) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              finish({ status: 'not-found', line, reason: 'timeout' });
              return;
            }
            const waits: Promise<unknown>[] = [sleep(Math.min(25, remaining)), cancelPromise];
            for (const renderPromise of inFlightRenders) {
              waits.push(renderPromise.catch(() => undefined));
            }
            await Promise.race(waits);
            continue;
          }

          const startDom = findRenderedBlockByStartLine(startBlock.startLine);
          const allIntersectingPresent = intersectingBlocks.every(
            (block) => findRenderedBlockByStartLine(block.startLine) !== null,
          );
          const placeholdersPending = hasPendingPlaceholdersBefore(line);
          if (startDom && allIntersectingPresent && !placeholdersPending) {
            break;
          }

          // Never report block-not-rendered while async content is still
          // pending or while no completed render exists for the current
          // markdown (a queued/streaming render may not have registered in
          // inFlightRenders yet). Keep waiting/retrying until timeoutMs.
          if (placeholdersPending || lastCompletedRenderMarkdown !== currentValue) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) {
              finish({ status: 'not-found', line, reason: 'timeout' });
              return;
            }
            await Promise.race([sleep(Math.min(25, remaining)), cancelPromise]);
            continue;
          }

          if (startBlock.frontmatter && !startDom) {
            finish({ status: 'not-found', line, reason: 'hidden-block' });
            return;
          }
          finish({ status: 'not-found', line, reason: 'block-not-rendered' });
          return;
        }
        if (cancelled) return;

        const hitBlocks: Array<{ block: SourceBlockRange; element: HTMLElement }> = [];
        for (const block of intersectingBlocks) {
          const element = findRenderedBlockByStartLine(block.startLine);
          if (element) {
            hitBlocks.push({ block, element });
          }
        }
        if (hitBlocks.length === 0) {
          finish({ status: 'not-found', line, reason: 'block-not-rendered' });
          return;
        }

        const scrolled = panelViewer.scrollToLine(line, {
          topOffset: options?.topOffset,
          behavior: options?.behavior ?? 'auto',
        });
        if (!scrolled) {
          finish({ status: 'not-found', line, reason: 'block-not-rendered' });
          return;
        }

        clearLocateMarkers();
        if (options?.highlight !== false) {
          for (const { block, element } of hitBlocks) {
            element.setAttribute(LOCATE_HIT_ATTRIBUTE, 'true');
            element.setAttribute(LOCATE_LINE_ATTRIBUTE, String(block.startLine));
            element.setAttribute(
              LOCATE_END_LINE_ATTRIBUTE,
              String(Math.min(block.endLine, endLine)),
            );
          }
        }

        const blockIds = hitBlocks.map(({ block, element }) =>
          element.getAttribute('data-block-id') || `line-${block.startLine}`,
        );
        finish({
          status: 'located',
          line,
          endLine,
          blockId: blockIds[0],
          blockIds,
          precision: 'block',
        });
      })();
    });
  };

  const clearLocate = (): void => {
    invalidateActiveLocate();
    clearLocateMarkers();
  };

  const runInlineExport = async (
    format: MarkdownViewerExportFormat,
    options?: MarkdownViewerExportOptions,
  ): Promise<void> => {
    const filename = options?.filename || target.id || 'document';
    await exportViewerDocument({
      format,
      markdown: currentValue,
      filename,
      title: options?.title || filename,
      container,
      renderer,
      platform,
    });
  };

  const inlineExportDocument = (
    format: MarkdownViewerExportFormat,
    options?: MarkdownViewerExportOptions,
    requestId?: string,
  ): Promise<void> => {
    return runInlineExport(format, options).then(
      () => {
        if (requestId) {
          dispatchBridgeResponse(target, requestId, true);
        }
      },
      (error: unknown) => {
        if (requestId) {
          dispatchBridgeResponse(target, requestId, false, error);
        }
        throw error;
      },
    );
  };

  const onExportRequest = (event: Event): void => {
    const detail = (event as CustomEvent<MarkdownViewerExportRequestDetail>).detail ?? {};
    const format = normalizeExportFormat(detail.format);
    if (!format) {
      dispatchBridgeResponse(
        target,
        detail.requestId,
        false,
        `Unsupported export format: ${String(detail.format)}`,
      );
      return;
    }
    void inlineExportDocument(format, detail, detail.requestId).catch(() => {
      // Failure already reported via dispatchBridgeResponse above.
    });
  };
  target.addEventListener(EXPORT_REQUEST_EVENT, onExportRequest as EventListener);

  const applyCurrentAttributes = (): void => {
    const valueAttr = target.getAttribute('value');
    const stored = target as unknown as {
      __mdvRenderedMarkdown?: string;
      __mdvRenderedValueAttr?: string | null;
    };
    const storedMarkdown = stored.__mdvRenderedMarkdown;
    const storedValueAttr = stored.__mdvRenderedValueAttr ?? null;
    // render() content is the freshest source when the value attribute has not
    // changed since; if the host updated value while detached, that explicit
    // attribute wins over the previous render.
    const valueAttrChanged = typeof storedMarkdown === 'string' && valueAttr !== storedValueAttr;
    let initialContent: string | null = null;
    if (typeof storedMarkdown === 'string') {
      initialContent = valueAttrChanged && typeof valueAttr === 'string' ? valueAttr : storedMarkdown;
    } else if (typeof valueAttr === 'string') {
      initialContent = valueAttr;
    }
    if (typeof initialContent === 'string' && initialContent !== currentValue) {
      void render(initialContent);
    }

    const scrollLine = parseLineNumber(target.getAttribute('scroll-line'));
    if (scrollLine !== null) {
      setScrollLine(scrollLine);
    }
  };

  const attributeObserver = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      if (mutation.type !== 'attributes') continue;
      const name = mutation.attributeName;
      if (name === 'value') {
        const value = target.getAttribute('value') ?? '';
        if (value !== currentValue) {
          void render(value);
        }
        continue;
      }
      if (name === 'scroll-line') {
        const line = parseLineNumber(target.getAttribute('scroll-line'));
        if (line !== null) {
          setScrollLine(line);
        }
        continue;
      }
      if (name === 'scroll-container') {
        applyResolvedScrollContainer(true);
        continue;
      }
      if (name === 'mode') {
        if (target.getAttribute('mode') === 'iframe') {
          warnModeDeprecated();
        }
        continue;
      }
    }
  });
  attributeObserver.observe(target, {
    attributes: true,
    attributeOldValue: true,
    attributeFilter: [...OBSERVED_ATTRIBUTES],
  });

  const onRenderRequest = (event: Event): void => {
    const detail = (event as CustomEvent<MarkdownViewerBridgeRequestDetail>).detail ?? {};
    void render(detail.markdown ?? '').then(() => {
      dispatchBridgeResponse(target, detail.requestId, true);
    }).catch((error) => {
      dispatchBridgeResponse(target, detail.requestId, false, error);
    });
  };

  const onAnchorRequest = (event: Event): void => {
    const detail = (event as CustomEvent<MarkdownViewerBridgeRequestDetail>).detail ?? {};
    if (detail.anchor) {
      scrollToAnchor(detail.anchor);
    }
  };

  const onLocateRequest = (event: Event): void => {
    const detail = (event as CustomEvent<MarkdownViewerLocateRequestDetail>).detail ?? {};
    const line = typeof detail.line === 'number' ? detail.line : Number.NaN;
    void locateLine(line, detail.options).then((result) => {
      dispatchBridgeResponse(target, detail.requestId, true, undefined, result);
    }).catch((error) => {
      dispatchBridgeResponse(target, detail.requestId, false, error);
    });
  };

  const onClearLocateRequest = (): void => {
    clearLocate();
  };

  target.addEventListener(RENDER_REQUEST_EVENT, onRenderRequest as EventListener);
  target.addEventListener(ANCHOR_REQUEST_EVENT, onAnchorRequest as EventListener);
  target.addEventListener(LOCATE_REQUEST_EVENT, onLocateRequest as EventListener);
  target.addEventListener(CLEAR_LOCATE_REQUEST_EVENT, onClearLocateRequest as EventListener);

  void switchTheme('');
  applyCurrentAttributes();

  return {
    render,
    switchTheme,
    scrollToAnchor,
    getCurrentLine(): number | null {
      return viewerAssembler.getSnapshot().currentLine ?? panelViewer.getCurrentLine();
    },
    setScrollLine,
    locateLine,
    clearLocate,
    refreshScrollContainer(): void {
      applyResolvedScrollContainer(true);
    },
    refreshTheme,
    export(format: MarkdownViewerExportFormat, options?: MarkdownViewerExportOptions): Promise<void> {
      return inlineExportDocument(format, options);
    },
    destroy(): void {
      invalidateActiveLocate();
      attributeObserver.disconnect();
      target.removeEventListener(RENDER_REQUEST_EVENT, onRenderRequest as EventListener);
      target.removeEventListener(ANCHOR_REQUEST_EVENT, onAnchorRequest as EventListener);
      target.removeEventListener(LOCATE_REQUEST_EVENT, onLocateRequest as EventListener);
      target.removeEventListener(CLEAR_LOCATE_REQUEST_EVENT, onClearLocateRequest as EventListener);
      target.removeEventListener(EXPORT_REQUEST_EVENT, onExportRequest as EventListener);
      panelViewer.destroy();
    },
  };
}

export function createMarkdownViewerElementClass(options: MarkdownViewerElementFactoryOptions) {
  return class MarkdownViewerElementImpl extends HTMLElement {
    static get observedAttributes(): string[] {
      return [...OBSERVED_ATTRIBUTES];
    }

    private runtimeController: MarkdownViewerElementRuntimeController | null = null;
    private runtimeWaiters: Array<{
      resolve: (controller: MarkdownViewerElementRuntimeController) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }> = [];
    private pendingLocateCancels = new Set<() => void>();
    private disconnectCleanupTimer: ReturnType<typeof setTimeout> | undefined;

    private cancelPendingLocates(): void {
      const cancels = Array.from(this.pendingLocateCancels);
      this.pendingLocateCancels.clear();
      for (const cancel of cancels) cancel();
    }

    private flushRuntimeWaiters(): void {
      const controller = this.runtimeController;
      if (!controller) return;
      const waiters = this.runtimeWaiters.splice(0);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(controller);
      }
    }

    private waitForRuntimeController(): Promise<MarkdownViewerElementRuntimeController> {
      if (this.runtimeController) {
        return Promise.resolve(this.runtimeController);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = this.runtimeWaiters.indexOf(waiter);
            if (index >= 0) this.runtimeWaiters.splice(index, 1);
            reject(new Error(
              'markdown-viewer runtime not attached: the element is not connected or the runtime did not initialize. ' +
              'Make sure the Markdown Viewer extension is installed and active on this page.',
            ));
          }, 10000),
        };
        this.runtimeWaiters.push(waiter);
      });
    }

    connectedCallback(): void {
      if (this.disconnectCleanupTimer !== undefined) {
        clearTimeout(this.disconnectCleanupTimer);
        this.disconnectCleanupTimer = undefined;
      }
      if (!this.runtimeController) {
        try {
          this.runtimeController = attachMarkdownViewerElementRuntime(this, options);
        } catch (error) {
          console.error('[markdown-viewer-element] createMountedViewer failed', error);
          const waiters = this.runtimeWaiters.splice(0);
          for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(error instanceof Error ? error : new Error(String(error)));
          }
          throw error;
        }
        this.flushRuntimeWaiters();
        return;
      }
      // Reconnect: only re-resolve/rebind the scroll container and catch up
      // on any theme change missed while offline — keep the rendered DOM and
      // never trigger a second render of `value`.
      this.runtimeController.refreshScrollContainer();
      this.runtimeController.refreshTheme();
    }

    disconnectedCallback(): void {
      // Do not destroy the runtime immediately: disconnecting/reconnecting
      // must preserve the rendered DOM, content and locate state. Only rebind
      // scrolling now, and destroy after a grace window if the element stays
      // detached (SPA removals must not leak controllers/listeners).
      this.runtimeController?.refreshScrollContainer();
      if (this.runtimeController && this.disconnectCleanupTimer === undefined) {
        this.disconnectCleanupTimer = setTimeout(() => {
          this.disconnectCleanupTimer = undefined;
          if (this.isConnected || !this.runtimeController) return;
          this.runtimeController.destroy();
          this.runtimeController = null;
        }, ELEMENT_DISCONNECT_CLEANUP_MS);
      }
    }

    attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
      if (oldValue === newValue) return;
      if (name === 'value') {
        this.cancelPendingLocates();
      }
      // Rendering / scroll-line / scroll-container / mode changes are handled
      // by the runtime's own MutationObserver once attached; before attach,
      // attachMarkdownViewerElementRuntime reads the observed attributes on
      // connect. Keeping this callback free of duplicate render calls avoids
      // double renders in the same-world path.
    }

    async render(markdown: string): Promise<void> {
      this.cancelPendingLocates();
      const controller = await this.waitForRuntimeController();
      await controller.render(markdown);
    }

    async locateLine(
      line: number,
      options?: MarkdownViewerLocateOptions,
    ): Promise<MarkdownViewerLocateResult> {
      this.cancelPendingLocates();
      const cancelledResult: MarkdownViewerLocateResult = {
        status: 'not-found',
        line,
        reason: 'cancelled',
      };
      let settled = false;
      let resolveCancel: ((result: MarkdownViewerLocateResult) => void) | null = null;
      const cancelPromise = new Promise<MarkdownViewerLocateResult>((resolve) => {
        resolveCancel = resolve;
      });
      let cancel: () => void = () => undefined;
      cancel = (): void => {
        if (settled) return;
        settled = true;
        this.pendingLocateCancels.delete(cancel);
        resolveCancel?.(cancelledResult);
      };
      this.pendingLocateCancels.add(cancel);

      const run = (async (): Promise<MarkdownViewerLocateResult> => {
        const controller = await this.waitForRuntimeController();
        if (settled) return cancelledResult;
        return controller.locateLine(line, options);
      })();
      try {
        return await Promise.race([run, cancelPromise]);
      } finally {
        settled = true;
        this.pendingLocateCancels.delete(cancel);
      }
    }

    clearLocate(): void {
      this.cancelPendingLocates();
      void this.waitForRuntimeController().then((controller) => {
        controller.clearLocate();
      }).catch(() => {
        // Runtime never attached — nothing to clear.
      });
    }

    get value(): string | undefined {
      return this.getAttribute('value') ?? undefined;
    }

    set value(markdown: string | undefined) {
      if (markdown === undefined) {
        this.removeAttribute('value');
        return;
      }
      this.setAttribute('value', markdown);
    }

    get mode(): MarkdownViewerRuntimeMode | undefined {
      const value = this.getAttribute('mode');
      return value === 'inline' || value === 'iframe' ? value : undefined;
    }

    set mode(mode: MarkdownViewerRuntimeMode | undefined) {
      if (mode === undefined) {
        this.removeAttribute('mode');
        return;
      }
      this.setAttribute('mode', mode);
    }

    get scrollLine(): number | undefined {
      const value = this.getAttribute('scroll-line');
      if (!value) return undefined;
      const line = Number.parseFloat(value);
      return Number.isFinite(line) ? line : undefined;
    }

    set scrollLine(line: number | undefined) {
      if (line === undefined || Number.isNaN(line)) {
        this.removeAttribute('scroll-line');
        return;
      }
      this.setAttribute('scroll-line', String(line));
    }

    get scrollContainer(): string | undefined {
      return this.getAttribute('scroll-container') ?? undefined;
    }

    set scrollContainer(selector: string | undefined) {
      if (selector === undefined) {
        this.removeAttribute('scroll-container');
        return;
      }
      this.setAttribute('scroll-container', selector);
    }

    getCurrentLine(): number | null {
      return this.runtimeController?.getCurrentLine() ?? null;
    }

    scrollToAnchor(anchor: string): void {
      void this.waitForRuntimeController().then((controller) => {
        controller.scrollToAnchor(anchor);
      }).catch(() => {
        // Runtime never attached — anchor navigation cannot be delivered.
      });
    }

    /**
     * Run an export command, mirroring the standalone preview toolbar's
     * export menu: 'docx' | 'epub' | 'html' | 'pdf' | 'save' ('docs' is an
     * alias for 'docx'). Resolves when the export completes; rejects on
     * failure.
     */
    async export(
      format: MarkdownViewerExportFormat | 'docs',
      options?: MarkdownViewerExportOptions,
    ): Promise<void> {
      const normalized = normalizeExportFormat(format);
      if (!normalized) {
        throw new Error(`Unsupported export format: ${String(format)}`);
      }
      const controller = await this.waitForRuntimeController();
      await controller.export(normalized, options);
    }
  };
}

export function defineMarkdownViewerElement(
  tagName: string,
  options: MarkdownViewerElementFactoryOptions,
): void {
  const registry = globalThis.customElements;
  if (!registry) return;
  if (registry.get(tagName)) {
    return;
  }

  const ElementClass = createMarkdownViewerElementClass(options);
  registry.define(tagName, ElementClass);
}
