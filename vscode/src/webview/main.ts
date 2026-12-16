/**
 * VS Code Webview Entry Point
 *
 * De-globalized panel controller (in-place refactor before extracting to
 * `src/core/viewer/panel-controller.ts`) plus thin VS Code host bootstrap.
 */

import { platform, vscodeBridge } from './api-impl';
import type { HeadingInfo } from '../../../src/core/markdown-processor';
import { wrapFileContent } from '../../../src/utils/file-wrapper';
import type { ScrollSyncController } from '../../../src/core/line-based-scroll';
import type { PlatformAPI, PlatformBridgeAPI } from '../../../src/types/platform';
import Localization from '../../../src/utils/localization';
import themeManager, { type FontConfigFile, type ThemeRegistry } from '../../../src/utils/theme-manager';
import { loadAndApplyTheme } from '../../../src/utils/theme-to-css';
import { initSlidevViewer } from '../../../src/slidev/slidev-viewer';
import { resolveTocPresentation, type ViewerContainerMode } from '../../../src/core/viewer/viewer-session-contract';
import { normalizeSetting, DEFAULT_SETTINGS } from '../../../src/config/settings.generated';
import {
  createViewerScrollSync,
  createPluginRenderer,
  handleThemeSwitchFlow,
  exportDocxFlow,
  exportEpubFlow,
  exportHtmlFlow,
} from '../../../src/core/viewer/viewer-host';
import { createPanelViewer, type PanelViewerController } from '../../../src/core/viewer/panel-viewer';
import { createSettingsPanel, type SettingsPanel, type ThemeOption } from '../../../src/ui/settings-panel';
import { createSearchPanel, type SearchPanel, type HighlightMatch, type SearchOptions } from '../../../src/ui/search-panel';
import { createTocPanel, type TocPanel } from '../../../src/ui/toc-panel';
import { setupImageContextMenu, type ImageContextMenuOptions } from '../../../src/ui/image-context-menu';
import { setupTableContextMenu } from '../../../src/ui/table-context-menu';
import { setupDiagramLightbox } from '../../../src/ui/diagram-lightbox';
import { setupCodeBlockCopy } from '../../../src/ui/code-block-copy';
import { createExportMenu, type ExportMenu } from '../../../src/ui/export-menu';
import { printElement } from '../../../src/ui/print-utils';
import { isExternalUrl, splitPathAndFragment } from '../../../src/utils/document-url';

const SEARCH_HIGHLIGHT_CLASS = 'mv-search-highlight';

export interface PanelThemeBootstrap {
  fontConfig?: FontConfigFile | null;
  registry?: ThemeRegistry | null;
}

export interface PanelContainers {
  /** Outer viewport root used for full-bleed modes like Slidev. */
  root?: HTMLElement | null;
  /** Normal document content area hidden during full-bleed modes. */
  contentArea?: HTMLElement | null;
  /** Scrollable markdown wrapper (defaults to `#markdown-wrapper`). */
  wrapper?: HTMLElement | null;
  /** Rendered markdown page root used for export/print (defaults to `#markdown-page`). */
  page?: HTMLElement | null;
  /** Rendered markdown content mount (defaults to `#markdown-content`). */
  content?: HTMLElement | null;
}

export interface PanelPlatform extends PlatformAPI {
  renderer: PlatformAPI['renderer'] & {
    ensureReady?: () => Promise<void>;
  };
}

export interface PanelInitOptions {
  /** Host initialization hook (runs before localization and initial theme load). */
  init: () => Promise<void>;
  /** Injected DOM containers so the controller does not hardcode host IDs. */
  containers?: PanelContainers;
  /** Initial host-provided settings/config values (e.g. locale, layout defaults). */
  initialConfig?: Record<string, unknown>;
  /** Optional pre-bootstrapped theme registry and font config. */
  themeBootstrap?: PanelThemeBootstrap | null;
  /** Optional CSP nonce substituted into inline Slidev shell scripts. */
  cspNonce?: string;
  /** Optional initial theme override (skips reading persisted theme on cold start). */
  initialThemeId?: string;
  /** Defer background warmup of settings panel theme/locale/cache lists until opened. */
  deferSettingsWarmup?: boolean;
  /** Notify host FileStateService when the host pushes a scroll line. */
  setHostLine?: (documentKey: string, line: number) => void;
  /** Custom download handler for image/table context menus (defaults to bridge DOWNLOAD_FILE). */
  onDownload?: ImageContextMenuOptions['onDownload'];
  /** Optional callback run after a document render completes. */
  afterDocumentRender?: () => Promise<void>;
}

export interface PanelDocumentPayload {
  content: string;
  filename?: string;
  documentKey?: string;
  documentBaseUri?: string;
  forceRender?: boolean;
  scrollLine?: number;
}

export interface PanelController {
  openDocument: (payload: PanelDocumentPayload) => Promise<void>;
  updateContent: (payload: PanelDocumentPayload) => Promise<void>;
  setTheme: (themeId: string) => Promise<void>;
  setZoom: (zoom: number) => void;
  openSettings: () => void;
  openExportMenu: () => void;
  showSearch: () => void;
  openSearch: () => void;
  closeSearch: () => void;
  toggleToc: () => void;
  exportDocx: () => Promise<void>;
  exportEpub: () => Promise<void>;
  exportHtml: () => Promise<void>;
  print: () => Promise<void>;
  getThemeId: () => string;
  getZoom: () => number;
  getScrollLine: () => number;
  getRawContent: () => string;
  getContentContainer: () => HTMLElement | null;
}

interface ExtensionMessage {
  type?: string;
  payload?: unknown;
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

interface CurrentDocumentState {
  sourceContent: string;
  renderedMarkdown: string;
  filename: string;
  documentKey: string;
  baseUri: string;
}

export async function initializePanel(
  platform: PanelPlatform,
  bridge: PlatformBridgeAPI,
  options: PanelInitOptions,
): Promise<PanelController> {
  // Make platform globally available (required by loadAndApplyTheme and shared plugins)
  globalThis.platform = platform;

  const initialConfig = options.initialConfig ?? {};
  const cspNonce = options.cspNonce ?? '';
  const resolveRoot = (): HTMLElement | null => options.containers?.root ?? null;
  const resolveContentArea = (): HTMLElement | null => options.containers?.contentArea ?? null;
  const resolveWrapper = (): HTMLElement | null =>
    options.containers?.wrapper ?? (document.getElementById('markdown-wrapper') as HTMLElement | null);
  const resolvePage = (): HTMLElement | null =>
    options.containers?.page ?? (document.getElementById('markdown-page') as HTMLElement | null);
  const resolveContent = (): HTMLElement | null =>
    options.containers?.content ?? (document.getElementById('markdown-content') as HTMLElement | null);

  const currentDocument: CurrentDocumentState = {
    sourceContent: '',
    renderedMarkdown: '',
    filename: '',
    documentKey: '',
    baseUri: '',
  };

  let currentThemeId = 'default';
  let currentZoomLevel = 1;
  let isSlidevMode = false;
  let panelViewer: PanelViewerController | null = null;
  let renderQueue: Promise<void> = Promise.resolve();

  let settingsPanel: SettingsPanel | null = null;
  let searchPanel: SearchPanel | null = null;
  let tocPanel: TocPanel | null = null;
  let exportMenu: ExportMenu | null = null;
  const currentHighlights: Map<HTMLElement, HTMLElement> = new Map();
  const VIEWER_CONTAINER_MODE: ViewerContainerMode = 'panel';

  const pluginRenderer = createPluginRenderer(platform);
  let settingsThemesLoaded = false;
  let settingsThemesLoading: Promise<void> | null = null;
  let settingsLocalesLoaded = false;
  let scrollSyncController: ScrollSyncController | null = null;

  function initScrollSyncController(): void {
    scrollSyncController?.dispose();
    const contentEl = resolveContent();
    const wrapperEl = resolveWrapper();

    try {
      scrollSyncController = createViewerScrollSync({
        containerId: contentEl?.id || 'markdown-content',
        scrollContainerId: wrapperEl?.id || 'markdown-wrapper',
        platform,
      });
      scrollSyncController.start();
    } catch (error) {
      console.warn('[Panel] Failed to init scroll sync:', error);
    }
  }

  function hasCurrentDocument(): boolean {
    return currentDocument.filename.length > 0
      || currentDocument.documentKey.length > 0
      || currentDocument.sourceContent.length > 0;
  }

  function getCurrentDocumentPayload(overrides: {
    forceRender?: boolean;
    scrollLine?: number;
  } = {}): PanelDocumentPayload {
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
    return scrollSyncController?.getCurrentLine() ?? 0;
  }

  async function rerenderCurrentDocumentPreservingScroll(): Promise<void> {
    await rerenderCurrentDocument({ forceRender: true, scrollLine: getCurrentScrollLine() });
  }

  function restoreFromSlidevLayout(): void {
    isSlidevMode = false;
    const slidevContainer = document.getElementById('slidev-container');
    if (slidevContainer) slidevContainer.remove();
    const wrapper = resolveWrapper();
    if (wrapper) wrapper.style.display = '';
    const contentArea = resolveContentArea();
    if (contentArea) contentArea.style.display = '';
    const root = resolveRoot();
    if (root) root.style.cssText = '';
    document.documentElement.style.cssText = '';
    document.body.style.cssText = '';
  }

  async function handleUpdateContent(payload: PanelDocumentPayload): Promise<void> {
    await handleDocumentUpdate(payload, false);
  }

  async function handleOpenDocument(payload: PanelDocumentPayload): Promise<void> {
    await handleDocumentUpdate(payload, true);
  }

  async function handleDocumentUpdate(
    payload: PanelDocumentPayload,
    forceOpenDocument: boolean,
  ): Promise<void> {
    const { content, filename, documentBaseUri, forceRender, scrollLine } = payload;
    const container = resolveContent();

    if (!container) {
      console.error('[Panel] Content container not found');
      return;
    }

    if (typeof documentBaseUri === 'string') {
      currentDocument.baseUri = documentBaseUri;
    }

    const newFilename = filename || 'document.md';
    const newDocumentKey = payload.documentKey || newFilename;

    currentDocument.sourceContent = content;
    currentDocument.filename = newFilename;
    currentDocument.documentKey = newDocumentKey;

    if (isSlidevMode) {
      restoreFromSlidevLayout();
    }

    currentDocument.renderedMarkdown = wrapFileContent(content, newFilename);

    if (!panelViewer) {
      console.error('[Panel] Panel viewer not initialized');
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

    if (options.afterDocumentRender) {
      await options.afterDocumentRender();
    }
  }

  async function handleSlidevFile(filename: string, content: string): Promise<void> {
    try {
      isSlidevMode = true;
      tocPanel?.setHeadings([]);

      const wrapper = resolveWrapper();
      if (wrapper) wrapper.style.display = 'none';
      const contentArea = resolveContentArea();
      if (contentArea) contentArea.style.display = 'none';

      const root = resolveRoot() ?? document.body;
      if (root !== document.body) {
        root.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';
      }
      document.documentElement.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';
      document.body.style.cssText = 'margin:0;padding:0;width:100%;height:100%;overflow:hidden';

      let slidevContainer = document.getElementById('slidev-container');
      if (!slidevContainer) {
        slidevContainer = document.createElement('div');
        slidevContainer.id = 'slidev-container';
        slidevContainer.style.cssText = 'width:100%;height:100%';
        root.appendChild(slidevContainer);
      }

      let themeBundles: Record<string, { code: string; fonts: Record<string, string>; fontUrl?: string; colorSchema?: string }> | null = null;
      async function fetchBundles() {
        if (!themeBundles) {
          try {
            const raw = await platform.resource.fetch('slidev-theme-bundles.json');
            themeBundles = JSON.parse(raw);
          } catch {
            // Optional theme bundles may be absent in minimal builds
          }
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
            return html.replaceAll('__SLIDEV_NONCE__', cspNonce);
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
    } catch (err) {
      console.error('[Slidev] Failed to initialize:', err);
      restoreFromSlidevLayout();
      if (panelViewer) {
        await panelViewer.openDocument(content, filename || 'document.md', {
          documentKey: currentDocument.documentKey || undefined,
          scrollLine: undefined,
          forceRender: true,
          documentBaseUri: currentDocument.baseUri || undefined,
        });
      }
    }
  }

  function updateActiveTocHeading(): void {
    if (!tocPanel) {
      return;
    }

    const contentDiv = resolveContent();
    const wrapper = resolveWrapper();
    if (!contentDiv || !wrapper) {
      tocPanel.setActiveHeading(null);
      return;
    }

    const headings = contentDiv.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6');
    if (headings.length === 0) {
      tocPanel.setActiveHeading(null);
      return;
    }

    const scrollTop = wrapper.scrollTop;
    const wrapperRect = wrapper.getBoundingClientRect();
    let activeId: string | null = null;

    for (const heading of headings) {
      const top = heading.getBoundingClientRect().top - wrapperRect.top + scrollTop;
      if (top <= scrollTop + 10) {
        activeId = heading.id || null;
      } else {
        break;
      }
    }

    if (!activeId && headings[0]) {
      activeId = headings[0].id || null;
    }

    tocPanel.setActiveHeading(activeId);
  }

  function scrollToHeadingById(headingId: string): void {
    const wrapper = resolveWrapper();
    const target = document.getElementById(headingId) as HTMLElement | null;
    if (!wrapper || !target) {
      return;
    }

    const wrapperRect = wrapper.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const targetTop = targetRect.top - wrapperRect.top + wrapper.scrollTop;
    wrapper.scrollTo({
      top: Math.max(0, targetTop),
      behavior: 'auto',
    });
  }

  async function handleSetTheme(payload: SetThemePayload): Promise<void> {
    const { themeId } = payload;

    try {
      currentThemeId = themeId;

      await handleThemeSwitchFlow({
        themeId,
        scrollController: scrollSyncController,
        applyTheme: loadAndApplyTheme,
        saveTheme: (id) => themeManager.saveSelectedTheme(id),
        rerender: async (scrollLine) => {
          await rerenderCurrentDocument({ forceRender: true, scrollLine });
        },
      });

      bridge.postMessage('THEME_CHANGED', { themeId });
    } catch (error) {
      console.error('[Panel] Theme change failed:', error);
    }
  }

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
    const page = resolvePage();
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
    const page = resolvePage();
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
    const page = resolvePage();
    if (!page) {
      return;
    }
    await printElement(page, currentDocument.filename || document.title || 'Markdown Viewer');
  }

  function handleSetZoom(payload: SetZoomPayload): void {
    const { zoom } = payload;
    const oldZoom = currentZoomLevel;
    currentZoomLevel = zoom / 100;

    if (oldZoom === currentZoomLevel) return;

    const container = resolveContent();
    if (container) {
      container.style.zoom = String(currentZoomLevel);
    }
  }

  function handleOpenSettings(): void {
    if (settingsPanel) {
      if (settingsPanel.isVisible()) {
        settingsPanel.hide();
      } else {
        settingsPanel.showAtPosition(window.innerWidth - 300, 10);
      }
    }
  }

  function handleOpenExportMenu(): void {
    exportMenu?.showAtPosition(window.innerWidth - 220, 10);
  }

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

  function handleShowSearch(): void {
    searchPanel?.show();
  }

  function handleCloseSearch(): void {
    searchPanel?.hide();
  }

  async function loadThemesForSettings(): Promise<void> {
    if (!settingsPanel) return;
    if (settingsThemesLoaded) return;
    if (settingsThemesLoading) {
      await settingsThemesLoading;
      return;
    }

    settingsThemesLoading = (async () => {
      const registryRaw = await platform.resource.fetch('themes/registry.json');
      const registry = JSON.parse(registryRaw) as {
        categories: Record<string, { name: string; name_en: string; order?: number }>;
        themes: Array<{ id: string; file: string; category: string; order?: number; name?: string; name_en?: string }>;
      };

      const locale = Localization.getLocale();
      const useEnglish = !locale.startsWith('zh');

      const themePromises = registry.themes.map(async (info) => {
        try {
          let id = info.id;
          let name = info.name;
          let nameEn = info.name_en;
          if (!name || !nameEn) {
            const presetRaw = await platform.resource.fetch(`themes/presets/${info.file}`);
            const data = JSON.parse(presetRaw) as { id: string; name: string; name_en: string };
            id = data.id;
            name = data.name;
            nameEn = data.name_en;
          }
          const categoryInfo = registry.categories[info.category];
          return {
            id,
            name: useEnglish ? nameEn : name,
            category: categoryInfo
              ? (useEnglish ? categoryInfo.name_en : categoryInfo.name)
              : info.category,
            categoryOrder: categoryInfo?.order ?? 999,
            themeOrder: info.order ?? 999,
          } as ThemeOption & { categoryOrder: number; themeOrder: number };
        } catch {
          return null;
        }
      });

      const themes = (await Promise.all(themePromises))
        .filter((t): t is ThemeOption & { categoryOrder: number; themeOrder: number } => t !== null)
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
      console.warn('[Panel] Failed to load themes:', error);
    }
  }

  async function loadLocalesForSettings(): Promise<void> {
    if (!settingsPanel) return;
    if (settingsLocalesLoaded) return;

    const registry = Localization.getLocaleRegistry();
    if (registry) {
      settingsPanel.setLocales(registry.locales);
      settingsLocalesLoaded = true;
    } else {
      console.warn('[Panel] Locale registry not available');
    }
  }

  async function loadCacheStats(): Promise<void> {
    if (!settingsPanel) return;

    try {
      const stats = await platform.cache.getStats();
      if (stats) {
        const simple = 'indexedDBCache' in stats ? stats.indexedDBCache : stats;
        settingsPanel.setCacheStats({
          itemCount: simple.itemCount,
          totalSizeMB: simple.totalSizeMB,
          maxItems: simple.maxItems,
        });
      }
    } catch (error) {
      console.warn('[Panel] Failed to load cache stats:', error);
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
      // Non-fatal background warmup
    }
  }

  function performSearch(query: string, searchOptions: SearchOptions): HighlightMatch[] {
    clearHighlights();

    if (!query) {
      return [];
    }

    const container = resolveContent();
    if (!container) {
      return [];
    }

    const matches: HighlightMatch[] = [];

    try {
      let pattern = searchOptions.useRegex
        ? query
        : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

      const flags = searchOptions.caseSensitive ? 'g' : 'gi';
      if (searchOptions.wholeWord) {
        pattern = `\\b${pattern}\\b`;
      }

      const regex = new RegExp(pattern, flags);
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, null);

      let node: Node | null;
      while ((node = walker.nextNode())) {
        if (!node.textContent) continue;

        const parent = node.parentElement;
        if (parent?.closest('script, style, [data-search-ignore]')) {
          continue;
        }

        const text = node.textContent;
        let match;
        regex.lastIndex = 0;

        while ((match = regex.exec(text)) !== null) {
          matches.push({
            element: node as HTMLElement,
            startOffset: match.index,
            endOffset: match.index + match[0].length,
          });
        }
      }

      if (matches.length > 0) {
        highlightMatches(matches);
      }
    } catch (error) {
      console.warn('[Panel] Search error:', error);
    }

    return matches;
  }

  function highlightMatches(matches: HighlightMatch[]): void {
    if (matches.length === 0) return;

    const matchesByNode = new Map<Node, HighlightMatch[]>();
    matches.forEach((match) => {
      if (!matchesByNode.has(match.element)) {
        matchesByNode.set(match.element, []);
      }
      matchesByNode.get(match.element)!.push(match);
    });

    matchesByNode.forEach((nodeMatches, node) => {
      try {
        if (node.nodeType !== 3) return;

        const text = node.textContent || '';
        const parent = node.parentElement;
        if (!parent) return;

        nodeMatches.sort((a, b) => a.startOffset - b.startOffset);

        const fragment = document.createDocumentFragment();
        let lastEnd = 0;

        nodeMatches.forEach((match, index) => {
          if (match.startOffset > lastEnd) {
            fragment.appendChild(
              document.createTextNode(text.substring(lastEnd, match.startOffset))
            );
          }

          const span = document.createElement('mark');
          span.className = SEARCH_HIGHLIGHT_CLASS;
          if (index === 0) {
            span.classList.add('current');
          }
          span.textContent = text.substring(match.startOffset, match.endOffset);
          fragment.appendChild(span);

          lastEnd = match.endOffset;
        });

        if (lastEnd < text.length) {
          fragment.appendChild(document.createTextNode(text.substring(lastEnd)));
        }

        parent.replaceChild(fragment, node);
      } catch (error) {
        console.warn('[Panel] Failed to highlight match:', error);
      }
    });
  }

  function clearHighlights(): void {
    document.querySelectorAll(`mark.${SEARCH_HIGHLIGHT_CLASS}`).forEach((mark) => {
      const parent = mark.parentElement;
      if (parent) {
        const textNode = document.createTextNode(mark.textContent || '');
        parent.replaceChild(textNode, mark);
        parent.normalize();
      }
    });
    currentHighlights.clear();
  }

  function scrollToHighlight(index: number): void {
    const highlights = document.querySelectorAll(`.${SEARCH_HIGHLIGHT_CLASS}`);
    if (index >= 0 && index < highlights.length) {
      const el = highlights[index] as HTMLElement;
      highlights.forEach((h) => h.classList.remove('current'));
      el.classList.add('current');
      el.scrollIntoView({ behavior: 'auto', block: 'center' });
    }
  }

  function handleSyncHostNavigation(payload: SyncHostNavigationPayload): void {
    const { line } = payload;
    const documentKey = currentDocument.documentKey || currentDocument.filename;
    if (documentKey) {
      options.setHostLine?.(documentKey, line);
    }

    if (scrollSyncController) {
      scrollSyncController.setTargetLine(line);
    }
  }

  function handleExtensionMessage(message: ExtensionMessage): void {
    const { type, payload } = message;

    switch (type) {
      case 'UPDATE_CONTENT':
        renderQueue = renderQueue.then(() => handleUpdateContent(payload as PanelDocumentPayload));
        break;

      case 'OPEN_DOCUMENT':
        renderQueue = renderQueue.then(() => handleOpenDocument(payload as PanelDocumentPayload));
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
        break;
    }
  }

  function initializeUI(): void {
    const usesFloatingToc = resolveTocPresentation(VIEWER_CONTAINER_MODE) === 'floating';
    const downloadHandler: ImageContextMenuOptions['onDownload'] = options.onDownload ?? (({ filename, data, mimeType }) => {
      bridge.sendRequest('DOWNLOAD_FILE', { filename, data, mimeType });
    });

    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'f') {
        e.preventDefault();
        e.stopPropagation();
        handleOpenSearch();
      }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        e.stopPropagation();
        if (usesFloatingToc) {
          tocPanel?.toggle();
        }
      }
    });

    const contentContainer = resolveContent();
    if (contentContainer) {
      contentContainer.addEventListener('click', (e) => {
        const target = e.target as HTMLElement;
        const anchor = target.closest('a[href]') as HTMLAnchorElement | null;
        if (!anchor) return;

        const href = anchor.getAttribute('href') || '';
        e.preventDefault();
        e.stopPropagation();

        if (isExternalUrl(href)) {
          bridge.postMessage('OPEN_URL', { url: href });
        } else if (href.startsWith('#')) {
          const targetId = decodeURIComponent(href.slice(1));
          const targetEl = document.getElementById(targetId);
          if (targetEl) {
            targetEl.scrollIntoView({ behavior: 'auto' });
          }
        } else {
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

    settingsPanel = createSettingsPanel({
      currentTheme: currentThemeId,
      currentLocale: (initialConfig.locale as string) || DEFAULT_SETTINGS.preferredLocale,
      docxHrDisplay: normalizeSetting('docxHrDisplay', initialConfig.docxHrDisplay),
      docxEmojiStyle: normalizeSetting('docxEmojiStyle', initialConfig.docxEmojiStyle),
      frontmatterDisplay: normalizeSetting('frontmatterDisplay', initialConfig.frontmatterDisplay),
      tableMergeEmpty: normalizeSetting('tableMergeEmpty', initialConfig.tableMergeEmpty),
      tableLayout: normalizeSetting('tableLayout', initialConfig.tableLayout),
      imageLayout: normalizeSetting('imageLayout', initialConfig.imageLayout),
      diagramLayout: normalizeSetting('diagramLayout', initialConfig.diagramLayout),
      firstLineIndent: normalizeSetting('firstLineIndent', initialConfig.firstLineIndent),
      onThemeChange: async (themeId) => {
        await handleSetTheme({ themeId });
      },
      onLocaleChange: async (locale) => {
        await Localization.setPreferredLocale(locale);
        bridge.postMessage('SAVE_SETTING', { key: 'locale', value: locale });

        settingsPanel?.updateLabels();
        searchPanel?.updateLocalization();
        tocPanel?.updateLocalization();

        settingsThemesLoaded = false;
        settingsThemesLoading = null;
        await loadThemesForSettings();
        await rerenderCurrentDocument();
      },
      onDocxHrDisplayChange: (display) => {
        bridge.postMessage('SAVE_SETTING', { key: 'docxHrDisplay', value: display });
      },
      onTableMergeEmptyChange: async (enabled) => {
        bridge.postMessage('SAVE_SETTING', { key: 'tableMergeEmpty', value: enabled });
        await rerenderCurrentDocumentPreservingScroll();
      },
      onTableLayoutChange: async (layout) => {
        bridge.postMessage('SAVE_SETTING', { key: 'tableLayout', value: layout });
        await rerenderCurrentDocumentPreservingScroll();
      },
      onImageLayoutChange: async (layout) => {
        bridge.postMessage('SAVE_SETTING', { key: 'imageLayout', value: layout });
        await rerenderCurrentDocumentPreservingScroll();
      },
      onDiagramLayoutChange: async (layout) => {
        bridge.postMessage('SAVE_SETTING', { key: 'diagramLayout', value: layout });
        await rerenderCurrentDocumentPreservingScroll();
      },
      onDocxEmojiStyleChange: (style) => {
        bridge.postMessage('SAVE_SETTING', { key: 'docxEmojiStyle', value: style });
      },
      onFrontmatterDisplayChange: async (display) => {
        bridge.postMessage('SAVE_SETTING', { key: 'frontmatterDisplay', value: display });
        await rerenderCurrentDocumentPreservingScroll();
      },
      onFirstLineIndentChange: async (indent) => {
        bridge.postMessage('SAVE_SETTING', { key: 'firstLineIndent', value: indent });
        await loadAndApplyTheme(currentThemeId);
        await rerenderCurrentDocumentPreservingScroll();
      },
      onClearCache: async () => {
        await platform.cache.clear();
        await loadCacheStats();
      },
      onShow: async () => {
        await Promise.all([
          loadThemesForSettings(),
          loadLocalesForSettings(),
        ]);
        await loadCacheStats();
      },
    });
    document.body.appendChild(settingsPanel.getElement());

    exportMenu = createExportMenu({
      translate: (key) => Localization.translate(key),
      onExportDocx: () => handleExportDocx(),
      onExportEpub: () => handleExportEpub(),
      onExportHtml: () => handleExportHtml(),
    });

    searchPanel = createSearchPanel({
      onSearch: (query: string, searchOpts: SearchOptions) => performSearch(query, searchOpts),
      onClear: () => clearHighlights(),
      onNavigate: (index: number) => scrollToHighlight(index),
      onClose: () => clearHighlights(),
    });
    document.body.appendChild(searchPanel.getElement());

    if (usesFloatingToc) {
      tocPanel = createTocPanel({
        onSelectHeading: (headingId) => scrollToHeadingById(headingId),
      });
      document.body.appendChild(tocPanel.getElement());
    }

    const wrapper = resolveWrapper();
    if (wrapper) {
      wrapper.addEventListener('scroll', () => {
        updateActiveTocHeading();
      });
    }

    if (contentContainer) {
      setupImageContextMenu({
        container: contentContainer,
        onDownload: downloadHandler,
        translate: (key) => Localization.translate(key),
      });

      setupTableContextMenu({
        container: contentContainer,
        onDownload: downloadHandler,
        translate: (key) => Localization.translate(key),
      });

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

  // Initialize scroll sync controller FIRST so it's ready for early host navigation messages
  initScrollSyncController();

  // Register bridge listener before async work so early messages are not missed
  bridge.addListener((message) => {
    handleExtensionMessage(message as ExtensionMessage);
  });

  await options.init();

  if (options.themeBootstrap?.fontConfig && options.themeBootstrap?.registry) {
    themeManager.initializeWithData(options.themeBootstrap.fontConfig, null, options.themeBootstrap.registry);
  }

  await Localization.init();

  currentThemeId = options.initialThemeId || await themeManager.loadSelectedTheme();

  initializeUI();

  const contentContainer = resolveContent();
  if (contentContainer) {
    panelViewer = createPanelViewer({
      container: contentContainer,
      platform,
      renderer: pluginRenderer,
      translate: (key, subs) => Localization.translate(key, subs),
      persistScroll: false,
      scrollController: scrollSyncController,
      deferAsyncRenderUntilFirstPaint: initialConfig.deferAsyncRenderUntilFirstPaint === true,
      onHeadings: (headings) => {
        tocPanel?.setHeadings(headings as HeadingInfo[]);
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

  platform.renderer.ensureReady?.().catch((error: Error) => {
    console.warn('[Panel] Render frame pre-init failed:', error?.message, error?.stack);
  });

  try {
    await loadAndApplyTheme(currentThemeId);
  } catch (error) {
    console.warn('[Panel] Failed to load theme, using defaults:', error);
  }

  bridge.postMessage('READY', {});

  if (!options.deferSettingsWarmup) {
    void warmSettingsPanelData();
  }

  return {
    openDocument: handleOpenDocument,
    updateContent: handleUpdateContent,
    setTheme: (themeId: string) => handleSetTheme({ themeId }),
    setZoom: (zoom: number) => handleSetZoom({ zoom }),
    openSettings: handleOpenSettings,
    openExportMenu: handleOpenExportMenu,
    showSearch: handleShowSearch,
    openSearch: handleOpenSearch,
    closeSearch: handleCloseSearch,
    toggleToc: () => {
      tocPanel?.toggle();
    },
    exportDocx: handleExportDocx,
    exportEpub: handleExportEpub,
    exportHtml: handleExportHtml,
    print: handlePrint,
    getThemeId: () => currentThemeId,
    getZoom: () => Math.round(currentZoomLevel * 100),
    getScrollLine: getCurrentScrollLine,
    getRawContent: () => currentDocument.sourceContent,
    getContentContainer: resolveContent,
  };
}

// ============================================================================
// VS Code Host Bootstrap
// ============================================================================

declare global {
  var VSCODE_WEBVIEW_BASE_URI: string;
  var VSCODE_NONCE: string;
  var VSCODE_CONFIG: Record<string, unknown>;
  var VSCODE_THEME_BOOTSTRAP: {
    fontConfig?: FontConfigFile | null;
    registry?: ThemeRegistry | null;
  };

  interface Window {
    setZoom: (zoom: number) => void;
    exportDocx: () => void;
    openSearch: () => void;
    closeSearch: () => void;
  }
}

let controller: PanelController | null = null;

window.setZoom = (zoom: number) => {
  controller?.setZoom(zoom);
};

window.exportDocx = () => {
  void controller?.exportDocx();
};

window.openSearch = () => {
  controller?.showSearch();
};

window.closeSearch = () => {
  controller?.closeSearch();
};

async function start(): Promise<void> {
  try {
    platform.fileState.setBridge(vscodeBridge);

    if (window.VSCODE_WEBVIEW_BASE_URI) {
      platform.setResourceBaseUri(window.VSCODE_WEBVIEW_BASE_URI);
    }

    controller = await initializePanel(platform, vscodeBridge, {
      init: () => platform.init(),
      containers: {
        root: document.getElementById('vscode-root'),
        contentArea: document.getElementById('vscode-content'),
        wrapper: document.getElementById('markdown-wrapper'),
        page: document.getElementById('markdown-page'),
        content: document.getElementById('markdown-content'),
      },
      initialConfig: window.VSCODE_CONFIG,
      themeBootstrap: window.VSCODE_THEME_BOOTSTRAP,
      cspNonce: window.VSCODE_NONCE,
      setHostLine: (key, line) => platform.fileState.setScrollLineFromHost(key, line),
    });
  } catch (error) {
    console.error('[VSCode Webview] Init failed:', error);
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    void start();
  });
} else {
  void start();
}
