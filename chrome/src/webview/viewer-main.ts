/**
 * Shared Viewer Main Controller
 * 
 * This module contains the shared logic for initializing the Markdown viewer.
 * Both Chrome and Firefox extensions use this module with platform-specific renderers.
 */

import DocxExporter from '../../../src/exporters/docx-exporter';
import { exportBookToDocx, exportBookToEpub, absolutizeMarkdownUrls } from '../../../src/exporters/book-exporter';
import { renderBookForPrint } from '../../../src/exporters/book-renderer';
import { printElement, BOOK_PRINT_CSS, PRINT_BLOCKED_BY_SANDBOX } from '../../../src/ui/print-utils';
import Localization, { DEFAULT_SETTING_LOCALE } from '../../../src/utils/localization';
import themeManager from '../../../src/utils/theme-manager';
import { loadAndApplyTheme } from '../../../src/utils/theme-to-css';
import { wrapFileContent } from '../../../src/utils/file-wrapper';
import { buildCodeReadingRender } from '../../../src/utils/code-preview';
import { isOpenapiFile } from '../../../src/utils/openapi';
import { getFileType } from '../../../src/utils/file-wrapper';
import { setSourceViewActive } from '../../../src/core/viewer/source-view';
import { deliverFile } from '../../../src/utils/file-download';
import { stripUrlQueryAndHash } from '../../../src/utils/document-url';
import { LAYOUT_MAX_WIDTHS } from '../../../src/ui/layout-presets';
import { initSlidevViewer } from '../../../src/slidev/slidev-viewer';
import { getWebExtensionApi } from '../../../src/utils/platform-info';
import { getTableLayout, getImageLayout, getDiagramLayout, exportViewerDocument } from '../../../src/core/viewer/viewer-host';
import type { ViewerExportFormat } from '../../../src/core/viewer/viewer-host';

import type { PluginRenderer, RendererThemeConfig, PlatformAPI } from '../../../src/types/index';

import { escapeHtml } from '../../../src/core/markdown-utils';
import {
  getCurrentDocumentUrl,
  getDocumentFilename,
  getFilenameFromURL,
  saveToHistory,
  toSaveFilename,
} from '../../../src/core/document-utils';
import type { FileState } from '../../../src/types/core';
import { updateProgress, showProcessingIndicator, hideProcessingIndicator } from './ui/progress-indicator';
import { createTocManager } from './ui/toc-manager';
import { setupHeadingAnchors, type HeadingAnchorsController } from './ui/heading-anchors';
import { createGitbookPanel } from './ui/gitbook-panel';
import { createToolbarManager, generateToolbarHTML, layoutIcons } from './ui/toolbar';

// Import shared utilities from viewer-host
import {
  setCurrentFileKey,
} from '../../../src/core/viewer/viewer-host';
import {
  createViewerAssembler,
  type ViewerAssembler as ViewerAssemblerRuntime,
} from '../../../src/core/viewer/viewer-assembler';
import { createPersistedStateHostBridge } from '../../../src/core/viewer/viewer-host-bridge';
import {
  createViewerKernel,
  type ViewerKernel,
} from '../../../src/core/viewer/viewer-kernel';
import { createViewerSession } from '../../../src/core/viewer/viewer-session';
import type {
  ViewerDocumentDescriptor,
  ViewerPersistedState,
  ViewerResolvedMode,
} from '../../../src/core/viewer/viewer-session-contract';
import { resolveDefaultTocVisibility } from '../../../src/core/viewer/viewer-session-contract';
import { createViewerSurfacePort } from '../../../src/core/viewer/viewer-surface-port';
import type { ViewerDisplayMode } from '../../../src/core/viewer/viewer-host-adapter';
import { setupImageContextMenu } from '../../../src/ui/image-context-menu';
import { setupTableContextMenu } from '../../../src/ui/table-context-menu';
import { setupDiagramLightbox } from '../../../src/ui/diagram-lightbox';
import { setupCodeBlockCopy, applyCodeBlockCopyLocale } from '../../../src/ui/code-block-copy';

// Extend Window interface for global access
declare global {
  interface Window {
    docxExporter: DocxExporter;
    /** Set by html-to-markdown.ts when the current tab is a rendered HTML page */
    __mvHtmlConvertedMarkdown?: {
      markdown: string;
      title: string;
      url: string;
    };
  }
}

/**
 * Layout configuration
 */
interface LayoutConfig {
  maxWidth: string;
  icon: string;
  title: string;
}

/**
 * Layout titles interface
 */
interface LayoutTitles {
  normal: string;
  fullscreen: string;
  narrow: string;
}

/**
 * Layout configurations map
 */
interface LayoutConfigs {
  normal: LayoutConfig;
  fullscreen: LayoutConfig;
  narrow: LayoutConfig;
}

/**
 * Renderer interface for theme configuration
 */
interface ThemeConfigurable {
  setThemeConfig(config: RendererThemeConfig): void;
}

/**
 * Options for initializing the viewer
 */
export interface ViewerMainOptions {
  /** Platform API instance */
  platform: PlatformAPI;
  /** Plugin renderer for rendering diagrams */
  pluginRenderer: PluginRenderer;
  /** Optional renderer that supports theme configuration */
  themeConfigRenderer?: ThemeConfigurable;
}

export interface ViewerMainRuntime {
  openDocument(content: string, options?: { scrollLine?: number; anchor?: string }): Promise<void>;
  updateContent(content: string, targetLine?: number): Promise<void>;
  renderSlidev(content: string): Promise<void>;
  setTheme(themeId: string): Promise<void>;
  requestAnchor(anchor: string): Promise<void>;
  setScrollLine(line: number): void;
  getCurrentScrollLine(): number;
  /** Run an export command (docx | epub | html | pdf | save) on the current document. */
  exportDocument(
    format: ViewerExportFormat,
    options?: { filename?: string; title?: string },
  ): Promise<void>;
}

let currentViewerMainRuntime: ViewerMainRuntime | null = null;

export function getViewerMainRuntime(): ViewerMainRuntime | null {
  return currentViewerMainRuntime;
}

/**
 * Incoming message from background (broadcast events)
 */
interface IncomingBroadcastMessage {
  type?: string;
  payload?: unknown;
}

/**
 * Initialize the viewer with platform-specific options
 */
export async function initializeViewerMain(options: ViewerMainOptions): Promise<void> {
  const { platform, pluginRenderer, themeConfigRenderer } = options;

  const webExtensionApi = getWebExtensionApi();
  const isMobile = platform.platform === 'mobile';
  const MIN_SIDEBAR_WIDTH = 160;
  const MAX_SIDEBAR_WIDTH = 560;
  let syncResizeHandlePosition: (() => void) | null = null;

  function constrainSidebarWidth(width: number): number {
    const maxWidth = Math.min(window.innerWidth * 0.5, MAX_SIDEBAR_WIDTH);
    return Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxWidth, width));
  }

  async function getStoredSidebarWidth(): Promise<number | null> {
    try {
      const value = await platform.settings.get('readerSidebarWidth');
      if (typeof value !== 'number' || Number.isNaN(value)) {
        return null;
      }
      return value;
    } catch {
      return null;
    }
  }

  async function setStoredSidebarWidth(value: number): Promise<void> {
    try {
      await platform.settings.set('readerSidebarWidth', value);
    } catch {
      // Ignore persistence failures to avoid blocking resize behavior.
    }
  }

  function applyTocPanelSide(swapped: boolean): void {
    document.body.classList.toggle('toc-position-right', swapped);
    document.body.classList.toggle('gitbook-sidebar-left', swapped);

    const toggleTocBtn = document.getElementById('toggle-toc-btn');
    const toolbarLeft = document.querySelector('.toolbar-left');
    const toolbarRight = document.querySelector('.toolbar-right');

    if (!toggleTocBtn || !toolbarLeft || !toolbarRight) {
      return;
    }

    if (swapped) {
      toolbarRight.prepend(toggleTocBtn);
    } else {
      toolbarLeft.prepend(toggleTocBtn);
    }

    syncResizeHandlePosition?.();
  }

  async function initGitbookSidebarResize(): Promise<void> {
    if (isMobile) {
      return;
    }

    const sidebar = document.getElementById('gitbook-sidebar-body') as HTMLElement | null;
    const sidebarHeader = document.getElementById('gitbook-sidebar-header') as HTMLElement | null;
    const resizeHandle = document.getElementById('gitbook-resize-handle') as HTMLElement | null;

    if (!sidebar || !resizeHandle) {
      return;
    }

    const pageContent = document.getElementById('page-content') as HTMLElement | null;
    if (!pageContent) {
      return;
    }

    const updateResizeHandlePosition = (): void => {
      const contentWidth = pageContent.clientWidth;
      const sidebarWidth = sidebar.offsetWidth;
      const handleWidth = resizeHandle.offsetWidth || 4;

      if (contentWidth <= 0 || sidebarWidth <= 0) {
        return;
      }

      const isSidebarLeft = document.body.classList.contains('gitbook-sidebar-left');
      const seamX = isSidebarLeft ? sidebarWidth : contentWidth - sidebarWidth;
      const handleLeft = Math.max(0, Math.min(contentWidth - handleWidth, seamX - handleWidth / 2));
      resizeHandle.style.left = `${handleLeft}px`;
    };

    syncResizeHandlePosition = updateResizeHandlePosition;

    // Apply saved width to both sidebar body and header
    const applySidebarWidth = (px: number): void => {
      sidebar.style.width = `${px}px`;
      if (sidebarHeader) {
        sidebarHeader.style.width = `${px}px`;
      }
    };

    const savedWidth = await getStoredSidebarWidth();
    if (savedWidth !== null) {
      applySidebarWidth(constrainSidebarWidth(savedWidth));
    }
    updateResizeHandlePosition();

    resizeHandle.addEventListener('mousedown', (event: MouseEvent) => {
      event.preventDefault();

      resizeHandle.classList.add('active');
      document.body.classList.add('sidebar-resizing');

      const startX = event.clientX;
      const startWidth = sidebar.offsetWidth;

      const onMouseMove = (moveEvent: MouseEvent) => {
        const deltaX = moveEvent.clientX - startX;
        const isSidebarLeft = document.body.classList.contains('gitbook-sidebar-left');
        const nextWidth = isSidebarLeft ? startWidth + deltaX : startWidth - deltaX;
        const constrained = constrainSidebarWidth(nextWidth);
        applySidebarWidth(constrained);
        updateResizeHandlePosition();
      };

      const onMouseUp = () => {
        resizeHandle.classList.remove('active');
        document.body.classList.remove('sidebar-resizing');
        void setStoredSidebarWidth(sidebar.offsetWidth);
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
      };

      document.addEventListener('mousemove', onMouseMove);
      document.addEventListener('mouseup', onMouseUp);
    });

    window.addEventListener('resize', updateResizeHandlePosition);
    window.addEventListener('gitbook-panel-visibility-changed', () => {
      requestAnimationFrame(updateResizeHandlePosition);
    });
  }

  // Prevent browser from auto-restoring scroll position before viewer content is ready.
  // Otherwise, Chrome may jump to a stale DOM offset before markdown-viewer restores
  // the line-based position.
  if ('scrollRestoration' in history) {
    history.scrollRestoration = 'manual';
  }

  const translate = (key: string, substitutions?: string | string[]): string =>
    Localization.translate(key, substitutions);

  // Initialize DOCX exporter
  const docxExporter = new DocxExporter(pluginRenderer);

  // Store exporter for plugins and debugging
  window.docxExporter = docxExporter;

  // Initialize file state service (unified across platforms)
  // In workspace/embed mode the iframe URL is stable while dataset.viewerFilePath changes,
  // so always resolve URL dynamically instead of capturing it once.
  const getActiveDocumentUrl = (): string => getCurrentDocumentUrl();

  // Set initial key for scroll position persistence (used by viewer-host)
  setCurrentFileKey(getActiveDocumentUrl());

  const saveFileState = (state: FileState): void => {
    const activeUrl = getActiveDocumentUrl();
    setCurrentFileKey(activeUrl);
    platform.fileState.set(activeUrl, state);
  };
  const getFileState = (): Promise<FileState> => {
    const activeUrl = getActiveDocumentUrl();
    setCurrentFileKey(activeUrl);
    return platform.fileState.get(activeUrl);
  };

  let mountedViewerRoot: HTMLDivElement | null = null;
  let markdownViewerAdapter: ViewerKernel | null = null;
  let viewerAssembler: ViewerAssemblerRuntime | null = null;
  /**
   * Resolves when the assembler exists.
   *
   * The toolbar is wired as soon as its markup exists, which is earlier than the
   * assembler (theme load and surface setup come in between). A source-toggle
   * click in that window used to be dropped silently — the button looked dead
   * while the page was still booting. The handler waits for this promise instead
   * (bounded), which is order-independent: it does not matter whether the click
   * or the assembler comes first.
   */
  let markAssemblerReady: { resolve?: (assembler: ViewerAssemblerRuntime) => void } = {};
  const assemblerReady = new Promise<ViewerAssemblerRuntime>((resolve) => {
    markAssemblerReady.resolve = resolve;
  });
  let lastScrollLine = 0;
  let currentThemeId: string | null = null;
  const logThenPermissionError = (scope: string, error: unknown, extra?: Record<string, unknown>): void => {
    const message = error instanceof Error ? error.message : String(error);
    const isThenPermission = message.includes('Permission denied to access property "then"');
    // eslint-disable-next-line no-console
    console.error(`[MarkdownViewer] ${scope}`, {
      message,
      isThenPermission,
      extra,
      stack: error instanceof Error ? error.stack : undefined,
    });
  };

  window.addEventListener('error', (event) => {
    void event;
  });

  window.addEventListener('unhandledrejection', (event) => {
    void event;
  });

  const getViewerSnapshot = () => viewerAssembler?.getSnapshot() ?? null;

  /**
   * Timeline of the session's per-document decisions (opt-in).
   *
   * The pane's failures are orderings (which document's presentation/render
   * landed last), so a snapshot at the end cannot explain them; the workspace
   * suite sets `window.__mvE2ETrace` and dumps `data-mv-trace` on failure.
   */
  const traceViewer = (event: string, data: Record<string, unknown> = {}): void => {
    const host = window as Window & { __mvE2ETrace?: boolean };
    if (!host.__mvE2ETrace) return;
    try {
      const root = document.documentElement;
      const entries = JSON.parse(root.dataset.mvTrace || '[]') as unknown[];
      entries.push({ t: Math.round(performance.now()), event, ...data });
      root.dataset.mvTrace = JSON.stringify(entries.slice(-200));
    } catch { /* diagnostics only */ }
  };
  traceViewer('main.init');

  /**
   * Waits for the assembler, for interactions that can happen before it exists
   * (see `assemblerReady`). Bounded: a page that never finishes booting must not
   * leave a click pending forever.
   */
  const waitForAssembler = async (timeoutMs = 10000): Promise<ViewerAssemblerRuntime | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    });
    try {
      return await Promise.race([assemblerReady, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const logViewerDebug = (scope: string, payload?: Record<string, unknown>): void => {
    void scope;
    void payload;
  };

  const mapResolvedModeToDisplayMode = (resolvedMode: ViewerResolvedMode): ViewerDisplayMode => {
    switch (resolvedMode) {
      case 'source':
        return 'source';
      case 'code-reading':
        return 'auto-code';
      default:
        return 'markdown';
    }
  };

  const getCurrentResolvedMode = (): ViewerResolvedMode => {
    return getViewerSnapshot()?.resolvedMode ?? 'rendered';
  };

  const applyResolvedModePresentation = (resolvedMode: ViewerResolvedMode): void => {
    markdownViewerAdapter?.setDisplayMode(mapResolvedModeToDisplayMode(resolvedMode));
    traceViewer('pres', { mode: resolvedMode, rev: getViewerSnapshot()?.revision ?? -1 });
    setSourceViewActive(resolvedMode !== 'rendered');
    // Source toggle + layout control are per-document state. Workspace mode
    // reuses one toolbar across files, so both have to follow the *current*
    // document and resolved mode instead of whatever was true when the toolbar
    // was built (a .txt opened first used to leave every later .md without a
    // source toggle). Code view is full-bleed, so the width presets have
    // nothing to act on while it is active.
    //
    // Cosmetic on purpose: this runs inside the presentation effect, and a
    // throw here would reject the whole dispatch — the document would never
    // render while the toolbar already shows the new file name.
    try {
      toolbarManager?.setSourceToggleState({
        supported: isSourceToggleSupportedForCurrentFile(),
        sourceMode: resolvedMode === 'source',
      });
      toolbarManager?.setLayoutControlVisible(resolvedMode === 'rendered');
    } catch (error) {
      logThenPermissionError('presentation.toolbarState.failed', error, { resolvedMode });
    }
    logViewerDebug('presentation.apply', {
      resolvedMode,
      displayMode: mapResolvedModeToDisplayMode(resolvedMode),
      snapshot: getViewerSnapshot(),
    });
  };

  // Location used for *format* decisions (code view / markdown / slidev) and
  // for the toolbar name — never for fetching. Query string and hash are
  // dropped: a remote URL keeps them after the file name
  // (`.../job-logs.txt?sv=…`), which would defeat every extension check and
  // turn the document into a markdown parse of itself.
  const getViewerDocumentLocation = (): string => {
    const workspaceFilePath = document.documentElement.dataset.viewerWorkspaceFilePath;
    const viewerFilename = document.documentElement.dataset.viewerFilename;
    return stripUrlQueryAndHash(workspaceFilePath || viewerFilename || getActiveDocumentUrl());
  };

  const toViewerPersistedState = (state: FileState): ViewerPersistedState => {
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

  const fromViewerPersistedState = (state: Partial<ViewerPersistedState>): FileState => {
    const nextState: FileState = {};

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

  const getDocumentDisplayName = (): string => {
    const location = getViewerDocumentLocation();
    const segments = location.split(/[\\/]/).filter(Boolean);
    return document.title || segments[segments.length - 1] || location;
  };

  const buildViewerDocumentDescriptor = (content: string): ViewerDocumentDescriptor => {
    const documentKey = getActiveDocumentUrl();
    const sourcePath = getViewerDocumentLocation();
    // OpenAPI wins over code-reading: a `.yaml` spec is a document with two
    // faces (its source and the rendered reference), not a code file.
    const openapi = !htmlConverted && isOpenapiFile(content, sourcePath);
    const codeReading = !htmlConverted && !openapi ? buildCodeReadingRender(content, sourcePath) : null;
    const markdownToggle = isMarkdownSourceToggleEnabled();
    // A registered non-markdown format (mermaid, plantuml, dot, vega, canvas,
    // drawio, echarts, infographic, svg) is a *diagram document*: it renders as
    // a figure, and its own source sits behind the same toggle. Unknown
    // extensions previewed as markdown are not diagram documents.
    const diagramFileType = getFileType(sourcePath);
    const diagram = !htmlConverted && !openapi && !codeReading && diagramFileType !== 'markdown';

    let format: ViewerDocumentDescriptor['format'] = 'diagram';
    if (htmlConverted) {
      format = 'html-converted';
    } else if (openapi) {
      format = 'openapi';
    } else if (codeReading) {
      format = 'code';
    } else if (markdownToggle) {
      format = 'markdown';
    }

    return {
      documentKey,
      displayName: getDocumentDisplayName(),
      sourcePath,
      format,
      // The source surface highlights with this identifier; an unknown grammar
      // degrades to plain text (see source-view.ts), it never fails.
      language: openapi
        ? 'yaml'
        : codeReading?.language ?? (diagram ? (diagramFileType === 'svg' ? 'xml' : diagramFileType) : undefined),
      sourceToggleSupported: openapi || markdownToggle || diagram,
      defaultModeIntent: openapi ? 'source' : undefined,
      containerMode: 'browser',
      embedded: window.parent !== window,
    };
  };

  //
  /**
   * Whether the *current* document offers the source toggle. The descriptor is
   * the single source of truth (markdown and OpenAPI files do, code files do
   * not); the markdown check is only the pre-document fallback.
   */
  const isSourceToggleSupportedForCurrentFile = (): boolean => {
    return getViewerSnapshot()?.document?.sourceToggleSupported ?? isMarkdownSourceToggleEnabled();
  };

  const isSourceModeEnabled = (): boolean => {
    return getCurrentResolvedMode() === 'source';
  };

  const isCodeViewActive = (): boolean => {
    return getCurrentResolvedMode() !== 'rendered';
  };

  function getOrCreateMountedViewerAdapter(): ViewerKernel {
    if (!markdownViewerAdapter) {
      const contentHost = document.getElementById('markdown-content') as HTMLDivElement | null;
      if (!contentHost) {
        throw new Error('[Viewer] markdown-content container not found');
      }

      contentHost.innerHTML = '';
      mountedViewerRoot = document.createElement('div');
      mountedViewerRoot.className = 'markdown-viewer-content';
      contentHost.appendChild(mountedViewerRoot);

      const wrapper = document.getElementById('markdown-wrapper') as HTMLElement | null;
      markdownViewerAdapter = createViewerKernel({
        container: mountedViewerRoot,
        scrollContainer: wrapper ?? undefined,
        platform,
        renderer: pluginRenderer,
        translate,
        onHeadingPresenceKnown: (hasHeadings) => {
          void viewerAssembler?.reportHeadingPresence(hasHeadings);
        },
        onHeadings: () => {
          if (isCodeViewActive() || isTocDisabledForCurrentFile()) {
            hideTocForCodeView();
            return;
          }
          void generateTOC();
        },
        // Async tasks (diagrams, charts, images) report per finished task; this
        // is the ring next to the file name. The kernel forwards it to the
        // processAll() callback, exactly like the pre-adapter code did.
        onProgress: (completed, total) => updateProgress(completed, total),
        afterRender: () => {
          updateActiveTocItem();
          refreshHeadingAnchors();
        },
        onScrollLineChange: (line) => {
          lastScrollLine = line;
          saveFileState({ scrollLine: line });
          void viewerAssembler?.reportCurrentLine(line);
          updateActiveTocItem();
          logViewerDebug('scrolllinechange', {
            line,
            resolvedMode: getCurrentResolvedMode(),
            snapshot: getViewerSnapshot(),
          });
        },
        applyTheme: loadAndApplyTheme,
        saveTheme: (id) => themeManager.saveSelectedTheme(id),
      });
      markdownViewerAdapter.setDisplayMode(mapResolvedModeToDisplayMode(getCurrentResolvedMode()));
    }

    return markdownViewerAdapter;
  }

  // Set favicon to extension icon
  function setFavicon(): void {
    // Remove existing favicon if any
    const existingLink = document.querySelector("link[rel*='icon']");
    if (existingLink) {
      existingLink.remove();
    }
    
    // Create new favicon link
    const link = document.createElement('link');
    link.rel = 'icon';
    link.type = 'image/png';
    link.href = webExtensionApi.runtime.getURL('icons/icon16.png');
    document.head.appendChild(link);
  }
  setFavicon();

  // Initialize TOC manager
  const tocManager = createTocManager(saveFileState, getFileState, isMobile, {
    getDesiredVisibility: () => getViewerSnapshot()?.tocVisible,
    updateLocationHash: true,
  });
  const { generateTOC, setupTocToggle, updateActiveTocItem, setupResponsiveToc } = tocManager;

  // In-content heading anchor links (hover-revealed "#"). Created lazily once the
  // content container exists; re-injected after every render since incremental
  // block updates replace heading DOM.
  let headingAnchors: HeadingAnchorsController | null = null;
  const refreshHeadingAnchors = (): void => {
    if (!headingAnchors && document.getElementById('markdown-content')) {
      headingAnchors = setupHeadingAnchors((id) => tocManager.navigateToHeading(id));
    }
    headingAnchors?.refresh();
  };

  // Create navigation callback for GitBook panel (will be set after renderMarkdown is defined)
  let onGitbookNavigate: ((url: string, content: string, anchor?: string) => Promise<void>) | undefined;

  /**
   * Fetch a book page the same way the GitBook panel navigates:
   * readRelativeFile for file:// pages, direct fetch for remote URLs.
   */
  const fetchBookPage = async (href: string): Promise<string> => {
    if (href.startsWith('file://')) {
      if (!platform.document) {
        throw new Error('Document service unavailable');
      }
      return platform.document.readRelativeFile(href);
    }
    const response = await fetch(href);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return response.text();
  };

  /**
   * Print CSS for whole-book PDF export: hide the current page, show the
   * off-screen book container, and start every chapter on a new page.
   * (Shared with the CLI headless PDF path via print-utils.)
   */

  // Initialize GitBook panel manager
  const gitbookPanel = createGitbookPanel(saveFileState, getFileState, isMobile, {
    currentUrl: getActiveDocumentUrl(),
    readRelativeFile: async (relativePath: string) => {
      if (!platform.document) {
        throw new Error('Document service unavailable');
      }
      return platform.document.readRelativeFile(relativePath);
    },
    onNavigateFile: (url: string, content: string) => {
      if (onGitbookNavigate) {
        return onGitbookNavigate(url, content);
      }
      return Promise.resolve();
    },
  });
  const { generateGitbookPanel, setupResponsivePanel, getGitbookNavItems, getGitbookNavEntries, getGitbookBookTitle, getGitbookBookExportName } = gitbookPanel;

  // Get the raw markdown content.
  // When the page is a rendered HTML document the html-to-markdown content
  // script will have already extracted and converted the article content;
  // fall back to document.body.textContent for plain-text / raw files.
  // content-detector clears the raw body early (so the page paints
  // immediately) and stashes the text on the isolated-world window — content
  // scripts and the injected main.js share that world — so prefer the stash
  // when present.
  const htmlConverted = window.__mvHtmlConvertedMarkdown;
  const stashedRawContent = (window as unknown as { __mvStashedRawContent?: string }).__mvStashedRawContent;
  const rawContent = htmlConverted?.markdown ?? stashedRawContent ?? document.body.textContent ?? '';
  if (htmlConverted?.title) {
    document.title = htmlConverted.title;
  }

  // When taking over an HTML page, strip the original page's stylesheets and
  // inline styles so they don't bleed into the Markdown viewer layout.
  if (htmlConverted) {
    // Remove external stylesheets and <style> blocks, keeping the extension's
    // own: the preload style, ui/styles.css injected by inject-styles.js and
    // the preview-only webfont stylesheet (mv-preview-fonts) — dropping the
    // content stylesheet leaves the reading view unstyled, and dropping the
    // webfont brings back the black-body fallback on machines without FangSong.
    const extensionStyles = new Set(['markdown-viewer-preload', 'mv-content-styles', 'mv-preview-fonts']);
    document.head.querySelectorAll<HTMLElement>('link[rel~="stylesheet"], style').forEach((el) => {
      if (!el.id || !extensionStyles.has(el.id)) {
        el.remove();
      }
    });
    // Reset any inline styles the original page applied to <html> / <body>
    document.documentElement.removeAttribute('style');
    document.body.removeAttribute('style');
    // Wipe the existing page content so nothing leaks through during render
    document.body.innerHTML = '';
  }

  // ── Slidev mode: .slides.md files render as presentations ────────────
  const isSlidevFile = (path: string): boolean => /\.slides\.md$/i.test(stripUrlQueryAndHash(path));

  const renderSlidevContent = async (content: string): Promise<void> => {
    // Mark that we're in Slidev mode so the embed layer can detect it and
    // trigger a page reload when switching back to a regular file.
    document.documentElement.dataset.slidevActive = '1';

    // Remove preload style that hides page content (opacity: 0 !important)
    document.getElementById('markdown-viewer-preload')?.remove();

    // Full-screen layout for presentations
    document.body.innerHTML = '';
    document.body.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden;opacity:1';
    document.documentElement.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';

    // Notify parent workspace that the frame is themed and ready to reveal.
    try {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'VIEWER_RENDERED' }, '*');
      }
    } catch { /* cross-origin parent — ignore */ }

    await initSlidevViewer({
      rawContent: content,
      container: document.body,
      renderDiagram: (type, code) =>
        platform.renderer.render(type, code).then((r) => ({
          base64: r.base64!,
          width: r.width,
          height: r.height,
        })),
      onThemeReady: async (name) => {
        try {
          const resp = await fetch(webExtensionApi.runtime.getURL('slidev-shell/themes/themes.json'));
          if (!resp.ok) return;
          const manifest = await resp.json();
          const entry = manifest[name];
          if (entry?.fonts) {
            platform.renderer.setThemeConfig({
              ...platform.renderer.getThemeConfig(),
              fontFamily: entry.fonts.sans || entry.fonts.serif || undefined,
              fontUrl: entry.fontUrl,
              colorSchema: entry.colorSchema as 'light' | 'dark' | 'both' | undefined,
            });
          }
        } catch { /* ignore */ }
      },
      getShellSource: async () =>
        webExtensionApi.runtime.getURL('slidev-shell/slidev-shell/index.html'),
      getThemeUrl: async (name) =>
        webExtensionApi.runtime.getURL(`slidev-shell/themes/theme-${name}.js`),
      onParsed: ({ title }) => {
        document.title = title;
        saveToHistory(platform);
      },
    });
  };

  const initialUrl = getActiveDocumentUrl();
  // Extension checks below run on the path: a remote document keeps its query
  // string after the file name (`.../doc.md?sv=…`), which would otherwise read
  // as "not markdown" and disable the TOC.
  const initialPath = stripUrlQueryAndHash(initialUrl);
  if (isSlidevFile(initialPath)) {
    await renderSlidevContent(rawContent);
    return;
  }

  // ── Non-workspace mode: set tocDisabled based on the document URL ────────
  // Workspace mode already sets data-toc-disabled via applyOpenDocumentMetadata
  // in viewer-embed.ts. For non-workspace mode (direct file open in browser /
  // HTML conversion), derive it from the current URL so the same TOC-hiding
  // logic applies consistently.
  // Note: keep TOC enabled for htmlConverted pages (reading-mode on arbitrary
  // web pages) since their content may still benefit from heading navigation.
  if (document.documentElement.dataset.tocDisabled === undefined && !htmlConverted) {
    const isMd = /\.(md|markdown)$/i.test(initialPath) && !/\.slides\.md$/i.test(initialPath);
    if (!isMd) {
      document.documentElement.dataset.tocDisabled = '1';
    }
  }

  // Wrap non-markdown file content (e.g., mermaid, vega) in markdown format.
  // For standalone text/code files detected by content-detector, render as
  // fenced code so syntax highlighting matches workspace behavior.
  const isMarkdownSourceToggleEnabled = (): boolean => {
    if (htmlConverted) {
      return false;
    }
    const activeTarget = getViewerDocumentLocation();
    return /\.(md|markdown)$/i.test(activeTarget) && !/\.slides\.md$/i.test(activeTarget);
  };
  let liveRawContent = rawContent;

  const hideTocForCodeView = (): void => {
    const tocDiv = document.getElementById('table-of-contents') as HTMLElement | null;
    const overlayDiv = document.getElementById('toc-overlay') as HTMLElement | null;

    if (tocDiv) {
      tocDiv.style.display = 'none';
      tocDiv.classList.add('hidden');
    }
    if (overlayDiv) {
      overlayDiv.classList.add('hidden');
    }
    document.body.classList.add('toc-hidden');
  };

  const isTocDisabledForCurrentFile = (): boolean => {
    return document.documentElement.dataset.tocDisabled === '1';
  };

  const applyTocButtonVisibility = (): void => {
    const tocBtn = document.getElementById('toggle-toc-btn');
    if (!tocBtn) return;
    if (isTocDisabledForCurrentFile()) {
      tocBtn.style.display = 'none';
    } else {
      tocBtn.style.display = '';
    }
  };

  const applyPredictedTocLayout = (hasHeadings: boolean | undefined, tocVisible = initialTocVisible): void => {
    applyTocButtonVisibility();

    if (isTocDisabledForCurrentFile()) {
      hideTocForCodeView();
      return;
    }

    if (isCodeViewActive()) {
      hideTocForCodeView();
      return;
    }

    const tocDiv = document.getElementById('table-of-contents') as HTMLElement | null;
    const overlayDiv = document.getElementById('toc-overlay') as HTMLElement | null;
    if (!tocDiv) {
      return;
    }

    if (hasHeadings === false) {
      tocDiv.style.display = 'none';
      tocDiv.classList.add('hidden');
      overlayDiv?.classList.add('hidden');
      document.body.classList.add('toc-hidden');
      return;
    }

    const shouldBeVisible = tocVisible;

    tocDiv.style.display = '';
    tocDiv.classList.toggle('hidden', !shouldBeVisible);
    document.body.classList.toggle('toc-hidden', !shouldBeVisible);

    if (overlayDiv) {
      if (isMobile && shouldBeVisible) {
        overlayDiv.classList.remove('hidden');
      } else {
        overlayDiv.classList.add('hidden');
      }
    }
  };

  const restoreDirectCodeViewScrollAfterRender = (line: number | undefined): void => {
    if (line === undefined) {
      logViewerDebug('codeview.restore.skip', { reason: 'line-undefined' });
      return;
    }

    let attemptsRemaining = 6;
    const retry = (): void => {
      const lineElements = document.querySelectorAll<HTMLElement>('#mv-source-view .mv-source-line');
      if (lineElements.length === 0 && attemptsRemaining > 0) {
        logViewerDebug('codeview.restore.retry', {
          requestedLine: line,
          attemptsRemaining,
          reason: 'no-code-lines',
        });
        attemptsRemaining -= 1;
        requestAnimationFrame(retry);
        return;
      }

      if (lineElements.length === 0) {
        logViewerDebug('codeview.restore.abort', {
          requestedLine: line,
          reason: 'no-code-lines-after-retries',
        });
        return;
      }

      const wrapper = document.getElementById('markdown-wrapper') as HTMLElement | null;
      const lineIndex = Math.min(lineElements.length - 1, Math.max(0, Math.floor(line)));
      const lineProgress = Math.max(0, Math.min(0.999999, line - lineIndex));
      const lineElement = lineElements[lineIndex];
      const wrapperRect = wrapper?.getBoundingClientRect();
      const lineRect = lineElement.getBoundingClientRect();
      const lineTop = wrapper && wrapperRect
        ? lineRect.top - wrapperRect.top + wrapper.scrollTop
        : lineRect.top + (window.scrollY || window.pageYOffset || 0);
      const lineHeight = Math.max(lineRect.height, 1);
      const scrollTop = Math.max(0, lineTop + lineHeight * lineProgress);

      if (wrapper) {
        wrapper.scrollTo({ top: scrollTop, behavior: 'auto' });
      } else {
        window.scrollTo({ top: scrollTop, behavior: 'auto' });
      }

      logViewerDebug('codeview.restore.apply', {
        requestedLine: line,
        lineIndex,
        lineProgress,
        renderedLineCount: lineElements.length,
        scrollTop,
      });
    };

    requestAnimationFrame(retry);
  };

  // Get saved state early to prevent any flashing
  const initialState = await getFileState();
  const initialToolbarMarkdown = (() => {
    if (htmlConverted) {
      return rawContent;
    }
    const documentLocation = getViewerDocumentLocation();
    // An OpenAPI file renders as a reference, so the toolbar's raw-markdown
    // fallback is the reference wrapper — not a plain YAML fence.
    if (isOpenapiFile(rawContent, documentLocation)) {
      return wrapFileContent(rawContent, documentLocation);
    }
    const codeReading = buildCodeReadingRender(rawContent, documentLocation);
    return codeReading ? codeReading.markdown : wrapFileContent(rawContent, documentLocation);
  })();

  // Layout configurations
  const layoutTitles: LayoutTitles = {
    normal: translate('toolbar_layout_title_normal'),
    fullscreen: translate('toolbar_layout_title_fullscreen'),
    narrow: translate('toolbar_layout_title_narrow'),
  };

  const layoutConfigs: LayoutConfigs = {
    normal: { maxWidth: LAYOUT_MAX_WIDTHS.normal, icon: layoutIcons.normal, title: layoutTitles.normal },
    fullscreen: { maxWidth: LAYOUT_MAX_WIDTHS.fullscreen, icon: layoutIcons.fullscreen, title: layoutTitles.fullscreen },
    narrow: { maxWidth: LAYOUT_MAX_WIDTHS.narrow, icon: layoutIcons.narrow, title: layoutTitles.narrow },
  };

  type LayoutMode = keyof LayoutConfigs;
  const initialLayout: LayoutMode =
    initialState.layoutMode && layoutConfigs[initialState.layoutMode as LayoutMode]
      ? (initialState.layoutMode as LayoutMode)
      : 'normal';
  const initialMaxWidth = layoutConfigs[initialLayout].maxWidth;
  const initialZoom = initialState.zoom || 100;
  const initialSwapPanelSide = await platform.settings.get('swapPanelSide');

  // Default TOC visibility based on screen width if no saved state
  let initialTocVisible: boolean;
  if (initialState.tocVisible !== undefined) {
    initialTocVisible = initialState.tocVisible;
  } else {
    initialTocVisible = resolveDefaultTocVisibility('browser');
  }
  const initialTocClass = initialTocVisible ? '' : ' hidden';

  // Initialize toolbar manager
  const toolbarManager = createToolbarManager({
    translate,
    escapeHtml,
    saveFileState,
    getFileState,
    isMobile,
    rawMarkdown: initialToolbarMarkdown,
    onSetTheme: handleSetTheme,
    getRawContent: () => liveRawContent,
    // "Save File" writes the document's own source, so the name follows the
    // document: markdown keeps the markdown spelling, a code/diagram file keeps
    // its own extension (a .txt log saved as .md is a format lie). Converted
    // HTML pages are markdown content, so they save as .md.
    getSaveTarget: () => {
      const contentIsMarkdown = Boolean(htmlConverted)
        || /\.(md|markdown)$/i.test(getViewerDocumentLocation());
      return {
        filename: toSaveFilename(
          getFilenameFromURL(),
          contentIsMarkdown,
          document.querySelector('#markdown-content h1')?.textContent ?? '',
        ),
        mimeType: contentIsMarkdown ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8',
      };
    },
    docxExporter,
    cancelScrollRestore: () => {
      // Scroll restoration is handled by markdown-viewer state.
    },
    updateActiveTocItem,
    onBeforeZoom: () => {
      // Lock scroll position before zoom change
      // No scroll lock needed in simplified scroll controller.
    },
    onSetTocVisibility: (visible) => {
      void viewerAssembler?.setTocVisibility(visible).catch((error) => {
        logThenPermissionError('tocVisibility.failed', error, { visible });
      });
    },
    enableSourceToggle: true,
    onExportBookDocx: async ({ onProgress }) => {
      const pages = getGitbookNavItems();
      if (pages.length === 0) {
        return { success: false, error: 'No book pages found' };
      }
      const bookTitle = getGitbookBookTitle();
      const exportName = getGitbookBookExportName();
      return exportBookToDocx({
        pages,
        navEntries: getGitbookNavEntries(),
        bookTitle,
        filename: exportName || getDocumentFilename(),
        fetchPage: fetchBookPage,
        renderer: pluginRenderer,
        onProgress,
      });
    },
    onExportBookEpub: async ({ onProgress }) => {
      const pages = getGitbookNavItems();
      if (pages.length === 0) {
        return { success: false, error: 'No book pages found' };
      }
      const bookTitle = getGitbookBookTitle();
      const exportName = getGitbookBookExportName();
      const [tableLayout, imageLayout, diagramLayout] = await Promise.all([
        getTableLayout(platform),
        getImageLayout(platform),
        getDiagramLayout(platform),
      ]);
      return exportBookToEpub({
        pages,
        navEntries: getGitbookNavEntries(),
        bookTitle,
        filename: exportName || getDocumentFilename(),
        fetchPage: fetchBookPage,
        renderer: pluginRenderer,
        translate,
        tableLayout,
        imageLayout,
        diagramLayout,
        onProgress,
        // Required so chapter images can be embedded: without a document
        // service the EPUB export cannot read local image files and leaves
        // broken external (file://) references in every chapter.
        documentService: platform.document,
      });
    },
    onExportBookPdf: async ({ onProgress }) => {
      const pages = getGitbookNavItems();
      if (pages.length === 0) {
        return { success: false, error: 'No book pages found' };
      }
      const [tableLayout, imageLayout, diagramLayout] = await Promise.all([
        getTableLayout(platform),
        getImageLayout(platform),
        getDiagramLayout(platform),
      ]);
      const rendered = await renderBookForPrint({
        pages,
        fetchPage: fetchBookPage,
        renderer: pluginRenderer,
        translate,
        tableLayout,
        imageLayout,
        diagramLayout,
        onProgress,
      });
      try {
        await printElement(rendered.container, getGitbookBookTitle() || document.title, BOOK_PRINT_CSS);
        return { success: true };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        if (errMsg === PRINT_BLOCKED_BY_SANDBOX) {
          throw error;
        }
        return { success: false, error: errMsg };
      } finally {
        rendered.cleanup();
      }
    },
    onToggleSourceMode: () => {
      void (async () => {
        const assembler = viewerAssembler ?? await waitForAssembler();
        if (!assembler) {
          return;
        }
        const scrollLine = getCurrentScrollLine();
        const reportStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
        logViewerDebug('toggleSource.click', {
          scrollLine,
          before: getViewerSnapshot(),
        });
        // Reporting the current line only seeds the scroll anchor for the new
        // view, and the line is already captured above, so the report is fired
        // *off the critical path*: awaiting it made the switch as slow as the
        // slowest platform round trip (a storage/session write during boot), and
        // a click that takes seconds to react is a click the user believes was
        // ignored. Errors never reach the switch either way.
        void assembler
          .reportCurrentLine(scrollLine)
          .then(() => {
            const reportEndedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
            logViewerDebug('toggleSource.reportCurrentLine.done', {
              scrollLine,
              durationMs: Number((reportEndedAt - reportStartedAt).toFixed(2)),
              afterReport: getViewerSnapshot(),
            });
          })
          .catch((error) => {
            logThenPermissionError('toggleSource.reportCurrentLine.failed', error, { scrollLine });
          });
        await executeViewerCommand(
          'toggleSource.failed',
          () => assembler.toggleModeIntent(),
          { scrollLine },
        );
      })();
    },
    getSourceMode: () => isSourceModeEnabled(),
    isSourceModeActive: () => isCodeViewActive(),
    enableRemarkMode: true,
    getRemarkContainer: () => document.getElementById('markdown-content'),
    getRemarkRawMarkdown: () => liveRawContent,
  });

  toolbarManager.setInitialZoom(initialZoom);

  // UI layout
  document.body.innerHTML = generateToolbarHTML({
    translate,
    escapeHtml,
    initialTocClass,
    initialMaxWidth,
    initialZoom,
    // Built unconditionally: whether the *current* document offers the toggle
    // (markdown and OpenAPI do, code files do not) is per-document state
    // applied by the presentation effect. Gating it here would decide from
    // whatever was open at boot — a `.yml` file opened first used to have no
    // button to show when its own state asked for one.
    enableSourceToggle: true,
    enableRemarkMode: true,
  });
  if (!initialTocVisible) {
    document.body.classList.add('toc-hidden');
  }
  applyTocPanelSide(Boolean(initialSwapPanelSide));
  applyTocButtonVisibility();

  // Wire the toolbar as soon as its DOM exists, i.e. *before* the document is
  // rendered. Binding used to happen inside runInitialRender(), so a click in
  // the window where the toolbar was already visible but the render was still
  // streaming (or the file-state read was in flight) hit a dead button. The
  // handlers are what make setSourceToggleState()/the mode toggle usable, and
  // the per-document state they show is applied later by the presentation
  // effect, so there is nothing to wait for here.
  toolbarManager.initializeToolbar();

  // If TOC is disabled for the current file (non-.md), ensure the panel starts
  // hidden even though initialTocClass may have rendered it visible.
  if (isTocDisabledForCurrentFile()) {
    hideTocForCodeView();
  }

  await initGitbookSidebarResize();

  getOrCreateMountedViewerAdapter();

  const viewerHostBridge = createPersistedStateHostBridge({
    readPersistedState: async (documentKey) => {
      setCurrentFileKey(documentKey);
      return toViewerPersistedState(await platform.fileState.get(documentKey));
    },
    writePersistedState: async (documentKey, patch) => {
      setCurrentFileKey(documentKey);
      saveFileState(fromViewerPersistedState(patch));
    },
    emit: (event, payload) => {
      if (event === 'scroll-line-changed' && window.parent !== window) {
        const detail = payload && typeof payload === 'object' ? payload as { line?: unknown } : null;
        const line = typeof detail?.line === 'number' && Number.isFinite(detail.line) ? detail.line : undefined;
        window.parent.postMessage({ type: 'VIEWER_SCROLL_LINE_CHANGED', line }, '*');
      }
    },
  });

  const viewerSurface = createViewerSurfacePort({
    render: async (effect) => {
      traceViewer('render.start', {
        rev: effect.revision,
        preserve: effect.preserveViewport,
        len: effect.renderModel.markdown.length,
        code: Boolean(effect.renderModel.source),
        // Which document this render belongs to: the pane's failures are
        // "older document's render landed last", which needs names, not sizes.
        doc: getViewerDocumentLocation().split('/').pop() || '',
        snapshotDoc: getViewerSnapshot()?.document?.displayName || '',
      });
      const viewer = getOrCreateMountedViewerAdapter();

      logViewerDebug('surface.render.start', {
        revision: effect.revision,
        preserveViewport: effect.preserveViewport,
        targetLine: effect.targetLine,
        hasSourceView: Boolean(effect.renderModel.source),
        markdownLength: effect.renderModel.markdown.length,
        snapshot: getViewerSnapshot(),
      });

      if (effect.targetLine !== undefined) {
        lastScrollLine = effect.targetLine;
      }

      const renderOperation = effect.preserveViewport
        ? viewer.updateContent.bind(viewer)
        : viewer.loadDocument.bind(viewer);

      await renderOperation(effect.renderModel.markdown, {
        fileChanged: !effect.preserveViewport,
        forceRender: false,
        targetLine: effect.targetLine,
        zoomLevel: toolbarManager.getZoomLevel() / 100,
        sourceView: effect.renderModel.source,
        openapiView: effect.renderModel.openapi,
      });

      if (effect.renderModel.source) {
        traceViewer('render.end', { rev: effect.revision, code: true });
        logViewerDebug('surface.render.source', {
          targetLine: effect.targetLine,
          language: effect.renderModel.source.language,
          contentLength: effect.renderModel.source.content.length,
        });
        hideTocForCodeView();
        restoreDirectCodeViewScrollAfterRender(effect.targetLine);
        return;
      }

      logViewerDebug('surface.render.preview', {
        targetLine: effect.targetLine,
        openapi: Boolean(effect.renderModel.openapi),
      });
      traceViewer('render.end', { rev: effect.revision, code: false });
      if (isTocDisabledForCurrentFile()) {
        hideTocForCodeView();
      } else {
        await generateTOC();
      }
      updateActiveTocItem();
      refreshHeadingAnchors();
      restorePreviewScrollAfterRender(effect.targetLine);
    },
    applyTheme: async (themeId) => {
      const viewer = getOrCreateMountedViewerAdapter();
      await viewer.switchThemePreservingScroll(themeId);
      applyResolvedModePresentation(getCurrentResolvedMode());
    },
    applyPresentation: (effect) => {
      applyResolvedModePresentation(effect.resolvedMode);
      applyPredictedTocLayout(effect.predictedHasHeadings, effect.tocVisible);
    },
    readCurrentLine: () => markdownViewerAdapter?.captureCurrentLine() ?? null,
    scrollToLine: (line) => {
      if (isCodeViewActive()) {
        restoreDirectCodeViewScrollAfterRender(line);
        return;
      }

      markdownViewerAdapter?.restorePreviewScroll(line);
    },
    scrollToAnchor: (anchor) => {
      markdownViewerAdapter?.scrollToAnchor(anchor);
    },
  });

  viewerAssembler = createViewerAssembler({
    session: createViewerSession(),
    surface: viewerSurface,
    host: viewerHostBridge,
  });
  markAssemblerReady.resolve?.(viewerAssembler);
  markAssemblerReady = {};

  // Load theme BEFORE unveiling the body. Doing it the other way around
  // causes a brief flash of the default light body background (~6ms) when
  // the selected theme is dark, because the preload style is removed and
  // opacity flipped to 1 while the theme CSS is still in flight.
  try {
    currentThemeId = await themeManager.loadSelectedTheme();
    // loadAndApplyTheme handles all theme logic including renderer config
    await loadAndApplyTheme(currentThemeId);
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Failed to load theme at init, using defaults:', error);
  }

  // NOTE: Unveil is intentionally deferred until after the initial render
  // completes and scroll position is restored (see runInitialRender below).
  // Unveiling here would show an empty toolbar shell for ~70ms, then a
  // 15000px+ scroll jump when scroll restoration fires (issue #110).

  // Wait for two paint frames, then start processing.
  // This avoids a fixed delay while still letting initial DOM/CSS settle.
  const waitForNextFrame = (): Promise<void> => {
    return new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
    });
  };

  // Reveal the page after content is rendered and scroll is restored.
  // Extracted as a function so it can be called from a try/finally to guarantee
  // the page never gets stuck dark if rendering throws.
  const unveilPage = (): void => {
    const preloadStyle = document.getElementById('markdown-viewer-preload');
    if (preloadStyle) {
      preloadStyle.remove();
    }
    document.body.style.opacity = '1';
    document.body.style.overflow = 'hidden';
    document.body.style.transition = 'none';

    // Notify the parent (workspace page) that the viewer is themed and visible,
    // so it can reveal the iframe. Harmless when this page is not embedded.
    try {
      if (window.parent !== window) {
        window.parent.postMessage({ type: 'VIEWER_RENDERED' }, '*');
      }
    } catch { /* cross-origin parent — ignore */ }
  };

  const runInitialRender = async (): Promise<void> => {
    let savedScrollLine = initialState.scrollLine;
    let pendingAnchor: string | null = null;

    // Prefer anchor-based navigation through markdown-viewer API.
    if (window.location.hash) {
      const fragment = decodeURIComponent(window.location.hash.slice(1)).trim();
      pendingAnchor = fragment.length > 0 ? fragment : null;
      // Footnote anchors are post-processed into the DOM after markdown render.
      // Reusing a stale footnote hash from a previous session causes an initial
      // auto-scroll race that interferes with the first user click. Only honor
      // initial hashes for normal document anchors; let footnotes navigate via
      // explicit click/hashchange after the document is visible.
      if (pendingAnchor?.startsWith('footnote-')) {
        pendingAnchor = null;
      }
    }

    // Nb: the toolbar is already wired (see initializeToolbar near the toolbar
    // markup above) — it must exist before this first render, not after it.

    // Unveil strategy (issue #110):
    // Wait for the page to be in a presentable state, but do NOT wait for async
    // diagrams (mermaid/vega/drawio) — they can render after unveil.
    // - With saved scroll position: unveil when scrollTop first becomes non-zero
    //   (scroll restored to target line). This happens during streaming render.
    // - Without saved scroll: unveil when the first content block appears.
    // In both cases, this fires well before async diagrams complete.
    let unveiled = false;
    const unveilOnce = (): void => {
      if (unveiled) return;
      unveiled = true;
      unveilPage();
    };

    const hasScrollTarget = savedScrollLine !== undefined && savedScrollLine > 0;
    const unveilSignal = new Promise<void>((resolve) => {
      let frames = 0;
      const maxFrames = 90; // ~1.5s fallback
      const check = (): void => {
        if (unveiled || frames >= maxFrames) {
          resolve();
          return;
        }
        if (hasScrollTarget) {
          const wrapper = document.getElementById('markdown-wrapper');
          if (wrapper && wrapper.scrollTop > 0) {
            resolve();
            return;
          }
        } else {
          const content = document.getElementById('markdown-content');
          const sourceLines = document.querySelector('#mv-source-view .mv-source-line');
          if ((content && content.children.length > 0) || sourceLines) {
            resolve();
            return;
          }
        }
        frames++;
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });

    // ── Frame-first unveil ────────────────────────────────────────────────
    // The toolbar/layout shell is already in the DOM after initializeToolbar;
    // reveal it immediately so the user sees the viewer open right away
    // (themed background + toolbar), then content streams into the shell.
    // Skipped when a saved scroll position must be restored — unveiling early
    // there would show the empty shell and then jump thousands of px once the
    // tall document mounts (issue #110) — and in embed/workspace mode, where
    // the parent page controls iframe reveal via the VIEWER_RENDERED message.
    if (window.parent === window && !hasScrollTarget) {
      unveilOnce();
    }

    try {
      // The hand-off (the page's own raw text) is only the *initial* document.
      // A real open can arrive while the viewer is still booting — the embed
      // replays its stashed file and the workspace sends the one the user
      // clicked — and the session may already have opened it. Rendering the
      // hand-off then repaints the pane with the *older* content *after* the
      // newest open had rendered: the toolbar showed the clicked file while the
      // reading area showed the previous one (the workspace suite pinned it as
      // "comes back to the viewer after an HTML preview").
      const sessionHasDocument = viewerAssembler?.getSnapshot().document != null;
      if (sessionHasDocument) {
        traceViewer('initial.skip', { bytes: liveRawContent.length });
      }
      const renderPromise = sessionHasDocument
        ? Promise.resolve()
        : renderMarkdown(liveRawContent, savedScrollLine, pendingAnchor ?? undefined);

      // Unveil when the page is presentable (scroll restored or first content).
      // renderPromise continues running in the background (async diagrams).
      await unveilSignal;
      await waitForNextFrame(); // Let the restored scroll / first paint settle.
      unveilOnce();

      // Chrome-side boot that only needs the STREAMED text — all content
      // blocks are in the DOM once unveil fires. Async diagrams (mermaid,
      // plantuml, infographic, ...) may take seconds and must NOT delay
      // history/TOC/keyboard/GitBook setup: the user can read and navigate
      // while diagrams finish rendering in placeholders.
      await saveToHistory(platform);
      setupTocToggle();
      toolbarManager.setupKeyboardShortcuts();
      await setupResponsiveToc();
      await setupResponsivePanel();

      // GitBook SUMMARY.md discovery runs in the BACKGROUND: it may probe up
      // to 20 directory levels (each a file read round trip), and it must
      // never delay the boot sequence — the panel (plus export menus that
      // read its results) can pop in whenever it finishes. Any failure is
      // logged, never thrown.
      void generateGitbookPanel().catch((error) => {
        console.error('[GitBook] panel generation failed:', error);
      });

      // Wait for render to fully complete (async diagrams) before finishing.
      await renderPromise;
    } finally {
      unveilOnce();
    }
  };

  void (async () => {
    await waitForNextFrame();
    await waitForNextFrame();
    await runInitialRender();
  })();

  window.addEventListener('hashchange', () => {
    if (!window.location.hash) return;
    const anchor = decodeURIComponent(window.location.hash.slice(1)).trim();
    if (anchor) {
      void (async () => {
        try {
          if (viewerAssembler) {
            await viewerAssembler.requestAnchor(anchor);
          }
        } catch (error) {
          logThenPermissionError('hashchange.failed', error, { anchor });
        }
      })();
    }
  });

  // scrolllinechange from markdown-viewer is the single source of truth for host persistence.
  const getCurrentScrollLine = (): number => {
    return markdownViewerAdapter?.captureCurrentLine() ?? lastScrollLine;
  };

  const restorePreviewScrollAfterRender = (line: number | undefined): void => {
    if (line === undefined) {
      logViewerDebug('preview.restore.skip', { reason: 'line-undefined' });
      return;
    }

    let attemptsRemaining = 6;
    const retry = (): void => {
      const currentLine = markdownViewerAdapter?.captureCurrentLine() ?? null;

      if (currentLine !== null && Math.abs(currentLine - line) < 1) {
        logViewerDebug('preview.restore.done', {
          requestedLine: line,
          currentLine,
        });
        return;
      }

      markdownViewerAdapter?.restorePreviewScroll(line);

      if (attemptsRemaining <= 0) {
        logViewerDebug('preview.restore.abort', {
          requestedLine: line,
          currentLine,
        });
        return;
      }

      logViewerDebug('preview.restore.retry', {
        requestedLine: line,
        currentLine,
        attemptsRemaining,
      });
      attemptsRemaining -= 1;
      requestAnimationFrame(retry);
    };

    requestAnimationFrame(retry);
  };

  async function executeViewerCommand<T>(
    scope: string,
    run: () => Promise<T>,
    extra?: Record<string, unknown>,
  ): Promise<T> {
    const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    logViewerDebug('command.start', {
      scope,
      before: getViewerSnapshot(),
      extra,
    });
    showProcessingIndicator();
    try {
      const result = await run();
      const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      logViewerDebug('command.success', {
        scope,
        durationMs: Number((endedAt - startedAt).toFixed(2)),
        after: getViewerSnapshot(),
        extra,
      });
      return result;
    } catch (error) {
      const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
      logViewerDebug('command.error', {
        scope,
        durationMs: Number((endedAt - startedAt).toFixed(2)),
        after: getViewerSnapshot(),
        extra,
      });
      logThenPermissionError(scope, error, extra);
      throw error;
    } finally {
      hideProcessingIndicator();
    }
  }

  async function renderMarkdown(content: string, savedScrollLine = 0, anchor?: string): Promise<void> {
    const restoreLine = typeof savedScrollLine === 'number' && Number.isFinite(savedScrollLine) && savedScrollLine > 0
      ? savedScrollLine
      : undefined;

    try {
      getOrCreateMountedViewerAdapter();
    } catch (error) {
      logThenPermissionError('renderMarkdown.getOrCreate.failed', error, {
        savedScrollLine: restoreLine,
        markdownLength: content.length,
      });
      throw error;
    }

    if (restoreLine !== undefined) {
      lastScrollLine = restoreLine;
    }

    const descriptor = buildViewerDocumentDescriptor(content);
    const persistedState = toViewerPersistedState(await getFileState());
    if (persistedState.tocVisible === undefined) {
      persistedState.tocVisible = resolveDefaultTocVisibility(descriptor.containerMode);
    }
    logViewerDebug('renderMarkdown.request', {
      contentLength: content.length,
      restoreLine,
      anchor,
      descriptor,
      persistedState,
    });
    traceViewer('open.request', {
      format: descriptor.format,
      source: descriptor.sourcePath,
      bytes: content.length,
    });

    if (!viewerAssembler) {
      throw new Error('[Viewer] viewer assembler not initialized');
    }

    await executeViewerCommand(
      'renderMarkdown.failed',
      () => viewerAssembler.openDocument({
        document: descriptor,
        content,
        persistedState,
        targetLine: restoreLine,
        anchor,
      }),
      {
        hasAdapter: Boolean(markdownViewerAdapter),
        resolvedMode: getCurrentResolvedMode(),
      },
    );
  }

  // Setup GitBook navigation handler (navigate without page refresh)
  onGitbookNavigate = async (url: string, content: string, anchor?: string): Promise<void> => {
    try {
      // Panel navigation keeps the page URL unchanged (it stays on the
      // SUMMARY page), so relative image/link URLs inside a chapter would
      // resolve against the SUMMARY directory instead of the chapter's own
      // directory. Absolutize them against the chapter URL so previews keep
      // working for chapters in subdirectories.
      const fileUrl = anchor ? url.split('#')[0] : url;
      const absolutized = absolutizeMarkdownUrls(content, fileUrl);

      // Point the document service at the chapter so relative reads (SVG
      // plugin, DOCX/print flows) resolve against the chapter directory too.
      // Remote chapters need this as much as local ones: without it the document
      // service falls back to the viewer's own URL (an extension page in panel
      // mode), and every relative image read fails.
      if (platform.document && (fileUrl.startsWith('file://') || /^https?:/i.test(fileUrl))) {
        platform.document.setDocumentPath(fileUrl);
      }

      // Update document title from URL or filename
      const filename = fileUrl.split('/').pop()?.replace(/\.md$/, '') || 'Document';
      document.title = filename;

      // Update page content with new markdown
      await renderMarkdown(absolutized, undefined, anchor);

      // Save to browser history
      saveToHistory(platform);
    } catch (error) {
      console.error('[Chrome] GitBook navigation failed:', error);
    }
  };

  /**
   * Handle theme change - use handleThemeSwitchFlow (same as VSCode/Mobile)
   */
  async function handleSetTheme(themeId: string): Promise<void> {
    // Skip if same theme
    if (themeId === currentThemeId) {
      return;
    }

    currentThemeId = themeId;

    try {
      if (viewerAssembler) {
        await viewerAssembler.setTheme(themeId);
      }

      // Theme switch may recreate or rewrite code DOM; refresh line numbers in source/code view.
      applyResolvedModePresentation(getCurrentResolvedMode());
    } catch (error) {
      logThenPermissionError('theme.failed', error, {
        themeId,
        hasAdapter: Boolean(markdownViewerAdapter),
      });
    }
  }

  // Tracks the last locale whose UI text was applied in place, so the message
  // broadcast and the storage event don't both re-apply the same change.
  let lastAppliedUiLocale: string | null = null;

  /**
   * Apply a locale change to the already-mounted viewer UI without reloading.
   * Toolbar tooltips, code-copy button labels and the workspace history
   * controls are re-translated in place; document content is locale-neutral.
   * Reloading was previously used here, but in embed contexts the document
   * arrives via postMessage so a reload blanks the preview.
   */
  async function applyUiLocale(locale: string): Promise<void> {
    if (locale === lastAppliedUiLocale) {
      return;
    }
    try {
      await Localization.setPreferredLocale(locale);
      lastAppliedUiLocale = locale;
      toolbarManager.applyLocale();
      const contentContainer = document.getElementById('markdown-content');
      if (contentContainer) {
        applyCodeBlockCopyLocale(contentContainer, translate);
      }
      const historyBack = document.getElementById('workspace-history-back');
      if (historyBack) {
        const title = Localization.translate('workspace_history_back') || 'Back';
        historyBack.setAttribute('title', title);
        historyBack.setAttribute('aria-label', title);
      }
      const historyForward = document.getElementById('workspace-history-forward');
      if (historyForward) {
        const title = Localization.translate('workspace_history_forward') || 'Forward';
        historyForward.setAttribute('title', title);
        historyForward.setAttribute('aria-label', title);
      }
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to update locale in main script:', error);
    }
  }

  /**
   * Setup message listener for locale/theme/file changes
   */
  function setupMessageListener(): void {
    platform.message.addListener((message: unknown) => {
      if (!message || typeof message !== 'object') {
        return;
      }

      const msg = message as IncomingBroadcastMessage;

      if (msg.type === 'LOCALE_CHANGED') {
        const payload = msg.payload && typeof msg.payload === 'object' ? (msg.payload as Record<string, unknown>) : null;
        const locale = payload && typeof payload.locale === 'string' && payload.locale.length > 0 ? payload.locale : DEFAULT_SETTING_LOCALE;
        void applyUiLocale(locale);
        return;
      }

      if (msg.type === 'SETTING_CHANGED') {
        const payload = msg.payload && typeof msg.payload === 'object' ? (msg.payload as Record<string, unknown>) : null;
        const key = payload?.key as string | undefined;
        const value = payload?.value;
        
        if (key === 'themeId' && typeof value === 'string') {
          void handleSetTheme(value);
        } else if (key === 'swapPanelSide') {
          applyTocPanelSide(Boolean(value));
        } else if (key === 'firstLineIndent') {
          // Regenerate theme CSS to apply new text-indent value
          void loadAndApplyTheme(currentThemeId ?? '');
        } else {
          // Other settings changed - just re-render with scroll preservation
          if (viewerAssembler) {
            const scrollLine = getCurrentScrollLine();
            void (async () => {
              await viewerAssembler.reportCurrentLine(scrollLine);
              await executeViewerCommand(
                'settingsChange.failed',
                () => viewerAssembler.rerender('settings-change'),
                { scrollLine },
              );
            })();
          }
        }
        return;
      }

      // Handle file content changes from background script
      if (msg.type === 'FILE_CHANGED') {
        const payload = msg.payload && typeof msg.payload === 'object' ? (msg.payload as Record<string, unknown>) : null;
        if (payload) {
          const changedUrl = payload.url as string;
          const newContent = payload.content as string;
          
          // Verify it's for the current document
          if (changedUrl === getActiveDocumentUrl() && typeof newContent === 'string') {
            void handleFileChanged(newContent);
          }
        }
        return;
      }

      // Handle auto refresh settings changes
      if (msg.type === 'AUTO_REFRESH_SETTINGS_CHANGED') {
        const payload = msg.payload && typeof msg.payload === 'object' ? (msg.payload as Record<string, unknown>) : null;
        if (payload) {
          const enabled = payload.enabled as boolean;
          if (enabled) {
            void startFileTracking();
          } else {
            stopFileTracking();
          }
        }
        return;
      }
    });

    // Content scripts do not receive runtime.sendMessage broadcasts sent from
    // extension pages (Chrome), so also react to locale changes via storage.
    // This keeps the standalone injected viewer in sync without reloading.
    if (webExtensionApi.storage?.onChanged) {
      webExtensionApi.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local' || !changes.markdownViewerSettings) {
          return;
        }
        const settings = changes.markdownViewerSettings.newValue as { preferredLocale?: string } | undefined;
        const nextLocale = settings?.preferredLocale || DEFAULT_SETTING_LOCALE;
        void applyUiLocale(nextLocale);
      });
    }
  }

  /**
   * Handle file content change (incremental update)
   */
  async function handleFileChanged(newContent: string): Promise<void> {
    try {
      getOrCreateMountedViewerAdapter();
    } catch (error) {
      logThenPermissionError('fileChanged.getOrCreate.failed', error, {
        contentLength: newContent.length,
      });
      throw error;
    }

    liveRawContent = newContent;

    if (!viewerAssembler) {
      throw new Error('[Viewer] viewer assembler not initialized');
    }

    const scrollLine = getCurrentScrollLine();
    await viewerAssembler.reportCurrentLine(scrollLine);
    await executeViewerCommand(
      'fileChanged.failed',
      () => viewerAssembler.updateContent(newContent, scrollLine),
      {
        hasAdapter: Boolean(markdownViewerAdapter),
        resolvedMode: getCurrentResolvedMode(),
      },
    );
  }

  currentViewerMainRuntime = {
    openDocument: (content, runtimeOptions) => {
      return renderMarkdown(content, runtimeOptions?.scrollLine ?? 0, runtimeOptions?.anchor);
    },
    updateContent: (content, targetLine) => handleFileChanged(content.length >= 0 ? content : '').then(async () => {
      if (typeof targetLine === 'number' && Number.isFinite(targetLine) && viewerAssembler) {
        await viewerAssembler.requestTargetLine(targetLine);
      }
    }),
    renderSlidev: (content) => renderSlidevContent(content),
    setTheme: (themeId) => handleSetTheme(themeId),
    requestAnchor: async (anchor) => {
      if (!viewerAssembler) {
        throw new Error('[Viewer] viewer assembler not initialized');
      }
      await viewerAssembler.requestAnchor(anchor);
    },
    setScrollLine: (line) => {
      if (!Number.isFinite(line)) {
        return;
      }
      if (isCodeViewActive()) {
        restoreDirectCodeViewScrollAfterRender(line);
        return;
      }
      markdownViewerAdapter?.restorePreviewScroll(line);
    },
    getCurrentScrollLine: () => getCurrentScrollLine(),
    exportDocument: async (format, exportOptions) => {
      // Same behavior as the standalone preview toolbar's export menu:
      // DOCX / EPUB / HTML / PDF (print) / save raw file.
      const page = document.getElementById('markdown-page') as HTMLElement | null;
      const filename = exportOptions?.filename || getDocumentFilename();
      await exportViewerDocument({
        format,
        markdown: liveRawContent,
        filename,
        title: exportOptions?.title || document.title || filename,
        container: page,
        renderer: pluginRenderer,
        platform,
      });
    },
  };

  /**
   * Whether on-disk file change tracking (auto-refresh) is available.
   *
   * Only the Chrome background implements START_FILE_TRACKING/STOP_FILE_TRACKING;
   * on Firefox the message is unanswered, which turned every local document into
   * a "Failed to start file tracking" warning in the console. Remove this gate
   * once the Firefox background tracks files too.
   */
  function supportsFileTracking(): boolean {
    return platform.platform === 'chrome';
  }

  /**
   * Start file change tracking for current document
   */
  async function startFileTracking(): Promise<void> {
    const activeUrl = getActiveDocumentUrl();
    if (!activeUrl.startsWith('file://')) {
      return; // Only track local files
    }
    if (!supportsFileTracking()) {
      return;
    }

    try {
      await new Promise<void>((resolve, reject) => {
        chrome.runtime.sendMessage(
          {
            id: `start-tracking-${Date.now()}`,
            type: 'START_FILE_TRACKING',
            payload: { url: activeUrl },
          },
          (response) => {
            if (chrome.runtime.lastError) {
              reject(new Error(chrome.runtime.lastError.message));
              return;
            }
            if (response && response.ok) {
              resolve();
            } else {
              reject(new Error(response?.error?.message || 'Failed to start tracking'));
            }
          }
        );
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.warn('[Chrome] Failed to start file tracking:', error);
    }
  }

  /**
   * Stop file change tracking
   */
  function stopFileTracking(): void {
    const activeUrl = getActiveDocumentUrl();
    if (!activeUrl.startsWith('file://')) {
      return;
    }
    if (!supportsFileTracking()) {
      return;
    }

    try {
      chrome.runtime.sendMessage({
        id: `stop-tracking-${Date.now()}`,
        type: 'STOP_FILE_TRACKING',
        payload: { url: activeUrl },
      });
    } catch {
      // Context invalidated after extension reload
    }
  }

  window.addEventListener('beforeunload', () => {
    currentViewerMainRuntime = null;
    mountedViewerRoot = null;
    markdownViewerAdapter?.destroy();
    markdownViewerAdapter = null;
  });

  // Setup message listener for theme/locale/file changes
  setupMessageListener();

  /**
   * In-page navigation for markdown links inside the rendered content.
   *
   * Links in chapters are absolutized against the chapter URL during gitbook
   * navigation, so clicking one natively would navigate the whole page
   * (a janky full reload). Intercept markdown-file links and re-render in
   * place — exactly like the SUMMARY panel — keeping the page URL stable.
   * Anchor-only links, external protocols and the panel's own links keep
   * their existing behavior.
   */
  document.addEventListener('click', (event) => {
    // The workspace embed viewer handles links itself (WORKSPACE_NAVIGATE).
    if (window.parent !== window) {
      return;
    }

    const target = event.target as HTMLElement | null;
    const anchor = target?.closest?.('a');
    if (!anchor || anchor.target === '_blank') {
      return;
    }

    const rawHref = anchor.getAttribute('href');
    if (!rawHref || rawHref.startsWith('#')) {
      return;
    }
    // Panel links already navigate in place via their own handler.
    if (anchor.closest('#gitbook-panel')) {
      return;
    }

    let targetUrl: string;
    try {
      targetUrl = new URL(rawHref, window.location.href).href;
    } catch {
      return;
    }

    const pathname = stripUrlQueryAndHash(targetUrl).toLowerCase();
    const isMarkdownLink = pathname.endsWith('.md') || pathname.endsWith('.markdown');
    // Intercept same-origin markdown links only (file:// pages count as one
    // origin); external sites keep the browser's native navigation.
    let sameOrigin = false;
    try {
      const current = new URL(window.location.href);
      const target = new URL(targetUrl);
      sameOrigin = target.protocol === current.protocol && target.host === current.host;
    } catch {
      sameOrigin = false;
    }
    if (!isMarkdownLink || !sameOrigin) {
      return;
    }

    event.preventDefault();
    const hashIndex = targetUrl.indexOf('#');
    const anchorId = hashIndex >= 0 ? decodeURIComponent(targetUrl.slice(hashIndex + 1)) : undefined;

    void (async () => {
      try {
        let content: string | null = null;
        if (targetUrl.startsWith('file://') && platform.document) {
          try {
            content = await platform.document.readFile(targetUrl);
          } catch (error) {
            void error;
          }
        }
        if (content === null && /^https?:/i.test(targetUrl)) {
          const response = await fetch(targetUrl);
          if (response.ok) {
            content = await response.text();
          }
        }
        if (content === null) {
          throw new Error('Failed to read linked document');
        }
        if (onGitbookNavigate) {
          await onGitbookNavigate(targetUrl, content, anchorId);
        } else {
          await renderMarkdown(content, undefined, anchorId);
        }
      } catch (error) {
        // Never leave the click unanswered: fall back to the browser's own
        // navigation (which also lets the content script re-render the file).
        console.warn('[Viewer] In-page link navigation failed, opening directly:', targetUrl, error);
        window.location.assign(targetUrl);
      }
    })();
  });

  // Setup image context menu (shared cross-platform)
  const contentContainer = document.getElementById('markdown-content');
  if (contentContainer) {
    setupImageContextMenu({
      container: contentContainer,
      onDownload: ({ filename, data, mimeType }) => {
        void deliverFile({ filename, mimeType, content: data, encoding: 'base64' });
      },
      translate: (key) => Localization.translate(key),
    });

    // Setup table context menu for copy/Excel export (shared cross-platform)
    setupTableContextMenu({
      container: contentContainer,
      onDownload: ({ filename, data, mimeType }) => {
        void deliverFile({ filename, mimeType, content: data, encoding: 'base64' });
      },
      translate: (key) => Localization.translate(key),
    });

    // Setup diagram lightbox for click-to-zoom (shared cross-platform)
    setupDiagramLightbox({
      container: contentContainer,
      translate: (key) => Localization.translate(key),
    });

    setupCodeBlockCopy({
      container: contentContainer,
      translate: (key) => Localization.translate(key),
    });
  }

  // Start file tracking for local files
  if (getActiveDocumentUrl().startsWith('file://') && !document.documentElement.dataset.viewerFilename) {
    void startFileTracking();

    // Stop tracking when page unloads
    window.addEventListener('beforeunload', () => {
      stopFileTracking();
    });
  }
}

/**
 * Initialize and start the viewer
 * Call this after the shared viewer base initialization completes
 */
export function startViewer(options: ViewerMainOptions): Promise<void> {
  return initializeViewerMain(options);
}
