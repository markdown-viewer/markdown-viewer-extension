/**
 * VS Code Webview Entry Point
 * 
 * Main entry point for the webview that renders Markdown content.
 * This runs inside the VS Code webview and uses the platform abstraction.
 * 
 * Shares core rendering logic with Chrome and Mobile platforms.
 */

import type { PlatformAPI, PlatformBridgeAPI } from '../../../src/types';
import type { RendererService } from '../../../src/services';
import type { AsyncTaskManager, FrontmatterDisplay, HeadingInfo } from '../../../src/core/markdown-processor';
import { wrapFileContent } from '../../../src/utils/file-wrapper';
import type { ScrollSyncController } from '../../../src/core/line-based-scroll';
import type { EmojiStyle } from '../../../src/types/docx.js';
// Shared modules (same as Chrome/Mobile)
import Localization from '../../../src/utils/localization';
import themeManager, { type FontConfigFile, type ThemeRegistry } from '../../../src/utils/theme-manager';
import { loadAndApplyTheme } from '../../../src/utils/theme-to-css';
import { initSlidevViewer } from '../../../src/slidev/slidev-viewer';
import {
  resolveTocPresentation,
  type ViewerContainerMode,
  type ViewerLayoutMode,
} from '../../../src/core/viewer/viewer-session-contract';
import { normalizeSetting, DEFAULT_SETTINGS } from '../../../src/config/settings.generated';
import { LAYOUT_MAX_WIDTHS } from '../../../src/ui/layout-presets';
import {
  renderSourceView,
  setSourceViewActive,
  clearSourceView,
  SOURCE_VIEW_ID,
} from '../../../src/core/viewer/source-view';
import { getCodeFenceLanguageForPath } from '../../../src/utils/code-preview';
import { getFileType } from '../../../src/utils/file-wrapper';
import { isYamlFilePath } from '../../../src/utils/openapi';

// Shared utilities from viewer-host
import {
  createViewerScrollSync,
  createPluginRenderer,
  handleThemeSwitchFlow,
  exportDocxFlow,
  exportEpubFlow,
  exportHtmlFlow,
} from '../../../src/core/viewer/viewer-host';
import { createPanelViewer, type PanelViewerController } from '../../../src/core/viewer/panel-viewer';

// VSCode-specific UI components
import { createSettingsPanel, type SettingsPanel, type ThemeOption, type LocaleOption } from './settings-panel';
import { createSearchPanel, type SearchPanel, type HighlightMatch, type SearchOptions } from './search-panel';
import { createTocPanel, type TocPanel } from '../../../src/ui/toc-panel';
import { setupImageContextMenu, type ImageContextMenuOptions } from '../../../src/ui/image-context-menu';
import { setupTableContextMenu } from '../../../src/ui/table-context-menu';
import { setupDiagramLightbox } from '../../../src/ui/diagram-lightbox';
import { setupCodeBlockCopy } from '../../../src/ui/code-block-copy';
import { createExportMenu, type ExportMenu } from '../../../src/ui/export-menu';
import { printElement } from '../../../src/ui/print-utils';
import { isExternalUrl, splitPathAndFragment } from '../../../src/utils/document-url';

// Declare global types for VSCode-specific variables
declare global {
  var VSCODE_WEBVIEW_BASE_URI: string;
  var VSCODE_NONCE: string;
  var VSCODE_CONFIG: Record<string, unknown>;
  var VSCODE_THEME_BOOTSTRAP: {
    fontConfig?: FontConfigFile | null;
    registry?: ThemeRegistry | null;
  };
}

// Make platform globally available (required by loadAndApplyTheme)
type PanelPlatform = PlatformAPI & { renderer: RendererService };
let platform: PanelPlatform;
let bridge: PlatformBridgeAPI;
let setHostLine: ((key: string, line: number) => void) | undefined;

// ============================================================================
// Global State (same pattern as Mobile)
// ============================================================================

interface CurrentDocumentState {
  sourceContent: string;
  renderedMarkdown: string;
  filename: string;
  documentKey: string;
  baseUri: string;
}

const currentDocument: CurrentDocumentState = {
  sourceContent: '',
  renderedMarkdown: '',
  filename: '',
  documentKey: '',
  baseUri: '',
};

let currentThemeId = 'default';
let currentZoomLevel = 1;
let currentLayoutMode: ViewerLayoutMode = 'normal';
let sourceModeActive = false;
let isSlidevMode = false;  // Whether currently showing a Slidev presentation
let panelViewer: PanelViewerController | null = null;

// Render queue for serializing updates (prevents concurrent update bugs)
let renderQueue: Promise<void> = Promise.resolve();

// UI components
let settingsPanel: SettingsPanel | null = null;
let searchPanel: SearchPanel | null = null;
let tocPanel: TocPanel | null = null;
let tocContainerEl: HTMLElement | null = null;
let tocDockBreakpoint = 1080;
let dockedTocOpen = false;
let currentHeadings: HeadingInfo[] = [];
let currentActiveHeadingId: string | null = null;
let exportMenu: ExportMenu | null = null;
let currentHighlights: Map<HTMLElement, HTMLElement> = new Map(); // Original element → wrapper
const VIEWER_CONTAINER_MODE: ViewerContainerMode = 'panel';

// Create plugin renderer using shared utility
let pluginRenderer: ReturnType<typeof createPluginRenderer>;
let afterDocumentRender: (() => Promise<void>) | undefined;
let onTocVisibilityChange: ((visible: boolean, docked: boolean) => void) | undefined;
let onSourceModeChange: ((enabled: boolean) => void) | undefined;
let onLayoutModeChange: ((mode: ViewerLayoutMode) => void) | undefined;
let settingsThemesLoaded = false;
let settingsThemesLoading: Promise<void> | null = null;
let settingsLocalesLoaded = false;

// ============================================================================
// Initialization (similar to Mobile)
// ============================================================================

export async function initializePanel(api: PanelPlatform, host: PlatformBridgeAPI, options: {
  init: () => Promise<void>;
  afterDocumentRender?: () => Promise<void>;
  onDownload?: ImageContextMenuOptions['onDownload'];
  setHostLine?: (key: string, line: number) => void;
  deferSettingsWarmup?: boolean;
  initialThemeId?: string;
  tocContainer?: HTMLElement | null;
  tocDockBreakpoint?: number;
  onTocVisibilityChange?: (visible: boolean, docked: boolean) => void;
  onSourceModeChange?: (enabled: boolean) => void;
  onLayoutModeChange?: (mode: ViewerLayoutMode) => void;
}): Promise<void> {
  globalThis.platform = platform = api;
  bridge = host;
  setHostLine = options.setHostLine;
  afterDocumentRender = options.afterDocumentRender;
  tocContainerEl = options.tocContainer ?? null;
  tocDockBreakpoint = options.tocDockBreakpoint ?? 1080;
  onTocVisibilityChange = options.onTocVisibilityChange;
  onSourceModeChange = options.onSourceModeChange;
  onLayoutModeChange = options.onLayoutModeChange;
  pluginRenderer = createPluginRenderer(platform);
  initScrollSyncController();

  // Listen for messages from extension host FIRST - before any async operations
  // This ensures we don't miss early messages like SYNC_HOST_NAVIGATION
  bridge.addListener((message) => {
    handleExtensionMessage(message as ExtensionMessage);
  });

  await options.init();

  const bootstrap = window.VSCODE_THEME_BOOTSTRAP;
  if (bootstrap?.fontConfig && bootstrap?.registry) {
    themeManager.initializeWithData(bootstrap.fontConfig, null, bootstrap.registry);
  }

  // Initialize localization (shared with Chrome/Mobile)
  await Localization.init();

  // Load saved theme using shared themeManager (same as Chrome), unless caller supplied an initial override
  // (e.g. per-preview temporary theme) to avoid loading and applying two themes on cold start.
  // Must be done BEFORE initializeUI() so settingsPanel gets the correct initial theme.
  currentThemeId = options.initialThemeId || await themeManager.loadSelectedTheme();

  // Initialize toolbar and settings panel (after theme is loaded)
  initializeUI(options.onDownload);

  // Shared panel viewer: the document state machine over the unified
  // renderMarkdownFlow (same controller as <markdown-viewer> elements and
  // Obsidian). Slidev files are taken over by the hooks below; scroll
  // persistence is handled by the external createViewerScrollSync.
  const contentContainer = document.getElementById('markdown-content');
  if (contentContainer) {
    panelViewer = createPanelViewer({
      container: contentContainer,
      platform,
      renderer: pluginRenderer,
      translate: (key, subs) => Localization.translate(key, subs),
      persistScroll: false,
      scrollController: scrollSyncController,
      deferAsyncRenderUntilFirstPaint: window.VSCODE_CONFIG?.deferAsyncRenderUntilFirstPaint === true,
      onHeadings: (headings) => {
        currentHeadings = headings as HeadingInfo[];
        tocPanel?.setHeadings(currentHeadings);
        renderDockedToc();
        updateActiveTocHeading();
        bridge.postMessage('HEADINGS_UPDATED', headings);
      },
      onProgress: (completed, total) => {
        bridge.postMessage('RENDER_PROGRESS', { completed, total });
      },
      applyTheme: (themeId) => loadAndApplyTheme(themeId),
      saveTheme: (themeId) => themeManager.saveSelectedTheme(themeId),
      isSlidevFile: (filename) => filename.toLowerCase().endsWith('.slides.md'),
      onSlidevFile: handleSlidevFile,
    });
  }

  // Pre-initialize render iframe in background to reduce first diagram/html render latency
  platform.renderer.ensureReady().catch((error: Error) => {
    console.warn('[VSCode Webview] Render frame pre-init failed:', error?.message, error?.stack);
  });

  // Load and apply initial theme (all theme logic is in loadAndApplyTheme)
  try {
    await loadAndApplyTheme(currentThemeId);
  } catch (error) {
    console.warn('[VSCode Webview] Failed to load theme, using defaults:', error);
  }

  // Notify extension that webview is ready
  bridge.postMessage('READY', {});

  if (!options.deferSettingsWarmup) {
    void warmSettingsPanelData();
  }
}

async function warmSettingsPanelData(): Promise<void> {
  try {
    await Promise.all([
      loadThemesForSettings(),
      loadLocalesForSettings(),
      loadCacheStats(),
    ]);
  } catch {
  }
}

// ============================================================================
// Message Handlers (similar to Mobile)
// ============================================================================

interface ExtensionMessage {
  type?: string;
  payload?: unknown;
}

interface UpdateContentPayload {
  content: string;
  filename?: string;
  documentKey?: string;
  documentBaseUri?: string;
  forceRender?: boolean;
  scrollLine?: number;
}

interface OpenDocumentPayload {
  content: string;
  filename?: string;
  documentKey?: string;
  documentBaseUri?: string;
  forceRender?: boolean;
  scrollLine?: number;
}

interface SetThemePayload {
  themeId: string;
}

interface SetZoomPayload {
  zoom: number;
}

interface SyncHostNavigationPayload {
  line: number;
}

function hasCurrentDocument(): boolean {
  return currentDocument.filename.length > 0
    || currentDocument.documentKey.length > 0
    || currentDocument.sourceContent.length > 0;
}

function getCurrentDocumentPayload(overrides: {
  forceRender?: boolean;
  scrollLine?: number;
} = {}): UpdateContentPayload {
  return {
    content: currentDocument.sourceContent,
    filename: currentDocument.filename,
    documentKey: currentDocument.documentKey,
    documentBaseUri: currentDocument.baseUri || undefined,
    ...overrides,
  };
}

async function rerenderCurrentDocument(overrides: {
  forceRender?: boolean;
  scrollLine?: number;
} = {}): Promise<void> {
  if (!hasCurrentDocument()) {
    return;
  }

  await handleUpdateContent(getCurrentDocumentPayload(overrides));
}

function getCurrentScrollLine(): number {
  if (sourceModeActive) {
    const wrapper = document.getElementById('markdown-wrapper');
    const sourceRoot = document.getElementById(SOURCE_VIEW_ID);
    if (wrapper && sourceRoot) {
      const lines = sourceRoot.querySelectorAll<HTMLElement>('.mv-source-line');
      if (lines.length > 0) {
        const wrapperRect = wrapper.getBoundingClientRect();
        let current = 0;
        for (const el of lines) {
          const top = el.getBoundingClientRect().top - wrapperRect.top;
          if (top <= 16) {
            const n = Number(el.dataset.lineNumber);
            if (!Number.isNaN(n) && n > 0) current = n - 1;
          } else {
            break;
          }
        }
        return current;
      }
    }
  }
  return scrollSyncController?.getCurrentLine() ?? 0;
}

async function rerenderCurrentDocumentPreservingScroll(): Promise<void> {
  await rerenderCurrentDocument({ forceRender: true, scrollLine: getCurrentScrollLine() });
}

function handleExtensionMessage(message: ExtensionMessage): void {
  const { type, payload } = message;

  switch (type) {
    case 'UPDATE_CONTENT':
      // Serialize updates to prevent concurrent modification bugs
      // When multiple updates arrive rapidly (e.g., AI editing), they must be processed sequentially
      // to ensure DOM and MarkdownDocument state remain consistent
      renderQueue = renderQueue.then(() => handleUpdateContent(payload as UpdateContentPayload));
      break;

    case 'OPEN_DOCUMENT':
      renderQueue = renderQueue.then(() => handleOpenDocument(payload as OpenDocumentPayload));
      break;

    case 'EXPORT_DOCX':
      handleExportDocx();
      break;

    case 'OPEN_EXPORT_MENU':
      handleOpenExportMenu();
      break;

    case 'PRINT':
      handlePrint();
      break;

    case 'SET_ZOOM':
      handleSetZoom(payload as SetZoomPayload);
      break;

    case 'OPEN_SETTINGS':
      handleOpenSettings();
      break;

    case 'OPEN_SEARCH':
      handleOpenSearch();
      break;

    case 'SYNC_HOST_NAVIGATION':
      handleSyncHostNavigation(payload as SyncHostNavigationPayload);
      break;

    default:
      // Ignore unknown messages or responses
      break;
  }
}

// ============================================================================
// Content Handling (same logic as Mobile)
// ============================================================================

async function handleUpdateContent(payload: UpdateContentPayload): Promise<void> {
  await handleDocumentUpdate(payload, false);
}

async function handleOpenDocument(payload: OpenDocumentPayload): Promise<void> {
  await handleDocumentUpdate(payload, true);
}

async function handleDocumentUpdate(
  payload: UpdateContentPayload | OpenDocumentPayload,
  forceOpenDocument: boolean,
): Promise<void> {
  const { content, filename, documentBaseUri, forceRender, scrollLine } = payload;
  const container = document.getElementById('markdown-content');

  if (!container) {
    console.error('[VSCode Webview] Content container not found');
    return;
  }

  // Store document base URI for resolving relative paths
  if (typeof documentBaseUri === 'string') {
    currentDocument.baseUri = documentBaseUri;
  }

  // Check if file changed
  const prevDocumentKey = currentDocument.documentKey;
  const newFilename = filename || 'document.md';
  const newDocumentKey = payload.documentKey || newFilename;

  currentDocument.sourceContent = content;
  currentDocument.filename = newFilename;
  currentDocument.documentKey = newDocumentKey;

  if (!content && !filename) {
    clearSourceView();
  }

  // Exit inline source view when switching to a different document; preserve it on live updates of the same document.
  if (forceOpenDocument && prevDocumentKey && newDocumentKey !== prevDocumentKey && sourceModeActive) {
    sourceModeActive = false;
    setSourceViewActive(false);
    onSourceModeChange?.(false);
  }
  const restoreSourceAfterUpdate = sourceModeActive;
  const savedSourceScrollTop = restoreSourceAfterUpdate
    ? (document.getElementById('markdown-wrapper')?.scrollTop ?? 0)
    : 0;

  // Restore normal layout if switching from slidev mode (preserve host CSS variables!)
  if (isSlidevMode) {
    isSlidevMode = false;
    const slidevContainer = document.getElementById('slidev-container');
    if (slidevContainer) slidevContainer.remove();
    const wrapper = document.getElementById('markdown-wrapper');
    if (wrapper) wrapper.style.display = '';
    const contentArea = document.getElementById('vscode-content');
    if (contentArea) contentArea.style.display = '';
    const root = document.getElementById('vscode-root');
    if (root) root.style.cssText = '';
    for (const el of [document.documentElement, document.body]) {
      el.style.removeProperty('margin');
      el.style.removeProperty('padding');
      el.style.removeProperty('width');
      el.style.removeProperty('height');
      el.style.removeProperty('overflow');
    }
  }

  // Keep the wrapped copy for export flows (the panel viewer wraps the same
  // content internally when rendering).
  currentDocument.renderedMarkdown = wrapFileContent(content, newFilename);

  // Render through the shared panel viewer (document state machine +
  // wrapFileContent + renderMarkdownFlow). Slidev files are taken over by
  // the isSlidevFile/onSlidevFile hooks below.
  if (!panelViewer) {
    console.error('[VSCode Webview] panel viewer not initialized');
    return;
  }
  const updateOptions = {
    documentKey: newDocumentKey,
    scrollLine,
    forceRender: forceRender ?? false,
    documentBaseUri,
  };
  if (forceOpenDocument) {
    await panelViewer.openDocument(content, newFilename, updateOptions);
  } else {
    await panelViewer.updateContent(content, newFilename, updateOptions);
  }
  if (restoreSourceAfterUpdate) {
    renderInlineSourceSurface();
    const wrapper = document.getElementById('markdown-wrapper');
    if (wrapper) wrapper.scrollTop = savedSourceScrollTop;
  }
  await afterDocumentRender?.();
}

/**
 * Slidev hook: .slides.md files render as presentations instead of markdown.
 * Called by the shared panel viewer via isSlidevFile/onSlidevFile.
 */
async function handleSlidevFile(_filename: string, content: string): Promise<boolean> {
  try {
    isSlidevMode = true;
    currentHeadings = [];
    tocPanel?.setHeadings([]);
    renderDockedToc();

    // Hide normal markdown wrapper and content container,
    // use vscode-root directly as the slidev viewport
    const wrapper = document.getElementById('markdown-wrapper');
    if (wrapper) wrapper.style.display = 'none';
    const contentArea = document.getElementById('vscode-content');
    if (contentArea) contentArea.style.display = 'none';

    const root = document.getElementById('vscode-root')!;
    root.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';
    for (const el of [document.documentElement, document.body]) {
      el.style.margin = '0';
      el.style.padding = '0';
      el.style.width = '100%';
      el.style.height = '100%';
      el.style.overflow = 'hidden';
    }

    // Reuse or create a slidev container
    let slidevContainer = document.getElementById('slidev-container');
    if (!slidevContainer) {
      slidevContainer = document.createElement('div');
      slidevContainer.id = 'slidev-container';
      slidevContainer.style.cssText = 'width:100%;height:100%';
      root.appendChild(slidevContainer);
    }

    const nonce = window.VSCODE_NONCE;

    // Cache theme bundles for reuse between getThemeCode and onThemeReady
    let themeBundles: Record<string, { code: string; fonts: Record<string, string>; fontUrl?: string; colorSchema?: string }> | null = null;
    async function fetchBundles() {
      if (!themeBundles) {
        const json = await platform.resource.fetch('slidev-theme-bundles.json').catch(() => null);
        if (json) themeBundles = JSON.parse(json);
      }
      return themeBundles;
    }

    const SLIDEV_TIMEOUT_MS = 15000;
    await Promise.race([
      initSlidevViewer({
        rawContent: content,
        container: slidevContainer,
        mode: 'list',
        renderDiagram: (type, code) =>
          platform.renderer.render(type, code).then((r) => ({
            base64: r.base64!,
            width: r.width,
            height: r.height,
          })),
        onThemeReady: async (name) => {
          const bundles = await fetchBundles();
          const entry = bundles?.[name];
          if (entry?.fonts) {
            platform.renderer.setThemeConfig({
              ...platform.renderer.getThemeConfig(),
              fontFamily: entry.fonts.sans || entry.fonts.serif || undefined,
              fontUrl: entry.fontUrl,
              colorSchema: entry.colorSchema as 'light' | 'dark' | 'both' | undefined,
            });
          }
        },
        getShellHtml: async () => {
          const html = await platform.resource.fetch('slidev-shell-inline.html');
          return html.replaceAll('__SLIDEV_NONCE__', nonce);
        },
        getThemeCode: async (name) => {
          const bundles = await fetchBundles();
          return bundles?.[name]?.code;
        },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Slidev init timed out after ${SLIDEV_TIMEOUT_MS}ms`)), SLIDEV_TIMEOUT_MS)
      ),
    ]);
    return true;
  } catch (err) {
    console.error('[Slidev] Failed to initialize:', err);
    // Restore normal layout and fall through to regular markdown rendering
    isSlidevMode = false;
    const wrapper = document.getElementById('markdown-wrapper');
    if (wrapper) wrapper.style.display = '';
    const contentArea = document.getElementById('vscode-content');
    if (contentArea) contentArea.style.display = '';
    const root = document.getElementById('vscode-root');
    if (root) root.style.cssText = '';
    for (const el of [document.documentElement, document.body]) {
      el.style.removeProperty('margin');
      el.style.removeProperty('padding');
      el.style.removeProperty('width');
      el.style.removeProperty('height');
      el.style.removeProperty('overflow');
    }
    const sc = document.getElementById('slidev-container');
    if (sc) sc.remove();
    return false;
  }
}

function isTocDockedViewport(): boolean {
  return Boolean(tocContainerEl && window.innerWidth >= tocDockBreakpoint);
}

function syncDockedTocActive(activeId: string | null): void {
  if (!tocContainerEl) return;
  tocContainerEl.querySelectorAll<HTMLButtonElement>('.docu-toc-link').forEach((link) => {
    const isActive = activeId !== null && link.dataset.headingId === activeId;
    link.classList.toggle('active', isActive);
    if (isActive && !tocContainerEl!.hidden) {
      link.scrollIntoView({ block: 'nearest' });
    }
  });
}

function renderDockedToc(): void {
  if (!tocContainerEl) return;
  const header = document.createElement('div');
  header.className = 'docu-toc-header';

  const title = document.createElement('span');
  title.className = 'docu-toc-title';
  title.textContent = Localization.translate('toc') || 'Table of Contents';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'docu-toc-close';
  closeBtn.textContent = '×';
  const closeLabel = Localization.translate('close') || 'Close';
  closeBtn.title = closeLabel;
  closeBtn.setAttribute('aria-label', closeLabel);
  closeBtn.addEventListener('click', () => setTocVisible(false));

  header.append(title, closeBtn);

  const body = document.createElement('div');
  body.className = 'docu-toc-body';

  if (currentHeadings.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'docu-toc-empty';
    empty.textContent = 'No headings';
    body.appendChild(empty);
  } else {
    const ul = document.createElement('ul');
    ul.className = 'docu-toc-list';
    for (const heading of currentHeadings) {
      const li = document.createElement('li');
      li.className = 'docu-toc-item';
      li.style.setProperty('--toc-indent', `${Math.max(0, heading.level - 1) * 10}px`);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'docu-toc-link';
      btn.dataset.headingId = heading.id;
      btn.textContent = heading.text || heading.id;
      btn.title = heading.text || heading.id;
      if (currentActiveHeadingId === heading.id) {
        btn.classList.add('active');
      }
      btn.addEventListener('click', () => {
        scrollToHeadingById(heading.id);
      });

      li.appendChild(btn);
      ul.appendChild(li);
    }
    body.appendChild(ul);
  }

  tocContainerEl.replaceChildren(header, body);
  syncDockedTocActive(currentActiveHeadingId);
}

function setTocVisible(visible: boolean): void {
  if (isTocDockedViewport()) {
    dockedTocOpen = visible;
    tocPanel?.hide();
    if (tocContainerEl) {
      tocContainerEl.hidden = !visible;
      if (visible) {
        renderDockedToc();
        updateActiveTocHeading();
      }
    }
    onTocVisibilityChange?.(visible, true);
    return;
  }

  if (tocContainerEl) {
    tocContainerEl.hidden = true;
  }
  if (visible) {
    tocPanel?.show();
  } else {
    tocPanel?.hide();
  }
  onTocVisibilityChange?.(Boolean(tocPanel?.isVisible()), false);
}

function toggleToc(): void {
  if (isTocDockedViewport()) {
    setTocVisible(!dockedTocOpen);
  } else {
    setTocVisible(!tocPanel?.isVisible());
  }
}

function isTocVisible(): boolean {
  return isTocDockedViewport() ? dockedTocOpen : Boolean(tocPanel?.isVisible());
}

function syncTocViewportMode(): void {
  if (!tocContainerEl) return;
  if (isTocDockedViewport()) {
    if (tocPanel?.isVisible()) {
      dockedTocOpen = true;
      tocPanel.hide();
    }
    tocContainerEl.hidden = !dockedTocOpen;
    if (dockedTocOpen) {
      renderDockedToc();
      updateActiveTocHeading();
    }
    onTocVisibilityChange?.(dockedTocOpen, true);
  } else {
    tocContainerEl.hidden = true;
    onTocVisibilityChange?.(Boolean(tocPanel?.isVisible()), false);
  }
}

function applyLayoutMode(mode: ViewerLayoutMode): void {
  const valid: ViewerLayoutMode = mode === 'narrow' || mode === 'fullscreen' ? mode : 'normal';
  currentLayoutMode = valid;
  document.body.dataset.layoutMode = valid;
  const page = document.getElementById('markdown-page') as HTMLElement | null;
  if (page) {
    const maxWidth = LAYOUT_MAX_WIDTHS[valid] || LAYOUT_MAX_WIDTHS.normal;
    if (valid === 'fullscreen') {
      page.style.setProperty('max-width', '100%', 'important');
      page.style.setProperty('margin-left', '0', 'important');
      page.style.setProperty('margin-right', '0', 'important');
    } else {
      page.style.setProperty('max-width', maxWidth, 'important');
      page.style.setProperty('margin-left', 'auto', 'important');
      page.style.setProperty('margin-right', 'auto', 'important');
    }
  }
  onLayoutModeChange?.(valid);
}

function detectSourceLanguage(filename: string): string {
  const codeLang = getCodeFenceLanguageForPath(filename);
  if (codeLang) return codeLang;
  if (isYamlFilePath(filename)) return 'yaml';
  const lower = (filename || '').toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown') || lower.endsWith('.mdx')) return 'markdown';
  if (
    lower.endsWith('.json') || lower.endsWith('.canvas') || lower.endsWith('.vega')
    || lower.endsWith('.vl') || lower.endsWith('.vega-lite') || lower.endsWith('.echarts')
  ) {
    return 'json';
  }
  if (lower.endsWith('.svg') || lower.endsWith('.drawio') || lower.endsWith('.xml')) return 'xml';
  const ft = getFileType(filename);
  return ft === 'markdown' ? 'markdown' : ft;
}

function renderInlineSourceSurface(): void {
  renderSourceView({
    content: currentDocument.sourceContent,
    language: detectSourceLanguage(currentDocument.filename),
  });
  setSourceViewActive(true);
  const srcEl = document.getElementById(SOURCE_VIEW_ID) as HTMLElement | null;
  if (srcEl) {
    srcEl.style.zoom = currentZoomLevel === 1 ? '' : String(currentZoomLevel);
  }
}

function setSourceMode(enabled: boolean): void {
  if (enabled && !hasCurrentDocument()) {
    return;
  }
  if (sourceModeActive === enabled) {
    if (enabled) renderInlineSourceSurface();
    return;
  }

  const savedLine0 = getCurrentScrollLine();
  sourceModeActive = enabled;

  if (enabled) {
    if (isSlidevMode) {
      const slidevContainer = document.getElementById('slidev-container');
      if (slidevContainer) slidevContainer.style.display = 'none';
      const contentArea = document.getElementById('vscode-content');
      if (contentArea) contentArea.style.display = '';
      const wrapper = document.getElementById('markdown-wrapper');
      if (wrapper) wrapper.style.display = '';
    }
    renderInlineSourceSurface();
    requestAnimationFrame(() => {
      scrollToLineImpl(Math.max(1, Math.round(savedLine0) + 1));
    });
  } else {
    setSourceViewActive(false);
    if (isSlidevMode) {
      const wrapper = document.getElementById('markdown-wrapper');
      if (wrapper) wrapper.style.display = 'none';
      const contentArea = document.getElementById('vscode-content');
      if (contentArea) contentArea.style.display = 'none';
      const slidevContainer = document.getElementById('slidev-container');
      if (slidevContainer) slidevContainer.style.display = '';
    } else {
      requestAnimationFrame(() => {
        if (savedLine0 > 0 && scrollSyncController) {
          scrollSyncController.setTargetLine(savedLine0);
        } else {
          const wrapper = document.getElementById('markdown-wrapper');
          wrapper?.scrollTo({ top: 0, behavior: 'auto' });
        }
        updateActiveTocHeading();
      });
    }
  }

  onSourceModeChange?.(sourceModeActive);
}

function updateActiveTocHeading(): void {
  const contentDiv = document.getElementById('markdown-content');
  const wrapper = document.getElementById('markdown-wrapper');
  if (!contentDiv || !wrapper) {
    currentActiveHeadingId = null;
    tocPanel?.setActiveHeading(null);
    syncDockedTocActive(null);
    return;
  }

  const headings = contentDiv.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6');
  if (headings.length === 0) {
    currentActiveHeadingId = null;
    tocPanel?.setActiveHeading(null);
    syncDockedTocActive(null);
    return;
  }

  const scrollTop = wrapper.scrollTop;
  const wrapperRect = wrapper.getBoundingClientRect();
  let activeId: string | null = null;

  for (const heading of headings) {
    const top = heading.getBoundingClientRect().top - wrapperRect.top + scrollTop;
    if (top <= scrollTop + 16) {
      activeId = heading.id || null;
    } else {
      break;
    }
  }

  if (!activeId && headings[0]) {
    activeId = headings[0].id || null;
  }

  currentActiveHeadingId = activeId;
  tocPanel?.setActiveHeading(activeId);
  syncDockedTocActive(activeId);
}

function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, '')
    .replace(/\s+/g, '-');
}

function findHeadingElement(fragment: string): HTMLElement | null {
  const raw = fragment.replace(/^#/, '').trim();
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }

  const direct = document.getElementById(decoded) || document.getElementById(raw);
  if (direct) return direct;

  const contentDiv = document.getElementById('markdown-content');
  if (!contentDiv) return null;

  const targetLower = decoded.toLowerCase();
  const targetSlug = slugifyHeading(decoded);

  const named = contentDiv.querySelectorAll<HTMLElement>('[id], a[name]');
  for (const el of named) {
    const id = (el.id || el.getAttribute('name') || '').trim();
    if (!id) continue;
    if (id.toLowerCase() === targetLower || slugifyHeading(id) === targetSlug) {
      return el;
    }
  }

  const headings = contentDiv.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6');
  for (const h of headings) {
    const text = (h.textContent || '').replace(/^#/, '').trim();
    if (slugifyHeading(text) === targetSlug) {
      return h;
    }
  }

  return null;
}

function scrollToHeadingById(headingId: string): boolean {
  const wrapper = document.getElementById('markdown-wrapper') as HTMLElement | null;
  const target = findHeadingElement(headingId);
  if (!wrapper || !target) {
    return false;
  }

  const wrapperRect = wrapper.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  const targetTop = targetRect.top - wrapperRect.top + wrapper.scrollTop - 12;
  wrapper.scrollTo({
    top: Math.max(0, targetTop),
    behavior: 'auto'
  });
  updateActiveTocHeading();
  return true;
}

function scrollToHeadingImpl(fragment: string): boolean {
  if (sourceModeActive) {
    setSourceMode(false);
  }
  const hit = scrollToHeadingById(fragment);
  if (!hit) {
    requestAnimationFrame(() => {
      if (!scrollToHeadingById(fragment)) {
        window.setTimeout(() => { scrollToHeadingById(fragment); }, 120);
      }
    });
  }
  return hit;
}

function scrollToLineImpl(line: number): void {
  const safeLine = Number.isFinite(line) ? Math.max(0, line) : 0;
  const wrapper = document.getElementById('markdown-wrapper') as HTMLElement | null;
  if (!wrapper) return;

  if (sourceModeActive) {
    const targetNum = Math.max(1, Math.round(safeLine));
    const sourceRoot = document.getElementById(SOURCE_VIEW_ID);
    const lineEl = sourceRoot?.querySelector<HTMLElement>(`.mv-source-line[data-line-number="${targetNum}"]`)
      ?? sourceRoot?.querySelector<HTMLElement>('.mv-source-line:last-child');
    if (lineEl) {
      const wRect = wrapper.getBoundingClientRect();
      const eRect = lineEl.getBoundingClientRect();
      wrapper.scrollTo({ top: Math.max(0, eRect.top - wRect.top + wrapper.scrollTop - 12), behavior: 'auto' });
    } else if (safeLine <= 1) {
      wrapper.scrollTo({ top: 0, behavior: 'auto' });
    }
    return;
  }

  if (safeLine <= 1) {
    scrollSyncController?.setTargetLine(0);
    wrapper.scrollTo({ top: 0, behavior: 'auto' });
    updateActiveTocHeading();
    return;
  }

  const target0 = Math.max(0, safeLine - 1);
  const tryScroll = (): void => {
    scrollSyncController?.setTargetLine(target0);
    const contentDiv = document.getElementById('markdown-content');
    if (!contentDiv) return;
    if (wrapper.scrollTop === 0) {
      const blocks = Array.from(contentDiv.querySelectorAll<HTMLElement>('[data-line]'));
      let best: HTMLElement | null = null;
      for (const b of blocks) {
        const dl = Number(b.getAttribute('data-line'));
        if (!Number.isNaN(dl) && dl <= target0) best = b;
        else if (!Number.isNaN(dl) && dl > target0) break;
      }
      if (best) {
        const wRect = wrapper.getBoundingClientRect();
        const bRect = best.getBoundingClientRect();
        wrapper.scrollTo({ top: Math.max(0, bRect.top - wRect.top + wrapper.scrollTop - 12), behavior: 'auto' });
      }
    }
    updateActiveTocHeading();
  };

  tryScroll();
  requestAnimationFrame(() => tryScroll());
}

// ============================================================================
// Theme Handling (similar to Mobile)
// ============================================================================

async function handleSetTheme(payload: SetThemePayload, persist = true, rerender = true): Promise<void> {
  const { themeId } = payload;

  try {
    currentThemeId = themeId;

    if (!rerender) {
      await loadAndApplyTheme(themeId);
      if (persist) {
        await themeManager.saveSelectedTheme(themeId);
      }
      bridge.postMessage('THEME_CHANGED', { themeId });
      return;
    }

    await handleThemeSwitchFlow({
      themeId,
      scrollController: scrollSyncController,
      applyTheme: loadAndApplyTheme,
      saveTheme: persist ? (id) => themeManager.saveSelectedTheme(id) : async () => {},
      rerender: async (scrollLine) => {
        // Re-render if we have content - force render to regenerate diagrams
        await rerenderCurrentDocument({ forceRender: true, scrollLine });
      },
    });

    bridge.postMessage('THEME_CHANGED', { themeId });
  } catch (error) {
    console.error('[VSCode Webview] Theme change failed:', error);
  }
}

// ============================================================================
// DOCX Export (same as Mobile)
// ============================================================================

async function handleExportDocx(): Promise<void> {
  await exportDocxFlow({
    markdown: currentDocument.renderedMarkdown,
    filename: currentDocument.filename,
    renderer: pluginRenderer,
    onProgress: (completed, total) => {
      bridge.postMessage('EXPORT_PROGRESS', { completed, total, phase: 'processing', format: 'docx' });
    },
    onSuccess: (filename) => {
      bridge.postMessage('EXPORT_DOCX_RESULT', { success: true, filename });
    },
    onError: (error) => {
      bridge.postMessage('EXPORT_DOCX_RESULT', { success: false, error });
    },
  });
}

async function handleExportHtml(): Promise<void> {
  const page = document.getElementById('markdown-page') as HTMLElement | null;
  if (!page) {
    return;
  }

  await exportHtmlFlow({
    container: page,
    filename: currentDocument.filename,
    title: currentDocument.filename || document.title || 'Markdown Viewer',
    platform,
    onProgress: (completed, total, phase) => {
      bridge.postMessage('EXPORT_PROGRESS', {
        completed,
        total,
        phase: phase || 'processing',
        format: 'html',
      });
    },
    onSuccess: (filename) => {
      bridge.postMessage('EXPORT_HTML_RESULT', { success: true, filename });
    },
    onError: (error) => {
      bridge.postMessage('EXPORT_HTML_RESULT', { success: false, error });
    },
  });
}

async function handleExportEpub(): Promise<void> {
  const page = document.getElementById('markdown-page') as HTMLElement | null;
  if (!page) {
    return;
  }

  await exportEpubFlow({
    container: page,
    filename: currentDocument.filename,
    title: currentDocument.filename || document.title || 'Markdown Viewer',
    platform,
    onProgress: (completed, total, phase) => {
      bridge.postMessage('EXPORT_PROGRESS', {
        completed,
        total,
        phase: phase || 'processing',
        format: 'epub',
      });
    },
    onSuccess: (filename) => {
      bridge.postMessage('EXPORT_EPUB_RESULT', { success: true, filename });
    },
    onError: (error) => {
      bridge.postMessage('EXPORT_EPUB_RESULT', { success: false, error });
    },
  });
}

async function handlePrint(): Promise<void> {
  const page = document.getElementById('markdown-page') as HTMLElement | null;
  if (!page) {
    return;
  }
  await printElement(page, currentDocument.filename || document.title || 'Markdown Viewer');
}

// ============================================================================
// Zoom Handling (same as Mobile)
// ============================================================================

function handleSetZoom(payload: SetZoomPayload): void {
  const { zoom } = payload;
  const oldZoom = currentZoomLevel;
  currentZoomLevel = zoom / 100; // Convert percentage to decimal
  
  // Skip if no actual change
  if (oldZoom === currentZoomLevel) return;
  
  // Lock scroll position before zoom change
  // No scroll lock needed in simplified scroll controller.
  
  const container = document.getElementById('markdown-content');
  if (container) {
    (container as HTMLElement).style.zoom = String(currentZoomLevel);
  }
  const sourceContainer = document.getElementById(SOURCE_VIEW_ID);
  if (sourceContainer) {
    (sourceContainer as HTMLElement).style.zoom = currentZoomLevel === 1 ? '' : String(currentZoomLevel);
  }
}

// ============================================================================
// Window API (for extension host to call directly, same pattern as Mobile)
// ============================================================================

declare global {
  interface Window {
    setZoom: (zoom: number) => void;
    exportDocx: () => void;
    openSearch: () => void;
    closeSearch: () => void;
  }
}

window.setZoom = (zoom: number) => {
  handleSetZoom({ zoom });
};

window.exportDocx = () => {
  handleExportDocx();
};

window.openSearch = () => {
  if (searchPanel) {
    searchPanel.show();
  }
};

window.closeSearch = () => {
  if (searchPanel) {
    searchPanel.hide();
  }
};

// ============================================================================
// UI Initialization
// ============================================================================

function initializeUI(onDownload: ImageContextMenuOptions['onDownload'] = file => {
  void bridge.sendRequest('DOWNLOAD_FILE', file);
}): void {
  const usesFloatingToc = resolveTocPresentation(VIEWER_CONTAINER_MODE) === 'floating';

  // Setup keyboard shortcut for search (Cmd/Ctrl+F)
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
      e.preventDefault();
      e.stopPropagation();
      handleOpenSearch();
    }
  });

  // Setup keyboard shortcut for TOC drawer/sidebar (Cmd/Ctrl+B)
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      e.stopPropagation();
      if (usesFloatingToc || tocContainerEl) {
        toggleToc();
      }
    }
  });

  // Setup link click handling via event delegation
  // This ensures all links (including dynamically added ones) are handled
  const contentContainer = document.getElementById('markdown-content');
  if (contentContainer) {
    contentContainer.addEventListener('click', (e) => {
      const target = e.target as HTMLElement;
      const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
      if (!anchor) return;
      
      const href = anchor.getAttribute('href') || '';
      e.preventDefault();
      e.stopPropagation();
      
      // External links (http/https/mailto/tel/custom schemes)
      if (isExternalUrl(href)) {
        bridge.postMessage('OPEN_URL', { url: href });
      }
      // Anchor links
      else if (href.startsWith('#')) {
        scrollToHeadingImpl(href.slice(1));
      }
      // Relative links (including .md files)
      else {
        const { path, fragment } = splitPathAndFragment(href);
        if (fragment !== undefined) {
          bridge.postMessage('OPEN_RELATIVE_FILE', {
            path,
            fragment: decodeURIComponent(fragment),
          });
        } else {
          bridge.postMessage('OPEN_RELATIVE_FILE', { path });
        }
      }
    });
  }

  // Create settings panel (needs to be in DOM for positioning)
  settingsPanel = createSettingsPanel({
    currentTheme: currentThemeId,
    currentLocale: window.VSCODE_CONFIG?.locale as string || DEFAULT_SETTINGS.preferredLocale,
    docxHrDisplay: normalizeSetting('docxHrDisplay', window.VSCODE_CONFIG?.docxHrDisplay),
    docxEmojiStyle: normalizeSetting('docxEmojiStyle', window.VSCODE_CONFIG?.docxEmojiStyle),
    frontmatterDisplay: normalizeSetting('frontmatterDisplay', window.VSCODE_CONFIG?.frontmatterDisplay),
    tableMergeEmpty: normalizeSetting('tableMergeEmpty', window.VSCODE_CONFIG?.tableMergeEmpty),
    tableLayout: normalizeSetting('tableLayout', window.VSCODE_CONFIG?.tableLayout),
    imageLayout: normalizeSetting('imageLayout', window.VSCODE_CONFIG?.imageLayout),
    diagramLayout: normalizeSetting('diagramLayout', window.VSCODE_CONFIG?.diagramLayout),
    firstLineIndent: normalizeSetting('firstLineIndent', window.VSCODE_CONFIG?.firstLineIndent),
    onThemeChange: async (themeId) => {
      // handleSetTheme saves via themeManager.saveSelectedTheme (same as Chrome)
      await handleSetTheme({ themeId });
    },
    onLocaleChange: async (locale) => {
      await Localization.setPreferredLocale(locale);
      await bridge.postMessage('SAVE_SETTING', { key: 'locale', value: locale });
      
      // Update settings panel labels
      settingsPanel?.updateLabels();
      
      // Update search panel localization
      searchPanel?.updateLocalization();

      // Update TOC panel localization
      tocPanel?.updateLocalization();
      renderDockedToc();
      
      // Reload themes with new locale names
      await loadThemesForSettings();
      
      // Re-render to apply new locale
      await rerenderCurrentDocument();
    },
    onDocxHrDisplayChange: async (display) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'docxHrDisplay', value: display });
    },
    onTableMergeEmptyChange: async (enabled) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'tableMergeEmpty', value: enabled });
      // Re-render to apply new table merge setting
      await rerenderCurrentDocumentPreservingScroll();
    },
    onTableLayoutChange: async (layout) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'tableLayout', value: layout });
      // Re-render to apply new table layout setting
      await rerenderCurrentDocumentPreservingScroll();
    },
    onImageLayoutChange: async (layout) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'imageLayout', value: layout });
      // Re-render to apply new image layout setting
      await rerenderCurrentDocumentPreservingScroll();
    },
    onDiagramLayoutChange: async (layout) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'diagramLayout', value: layout });
      // Re-render to apply new diagram layout setting
      await rerenderCurrentDocumentPreservingScroll();
    },
    onDocxEmojiStyleChange: async (style) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'docxEmojiStyle', value: style });
    },
    onFrontmatterDisplayChange: async (display) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'frontmatterDisplay', value: display });
      // Re-render to apply new frontmatter display setting
      await rerenderCurrentDocumentPreservingScroll();
    },
    onFirstLineIndentChange: async (indent) => {
      await bridge.postMessage('SAVE_SETTING', { key: 'firstLineIndent', value: indent });
      // firstLineIndent is baked into theme CSS via loadAndApplyTheme, so we must
      // re-apply the theme to regenerate text-indent before re-rendering content.
      await loadAndApplyTheme(currentThemeId);
      await rerenderCurrentDocumentPreservingScroll();
    },
    onClearCache: async () => {
      await platform.cache.clear();
      // Reload cache stats
      await loadCacheStats();
    },
    onShow: async () => {
      await Promise.all([
        loadThemesForSettings(),
        loadLocalesForSettings(),
      ]);
      // Refresh cache stats when panel is shown
      await loadCacheStats();
    }
  });
  document.body.appendChild(settingsPanel.getElement());

  exportMenu = createExportMenu({
    translate: (key) => Localization.translate(key),
    onExportDocx: () => handleExportDocx(),
    onExportEpub: () => handleExportEpub(),
    onExportHtml: () => handleExportHtml(),
  });

  // Create search panel
  searchPanel = createSearchPanel({
    onSearch: (query: string, options: SearchOptions) => {
      return performSearch(query, options);
    },
    onClear: () => {
      clearHighlights();
    },
    onNavigate: (index: number) => {
      scrollToHighlight(index);
    },
    onClose: () => {
      clearHighlights();
    }
  });
  document.body.appendChild(searchPanel.getElement());

  if (usesFloatingToc) {
    tocPanel = createTocPanel({
      onSelectHeading: (headingId) => {
        scrollToHeadingById(headingId);
      }
    });
    document.body.appendChild(tocPanel.getElement());
  }

  if (tocContainerEl) {
    renderDockedToc();
    window.addEventListener('resize', () => {
      syncTocViewportMode();
    });
  }

  const wrapper = document.getElementById('markdown-wrapper');
  if (wrapper) {
    wrapper.addEventListener('scroll', () => {
      updateActiveTocHeading();
    });
  }

  // Setup image context menu for saving images (shared cross-platform implementation)
  if (contentContainer) {
    setupImageContextMenu({
      container: contentContainer,
      onDownload,
      translate: (key) => Localization.translate(key),
    });

    // Setup table context menu for copy/Excel export (shared cross-platform)
    setupTableContextMenu({
      container: contentContainer,
      onDownload,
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
}

/**
 * Handle open settings command from extension host
 */
function handleOpenSettings(): void {
  if (settingsPanel) {
    if (settingsPanel.isVisible()) {
      settingsPanel.hide();
    } else {
      // Show settings panel at a fixed position (top-right corner)
      settingsPanel.showAtPosition(window.innerWidth - 300, 10);
    }
  }
}

function handleOpenExportMenu(): void {
  exportMenu?.showAtPosition(window.innerWidth - 220, 10);
}

/**
 * Handle open search command from extension host
 */
function handleOpenSearch(): void {
  if (searchPanel) {
    if (searchPanel.isVisible()) {
      searchPanel.hide();
    } else {
      searchPanel.show();
      searchPanel.focus();
    }
  }
}

/**
 * Load available themes for settings panel
 */
async function loadThemesForSettings(): Promise<void> {
  if (!settingsPanel) return;
  if (settingsThemesLoaded) return;
  if (settingsThemesLoading) {
    await settingsThemesLoading;
    return;
  }

  settingsThemesLoading = (async () => {
    // Fetch theme registry
    const registry = JSON.parse(await platform.resource.fetch('themes/registry.json')) as {
      categories: Record<string, { name: string; name_en: string; order?: number }>;
      themes: Array<{ id: string; file: string; category: string; order?: number; name?: string; name_en?: string }>;
    };

    const locale = Localization.getLocale();
    const useEnglish = !locale.startsWith('zh');

    // Load theme metadata (use inline names from enriched registry.json when available to avoid N fetches)
    const themePromises = registry.themes.map(async (info) => {
      try {
        const data = (info.name && info.name_en)
          ? { id: info.id, name: info.name, name_en: info.name_en }
          : JSON.parse(await platform.resource.fetch(`themes/presets/${info.file}`)) as { id: string; name: string; name_en: string };
        const categoryInfo = registry.categories[info.category];
        return {
          id: data.id,
          name: useEnglish ? data.name_en : data.name,
          category: categoryInfo
            ? (useEnglish ? categoryInfo.name_en : categoryInfo.name)
            : info.category,
          categoryOrder: categoryInfo?.order ?? 999,
          themeOrder: info.order ?? 999
        } as ThemeOption & { categoryOrder: number; themeOrder: number };
      } catch {
        return null;
      }
    });

    const themes = (await Promise.all(themePromises))
      .filter((t): t is ThemeOption & { categoryOrder: number; themeOrder: number } => t !== null)
      // Sort by category order, then by theme order
      .sort((a, b) => {
        if (a.categoryOrder !== b.categoryOrder) {
          return a.categoryOrder - b.categoryOrder;
        }
        return a.themeOrder - b.themeOrder;
      });
    
    settingsPanel.setThemes(themes);
    settingsThemesLoaded = true;
  })();

  try {
    await settingsThemesLoading;
  } catch (error) {
    settingsThemesLoading = null;
    console.warn('[VSCode Webview] Failed to load themes:', error);
  }
}

/**
 * Load available locales for settings panel
 */
async function loadLocalesForSettings(): Promise<void> {
  if (!settingsPanel) return;
  if (settingsLocalesLoaded) return;

  const registry = Localization.getLocaleRegistry();
  if (registry) {
    settingsPanel.setLocales(registry.locales);
    settingsLocalesLoaded = true;
  } else {
    console.warn('[VSCode Webview] Locale registry not available');
  }
}

/**
 * Load cache statistics for settings panel
 */
async function loadCacheStats(): Promise<void> {
  if (!settingsPanel) return;

  try {
    const stats = await platform.cache.getStats();
    if (stats && 'itemCount' in stats) {
      settingsPanel.setCacheStats({
        itemCount: stats.itemCount,
        totalSizeMB: stats.totalSizeMB,
        maxItems: stats.maxItems
      });
    }
  } catch (error) {
    console.warn('[VSCode Webview] Failed to load cache stats:', error);
  }
}

// ============================================================================
// Search Functions
// ============================================================================

/**
 * Perform search in markdown content
 */
function performSearch(query: string, options: SearchOptions): HighlightMatch[] {
  clearHighlights();
  
  if (!query) {
    return [];
  }

  const container = sourceModeActive
    ? document.getElementById(SOURCE_VIEW_ID)
    : document.getElementById('markdown-content');
  if (!container) {
    return [];
  }

  const matches: HighlightMatch[] = [];
  
  try {
    // Build regex pattern
    let pattern = query;
    
    if (options.useRegex) {
      // Use query as regex directly
      pattern = query;
    } else {
      // Escape special regex characters
      pattern = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    
    // Add case sensitivity and word boundary flags
    let flags = options.caseSensitive ? 'g' : 'gi';
    if (options.wholeWord) {
      pattern = `\\b${pattern}\\b`;
    }
    
    const regex = new RegExp(pattern, flags);
    
    // Walk through text nodes and find matches
    const walker = document.createTreeWalker(
      container,
      NodeFilter.SHOW_TEXT,
      null
    );

    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (!node.textContent) continue;
      
      // Skip matches in script/style tags
      const parent = node.parentElement;
      if (parent?.closest('script, style, [data-search-ignore]')) {
        continue;
      }

      const text = node.textContent;
      let match;
      
      // Reset regex lastIndex for global matching
      regex.lastIndex = 0;
      
      while ((match = regex.exec(text)) !== null) {
        matches.push({
          element: node as HTMLElement,
          startOffset: match.index,
          endOffset: match.index + match[0].length
        });
      }
    }

    // Apply highlights
    if (matches.length > 0) {
      highlightMatches(matches);
    }
  } catch (error) {
    console.warn('[VSCode Webview] Search error:', error);
  }

  return matches;
}

/**
 * Highlight search matches in the DOM
 */
function highlightMatches(matches: HighlightMatch[]): void {
  if (matches.length === 0) return;

  // Group matches by node for efficient processing
  const matchesByNode = new Map<Node, HighlightMatch[]>();
  
  matches.forEach(match => {
    if (!matchesByNode.has(match.element)) {
      matchesByNode.set(match.element, []);
    }
    matchesByNode.get(match.element)!.push(match);
  });

  // Process each text node and its matches
  matchesByNode.forEach((nodeMatches, node) => {
    try {
      if (node.nodeType !== 3) return; // Skip non-text nodes
      
      const text = node.textContent || '';
      const parent = node.parentElement;
      if (!parent) return;

      // Sort matches by start offset
      nodeMatches.sort((a, b) => a.startOffset - b.startOffset);

      // Build new content with highlights
      const fragment = document.createDocumentFragment();
      let lastEnd = 0;

      nodeMatches.forEach((match, index) => {
        // Add text before match
        if (match.startOffset > lastEnd) {
          fragment.appendChild(
            document.createTextNode(text.substring(lastEnd, match.startOffset))
          );
        }

        // Add highlighted match
        const span = document.createElement('mark');
        span.className = 'vscode-search-highlight';
        if (index === 0) {
          span.classList.add('current');
        }
        span.textContent = text.substring(match.startOffset, match.endOffset);
        fragment.appendChild(span);

        lastEnd = match.endOffset;
      });

      // Add remaining text
      if (lastEnd < text.length) {
        fragment.appendChild(document.createTextNode(text.substring(lastEnd)));
      }

      // Replace node with fragment
      parent.replaceChild(fragment, node);
    } catch (error) {
      console.warn('[VSCode Webview] Failed to highlight match:', error);
    }
  });
}

/**
 * Clear all highlights
 */
function clearHighlights(): void {
  document.querySelectorAll('mark.vscode-search-highlight').forEach(mark => {
    const parent = mark.parentElement;
    if (parent) {
      // Replace mark with its text content
      const textNode = document.createTextNode(mark.textContent || '');
      parent.replaceChild(textNode, mark);
      // Normalize to merge adjacent text nodes
      parent.normalize();
    }
  });
  currentHighlights.clear();
}

/**
 * Scroll to specific highlight
 */
function scrollToHighlight(index: number): void {
  const highlights = document.querySelectorAll('.vscode-search-highlight');
  if (index >= 0 && index < highlights.length) {
    const el = highlights[index] as HTMLElement;
    
    // Remove current class from all highlights
    highlights.forEach(h => h.classList.remove('current'));
    
    // Add current class to selected highlight
    el.classList.add('current');
    
    // Scroll into view
    el.scrollIntoView({ behavior: 'auto', block: 'center' });
  }
}

// ============================================================================
// Scroll Sync Logic (using shared ScrollSyncController)
// ============================================================================

let scrollSyncController: ScrollSyncController | null = null;

/**
 * Initialize scroll sync controller
 * Uses shared createViewerScrollSync from viewer-host.
 * The FileStateService handles communication with extension host:
 * - User scroll → FileStateService.set() → REVEAL_LINE message (Preview → Editor)
 * - Editor scroll → SYNC_HOST_NAVIGATION message → FileStateService → scrollController (Editor → Preview)
 */
function initScrollSyncController(): void {
  // Dispose previous controller if exists
  scrollSyncController?.dispose();
  
  try {
    scrollSyncController = createViewerScrollSync({
      containerId: 'markdown-content',
      scrollContainerId: 'markdown-wrapper',
      platform,
      // Default onUserScroll saves to FileStateService, which sends REVEAL_LINE
    });
    scrollSyncController.start();
  } catch (error) {
    console.warn('[WebView] Failed to init scroll sync:', error);
  }
}

/**
 * Handle scroll to line from editor (Editor → Preview)
 * Updates FileStateService so scroll position can be used by rendering
 */
function handleSyncHostNavigation(payload: SyncHostNavigationPayload): void {
  const { line } = payload;
  
  // Update FileStateService (for consistency with Chrome/Mobile)
  const documentKey = currentDocument.documentKey || currentDocument.filename;
  if (documentKey) {
    setHostLine?.(documentKey, line);
  }
  
  if (scrollSyncController) {
    scrollSyncController.setTargetLine(line);
  }
}

export const panelActions = {
  open: handleOpenDocument,
  update: handleUpdateContent,
  theme: (themeId: string, persist = true, rerender = true) => handleSetTheme({ themeId }, persist, rerender),
  zoom: (zoom: number) => handleSetZoom({ zoom }),
  getThemeId: () => currentThemeId,
  getZoom: () => Math.round(currentZoomLevel * 100),
  getScrollLine: () => getCurrentScrollLine(),
  setLayoutMode: (mode: ViewerLayoutMode) => applyLayoutMode(mode),
  getLayoutMode: () => currentLayoutMode,
  setSourceMode: (enabled: boolean) => setSourceMode(enabled),
  toggleSourceMode: () => setSourceMode(!sourceModeActive),
  isSourceMode: () => sourceModeActive,
  scrollToLine: (line: number) => scrollToLineImpl(line),
  scrollToHeading: (fragment: string) => scrollToHeadingImpl(fragment),
  getRawContent: () => currentDocument.sourceContent,
  getContentContainer: () => document.getElementById('markdown-content'),
  setTocVisible: (visible: boolean) => setTocVisible(visible),
  isTocVisible: () => isTocVisible(),
  isTocDocked: () => isTocDockedViewport() && dockedTocOpen,
  isSearchVisible: () => Boolean(searchPanel?.isVisible()),
  getActiveHeading: () => {
    const contentDiv = document.getElementById('markdown-content');
    const wrapper = document.getElementById('markdown-wrapper');
    if (!contentDiv || !wrapper) return null;
    const headings = contentDiv.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6');
    if (!headings.length) return null;
    const scrollTop = wrapper.scrollTop;
    const wrapperRect = wrapper.getBoundingClientRect();
    let active: HTMLElement | null = null;
    for (const heading of headings) {
      const top = heading.getBoundingClientRect().top - wrapperRect.top + scrollTop;
      if (top <= scrollTop + 24) active = heading;
      else break;
    }
    const target = active || headings[0];
    return target ? { id: target.id || '', text: (target.textContent || '').trim() } : null;
  },
  settings: handleOpenSettings,
  search: handleOpenSearch,
  toc: () => toggleToc(),
  docx: handleExportDocx,
  epub: handleExportEpub,
  html: handleExportHtml,
};
