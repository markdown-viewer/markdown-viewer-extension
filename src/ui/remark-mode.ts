import { getCurrentDocumentUrl } from '../core/document-utils';
import { escapeHtml } from '../core/markdown-utils';
import type { TranslateFunction } from '../types/core';
import {
  truncate, formatLineRef, getBlockRange, rangesOverlap, isMediaBlock,
  formatExportText,
  findTrLineInBlock, findLiLineInBlock, findCodeLineInBlock, narrowLineInBlock,
  findUnblockedOccurrence, findLineScopeInBlock,
  generateHighlightCSS, findSentenceBounds, SENTENCE_END_RE,
  COLOR_MAP, COLOR_LABELS, SKIP_ANNOTATION_TAGS,
  serializeAnnotations, parseRemarksFile, mergeAnnotations,
  type RemarkColor, type RemarkAnnotation, type HighlightStyle,
} from './remark-utils';

/**
 * Remark Mode — Block-level annotation for rendered Markdown
 *
 * Features:
 * - Toolbar toggle to enter/exit Remark Mode
 * - Text selection → popup with color picker and note input
 * - Block-level highlights using data-line attributes
 * - Right sidebar listing all annotations with delete
 * - Hover tooltip showing annotation note on highlighted blocks
 * - Persistence via chrome.storage.local (keyed by page URL)
 * - Clipboard export in structured prompt format
 */

// ─── Types (re-exported from remark-utils for consumers) ─────────────────────

export type { RemarkColor, RemarkAnnotation } from './remark-utils';

// ─── Inline SVG icons (Lucide, stroke-based, follow currentColor) ────────────
// Matches the top toolbar's icon style (see chrome/src/webview/ui/toolbar.ts).
const ICON_ATTR = 'xmlns="http://www.w3.org/2000/svg" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const REMARK_ICONS = {
  copy: `<svg ${ICON_ATTR}><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>`,
  download: `<svg ${ICON_ATTR}><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/></svg>`,
  import: `<svg ${ICON_ATTR}><path d="M9 17H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-4"/><polyline points="8 12 12 8 16 12"/><line x1="12" x2="12" y1="21" y2="8"/></svg>`,
  trash: `<svg ${ICON_ATTR}><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg>`,
  undo: `<svg ${ICON_ATTR}><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5 5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`,
  check: `<svg ${ICON_ATTR}><path d="M20 6 9 17l-5-5"/></svg>`,
  alert: `<svg ${ICON_ATTR}><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>`,
  close: `<svg ${ICON_ATTR}><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>`,
};

export interface RemarkStorageAdapter {
  get: (keys: string[]) => Promise<Record<string, unknown>>;
  set: (items: Record<string, unknown>) => Promise<void>;
}

export interface RemarkFooterAction {
  id: string;
  label: string;
  title?: string;
  iconSvg?: string;
  primary?: boolean;
  onClick: (annotations: RemarkAnnotation[], formattedPrompt: string) => void | Promise<void>;
}

export interface RemarkModeController {
  isActive(): boolean;
  enter(): void;
  exit(): void;
  getAnnotations(): RemarkAnnotation[];
  flushPendingEdits(): void;
  removeAnnotation(id: string): void;
  updateAnnotationNote(id: string, note: string): void;
  formatPrompt(): string;
  exportToClipboard(): Promise<{ ok: boolean; reason?: string }>;
  downloadAnnotations(): { ok: boolean; reason?: string };
  importAnnotations(): Promise<{ ok: boolean; added?: number; skipped?: number; reason?: string }>;
  loadAnnotations(): Promise<void>;
  /** Re-apply translated strings to the open sidebar after a locale change. */
  applyLocale(): void;
  dispose(): void;
}

export interface RemarkModeOptions {
  /** The container holding rendered markdown blocks with data-line attrs */
  getContainer(): HTMLElement | null;
  /** Get raw markdown source for export context */
  getRawMarkdown(): string;
  /** Active translation function from the viewer runtime */
  translate?: TranslateFunction;
  /** Callback when mode changes */
  onModeChange?(active: boolean): void;
  /** Callback when annotation count changes (for badge on toolbar button) */
  onAnnotationCountChange?(count: number): void;
  /** Storage key for persistence (typically the page URL) */
  getStorageKey?(): string;
  /** Optional platform storage adapter (replaces chrome.storage.local when provided) */
  storageAdapter?: RemarkStorageAdapter;
  /** Optional display/URI label for formatted prompts */
  documentLabel?: () => string;
  /** Optional host-provided footer action buttons rendered in the Remark sidebar */
  customFooterActions?: RemarkFooterAction[];
  sidebarSupplement?: HTMLElement;
  /** Optional offset added when formatting line numbers for display/export (default 0; set 1 for 1-based line numbers) */
  lineNumberOffset?: number;
}

// ─── i18n helper ─────────────────────────────────────────────────────────────

function defaultTranslate(key: string, substitutions?: string | string[]): string {
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n?.getMessage) {
      const msg = chrome.i18n.getMessage(key, substitutions);
      if (msg) return msg;
    }
  } catch {
    // Non-extension context
  }
  return key;
}

// ─── Controller ──────────────────────────────────────────────────────────────

export function createRemarkMode(options: RemarkModeOptions): RemarkModeController {
  const {
    getContainer,
    getRawMarkdown,
    onModeChange,
    onAnnotationCountChange,
    getStorageKey,
    storageAdapter,
    documentLabel,
    customFooterActions,
  } = options;
  const lineNumberOffset = options.lineNumberOffset ?? 0;
  const translate = options.translate || defaultTranslate;

  function getStyleNonce(): string {
    return (document.querySelector('script[nonce], style[nonce]') as HTMLElement | null)?.nonce || '';
  }

  function t(key: string, fallback: string): string {
    const translated = translate(key);
    return !translated || translated === key ? fallback : translated;
  }

  function tf(key: string, fallback: string, substitutions: string | string[]): string {
    const translated = translate(key, substitutions);
    if (!translated || translated === key) {
      const values = Array.isArray(substitutions) ? substitutions : [substitutions];
      return values.reduce((result, value, index) => result.split(`{${index}}`).join(value), fallback);
    }
    return translated;
  }

  // ─── Config (persisted via chrome.storage.local) ────────────────────────────
  const CONFIG_STORAGE_KEY = 'remarkConfig';
  const CONFIG_DEFAULTS = {
    autoDeleteEmpty: true,
    autoDeleteDelay: 400,     // ms wait after blur before auto-delete
    closeAfterCopy: false,    // close file/tab after export
    highlightStyle: 'background' as 'background' | 'underline' | 'wavy' | 'border',
    defaultColor: 'yellow' as RemarkColor,
    fontSize: 13,             // sidebar font size 12-16
  };
  type RemarkConfig = typeof CONFIG_DEFAULTS;
  const config: RemarkConfig = { ...CONFIG_DEFAULTS };

  async function loadConfig(): Promise<void> {
    try {
      if (storageAdapter) {
        const data = await storageAdapter.get([CONFIG_STORAGE_KEY]);
        if (data[CONFIG_STORAGE_KEY] && typeof data[CONFIG_STORAGE_KEY] === 'object') {
          Object.assign(config, data[CONFIG_STORAGE_KEY]);
        }
      } else if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const data = await chrome.storage.local.get(CONFIG_STORAGE_KEY);
        if (data[CONFIG_STORAGE_KEY]) {
          Object.assign(config, data[CONFIG_STORAGE_KEY]);
        }
      } else {
        const stored = localStorage.getItem(CONFIG_STORAGE_KEY);
        if (stored) Object.assign(config, JSON.parse(stored));
      }
    } catch { /* storage unavailable — use defaults */ }
    // Always use the current default — stale persisted values can
    // otherwise keep the old 3000ms delay and prevent the fix from taking effect.
    config.autoDeleteDelay = CONFIG_DEFAULTS.autoDeleteDelay;
  }

  function saveConfig(): void {
    try {
      if (storageAdapter) {
        void storageAdapter.set({ [CONFIG_STORAGE_KEY]: { ...config } });
      } else if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        void chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: { ...config } });
      } else {
        localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config));
      }
    } catch { /* ignore */ }
  }

  function resetConfig(): void {
    Object.assign(config, CONFIG_DEFAULTS);
    saveConfig();
  }

  // Listen for config changes from popup settings page
  if (!storageAdapter && typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[CONFIG_STORAGE_KEY]?.newValue) {
        Object.assign(config, changes[CONFIG_STORAGE_KEY].newValue);
        // Never let external config changes override the delay — it's not a user-facing setting
        config.autoDeleteDelay = CONFIG_DEFAULTS.autoDeleteDelay;
        applyConfigStyles();
        if (active) renderHighlights();
      }
    });
  }

  /** Apply config-driven CSS variables to sidebar + highlights */
  function applyConfigStyles(): void {
    if (sidebarEl) {
      sidebarEl.style.setProperty('--remark-font-size', `${config.fontSize}px`);
    }
    // Dynamic highlight style sheet
    let dynStyle = document.getElementById('remark-dynamic-styles') as HTMLStyleElement;
    if (!dynStyle) {
      dynStyle = document.createElement('style');
      dynStyle.id = 'remark-dynamic-styles';
      const nonce = getStyleNonce();
      if (nonce) dynStyle.nonce = nonce;
      document.head.appendChild(dynStyle);
    }
    dynStyle.textContent = generateHighlightCSS(config.highlightStyle as HighlightStyle);
  }

  let active = false;
  let annotations: RemarkAnnotation[] = [];
  let softDeletedIds: Set<string> = new Set(); // IDs in 5s undo window — excluded from export
  let abortController: AbortController | null = null;
  let boundContainer: HTMLElement | null = null;
  let sidebarEl: HTMLElement | null = null;
  let tooltipEl: HTMLElement | null = null;
  let pendingFocusId: string | null = null; // for focus chain across re-renders
  let sidebarHideCleanupTimer: ReturnType<typeof setTimeout> | null = null;
  let sidebarHideCleanupToken = 0;
  let loadedStorageKey: string | null = null;
  let loadGeneration = 0;
  let inFlightLoadKey: string | null = null;
  let inFlightLoadPromise: Promise<void> | null = null;
  let configLoaded = false;
  let pendingNoteSaveTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingNoteSaveKey: string | null = null;
  const activeObservers = new Set<MutationObserver>();
  const autoDeleteTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const handlePageHide = (): void => {
    flushPendingNoteSave();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', handlePageHide);
  }

  function disconnectObservers(): void {
    for (const obs of activeObservers) {
      obs.disconnect();
    }
    activeObservers.clear();
  }

  function clearAutoDeleteTimers(): void {
    for (const timer of autoDeleteTimers.values()) {
      clearTimeout(timer);
    }
    autoDeleteTimers.clear();
  }

  function flushPendingNoteSave(explicitKey?: string): void {
    if (!pendingNoteSaveTimer) return;
    clearTimeout(pendingNoteSaveTimer);
    pendingNoteSaveTimer = null;
    const keyToSave = explicitKey ?? pendingNoteSaveKey ?? loadedStorageKey ?? storageKey();
    pendingNoteSaveKey = null;
    void saveAnnotations(keyToSave);
  }

  function ensureContainerListeners(): void {
    if (!active || !abortController) return;
    const container = getContainer();
    if (!container || container === boundContainer) return;
    if (boundContainer) {
      boundContainer.classList.remove('remark-mode-active');
    }
    boundContainer = container;
    container.classList.add('remark-mode-active');
    container.addEventListener('mouseup', handleSelection, { signal: abortController.signal });
  }

  function cancelPendingSidebarCleanup(): void {
    sidebarHideCleanupToken += 1;
    if (sidebarHideCleanupTimer !== null) {
      clearTimeout(sidebarHideCleanupTimer);
      sidebarHideCleanupTimer = null;
    }
  }

  function getColorLabel(color: RemarkColor): string {
    switch (color) {
      case 'yellow':
        return t('remark_color_yellow', COLOR_LABELS.yellow);
      case 'green':
        return t('remark_color_green', COLOR_LABELS.green);
      case 'blue':
        return t('remark_color_blue', COLOR_LABELS.blue);
      case 'pink':
        return t('remark_color_pink', COLOR_LABELS.pink);
    }
  }

  function isActive(): boolean {
    return active;
  }

  function enter(): void {
    if (active) return;
    active = true;
    abortController = new AbortController();
    const signal = abortController.signal;

    ensureContainerListeners();

    // Clamp table selection to single cell — prevents cross-cell selection visually
    document.addEventListener('selectionchange', clampTableSelection, { signal });


    document.body.classList.add('remark-panel-open');
    injectStyles();

    // Load config before rendering so sidebar reflects persisted values
    const ready = (storageAdapter && configLoaded) ? Promise.resolve() : loadConfig().then(() => { configLoaded = true; });
    void ready.then(() => {
      if (!active) return; // exited during async load
      renderHighlights();
      showSidebar();
    });

    // Always schedule to catch streamed/async blocks that appear after enter().
    // Handles: container not yet in DOM, [data-line] not yet rendered, and
    // incremental streaming renders where only a partial DOM exists at enter() time.
    scheduleHighlightsAfterRender();

    onModeChange?.(true);
  }

  function exit(): void {
    if (!active) return;
    active = false;
    flushPendingNoteSave();
    disconnectObservers();
    abortController?.abort();
    abortController = null;

    // Commit any pending deletes immediately on exit
    if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
    if (undoQueue.length) { commitPendingDeletes(); }

    hideTooltip();
    onModeChange?.(false); // toolbar state changes immediately

    // Choreographed exit: fade marks, then clear
    const container = boundContainer || getContainer();
    boundContainer = null;
    if (container) {
      container.classList.remove('remark-mode-active');
      container.classList.add('remark-exiting');
      // Marks fade via CSS transition (120ms)
      setTimeout(() => {
        container.classList.remove('remark-exiting');
        if (!active) clearMarks();
      }, 160);
    }
    hideSidebar();
  }

  // ─── Persistence ─────────────────────────────────────────────────────────

  function storageKey(): string {
    if (getStorageKey) return getStorageKey();
    // Normalize against the active document rather than the iframe URL, so
    // workspace mode keys by the current file path instead of viewer-embed.html.
    try {
      const url = new URL(getCurrentDocumentUrl());
      url.hash = '';
      url.search = '';
      return `rmk:${url.href}`;
    } catch {
      const { origin, pathname } = window.location;
      return `rmk:${origin}${pathname}`;
    }
  }

  async function saveAnnotations(targetKey?: string): Promise<void> {
    try {
      const key = targetKey ?? loadedStorageKey ?? storageKey();
      if (loadedStorageKey === null && !targetKey) loadedStorageKey = key;
      // Exclude soft-deleted annotations (in undo window) from persistence
      const toSave = annotations.filter(a => !softDeletedIds.has(a.id));
      if (storageAdapter) {
        await storageAdapter.set({ [key]: toSave });
      } else if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        await chrome.storage.local.set({ [key]: toSave });
      } else {
        localStorage.setItem(key, JSON.stringify(toSave));
      }
    } catch {
      // Silently fail — annotations remain in-memory
    }
  }

  async function loadAnnotations(): Promise<void> {
    const key = storageKey();

    // If a load for this exact document key is already in flight, await it first
    // so callers (like onDocumentChanged) never resolve before annotations arrive.
    if (inFlightLoadPromise && inFlightLoadKey === key) {
      await inFlightLoadPromise;
      if (active) {
        ensureContainerListeners();
        renderHighlights();
        renderSidebarContent();
      }
      return;
    }

    const isSameDocument = loadedStorageKey !== null && loadedStorageKey === key;

    if (loadedStorageKey !== null && loadedStorageKey !== key) {
      // Switched to a different document: flush any pending note edit to the previous key,
      // then clear in-memory state so the previous document's annotations never leak.
      flushPendingNoteSave(loadedStorageKey);
      if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
      undoQueue = [];
      softDeletedIds.clear();
      hideUndoToast();
      clearAutoDeleteTimers();
      clearMarks();
      annotations = [];
    }

    if (isSameDocument && active) {
      // Same document re-rendered (e.g. live file update) while Remark Mode is open:
      // preserve in-progress edits, rebind container if needed, and restore highlights.
      ensureContainerListeners();
      renderHighlights();
      const noteFocused = !!(sidebarEl && document.activeElement?.classList?.contains('remark-sidebar-note-editor')
        && sidebarEl.contains(document.activeElement));
      if (!noteFocused) {
        renderSidebarContent();
      } else {
        if (sidebarEl) {
          for (const ann of annotations) {
            const pill = sidebarEl.querySelector<HTMLElement>(
              `.remark-sidebar-item[data-ann-id="${ann.id}"] .remark-lineref-pill`,
            );
            if (pill) {
              const orphaned = Boolean((ann as RemarkAnnotation & { _orphaned?: boolean })._orphaned);
              const lineRef = formatLineRef(ann.startLine + lineNumberOffset, ann.endLine + lineNumberOffset);
              pill.textContent = `${orphaned ? '⚠️ ' : ''}${lineRef}`;
            }
          }
        }
        updateSidebarCount();
        updateExportBtnState();
      }
      const container = getContainer();
      const hasOrphaned = annotations.some(a => (a as RemarkAnnotation & { _orphaned?: boolean })._orphaned);
      if (!container?.querySelector('[data-line]') || hasOrphaned) {
        scheduleHighlightsAfterRender();
      }
      return;
    }

    const gen = ++loadGeneration;
    inFlightLoadKey = key;

    const task = (async () => {
      let loaded: RemarkAnnotation[] = [];

      try {
        if (storageAdapter) {
          const result = await storageAdapter.get([key]);
          if (result[key] && Array.isArray(result[key])) {
            loaded = result[key] as RemarkAnnotation[];
          }
        } else if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          const result = await chrome.storage.local.get(key);
          if (result[key] && Array.isArray(result[key])) {
            loaded = result[key];
          }
        } else {
          const stored = localStorage.getItem(key);
          if (stored) {
            const parsed = JSON.parse(stored);
            if (Array.isArray(parsed)) loaded = parsed;
          }
        }
      } catch {
        // Start with empty annotations
      }

      if (gen !== loadGeneration) return;

      loadedStorageKey = key;
      annotations = loaded;
      // Clean up empty annotations that may have been persisted before auto-delete
      const before = annotations.length;
      annotations = annotations.filter(a => a.note && a.note.trim());
      if (annotations.length !== before) {
        await saveAnnotations(key);
        if (gen !== loadGeneration) return;
      }
      if (active) {
        ensureContainerListeners();
        renderHighlights();
        renderSidebarContent();
        const container = getContainer();
        const hasOrphaned = annotations.some(a => (a as RemarkAnnotation & { _orphaned?: boolean })._orphaned);
        if (!container?.querySelector('[data-line]') || hasOrphaned) {
          scheduleHighlightsAfterRender();
        }
      } else {
        notifyCount();
        // If URL contains ?remarker=true, always auto-enter after DOM is ready
        if (typeof window !== 'undefined' && window.location.search.includes('remarker=true')) {
          enter();
        } else if (annotations.length > 0) {
          // Not auto-entering, but schedule highlights so badge renders after DOM is ready
          scheduleHighlightsAfterRender();
        }
      }
    })();

    inFlightLoadPromise = task;
    try {
      await task;
    } finally {
      if (inFlightLoadPromise === task) {
        inFlightLoadPromise = null;
        inFlightLoadKey = null;
      }
    }
  }

  function scheduleHighlightsAfterRender(): void {
    // Watches for new [data-line] blocks being added to the container (streaming render).
    // Only reacts to additions of block elements, NOT to highlight spans added by
    // renderHighlights() itself — preventing infinite loops.
    // Debounces to coalesce burst renders; self-disconnects after the DOM stabilises.
    function watchContainer(container: Element): void {
      // Immediate render if blocks already exist.
      if (container.querySelector('[data-line]')) {
        if (active) { ensureContainerListeners(); renderHighlights(); renderSidebarContent(); } else { notifyCount(); }
      }

      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      let stableTimer: ReturnType<typeof setTimeout> | null = null;
      const DEBOUNCE_MS = 150;
      const STABLE_MS = 3000;   // disconnect 3 s after the last new block arrives
      const MAX_MS = 15000;     // hard cap to avoid leaks on very large files

      const obs = new MutationObserver((mutations) => {
        // Only react when new [data-line] block elements are added, not when
        // renderHighlights() inserts its own highlight spans (no data-line attr).
        const hasNewBlock = mutations.some(m =>
          [...m.addedNodes].some(n =>
            n instanceof Element &&
            (n.hasAttribute('data-line') || n.querySelector('[data-line]') !== null)
          )
        );
        if (!hasNewBlock) return;

        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          if (active) { ensureContainerListeners(); renderHighlights(); renderSidebarContent(); } else { notifyCount(); }
        }, DEBOUNCE_MS);

        // Reset the stability timer so we disconnect only after a quiet period.
        if (stableTimer) clearTimeout(stableTimer);
        stableTimer = setTimeout(() => { obs.disconnect(); activeObservers.delete(obs); }, STABLE_MS);
      });

      activeObservers.add(obs);
      obs.observe(container, { childList: true, subtree: true });
      setTimeout(() => { obs.disconnect(); activeObservers.delete(obs); }, MAX_MS);
    }

    const container = getContainer();
    if (container) {
      watchContainer(container);
      return;
    }

    // Container not yet in DOM (e.g., ?remarker=true fires before markdown renders).
    // Watch document.body until the container element appears.
    const bodyObs = new MutationObserver(() => {
      const c = getContainer();
      if (c) {
        bodyObs.disconnect();
        activeObservers.delete(bodyObs);
        watchContainer(c);
      }
    });
    activeObservers.add(bodyObs);
    bodyObs.observe(document.body, { childList: true, subtree: true });
  }

  // ─── Selection Handling ──────────────────────────────────────────────────

  /** Clamp selection to stay within a single table cell */
  function clampTableSelection(): void {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const startEl = range.startContainer instanceof HTMLElement
      ? range.startContainer : range.startContainer.parentElement;
    const startCell = startEl?.closest('td, th');
    if (!startCell) return; // Not in a table — no clamping needed
    const endEl = range.endContainer instanceof HTMLElement
      ? range.endContainer : range.endContainer.parentElement;
    const endCell = endEl?.closest('td, th');
    if (endCell === startCell) return; // Within same cell — OK
    // Selection crossed cell boundary — clamp to starting cell
    const clamped = document.createRange();
    clamped.setStart(range.startContainer, range.startOffset);
    clamped.setEnd(startCell, startCell.childNodes.length);
    sel.removeAllRanges();
    sel.addRange(clamped);
  }

  function handleSelection(): void {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;

    const container = getContainer();
    if (!container) return;

    // Only activate remark on manual text selection (drag), not on click
    if (sel.isCollapsed) {
      return;
    }

    let range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) return;

    // Table guard: if selection somehow crosses cell boundary, ignore
    const startNode = range.startContainer;
    const startEl = startNode instanceof HTMLElement ? startNode : startNode.parentElement;
    if (startEl?.closest('td, th')) {
      const endNode = range.endContainer;
      const endEl = endNode instanceof HTMLElement ? endNode : endNode.parentElement;
      const startCell = startEl.closest('td, th');
      const endCell = endEl?.closest('td, th');
      if (startCell !== endCell) return; // Cross-cell — should not happen due to clamp
    }

    const selectedText = sel.toString().trim();
    if (!selectedText) return;

    const { startLine, endLine, blockId, startBlock } = findBlockRange(range, container);
    if (startLine < 0) return;

    // Skip media blocks (images, charts, diagrams)
    if (startBlock && isMediaBlock(startBlock)) return;

    // Deduplicate: if same text already annotated in same block, scroll to it
    const existing = annotations.find(a =>
      a.selectedText === selectedText && a.startLine === startLine && !softDeletedIds.has(a.id)
    );
    if (existing) {
      sel.removeAllRanges();
      onMarkClick(existing.id);
      return;
    }

    // Create annotation with precise mark from live Range
    createAndFocusSidebar(selectedText, startLine, endLine, range, blockId);
    sel.removeAllRanges();
  }

  function handleClickToAnnotate(sel: Selection, container: HTMLElement): void {
    const anchor = sel.anchorNode;
    if (!anchor || !container.contains(anchor)) return;

    // Don't trigger on mark clicks (handled by onMarkClick)
    const el = anchor instanceof HTMLElement ? anchor : anchor.parentElement;
    if (el?.closest('mark.remark-ann')) return;

    // Find block
    const block = findBlockAncestor(anchor, container);
    if (!block || isMediaBlock(block)) return;

    // For table clicks, narrow to the clicked cell
    const cell = el?.closest('td, th') as HTMLElement | null;
    const scope = cell || block;

    const fullText = scope.textContent || '';
    if (!fullText.trim()) return;

    // Find the sentence around the click offset
    const offset = sel.anchorOffset;
    // Walk text nodes to find global offset in scope
    let globalOffset = 0;
    const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
    let found = false;
    while (walker.nextNode()) {
      if (walker.currentNode === anchor) {
        globalOffset += offset;
        found = true;
        break;
      }
      globalOffset += (walker.currentNode as Text).textContent!.length;
    }
    if (!found) globalOffset = 0;

    // Find sentence boundaries
    const bounds = findSentenceBounds(fullText, globalOffset);

    const sentenceText = fullText.slice(bounds.start, bounds.end).trim();
    if (!sentenceText) return;

    const startLine = Number(block.getAttribute('data-line')) || 0;
    const lineCount = Number(block.getAttribute('data-line-count')) || 1;
    const endLine = startLine + lineCount - 1;

    // Deduplicate
    const existing = annotations.find(a =>
      a.selectedText === sentenceText && a.startLine === startLine && !softDeletedIds.has(a.id)
    );
    if (existing) { onMarkClick(existing.id); return; }

    // Create range for the sentence text
    const range = findTextRange(scope, sentenceText);
    if (!range) return;

    createAndFocusSidebar(sentenceText, startLine, endLine, range,
      block.getAttribute('data-block-id') || undefined);
  }


  function findBlockRange(range: Range, container: HTMLElement): { startLine: number; endLine: number; blockId?: string; startBlock: HTMLElement | null } {
    const startBlock = findBlockAncestor(range.startContainer, container);
    const endBlock = findBlockAncestor(range.endContainer, container);

    if (!startBlock) return { startLine: -1, endLine: -1, startBlock: null };

    const startLine = Number(startBlock.getAttribute('data-line')) || 0;
    const startCount = Number(startBlock.getAttribute('data-line-count')) || 1;

    // Browser Range boundary quirk: when a selection ends exactly at the start of the
    // next sibling block (offset 0 of the next div.md-block), endContainer lands on that
    // next block rather than inside the current one.  Treat this as a single-block
    // selection ending at the end of startBlock.
    const isBoundaryEnd = endBlock && endBlock !== startBlock && range.endOffset === 0;

    if (!endBlock || endBlock === startBlock || isBoundaryEnd) {
      const narrow = narrowLineInBlock(range.startContainer, range.startOffset, range.endContainer, range.endOffset, startBlock);
      return {
        startLine: narrow?.startLine ?? startLine,
        endLine: narrow?.endLine ?? (startLine + startCount - 1),
        blockId: startBlock.getAttribute('data-block-id') || undefined,
        startBlock,
      };
    }

    const endLine = Number(endBlock.getAttribute('data-line')) || 0;
    const endCount = Number(endBlock.getAttribute('data-line-count')) || 1;

    // Cross-block selection: try to narrow each endpoint independently
    const startNarrow = narrowLineInBlock(range.startContainer, range.startOffset, range.startContainer, range.startOffset, startBlock);
    const endNarrow = narrowLineInBlock(range.endContainer, range.endOffset, range.endContainer, range.endOffset, endBlock);
    return {
      startLine: startNarrow?.startLine ?? startLine,
      endLine: endNarrow?.endLine ?? (endLine + endCount - 1),
      blockId: startBlock.getAttribute('data-block-id') || undefined,
      startBlock,
    };
  }




  function findBlockAncestor(node: Node, container: HTMLElement): HTMLElement | null {
    let el: HTMLElement | null = node instanceof HTMLElement ? node : node.parentElement;
    while (el && el !== container) {
      if (el.hasAttribute('data-line') && el.hasAttribute('data-block-id')) return el;
      el = el.parentElement;
    }
    return null;
  }

  // ─── Hover Tooltip ─────────────────────────────────────────────────────────

  function handleHover(e: Event): void {
    // Show tooltip when hovering over a marked annotation
    const mark = (e.target as HTMLElement).closest?.('mark.remark-ann') as HTMLElement | null;
    if (!mark) return;
    const annId = mark.dataset.annId;
    if (!annId) return;

    const ann = annotations.find(a => a.id === annId);
    if (!ann || !ann.note) return; // Only show tooltip if there's a note

    showTooltip(mark, [ann]);
  }

  function handleHoverOut(e: Event): void {
    const mark = (e.target as HTMLElement).closest?.('mark.remark-ann') as HTMLElement | null;
    if (!mark) {
      // Also handle moving away from tooltip itself
      const tooltip = (e.target as HTMLElement).closest?.('.remark-tooltip');
      if (!tooltip) return;
    }
    const related = (e as MouseEvent).relatedTarget as HTMLElement | null;
    if (related && (related.closest?.('.remark-tooltip') || related.closest?.('mark.remark-ann'))) {
      return;
    }
    hideTooltip();
  }

  function showTooltip(anchor: HTMLElement, anns: RemarkAnnotation[]): void {
    // Only show tooltip for annotations that have a note written
    const annsWithNote = anns.filter(a => a.note);
    if (annsWithNote.length === 0) return;

    hideTooltip();
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'remark-tooltip';

    const items = annsWithNote.map(a => {
      return `<div class="remark-tooltip-item">${COLOR_MAP[a.color].emoji} ${escapeHtml(a.note)}</div>`;
    }).join('');

    tooltipEl.innerHTML = items;
    document.body.appendChild(tooltipEl);

    const rect = anchor.getBoundingClientRect();
    tooltipEl.style.top = `${rect.top - tooltipEl.offsetHeight - 6}px`;
    tooltipEl.style.left = `${rect.left}px`;

    // Keep in viewport
    if (tooltipEl.offsetTop < 4) {
      tooltipEl.style.top = `${rect.bottom + 6}px`;
    }

    tooltipEl.addEventListener('mouseleave', () => hideTooltip());
  }

  function hideTooltip(): void {
    if (tooltipEl) {
      tooltipEl.remove();
      tooltipEl = null;
    }
  }

  // ─── Precise Mark Highlighting ───────────────────────────────────────────────

  /**
   * Find text within a DOM subtree and return a Range spanning it.
   * Skips existing <mark> elements to avoid double-wrapping.
   */
  function findTextRange(root: Element, text: string): Range | null {
    // Collect every text node, flagging those already inside a mark. Marked
    // text must still count toward offsets (it is part of root.textContent),
    // but a new match may not overlap it.
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    const segments: Array<{ text: string; blocked: boolean }> = [];
    let node: Node | null;
    while ((node = walker.nextNode())) {
      nodes.push(node as Text);
      segments.push({
        text: (node as Text).textContent || '',
        blocked: !!(node as Text).parentElement?.closest('mark.remark-ann'),
      });
    }

    const idx = findUnblockedOccurrence(segments, text);
    if (idx === -1) return null;

    let charCount = 0;
    let startNode: Text | null = null;
    let startOffset = 0;
    let endNode: Text | null = null;
    let endOffset = 0;
    for (let i = 0; i < nodes.length; i++) {
      const len = segments[i].text.length;
      if (!startNode && charCount + len > idx) {
        startNode = nodes[i];
        startOffset = idx - charCount;
      }
      if (startNode && charCount + len >= idx + text.length) {
        endNode = nodes[i];
        endOffset = idx + text.length - charCount;
        break;
      }
      charCount += len;
    }

    if (!startNode || !endNode) return null;
    try {
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode, endOffset);
      return range;
    } catch { return null; }
  }

  /**
   * Locate an annotation's text inside a block, preferring the exact table
   * row / list item its startLine points at so repeated words in other rows
   * are not picked instead.
   */
  function findAnnotationRange(block: Element, ann: RemarkAnnotation): Range | null {
    const scope = findLineScopeInBlock(block, ann.startLine);
    return (scope && findTextRange(scope, ann.selectedText)) || findTextRange(block, ann.selectedText);
  }

  /**
   * Collect text nodes within a Range, splitting at boundaries.
   * Skips table-structural whitespace nodes (children of tr/tbody/thead/table).
   */
  function getTextNodesInRange(range: Range): Array<{ node: Text; start: number; end: number }> {
    const nodes: Array<{ node: Text; start: number; end: number }> = [];
    const root = range.commonAncestorContainer;
    const walker = document.createTreeWalker(
      root.nodeType === Node.TEXT_NODE ? root.parentNode! : root,
      NodeFilter.SHOW_TEXT
    );
    const TABLE_STRUCTURAL = new Set(['TR', 'TBODY', 'THEAD', 'TFOOT', 'TABLE']);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if ((node as Text).parentElement?.closest('mark.remark-ann')) continue;
      if (!range.intersectsNode(node)) continue;
      // Skip whitespace-only text nodes that are direct children of table structural elements
      const parentTag = (node as Text).parentElement?.tagName;
      if (parentTag && TABLE_STRUCTURAL.has(parentTag) && !(node as Text).textContent?.trim()) continue;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : (node as Text).textContent!.length;
      if (start < end) nodes.push({ node: node as Text, start, end });
    }
    return nodes;
  }

  const BLOCK_TAGS = new Set(['LI', 'TD', 'TH', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'DIV', 'BLOCKQUOTE', 'PRE']);

  /** Check if a Range spans across block-level element boundaries (e.g., multiple <li>) */
  function rangeSpansBlockElements(range: Range): boolean {
    const startEl = range.startContainer instanceof HTMLElement ? range.startContainer : range.startContainer.parentElement;
    const endEl = range.endContainer instanceof HTMLElement ? range.endContainer : range.endContainer.parentElement;
    if (!startEl || !endEl) return false;
    const startBlock = startEl.closest('li, td, th, p, pre');
    const endBlock = endEl.closest('li, td, th, p, pre');
    return !!(startBlock && endBlock && startBlock !== endBlock);
  }

  /**
   * Wrap a Range with <mark> elements. Returns the first mark, or null on failure.
   * Handles both simple (single text node) and complex (multi-node) cases.
   */
  function applyMark(range: Range, id: string, color: RemarkColor): HTMLElement | null {
    const cls = `remark-ann remark-ann-${color}`;

    // Detect if range spans block-level elements (li, td, p, etc.)
    // In that case, extractContents would rip block structure → go straight to per-node wrap
    const spansBlocks = rangeSpansBlockElements(range);

    // Strategy 1: extractContents (works when range is within a single inline context)
    if (!spansBlocks) {
      try {
        const contents = range.extractContents();
        const mark = document.createElement('mark');
        mark.className = cls;
        mark.dataset.annId = id;
        mark.addEventListener('click', (e) => { e.stopPropagation(); onMarkClick(id); });
        mark.appendChild(contents);
        range.insertNode(mark);
        return mark;
      } catch {
        // Falls through to multi-node wrap
      }
    }

    // Strategy 2: Wrap each text node independently
    const textNodes = getTextNodesInRange(range);
    let first: HTMLElement | null = null;
    for (const { node, start, end } of textNodes) {
      try {
        const r = document.createRange();
        r.setStart(node, start);
        r.setEnd(node, end);
        const mark = document.createElement('mark');
        mark.className = cls;
        mark.dataset.annId = id;
        mark.dataset.annSeq = first ? 'cont' : 'first';
        mark.addEventListener('click', (e) => { e.stopPropagation(); onMarkClick(id); });
        r.surroundContents(mark);
        if (!first) first = mark;
      } catch {
        // Skip nodes that can't be wrapped
      }
    }
    return first;
  }

  /**
   * Remove all <mark> elements, preserving their content.
   */
  function clearMarks(): void {
    const container = getContainer();
    if (!container) return;
    container.querySelectorAll('mark.remark-ann').forEach(mark => {
      const parent = mark.parentNode!;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
    });
    // Normalize text nodes that were split by mark insertion
    container.normalize();
  }

  /**
   * Restore marks for all annotations by searching their selectedText in the DOM.
   * When lines have shifted, uniquely relocate annotations whose selectedText
   * matches exactly once across all rendered [data-line] blocks.
   */
  function restoreMarks(): void {
    const container = getContainer();
    if (!container) return;

    const blocks = Array.from(container.querySelectorAll<HTMLElement>('[data-line]'));
    const visibleAnnotations = annotations.filter(a => !softDeletedIds.has(a.id));
    let relocatedAny = false;

    for (const ann of visibleAnnotations) {
      delete (ann as RemarkAnnotation & { _orphaned?: boolean })._orphaned;
      let marked = false;

      // Pass 1: Fast path — look in block(s) overlapping the recorded [startLine, endLine]
      for (const block of blocks) {
        const { start: blockLine, end: blockEnd } = getBlockRange(block);
        if (!rangesOverlap(blockLine, blockEnd, ann.startLine, ann.endLine)) continue;

        const range = findAnnotationRange(block, ann);
        if (range) {
          const narrowed = narrowLineInBlock(
            range.startContainer,
            range.startOffset,
            range.endContainer,
            range.endOffset,
            block,
          );
          if (narrowed && (ann.startLine !== narrowed.startLine || ann.endLine !== narrowed.endLine)) {
            ann.startLine = narrowed.startLine;
            ann.endLine = narrowed.endLine;
            relocatedAny = true;
          }
          applyMark(range, ann.id, ann.color);
          marked = true;
          break;
        }
      }

      // Pass 2: Fallback relocation — scan all non-media [data-line] blocks for a unique exact match
      if (!marked && ann.selectedText) {
        let totalMatches = 0;
        let uniqueBlock: HTMLElement | null = null;
        let uniqueRange: Range | null = null;

        for (const block of blocks) {
          if (isMediaBlock(block)) continue;
          const text = block.textContent || '';
          const firstIdx = text.indexOf(ann.selectedText);
          if (firstIdx === -1) continue;
          totalMatches += 1;
          if (text.indexOf(ann.selectedText, firstIdx + 1) !== -1) {
            totalMatches += 1; // multiple occurrences inside the same block -> ambiguous
          }
          if (totalMatches > 1) break;
          const candidateRange = findTextRange(block, ann.selectedText);
          if (candidateRange) {
            uniqueBlock = block;
            uniqueRange = candidateRange;
          }
        }

        if (totalMatches === 1 && uniqueBlock && uniqueRange) {
          const { start: blockStart, end: blockEnd } = getBlockRange(uniqueBlock);
          const narrowed = narrowLineInBlock(
            uniqueRange.startContainer,
            uniqueRange.startOffset,
            uniqueRange.endContainer,
            uniqueRange.endOffset,
            uniqueBlock,
          );
          const nextStart = narrowed?.startLine ?? blockStart;
          const nextEnd = narrowed?.endLine ?? blockEnd;
          const nextBlockId = uniqueBlock.getAttribute('data-block-id') || undefined;
          const changed = ann.startLine !== nextStart
            || ann.endLine !== nextEnd
            || (nextBlockId !== undefined && ann.blockId !== nextBlockId);
          ann.startLine = nextStart;
          ann.endLine = nextEnd;
          if (nextBlockId) ann.blockId = nextBlockId;
          applyMark(uniqueRange, ann.id, ann.color);
          marked = true;
          if (changed) relocatedAny = true;
        }
      }

      // If text not found or ambiguous (document changed), annotation is "orphaned"
      // It still appears in sidebar with ⚠️ but no inline mark
      if (!marked) {
        // Tag for sidebar display
        (ann as RemarkAnnotation & { _orphaned?: boolean })._orphaned = true;
      }
    }

    if (relocatedAny) {
      void saveAnnotations();
    }
  }

  /**
   * Click on an inline <mark> → scroll sidebar to that annotation + focus textarea
   */
  function onMarkClick(annId: string): void {
    if (!sidebarEl) return;
    const item = sidebarEl.querySelector<HTMLElement>(`.remark-sidebar-item[data-ann-id="${annId}"]`);
    const ta = item?.querySelector<HTMLTextAreaElement>('.remark-sidebar-note-editor');
    if (item) {
      item.scrollIntoView({ behavior: 'auto', block: 'nearest' });
      // Landing pulse on sidebar item
      item.classList.add('remark-item-landing');
      setTimeout(() => item.classList.remove('remark-item-landing'), 800);
    }
    if (ta) ta.focus();

    // Landing pulse on marks
    const container = getContainer();
    if (container) {
      container.querySelectorAll<HTMLElement>(`mark[data-ann-id="${annId}"]`).forEach(m => {
        m.classList.add('remark-landing');
        setTimeout(() => m.classList.remove('remark-landing'), 800);
      });
    }
  }

  // ─── Sidebar-first creation ────────────────────────────────────────────────

  function createAndFocusSidebar(selectedText: string, startLine: number, endLine: number, range: Range, blockId?: string): void {
    const annId = generateId();
    const ann: RemarkAnnotation = {
      id: annId, startLine, endLine, selectedText,
      note: '', color: config.defaultColor, timestamp: Date.now(), blockId,
    };
    annotations.push(ann);

    // Apply inline mark directly from the live Range (most reliable)
    applyMark(range, annId, ann.color);

    renderSidebarContent();
    notifyCount();
    void saveAnnotations();

    // Focus the new item's textarea in sidebar
    requestAnimationFrame(() => {
      const item = sidebarEl?.querySelector(`.remark-sidebar-item[data-ann-id="${annId}"]`);
      const ta = item?.querySelector<HTMLTextAreaElement>('.remark-sidebar-note-editor');
      if (ta) {
        item?.scrollIntoView({ behavior: 'auto', block: 'nearest' });
        ta.focus();
      }
    });
  }

  // ─── Annotations ───────────────────────────────────────────────────────────

  function notifyCount(): void {
    const visibleCount = annotations.filter(a => !softDeletedIds.has(a.id)).length;
    onAnnotationCountChange?.(visibleCount);
  }

  function updateSidebarCount(): void {
    if (!sidebarEl) return;
    const countEl = sidebarEl.querySelector('.remark-sidebar-count');
    if (!countEl) return;
    const visibleCount = annotations.filter(a => !softDeletedIds.has(a.id)).length;
    countEl.textContent = visibleCount > 0 ? `(${visibleCount})` : '';
  }

  function addAnnotation(
    selectedText: string, note: string, color: RemarkColor,
    startLine: number, endLine: number, blockId?: string
  ): void {
    const ann: RemarkAnnotation = {
      id: generateId(),
      startLine,
      endLine,
      selectedText,
      note,
      color,
      timestamp: Date.now(),
      blockId,
    };
    annotations.push(ann);
    renderHighlights();
    renderSidebarContent();
    notifyCount();
    void saveAnnotations();
  }

  function updateExportBtnState(): void {
    const hasVisible = annotations.some(a => !softDeletedIds.has(a.id));
    const exportBtn = sidebarEl?.querySelector<HTMLButtonElement>('.remark-sidebar-export');
    if (exportBtn) {
      exportBtn.disabled = !hasVisible;
      exportBtn.style.opacity = hasVisible ? '' : '0.5';
      exportBtn.style.cursor = hasVisible ? '' : 'not-allowed';
    }
    sidebarEl?.querySelectorAll<HTMLButtonElement>('.remark-footer-btn').forEach(btn => {
      const isBusy = btn.classList.contains('remark-footer-btn-busy');
      btn.disabled = isBusy || !hasVisible;
    });
  }

  // ─── Undo Toast System ─────────────────────────────────────────────────────
  // Gmail-style: item disappears immediately, quiet toast with Undo at sidebar bottom.
  // No countdown, no progress bar, no dimmed corpse.

  let undoQueue: Array<{ id: string; ann: RemarkAnnotation }> = [];
  let undoTimer: ReturnType<typeof setTimeout> | null = null;
  const UNDO_MS = 5000;

  function showUndoToast(): void {
    if (!sidebarEl) return;
    let toast = sidebarEl.querySelector<HTMLElement>('.remark-undo-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'remark-undo-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      const footer = sidebarEl.querySelector('.remark-sidebar-footer');
      if (footer) sidebarEl.insertBefore(toast, footer);
      else sidebarEl.appendChild(toast);
    }
    const count = undoQueue.length;
    const label = count > 1
      ? `${t('remark_deleted', 'Deleted')} ${count}`
      : t('remark_deleted', 'Deleted');
    toast.innerHTML = `<span>${label}</span><button class="remark-undo-btn">${REMARK_ICONS.undo}<span class="remark-btn-label">${t('remark_undo', 'Undo')}</span></button>`;
    toast.style.display = 'flex';

    toast.querySelector('.remark-undo-btn')?.addEventListener('click', () => {
      if (undoTimer) { clearTimeout(undoTimer); undoTimer = null; }
      for (const entry of undoQueue) {
        softDeletedIds.delete(entry.id);
        // Restore if already removed from array
        if (!annotations.find(a => a.id === entry.id)) {
          annotations.push(entry.ann);
        }
      }
      undoQueue = [];
      hideUndoToast();
      renderHighlights();
      renderSidebarContent();
      notifyCount();
      updateExportBtnState();
      void saveAnnotations();
    }, { once: true });

    // Reset the commit timer
    if (undoTimer) clearTimeout(undoTimer);
    undoTimer = setTimeout(commitPendingDeletes, UNDO_MS);
  }

  function hideUndoToast(): void {
    const toast = sidebarEl?.querySelector<HTMLElement>('.remark-undo-toast');
    if (toast) toast.style.display = 'none';
  }

  function commitPendingDeletes(): void {
    undoTimer = null;
    for (const entry of undoQueue) {
      annotations = annotations.filter(a => a.id !== entry.id);
      softDeletedIds.delete(entry.id);
    }
    undoQueue = [];
    hideUndoToast();
    notifyCount();
    void saveAnnotations();
  }

  function removeAnnotation(id: string): void {
    const ann = annotations.find(a => a.id === id);
    if (!ann) return;
    // Optimistic delete: disappear immediately, undo via toast
    softDeletedIds.add(id);
    undoQueue.push({ id, ann: { ...ann } });
    updateExportBtnState();
    // Remove marks for this annotation
    removeMarksForAnnotation(id);
    // Animate sidebar item collapse instead of full re-render
    const sidebarItem = sidebarEl?.querySelector<HTMLElement>(`.remark-sidebar-item[data-ann-id="${id}"]`);
    if (sidebarItem) {
      sidebarItem.classList.add('remark-item-collapsing');
      setTimeout(() => sidebarItem.remove(), 500);
    }
    notifyCount();
    updateSidebarCount();
    showUndoToast();
    void saveAnnotations(); // Persist immediately so refresh reflects deletion
  }

  /** Remove annotation silently (no undo toast) — used for auto-delete empty */
  function silentRemoveAnnotation(id: string): void {
    const idx = annotations.findIndex(a => a.id === id);
    if (idx === -1) return;
    annotations.splice(idx, 1);
    removeMarksForAnnotation(id);
    // Remove sidebar item directly (already collapsed by CSS animation)
    const sidebarItem = sidebarEl?.querySelector<HTMLElement>(`.remark-sidebar-item[data-ann-id="${id}"]`);
    if (sidebarItem) sidebarItem.remove();
    updateSidebarCount();
    updateExportBtnState();
    notifyCount();
    void saveAnnotations();
  }

  /** Remove inline <mark> elements for a specific annotation */
  function removeMarksForAnnotation(id: string): void {
    const container = getContainer();
    if (!container) return;
    container.querySelectorAll<HTMLElement>(`mark[data-ann-id="${id}"]`).forEach(mark => {
      const parent = mark.parentNode!;
      while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
      parent.removeChild(mark);
    });
    container.normalize();
  }

  function updateAnnotationNote(id: string, note: string): void {
    const ann = annotations.find(a => a.id === id);
    if (!ann) return;
    ann.note = note;
    renderSidebarContent();
    void saveAnnotations();
  }

  function getAnnotations(): RemarkAnnotation[] {
    return [...annotations];
  }

  // ─── Sidebar ───────────────────────────────────────────────────────────────

  function showSidebar(): void {
    const el = document.getElementById('remark-sidebar');
    if (!el) return;
    cancelPendingSidebarCleanup();
    sidebarEl = el;

    // Always inject fresh content (innerHTML is cleared after hide transition)
    el.innerHTML = `
      <div class="remark-sidebar-header">
        <span class="remark-sidebar-title">${t('remark_sidebar_title', 'Remarks')} <span class="remark-sidebar-count"></span></span>
        <div class="remark-sidebar-actions">
          <button class="remark-sidebar-export" title="${t('remark_copy_tooltip', 'Copy all remarks to clipboard')}" aria-label="${t('remark_copy_tooltip', 'Copy all remarks to clipboard')}">${REMARK_ICONS.copy}</button>
          <button class="remark-sidebar-download" title="${t('remark_download_tooltip', 'Download remarks as a file')}" aria-label="${t('remark_download_tooltip', 'Download remarks as a file')}">${REMARK_ICONS.download}</button>
          <button class="remark-sidebar-import" title="${t('remark_import_tooltip', 'Import & merge remarks from a file')}" aria-label="${t('remark_import_tooltip', 'Import & merge remarks from a file')}">${REMARK_ICONS.import}</button>
          <button class="remark-sidebar-clear" title="${t('remark_clear_all', 'Clear all remarks')}" aria-label="${t('remark_clear_all', 'Clear all remarks')}">${REMARK_ICONS.trash}</button>
        </div>
      </div>
      <div class="remark-sidebar-list"></div>
    `;

    if (options.sidebarSupplement) el.querySelector('.remark-sidebar-list')?.before(options.sidebarSupplement);
    el.classList.remove('remark-sidebar-closed');
    applyConfigStyles();

    // Wire export button: copy and reset (no auto-exit, allows repeated copy)
    const exportBtn = el.querySelector<HTMLButtonElement>('.remark-sidebar-export');
    exportBtn?.addEventListener('click', async () => {
      const result = await exportToClipboard();
      if (exportBtn) {
        if (result.ok) {
          if (config.closeAfterCopy) {
            exportBtn.innerHTML = REMARK_ICONS.check;
            exportBtn.disabled = true;
            let countdown = 3;
            const tick = (): void => {
              if (countdown <= 0) { window.close(); return; }
              exportBtn.innerHTML = `${REMARK_ICONS.check}<span class="remark-btn-label">${countdown}</span>`;
              countdown--;
              setTimeout(tick, 1000);
            };
            setTimeout(tick, 1000); // 1s showing check then start countdown
            return;
          }
          exportBtn.innerHTML = REMARK_ICONS.check;
          exportBtn.disabled = true;
          setTimeout(() => {
            exportBtn.innerHTML = REMARK_ICONS.copy;
            exportBtn.disabled = false;
          }, 2000);
        } else {
          exportBtn.innerHTML = REMARK_ICONS.alert;
          setTimeout(() => { exportBtn.innerHTML = REMARK_ICONS.copy; exportBtn.disabled = false; }, 2000);
        }
      }
    });

    // Set initial copy button disabled state
    updateExportBtnState();

    // Wire download button — save remarks as a portable JSON file
    const downloadBtn = el.querySelector<HTMLButtonElement>('.remark-sidebar-download');
    downloadBtn?.addEventListener('click', () => {
      const result = downloadAnnotations();
      if (!downloadBtn) return;
      downloadBtn.innerHTML = result.ok ? REMARK_ICONS.check : REMARK_ICONS.alert;
      setTimeout(() => { downloadBtn.innerHTML = REMARK_ICONS.download; }, 1500);
    });

    // Wire import button — merge remarks from a chosen JSON file
    const importBtn = el.querySelector<HTMLButtonElement>('.remark-sidebar-import');
    importBtn?.addEventListener('click', async () => {
      const result = await importAnnotations();
      if (!importBtn) return;
      if (result.ok) {
        importBtn.innerHTML = REMARK_ICONS.check;
      } else if (result.reason && result.reason !== 'cancelled' && result.reason !== 'no-file') {
        importBtn.innerHTML = REMARK_ICONS.alert;
      } else {
        return; // silent on cancel
      }
      setTimeout(() => { importBtn.innerHTML = REMARK_ICONS.import; }, 1800);
    });

    // Wire clear-all button — uses unified undo toast system
    const clearBtn = el.querySelector<HTMLButtonElement>('.remark-sidebar-clear');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        const activeAnns = annotations.filter(a => !softDeletedIds.has(a.id));
        if (activeAnns.length === 0) return;
        // Queue all active annotations for undo
        for (const ann of activeAnns) {
          softDeletedIds.add(ann.id);
          undoQueue.push({ id: ann.id, ann: { ...ann } });
        }
        updateExportBtnState();
        renderHighlights();
        renderSidebarContent();
        notifyCount();
        showUndoToast();
        void saveAnnotations(); // Persist immediately so refresh reflects deletion
      });
    }

    // Optional host-provided footer action buttons (e.g., send-to-host / review workflows)
    if (customFooterActions && customFooterActions.length > 0) {
      const footer = document.createElement('div');
      footer.className = 'remark-sidebar-footer';
      for (const action of customFooterActions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = action.primary
          ? 'remark-footer-btn remark-footer-btn-primary'
          : 'remark-footer-btn';
        btn.dataset.remarkAction = action.id;
        const tooltip = action.title || action.label;
        btn.title = tooltip;
        btn.setAttribute('aria-label', tooltip);
        if (action.iconSvg) {
          const iconSpan = document.createElement('span');
          iconSpan.className = 'remark-footer-btn-icon';
          iconSpan.setAttribute('aria-hidden', 'true');
          iconSpan.innerHTML = action.iconSvg;
          btn.appendChild(iconSpan);
        }
        const labelSpan = document.createElement('span');
        labelSpan.className = 'remark-footer-btn-label';
        labelSpan.textContent = action.label;
        btn.appendChild(labelSpan);

        btn.addEventListener('click', async () => {
          if (btn.disabled) return;
          flushPendingNoteSave();
          const visible = annotations.filter(a => !softDeletedIds.has(a.id));
          if (visible.length === 0) return;
          const prompt = formatExport();
          btn.disabled = true;
          btn.classList.add('remark-footer-btn-busy');
          try {
            await action.onClick(visible.map(a => ({ ...a })), prompt);
          } catch {
            // Host action handles its own error reporting
          } finally {
            btn.classList.remove('remark-footer-btn-busy');
            updateExportBtnState();
          }
        });
        footer.appendChild(btn);
      }
      el.appendChild(footer);
    }

    renderSidebarContent();
  }

  function hideSidebar(): void {
    if (sidebarEl) {
      sidebarEl.classList.add('remark-sidebar-closed');
      // Body margin transitions via CSS (same duration as sidebar slide-out)
      document.body.classList.remove('remark-panel-open');
      const el = sidebarEl;
      sidebarEl = null;
      const cleanupToken = ++sidebarHideCleanupToken;
      const onDone = (): void => {
        if (cleanupToken !== sidebarHideCleanupToken) {
          el.removeEventListener('transitionend', onDone);
          return;
        }

        el.removeEventListener('transitionend', onDone);
        if (sidebarHideCleanupTimer !== null) {
          clearTimeout(sidebarHideCleanupTimer);
          sidebarHideCleanupTimer = null;
        }
        el.innerHTML = ''; // Clear content after slide-out so next enter creates fresh HTML
      };
      el.addEventListener('transitionend', onDone, { once: true });
      sidebarHideCleanupTimer = setTimeout(onDone, 400);
    }
  }

  function renderSidebarContent(): void {
    if (!sidebarEl) return;
    const list = sidebarEl.querySelector('.remark-sidebar-list');
    const countEl = sidebarEl.querySelector('.remark-sidebar-count');
    if (!list) return;

    // Filter out soft-deleted annotations
    const visibleAnnotations = annotations.filter(a => !softDeletedIds.has(a.id));

    // Update count badge in header
    if (countEl) {
      countEl.textContent = visibleAnnotations.length > 0 ? `(${visibleAnnotations.length})` : '';
    }

    if (visibleAnnotations.length === 0) {
      list.innerHTML = `<div class="remark-sidebar-empty">${t('remark_empty_hint', 'Select text to add remarks')}</div>`;
      updateExportBtnState();
      return;
    }

    const sorted = [...visibleAnnotations].sort((a, b) => a.startLine - b.startLine);
    list.innerHTML = sorted.map((ann, idx) => {
      const lineRef = formatLineRef(ann.startLine + lineNumberOffset, ann.endLine + lineNumberOffset);
      const quote = escapeHtml(truncate(ann.selectedText, 50));
      const noteEscaped = escapeHtml(ann.note || '');
      const orphaned = (ann as RemarkAnnotation & { _orphaned?: boolean })._orphaned;
      const colorOptions = (['yellow', 'green', 'blue', 'pink'] as RemarkColor[]).map(c =>
        `<span class="remark-color-opt${c === ann.color ? ' active' : ''}" data-color="${c}" title="${COLOR_LABELS[c]}">${COLOR_MAP[c].emoji}</span>`
      ).join('');

      return `
        <div class="remark-sidebar-item" data-ann-id="${ann.id}">
          <div class="remark-sidebar-item-header">
            <span class="remark-sidebar-ref">
              <span class="remark-color-dot" data-ann-id="${ann.id}">${COLOR_MAP[ann.color].emoji}</span>
              <span class="remark-lineref-pill">${orphaned ? '⚠️ ' : ''}${lineRef}</span>
              <span class="remark-ann-seq">#${idx + 1}</span>
            </span>
            <button class="remark-sidebar-delete" data-ann-id="${ann.id}" title="${t('remark_delete', 'Delete')}" aria-label="${t('remark_delete', 'Delete')}">${REMARK_ICONS.close}</button>
          </div>
          <div class="remark-color-picker" style="display:none">${colorOptions}</div>
          <div class="remark-sidebar-quote">"${quote}"</div>
          <textarea class="remark-sidebar-note-editor" placeholder="${t('remark_add_note', 'Add a note…')}" rows="1">${noteEscaped}</textarea>
        </div>
      `;
    }).join('');

    const focusAnnotationFromSidebar = (id: string): void => {
      const ann = annotations.find(a => a.id === id);
      if (!ann) return;

      const container = getContainer();
      if (container) {
        // Find the inline <mark> for this annotation
        const mark = container.querySelector<HTMLElement>(`mark[data-ann-id="${id}"]`);
        if (mark) {
          const rect = mark.getBoundingClientRect();
          const topBound = document.body.classList.contains('mv-panel') ? 40 : 0;
          const inViewport = rect.top >= topBound && rect.bottom <= window.innerHeight;
          if (!inViewport) {
            mark.scrollIntoView({ behavior: 'auto', block: 'center' });
          }
          // Landing pulse on the mark
          mark.classList.add('remark-landing');
          setTimeout(() => mark.classList.remove('remark-landing'), 800);
        } else {
          // Fallback: scroll to block if mark not rendered (orphaned)
          const block = Array.from(
            container.querySelectorAll<HTMLElement>('[data-line]')
          ).find(el => {
            const { start, end } = getBlockRange(el);
            return rangesOverlap(start, end, ann.startLine, ann.endLine);
          });
          if (block) block.scrollIntoView({ behavior: 'auto', block: 'center' });
        }
      }

      const targetItem = list.querySelector(`.remark-sidebar-item[data-ann-id="${id}"]`);
      const ta = targetItem?.querySelector<HTMLTextAreaElement>('.remark-sidebar-note-editor');
      if (ta) ta.focus();
    };

    const requestAnnotationFocus = (id: string, _event?: MouseEvent): void => {
      focusAnnotationFromSidebar(id);
    };

    // Wire delete buttons
    list.querySelectorAll('.remark-sidebar-delete').forEach(btn => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const id = (btn as HTMLElement).dataset.annId;
        if (id) removeAnnotation(id);
      });
    });

    // Wire color dot → toggle picker
    list.querySelectorAll('.remark-color-dot').forEach(dot => {
      dot.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = (dot as HTMLElement).closest('.remark-sidebar-item');
        const picker = item?.querySelector<HTMLElement>('.remark-color-picker');
        if (picker) picker.style.display = picker.style.display === 'none' ? 'flex' : 'none';
      });
    });

    // Wire color picker options
    list.querySelectorAll('.remark-color-opt').forEach(opt => {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const color = (opt as HTMLElement).dataset.color as RemarkColor;
        const item = (opt as HTMLElement).closest('.remark-sidebar-item') as HTMLElement | null;
        const id = item?.dataset.annId;
        if (!id || !color) return;
        const ann = annotations.find(a => a.id === id);
        if (!ann) return;
        ann.color = color;
        // Update marks in content
        removeMarksForAnnotation(id);
        const container = getContainer();
        if (container) {
          const blocks = container.querySelectorAll<HTMLElement>('[data-line]');
          for (const block of blocks) {
            const { start, end } = getBlockRange(block);
            if (rangesOverlap(start, end, ann.startLine, ann.endLine)) {
              const range = findAnnotationRange(block, ann);
              if (range) applyMark(range, id, color);
              break;
            }
          }
        }
        // Update sidebar item in-place (no full re-render)
        const dot = item?.querySelector<HTMLElement>('.remark-color-dot');
        if (dot) dot.textContent = COLOR_MAP[color].emoji;
        const picker = item?.querySelector<HTMLElement>('.remark-color-picker');
        if (picker) picker.style.display = 'none';
        void saveAnnotations();
      });
    });

    // Wire click-to-scroll (on header/quote area)
    list.querySelectorAll('.remark-sidebar-item').forEach(item => {
      const header = item.querySelector('.remark-sidebar-item-header');
      const quote = item.querySelector('.remark-sidebar-quote');
      [header, quote].forEach(el => {
        el?.addEventListener('mousedown', (e) => {
          if ((e.target as HTMLElement | null)?.closest?.('.remark-sidebar-delete, .remark-color-dot')) return;
          const id = (item as HTMLElement).dataset.annId;
          if (!id) return;
          requestAnnotationFocus(id, e as MouseEvent);
        });
      });

      // Wire always-visible textarea (auto-grow + save on input)
      const ta = item.querySelector<HTMLTextAreaElement>('.remark-sidebar-note-editor');
      if (!ta) return;
      const id = (item as HTMLElement).dataset.annId;

      const autoResize = (): void => {
        ta.style.height = 'auto';
        const lineHeight = parseInt(getComputedStyle(ta).lineHeight) || 18;
        const maxH = lineHeight * 5 + 12;
        ta.style.height = `${Math.min(ta.scrollHeight, maxH)}px`;
        ta.style.overflow = ta.scrollHeight > maxH ? 'auto' : 'hidden';
      };

      // Auto-resize on content
      requestAnimationFrame(autoResize);

      ta.addEventListener('input', () => {
        autoResize();
        if (!id) return;
        const ann = annotations.find(a => a.id === id);
        if (!ann) return;
        // Update in-memory note immediately so blur/export/send never sees stale empty text
        ann.note = ta.value.trim();
        // Debounced persistence (250ms)
        if (pendingNoteSaveTimer) clearTimeout(pendingNoteSaveTimer);
        pendingNoteSaveKey = loadedStorageKey ?? storageKey();
        pendingNoteSaveTimer = setTimeout(() => {
          pendingNoteSaveTimer = null;
          const keyToSave = pendingNoteSaveKey ?? undefined;
          pendingNoteSaveKey = null;
          void saveAnnotations(keyToSave);
        }, 250);
      });

      // Enter blurs (loses focus); Ctrl/Cmd+Enter inserts newline
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey) {
          e.preventDefault();
          ta.blur();
          return;
        }
        e.stopPropagation();
      });
      ta.addEventListener('keyup', (e) => { e.stopPropagation(); });

      // Auto-delete empty: double-fade sidebar note only, then remove
      ta.addEventListener('blur', () => {
        if (id) {
          const current = annotations.find(a => a.id === id);
          if (current) {
            const trimmed = ta.value.trim();
            if (current.note !== trimmed) current.note = trimmed;
          }
        }
        flushPendingNoteSave();
        if (!id || !config.autoDeleteEmpty) return;
        const ann = annotations.find(a => a.id === id);
        if (!ann || ann.note.trim()) return; // Has note → keep

        // Cancel any existing timer for this id
        if (autoDeleteTimers.has(id)) clearTimeout(autoDeleteTimers.get(id)!);

        const timer = setTimeout(() => {
          autoDeleteTimers.delete(id);
          if (document.activeElement === ta) return;
          const annCheck = annotations.find(a => a.id === id);
          if (!annCheck || annCheck.note.trim()) return;

          const sidebarItem = sidebarEl?.querySelector<HTMLElement>(`.remark-sidebar-item[data-ann-id="${id}"]`);
          if (sidebarItem) {
            sidebarItem.classList.add('remark-item-collapsing');
            // Remove from DOM after CSS transition completes
            setTimeout(() => {
              if (document.activeElement !== ta) silentRemoveAnnotation(id);
            }, 400);
          } else {
            silentRemoveAnnotation(id);
          }
        }, config.autoDeleteDelay);

        autoDeleteTimers.set(id, timer);
      });

      // Cancel auto-delete on re-focus
      ta.addEventListener('focus', () => {
        if (id && autoDeleteTimers.has(id)) {
          clearTimeout(autoDeleteTimers.get(id)!);
          autoDeleteTimers.delete(id);
        }
      });
    });

    // Handle pending focus from click chain
    if (pendingFocusId) {
      const focusId = pendingFocusId;
      pendingFocusId = null;
      setTimeout(() => focusAnnotationFromSidebar(focusId), 0);
    }

    // Keep copy button state in sync with visible annotation count
    updateExportBtnState();
  }

  // ─── Highlights (mark-based) ─────────────────────────────────────────────────

  function renderHighlights(): void {
    // Clear existing marks and re-apply from annotations
    clearMarks();
    restoreMarks();
  }

  function clearHighlights(): void {
    clearMarks();
  }

  // ─── Export ────────────────────────────────────────────────────────────────

  function formatExport(): string {
    flushPendingNoteSave();
    const visible = annotations.filter(a => !softDeletedIds.has(a.id));
    if (visible.length === 0) return '';

    let filePath = documentLabel?.()?.trim() || '';
    if (!filePath) {
      const activeUrl = getCurrentDocumentUrl();
      const viewerFilePath = document.documentElement.dataset.viewerFilePath;
      filePath = viewerFilePath
        || document.title
        || decodeURIComponent(window.location.pathname);

      try {
        const url = new URL(activeUrl);
        if (url.protocol === 'file:') {
          filePath = viewerFilePath || decodeURIComponent(url.pathname);
        } else {
          filePath = document.title || decodeURIComponent(url.pathname);
        }
      } catch {
        // Keep the best-effort fallback above.
      }
    }

    const exported = lineNumberOffset === 0
      ? visible
      : visible.map(a => ({
          ...a,
          startLine: a.startLine + lineNumberOffset,
          endLine: a.endLine + lineNumberOffset,
        }));

    return formatExportText(exported, filePath, {
      intro: tf('remark_export_intro', 'I reviewed **{0}** and have the following feedback:', filePath),
      noteLabel: t('remark_export_note', 'Note'),
      colorLabels: {
        yellow: getColorLabel('yellow'),
        green: getColorLabel('green'),
        blue: getColorLabel('blue'),
        pink: getColorLabel('pink'),
      },
    });
  }

  async function exportToClipboard(): Promise<{ ok: boolean; reason?: string }> {
    const text = formatExport();
    if (!text) return { ok: false, reason: 'No annotations to export' };

    try {
      await navigator.clipboard.writeText(text);
      return { ok: true };
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: (e as Error).message };
      }
    }
  }

  // ─── Download / Import (portable .remarks.json) ─────────────────────────────

  /** Best-effort source identifier + base filename for the current document. */
  function currentDocumentInfo(): { source: string; baseName: string } {
    const customLabel = documentLabel?.()?.trim() || '';
    const activeUrl = customLabel || getCurrentDocumentUrl();
    const viewerFilePath = customLabel ? '' : document.documentElement.dataset.viewerFilePath;
    let source = activeUrl;
    let baseName = document.title || 'document';
    try {
      const url = new URL(activeUrl);
      source = viewerFilePath || url.href;
      const path = viewerFilePath || decodeURIComponent(url.pathname);
      const last = path.split(/[\\/]/).pop() || baseName;
      baseName = last.replace(/\.[^.]+$/, '') || baseName;
    } catch {
      const rawName = (customLabel || viewerFilePath || document.title || 'document').split(/[\\/]/).pop() || baseName;
      baseName = rawName.replace(/\.[^.]+$/, '') || baseName;
    }
    // Strip characters that are unsafe in filenames
    baseName = baseName.replace(/[^\w.\-\u4e00-\u9fff]+/g, '_').replace(/^_+|_+$/g, '') || 'document';
    return { source, baseName };
  }

  /** Download the current (non-deleted) annotations as a portable JSON file. */
  function downloadAnnotations(): { ok: boolean; reason?: string } {
    const visible = annotations.filter(a => !softDeletedIds.has(a.id));
    if (visible.length === 0) return { ok: false, reason: 'No annotations to download' };

    const { source, baseName } = currentDocumentInfo();
    const payload = serializeAnnotations(visible, source);
    const json = JSON.stringify(payload, null, 2);

    try {
      const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${baseName}.remarks.json`;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: (e as Error).message };
    }
  }

  /** Parse + merge imported remark file text into the current annotation set. */
  function importAnnotationsFromText(text: string): { ok: boolean; added?: number; skipped?: number; reason?: string } {
    const parsed = parseRemarksFile(text);
    if ('error' in parsed) return { ok: false, reason: parsed.error };

    const { merged, added, skipped } = mergeAnnotations(annotations, parsed.annotations, generateId);
    annotations = merged;

    if (added > 0) {
      renderHighlights();
      renderSidebarContent();
      notifyCount();
      updateExportBtnState();
      void saveAnnotations();
    }
    return { ok: true, added, skipped };
  }

  /** Open a file picker and merge the chosen remarks file. Returns the outcome. */
  function importAnnotations(): Promise<{ ok: boolean; added?: number; skipped?: number; reason?: string }> {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = '.json,application/json';
      input.style.display = 'none';
      let settled = false;
      const finish = (result: { ok: boolean; added?: number; skipped?: number; reason?: string }): void => {
        if (settled) return;
        settled = true;
        input.remove();
        resolve(result);
      };
      input.addEventListener('change', () => {
        const file = input.files?.[0];
        if (!file) { finish({ ok: false, reason: 'no-file' }); return; }
        const reader = new FileReader();
        reader.onload = () => finish(importAnnotationsFromText(String(reader.result || '')));
        reader.onerror = () => finish({ ok: false, reason: 'read-error' });
        reader.readAsText(file);
      });
      // If the picker is dismissed without a selection, resolve quietly.
      window.addEventListener('focus', () => {
        setTimeout(() => { if (!input.files?.length) finish({ ok: false, reason: 'cancelled' }); }, 500);
      }, { once: true });
      document.body.appendChild(input);
      input.click();
    });
  }

  function dispose(): void {
    if (typeof window !== 'undefined') {
      window.removeEventListener('pagehide', handlePageHide);
    }
    flushPendingNoteSave();
    clearAutoDeleteTimers();
    disconnectObservers();
    exit();
    annotations = [];
  }

  // ─── Utilities ─────────────────────────────────────────────────────────────

  function generateId(): string {
    return `rmk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  }

  // ─── Styles ────────────────────────────────────────────────────────────────

  let stylesInjected = false;

  function injectStyles(): void {
    if (stylesInjected) return;
    stylesInjected = true;

    const style = document.createElement('style');
    style.id = 'remark-mode-styles';
    const nonce = getStyleNonce();
    if (nonce) style.nonce = nonce;
    style.textContent = `
      .remark-mode-active {
        cursor: text;
      }
      /* Choreographed exit: fade marks before removing them */
      .remark-exiting mark.remark-ann {
        opacity: 0;
        transition: opacity 120ms ease-out;
      }

      /* ── Inline <mark> highlights ─────────────────────────────── */
      mark.remark-ann {
        background-color: rgba(250, 204, 21, 0.25) !important;
        color: inherit;
        border-radius: 2px;
        cursor: pointer;
        padding: 1px 0;
        transition: opacity 0.3s ease-out, background-color 0.2s;
      }
      /* Hide structural whitespace marks between block elements */
      ul > mark.remark-ann, ol > mark.remark-ann,
      tr > mark.remark-ann, tbody > mark.remark-ann,
      thead > mark.remark-ann, table > mark.remark-ann {
        display: none !important;
      }
      mark.remark-ann-yellow { background-color: rgba(255, 212, 0, 0.25) !important; }
      mark.remark-ann-green  { background-color: rgba(46, 160, 67, 0.18) !important; }
      mark.remark-ann-blue   { background-color: rgba(9, 105, 218, 0.15) !important; }
      mark.remark-ann-pink   { background-color: rgba(219, 97, 162, 0.18) !important; }

      /* Auto-delete animation: double-fade then collapse */
      /* Landing pulse on mark */
      @keyframes remark-mark-landing {
        0%   { box-shadow: 0 0 0 3px rgba(250, 204, 21, 0.5); }
        100% { box-shadow: 0 0 0 0 transparent; }
      }
      mark.remark-ann.remark-landing {
        animation: remark-mark-landing 0.8s ease-out;
        border-radius: 2px;
      }
      @keyframes remark-item-landing {
        0%   { background: rgba(250, 204, 21, 0.12); }
        100% { background: transparent; }
      }
      .remark-sidebar-item.remark-item-landing {
        animation: remark-item-landing 0.8s ease-out;
      }

      /* Tooltip */
      .remark-tooltip {
        position: fixed;
        z-index: 10002;
        background: var(--color-bg-surface, #fff);
        border: 1px solid var(--color-border, #e2e8f0);
        border-radius: 6px;
        box-shadow: var(--shadow-popover, 0 2px 8px rgba(0,0,0,0.12));
        padding: 8px 12px;
        max-width: 300px;
        font-size: 12px;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        color: var(--color-text-primary, #1a1a1a);
        pointer-events: auto;
      }
      .remark-tooltip-item {
        padding: 2px 0;
        line-height: 1.4;
      }
      .remark-tooltip-item em {
        color: var(--gray-500, #6b7280);
      }

      /* Sidebar inner layout (positioning/size handled by #remark-sidebar in styles.css) */
      .remark-sidebar-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 12px 16px;
        border-bottom: 1px solid var(--color-border, #e2e8f0);
        flex-shrink: 0;
      }
      .remark-sidebar-title {
        font-weight: 600;
        font-size: 14px;
      }
      .remark-sidebar-actions {
        display: flex;
        gap: 2px;
        align-items: center;
      }
      /* Header action buttons share one consistent ghost-icon style */
      .remark-sidebar-actions button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: 1px solid transparent;
        border-radius: 6px;
        background: none;
        padding: 5px 6px;
        cursor: pointer;
        color: var(--gray-500, #6b7280);
        transition: color 0.15s, background 0.15s;
      }
      .remark-sidebar-actions button svg {
        display: block;
        flex-shrink: 0;
      }
      .remark-sidebar-export:hover,
      .remark-sidebar-download:hover,
      .remark-sidebar-import:hover {
        color: var(--color-theme-accent, var(--color-primary, #2563eb));
        background: var(--gray-100, #f3f4f6);
      }
      .remark-sidebar-clear:hover {
        color: var(--color-danger, #ef4444);
        background: var(--color-danger-bg, rgba(239, 68, 68, 0.08));
      }
      .remark-sidebar-clear.remark-confirm {
        color: var(--color-danger, #ef4444);
        border-color: var(--color-danger-border, #fecaca);
        animation: remark-pulse 1s ease-in-out infinite;
      }
      @keyframes remark-pulse {
        0%, 100% { opacity: 1; }
        50% { opacity: 0.5; }
      }
      .remark-sidebar-list {
        flex: 1;
        overflow-y: auto;
        padding: 8px;
        font-size: var(--remark-font-size, 13px);
      }
      .remark-sidebar-empty {
        color: var(--gray-400, #9ca3af);
        text-align: center;
        padding: 24px 16px;
        font-style: italic;
      }
      .remark-sidebar-item {
        padding: 10px 12px;
        border-radius: 6px;
        border: 1px solid var(--color-border, #e2e8f0);
        margin-bottom: 8px;
        cursor: pointer;
        transition: background 0.15s, opacity 0.35s, max-height 0.35s, margin 0.35s, padding 0.35s;
        overflow: hidden;
      }
      .remark-sidebar-item:hover {
        background: var(--gray-50, #f9fafb);
      }
      .remark-sidebar-item-header {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 4px;
      }
      .remark-sidebar-delete {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        border: none;
        background: none;
        cursor: pointer;
        color: var(--gray-400, #9ca3af);
        padding: 2px 4px;
        border-radius: 4px;
        transition: color 0.15s, background 0.15s;
      }
      .remark-sidebar-delete svg { display: block; width: 14px; height: 14px; }
      .remark-sidebar-delete:hover {
        color: var(--color-danger, #ef4444);
        background: var(--color-danger-bg, rgba(239, 68, 68, 0.1));
      }
      /* Undo toast — fixed at bottom of sidebar */
      .remark-undo-toast {
        display: none;
        align-items: center;
        justify-content: space-between;
        padding: 8px 12px;
        border-top: 1px solid var(--color-border, #e2e8f0);
        background: var(--gray-100, #f3f4f6);
        font-size: 12px;
        color: var(--gray-600, #4b5563);
        flex-shrink: 0;
      }
      .remark-undo-toast .remark-undo-btn {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        border: 1px solid var(--color-border, #e2e8f0);
        border-radius: 4px;
        background: var(--color-bg-surface, #fff);
        cursor: pointer;
        font-size: 11px;
        padding: 3px 10px;
        color: var(--color-theme-accent, var(--color-primary, #2563eb));
        transition: background 0.1s;
      }
      .remark-undo-toast .remark-undo-btn svg { display: block; width: 13px; height: 13px; }
      .remark-undo-toast .remark-undo-btn:hover { background: var(--gray-50, #f9fafb); }
      .remark-sidebar-quote {
        font-style: italic;
        color: var(--gray-500, #6b7280);
        font-size: calc(var(--remark-font-size, 13px) - 1px);
        line-height: 1.4;
        overflow: hidden;
        text-overflow: ellipsis;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
      }
      .remark-sidebar-note-editor {
        width: 100%;
        box-sizing: border-box;
        border: 1px solid var(--color-border, #e2e8f0);
        border-radius: 4px;
        padding: 4px 6px;
        font-size: var(--remark-font-size, 13px);
        font-family: inherit;
        resize: none;
        overflow: hidden;
        margin-top: 4px;
        background: var(--gray-50, #f9fafb);
        color: var(--color-text-primary, #1a1a1a);
        line-height: 1.4;
        transition: border-color 0.15s, box-shadow 0.15s;
      }
      .remark-sidebar-note-editor:focus {
        outline: none;
        border-color: var(--color-nav-active-border, var(--color-theme-accent, var(--color-primary, #2563eb)));
        background: var(--color-bg-surface, #fff);
        box-shadow: 0 0 0 2px var(--color-theme-accent-subtle, var(--color-primary-subtle, #dbeafe));
      }
      .remark-sidebar-note-editor::placeholder {
        color: var(--gray-400, #9ca3af);
        font-style: italic;
      }

      /* ── Sidebar polish: line ref pill, color picker, seq badge ── */
      .remark-sidebar-ref {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .remark-color-dot {
        cursor: pointer;
        font-size: 14px;
        transition: transform 0.1s;
      }
      .remark-color-dot:hover {
        transform: scale(1.2);
      }
      .remark-lineref-pill {
        font-family: 'SF Mono', Consolas, 'Liberation Mono', monospace;
        font-size: 10px;
        font-weight: 600;
        background: var(--gray-100, #f3f4f6);
        color: var(--gray-600, #4b5563);
        padding: 1px 6px;
        border-radius: 8px;
        letter-spacing: 0.3px;
      }
      .remark-ann-seq {
        font-size: 10px;
        color: var(--gray-400, #9ca3af);
      }
      .remark-color-picker {
        display: flex;
        gap: 4px;
        padding: 4px 0;
        margin-bottom: 2px;
      }
      .remark-color-opt {
        cursor: pointer;
        font-size: 16px;
        padding: 2px 4px;
        border-radius: 4px;
        transition: background 0.1s;
        opacity: 0.6;
      }
      .remark-color-opt:hover {
        background: var(--gray-100, #f3f4f6);
        opacity: 1;
      }
      .remark-color-opt.active {
        opacity: 1;
        background: var(--gray-200, #e5e7eb);
      }

      /* Toolbar button active state — uses the toolbar's neutral palette so it
         harmonizes with the other toolbar buttons instead of the blue nav-active accent. */
      .toolbar-btn.remark-active {
        background: var(--gray-200);
        border-color: var(--color-border-hover);
        color: var(--color-text-primary);
      }
      .toolbar-btn.remark-active:hover {
        background: var(--gray-300);
      }

      /* Count badge on toolbar button */
      .remark-count-badge {
        position: absolute;
        top: 2px;
        right: 2px;
        background: var(--color-badge-bg, #6b7280);
        color: var(--color-badge-text, #fff);
        font-size: 9px;
        font-weight: 700;
        min-width: 14px;
        height: 14px;
        border-radius: 7px;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 0 3px;
        line-height: 1;
        pointer-events: none;
      }

      .remark-sidebar-count {
        color: var(--gray-500, #6b7280);
        font-weight: normal;
        font-size: 13px;
      }

      /* ── UX Delight: Animations ─────────────────────────────── */
      @media (prefers-reduced-motion: no-preference) {
        /* Sidebar item fade-in */
        .remark-sidebar-item {
          animation: remark-item-in 0.15s ease-out;
          transition: opacity 0.5s ease, max-height 0.5s ease, margin 0.5s ease, padding 0.5s ease;
          max-height: 400px;
          overflow: hidden;
        }
        @keyframes remark-item-in {
          from { opacity: 0; transform: translateY(-4px); }
          to { opacity: 1; transform: translateY(0); }
        }
        .remark-sidebar-item.remark-item-fading {
          opacity: 0.3;
        }
        .remark-sidebar-item.remark-item-collapsing {
          opacity: 0;
          max-height: 0;
          margin-top: 0 !important;
          margin-bottom: 0 !important;
          padding-top: 0 !important;
          padding-bottom: 0 !important;
        }
      }

      /* ── Host-provided sidebar footer actions ────────────────── */
      .remark-sidebar-footer {
        display: flex;
        flex-direction: column;
        gap: 6px;
        padding: 10px 12px;
        border-top: 1px solid var(--color-border, #e2e8f0);
        background: var(--color-bg-surface, #fff);
        flex-shrink: 0;
      }
      .remark-footer-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        width: 100%;
        box-sizing: border-box;
        padding: 7px 10px;
        border-radius: 6px;
        border: 1px solid var(--color-border, #e2e8f0);
        background: transparent;
        color: var(--color-text-primary, #1a1a1a);
        font-family: inherit;
        font-size: 12.5px;
        font-weight: 500;
        line-height: 1.3;
        cursor: pointer;
        transition: background 0.15s, border-color 0.15s, opacity 0.15s;
      }
      .remark-footer-btn:hover:not(:disabled) {
        background: color-mix(in srgb, currentColor 8%, transparent);
      }
      .remark-footer-btn:disabled {
        opacity: 0.45;
        cursor: not-allowed;
      }
      .remark-footer-btn-icon {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
      }
      .remark-footer-btn-icon svg {
        display: block;
        width: 14px;
        height: 14px;
      }
      .remark-footer-btn-primary {
        background: var(--color-theme-accent, var(--color-primary, #2563eb));
        border-color: transparent;
        color: var(--color-text-on-primary, #ffffff);
      }
      .remark-footer-btn-primary:hover:not(:disabled) {
        background: var(--color-theme-accent, var(--color-primary, #2563eb));
        filter: brightness(1.08);
      }

      /* ── Embedded panel host integration (body.mv-panel) ── */
      body.mv-panel #remark-sidebar {
        top: var(--docu-header-height, 37px);
        right: 0;
        left: auto;
        width: 280px;
        max-width: 86vw;
        height: calc(100vh - var(--docu-header-height, 37px));
        background: var(--color-bg-surface, Canvas);
        color: var(--color-text-primary, CanvasText);
        border-left: 1px solid var(--color-border, GrayText);
        box-shadow: -4px 0 18px rgba(0, 0, 0, 0.16);
        z-index: 1005;
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif);
        overflow: hidden;
      }
      body.mv-panel #remark-sidebar.remark-sidebar-closed {
        transform: translateX(100%);
        visibility: hidden;
        pointer-events: none;
      }
      body.mv-panel #remark-sidebar .remark-sidebar-header {
        padding: 10px 12px;
        border-bottom: 1px solid var(--color-border);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-title,
      body.mv-panel #remark-sidebar .remark-sidebar-note-editor,
      body.mv-panel #remark-sidebar .remark-footer-btn {
        color: var(--color-text-primary);
      }
      body.mv-panel #remark-sidebar .remark-footer-btn-primary {
        color: var(--color-text-on-primary, #ffffff);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-count,
      body.mv-panel #remark-sidebar .remark-sidebar-empty,
      body.mv-panel #remark-sidebar .remark-sidebar-quote,
      body.mv-panel #remark-sidebar .remark-ann-seq,
      body.mv-panel #remark-sidebar .remark-sidebar-delete,
      body.mv-panel #remark-sidebar .remark-sidebar-actions button {
        color: color-mix(in srgb, var(--color-text-primary) 68%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-actions button:hover:not(:disabled),
      body.mv-panel #remark-sidebar .remark-sidebar-item:hover,
      body.mv-panel #remark-sidebar .remark-color-opt:hover {
        background: color-mix(in srgb, var(--color-text-primary) 8%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-color-opt.active {
        background: color-mix(in srgb, var(--color-text-primary) 15%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-item {
        border-color: var(--color-border);
        background: transparent;
      }
      body.mv-panel #remark-sidebar .remark-lineref-pill {
        background: color-mix(in srgb, var(--color-text-primary) 10%, transparent);
        color: color-mix(in srgb, var(--color-text-primary) 82%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-note-editor {
        background: color-mix(in srgb, var(--color-text-primary) 5%, transparent);
        border-color: var(--color-border);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-note-editor:focus {
        background: var(--color-bg-surface);
        border-color: var(--color-theme-accent, var(--color-primary, #2563eb));
        box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-theme-accent, var(--color-primary, #2563eb)) 22%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-note-editor::placeholder {
        color: color-mix(in srgb, var(--color-text-primary) 48%, transparent);
      }
      body.mv-panel #remark-sidebar .remark-undo-toast {
        background: color-mix(in srgb, var(--color-text-primary) 7%, var(--color-bg-surface));
        color: var(--color-text-primary);
        border-top-color: var(--color-border);
      }
      body.mv-panel #remark-sidebar .remark-undo-toast .remark-undo-btn {
        background: var(--color-bg-surface);
        border-color: var(--color-border);
      }
      body.mv-panel #remark-sidebar .remark-sidebar-footer {
        background: var(--color-bg-surface);
        border-top-color: var(--color-border);
      }
      body.mv-panel .remark-tooltip {
        background: var(--color-bg-surface);
        color: var(--color-text-primary);
        border-color: var(--color-border);
      }
      @media (min-width: 760px) {
        body.mv-panel.remark-panel-open #workspace-shell {
          padding-right: 280px;
          box-sizing: border-box;
        }
        body.mv-panel #remark-sidebar {
          box-shadow: none;
        }
      }
      @media (max-width: 759px) {
        body.mv-panel #remark-sidebar {
          width: min(300px, 86vw);
        }
      }

    `;
    document.head.appendChild(style);
  }

  // After loading, notify toolbar of initial count
  const _loadAnnotations = loadAnnotations;
  async function loadAnnotationsAndNotify(): Promise<void> {
    await _loadAnnotations();
    notifyCount();
  }

  /**
   * Re-apply translated strings to an already-open sidebar after the UI
   * locale changed, without re-rendering or rewiring the panel.
   */
  function applySidebarLocale(): void {
    if (!sidebarEl) return;

    // Header title — preserve the count span child.
    const titleEl = sidebarEl.querySelector('.remark-sidebar-title');
    const countEl = sidebarEl.querySelector('.remark-sidebar-count');
    if (titleEl && countEl) {
      titleEl.textContent = `${t('remark_sidebar_title', 'Remarks')} `;
      titleEl.appendChild(countEl);
    }

    const setTooltip = (selector: string, label: string): void => {
      const btn = sidebarEl?.querySelector<HTMLElement>(selector);
      if (!btn) return;
      btn.setAttribute('title', label);
      btn.setAttribute('aria-label', label);
    };

    setTooltip('.remark-sidebar-export', t('remark_copy_tooltip', 'Copy all remarks to clipboard'));
    setTooltip('.remark-sidebar-download', t('remark_download_tooltip', 'Download remarks as a file'));
    setTooltip('.remark-sidebar-import', t('remark_import_tooltip', 'Import & merge remarks from a file'));
    setTooltip('.remark-sidebar-clear', t('remark_clear_all', 'Clear all remarks'));
    const deleteLabel = t('remark_delete', 'Delete');
    sidebarEl.querySelectorAll<HTMLElement>('.remark-sidebar-delete').forEach(btn => {
      btn.setAttribute('title', deleteLabel);
      btn.setAttribute('aria-label', deleteLabel);
    });

    const empty = sidebarEl.querySelector('.remark-sidebar-empty');
    if (empty) {
      empty.textContent = t('remark_empty_hint', 'Select text to add remarks');
    }

    const notePlaceholder = t('remark_add_note', 'Add a note…');
    sidebarEl.querySelectorAll<HTMLTextAreaElement>('.remark-sidebar-note-editor').forEach(noteEditor => {
      noteEditor.placeholder = notePlaceholder;
    });
  }

  return {
    isActive,
    enter,
    exit,
    getAnnotations,
    flushPendingEdits: flushPendingNoteSave,
    removeAnnotation,
    updateAnnotationNote,
    formatPrompt: formatExport,
    exportToClipboard,
    downloadAnnotations,
    importAnnotations,
    loadAnnotations: loadAnnotationsAndNotify,
    applyLocale: applySidebarLocale,
    dispose,
  };
}
