import type { PlatformAPI, ReadFileOptions } from '../../../src/types/platform';
import type { RendererService } from '../../../src/services';
import { BaseDocumentService } from '../../../src/services/document-service';
import type { PluginRenderer } from '../../../src/types/plugin';
import type {
  BookExportPhase,
  BookPage,
  BookTocEntry,
} from '../../../src/types/book-export';
import type {
  exportBookToDocx as ExportBookToDocxFn,
  exportBookToEpub as ExportBookToEpubFn,
} from '../../../src/exporters/book-exporter';
import type {
  renderBookForPrint as RenderBookForPrintFn,
} from '../../../src/exporters/book-renderer';
import { exportToHtml } from '../../../src/exporters/html-exporter';
import { escapeHtml } from '../../../src/core/markdown-utils';

export interface DiscoveredBook {
  summaryId: string;
  summaryUri: string;
  summaryDirUri: string;
  summaryContent: string;
  activeRelPath: string;
}

export interface AntigravityBookBridgeOptions {
  panelContainer: HTMLElement;       // Book chapters tree container inside drawer
  navFooterContainer: HTMLElement;   // Prev / Next chapter bar at bottom of #viewer-column
  platform: PlatformAPI & { renderer: RendererService };
  getThemeId: () => string;
  translate: (key: string, substitutions?: string | string[]) => string;
  readBookFile: (summaryId: string, relPath: string, binary?: boolean) => Promise<string>;
  onNavigateChapter: (summaryId: string, relPath: string) => Promise<void>;
  onSaveExport: (format: 'docx' | 'epub', filename: string, base64: string, summaryId: string) => Promise<void>;
  onExportBookPdf: (html: string, filename: string, title: string, summaryId: string) => Promise<void>;
  onProgress?: (completed: number, total: number, label: string) => void;
  onStatus?: (message: string) => void;
  onBookStateChange?: (state: { hasBook: boolean; title: string | null; chapterCount: number }) => void;
}

export interface AntigravityBookBridge {
  setBook: (book: DiscoveredBook | null) => void;
  hasBook: () => boolean;
  getBookTitle: () => string | null;
  exportBook: (format: 'docx' | 'epub' | 'pdf') => Promise<void>;
  applyLocale: () => void;
  dispose: () => void;
}

interface ParsedChapter extends BookPage {
  relPath: string;
}

type ParsedSummaryEntry =
  | { type: 'heading'; title: string; depth: number }
  | ({ type: 'page' } & ParsedChapter);

interface BookChunkModule {
  exportBookToDocx?: typeof ExportBookToDocxFn;
  exportBookToEpub?: typeof ExportBookToEpubFn;
  renderBookForPrint?: typeof RenderBookForPrintFn;
  exportToHtml?: typeof exportToHtml;
}

type DocuChunkGlobals = typeof globalThis & {
  __DOCU_LOAD_CHUNK__?: (filename: string, key: string) => Promise<unknown>;
  platform?: PlatformAPI;
};

const STYLE_ID = 'docu-book-bridge-styles';

/**
 * Boilerplate SUMMARY.md headings that are not real book titles
 * (mirrors chrome/src/webview/ui/gitbook-panel.ts).
 */
const SUMMARY_TITLE_BLOCKLIST = new Set([
  'summary', 'table of contents', 'contents', 'index',
  '目录', '目錄', '内容', '內容',
]);

const BOOK_PDF_PRINT_CSS = `
#book-print-root,
.book-print-document {
  position: static !important;
  left: auto !important;
  top: auto !important;
  width: auto !important;
  max-width: 100% !important;
  margin: 0 !important;
  padding: 0 !important;
}
.book-title-page {
  padding: 48px 0 32px;
  border-bottom: 1px solid var(--color-border, #e2e8f0);
  margin-bottom: 24px;
  break-after: page;
  page-break-after: always;
}
.book-title-page h1 {
  margin: 0;
  font-size: 28px;
  line-height: 1.25;
}
.book-chapter + .book-chapter {
  break-before: page;
  page-break-before: always;
}
.docu-heading-anchor,
[data-docu-ui="heading-anchor"] {
  display: none !important;
}
@page {
  margin: 16mm 14mm;
}
`;

function ensureBookStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  const nonce = (document.querySelector('script[nonce], style[nonce]') as HTMLElement | null)?.nonce || '';
  if (nonce) style.nonce = nonce;
  style.textContent = `
    .book-panel-root {
      display: flex;
      flex-direction: column;
      gap: 8px;
      height: 100%;
      min-height: 0;
      color: var(--color-text-primary);
      font: 12.5px var(--font-sans, system-ui, sans-serif);
    }
    .book-panel-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 4px 4px 6px;
      border-bottom: 1px solid var(--color-border);
      flex: none;
    }
    .book-panel-title {
      font-weight: 600;
      font-size: 12.5px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .book-panel-count {
      font-size: 11px;
      opacity: 0.65;
      flex: none;
    }
    .book-export-bar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 0 2px 4px;
      border-bottom: 1px solid var(--color-border);
      flex: none;
    }
    .book-export-label {
      font-size: 11px;
      opacity: 0.7;
      margin-right: auto;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .book-export-btn {
      border: 1px solid var(--color-border);
      border-radius: 4px;
      background: transparent;
      color: var(--color-text-primary);
      font: 600 10.5px/1.2 var(--font-sans, system-ui, sans-serif);
      padding: 4px 7px;
      cursor: pointer;
      flex: none;
      transition: background 0.12s ease, opacity 0.12s ease;
    }
    .book-export-btn:hover:not(:disabled) {
      background: color-mix(in srgb, currentColor 10%, transparent);
    }
    .book-export-btn:disabled {
      opacity: 0.45;
      cursor: not-allowed;
    }
    .book-chapter-list {
      list-style: none;
      margin: 0;
      padding: 0;
      flex: 1;
      min-height: 0;
      overflow: auto;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .book-chapter-heading {
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.03em;
      opacity: 0.68;
      padding: 8px 6px 3px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .book-chapter-btn {
      display: block;
      width: 100%;
      box-sizing: border-box;
      text-align: left;
      border: 0;
      border-left: 2px solid transparent;
      border-radius: 4px;
      background: transparent;
      color: var(--color-text-primary);
      font: inherit;
      padding: 5px 8px;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      transition: background 0.12s ease;
    }
    .book-chapter-btn:hover {
      background: color-mix(in srgb, currentColor 8%, transparent);
    }
    .book-chapter-btn.is-active {
      background: color-mix(in srgb, currentColor 13%, transparent);
      border-left-color: var(--color-theme-accent, var(--color-primary, #2563eb));
      font-weight: 600;
    }
    .book-nav-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 8px 14px;
      border-top: 1px solid var(--color-border);
      background: var(--color-bg-surface);
      color: var(--color-text-primary);
      font: 12.5px var(--font-sans, system-ui, sans-serif);
      flex: none;
    }
    .book-nav-btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 48%;
      padding: 5px 10px;
      border: 1px solid var(--color-border);
      border-radius: 6px;
      background: transparent;
      color: var(--color-text-primary);
      font: inherit;
      cursor: pointer;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      transition: background 0.12s ease, border-color 0.12s ease;
    }
    .book-nav-btn:hover {
      background: color-mix(in srgb, currentColor 8%, transparent);
    }
    .book-nav-next {
      margin-left: auto;
    }
    .book-nav-spacer {
      flex: 1;
    }
  `;
  document.head.appendChild(style);
}

function isSummaryTitleBlocklisted(title: string): boolean {
  return SUMMARY_TITLE_BLOCKLIST.has(title.trim().toLowerCase());
}

function extractSummaryBookTitle(summaryContent: string): string | null {
  for (const line of summaryContent.split(/\r?\n/)) {
    const match = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const title = match[2].trim();
    if (title && !isSummaryTitleBlocklisted(title)) {
      return title;
    }
    return null;
  }
  return null;
}

function getSummaryDirectoryName(summaryDirUri: string): string | null {
  try {
    const parsed = new URL(summaryDirUri.endsWith('/') ? summaryDirUri : `${summaryDirUri}/`);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    return last ? decodeURIComponent(last) : null;
  } catch {
    const clean = summaryDirUri.replace(/[\\/]+$/, '');
    const segs = clean.split(/[\\/]/).filter(Boolean);
    return segs[segs.length - 1] || null;
  }
}

function toIndentDepth(indent: string): number {
  return Math.floor(indent.replace(/\t/g, '  ').length / 2);
}

function normalizeSummaryLinkTarget(rawLink: string): string {
  const trimmed = rawLink.trim();
  const angleWrapped = trimmed.startsWith('<') && trimmed.endsWith('>')
    ? trimmed.slice(1, -1)
    : trimmed;
  return angleWrapped.split('#', 1)[0].split('?', 1)[0].trim();
}

function normalizeRelPath(rawPath: string): string | null {
  let decoded = rawPath.replace(/\\/g, '/').trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw path if percent-decoding fails
  }
  decoded = decoded.replace(/^\/+/, '');
  const parts: string[] = [];
  for (const seg of decoded.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null; // Never escape above summary root
      parts.pop();
    } else {
      parts.push(seg);
    }
  }
  return parts.length > 0 ? parts.join('/') : null;
}

function ensureTrailingSlash(uri: string): string {
  return uri.endsWith('/') ? uri : `${uri}/`;
}

function encodePosixPathSegments(relPath: string): string {
  return relPath.split('/').map(s => encodeURIComponent(s)).join('/');
}

export function parseSummaryEntries(
  summaryContent: string,
  summaryDirUri: string,
): ParsedSummaryEntry[] {
  const items: ParsedSummaryEntry[] = [];
  const lines = summaryContent.split(/\r?\n/);
  const baseDirUrl = ensureTrailingSlash(summaryDirUri);
  let markdownHeadingBaseDepth: number | null = null;

  for (const line of lines) {
    const headingMatch = line.match(/^\s*(#{2,6})\s+(.+?)\s*#*\s*$/);
    if (headingMatch) {
      const title = headingMatch[2].trim();
      const depth = Math.max(0, headingMatch[1].length - 2);
      if (!title || isSummaryTitleBlocklisted(title)) continue;
      items.push({ type: 'heading', title, depth });
      markdownHeadingBaseDepth = depth;
      continue;
    }

    const linkMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+\[([^\]]+)\]\(([^)]+)\)\s*$/);
    if (linkMatch) {
      const indent = linkMatch[1] || '';
      const title = linkMatch[2].trim();
      const target = normalizeSummaryLinkTarget(linkMatch[3]);
      if (!target || /^(?:https?:|mailto:|javascript:|data:|#)/i.test(target)) {
        continue;
      }

      const relPath = normalizeRelPath(target);
      if (!relPath) continue;

      let href = '';
      try {
        href = new URL(encodePosixPathSegments(relPath), baseDirUrl).href;
      } catch {
        continue;
      }

      items.push({
        type: 'page',
        title,
        href,
        relPath,
        depth: toIndentDepth(indent) + (markdownHeadingBaseDepth === null ? 0 : markdownHeadingBaseDepth + 1),
      });
      continue;
    }

    const listHeadingMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.+?)\s*$/);
    if (!listHeadingMatch) continue;

    const title = listHeadingMatch[2].trim();
    if (!title || /^\[[ xX]\]\s+/.test(title) || isSummaryTitleBlocklisted(title)) {
      continue;
    }

    items.push({
      type: 'heading',
      title,
      depth: toIndentDepth(listHeadingMatch[1] || ''),
    });
    markdownHeadingBaseDepth = null;
  }

  return items;
}

function fileUrlToSummaryRelPath(target: string, summaryDirUri: string): string {
  const marker = '#docu-rel=';
  const markerIdx = target.indexOf(marker);
  if (markerIdx >= 0) {
    const raw = target.slice(markerIdx + marker.length).split('::hash::', 1)[0];
    try { return decodeURIComponent(raw); } catch { return raw; }
  }

  const clean = target.split('#', 1)[0].split('?', 1)[0];
  const isFileUrl = /^file:/i.test(clean);
  const isAbsoluteFs = clean.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(clean);

  if (!isFileUrl && !isAbsoluteFs) {
    try { return decodeURIComponent(clean).replace(/\\/g, '/'); } catch { return clean.replace(/\\/g, '/'); }
  }

  try {
    const base = new URL(ensureTrailingSlash(summaryDirUri));
    const baseSegs = base.pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));
    let fullSegs: string[];
    if (isFileUrl) {
      const full = new URL(clean);
      fullSegs = full.pathname.split('/').filter(Boolean).map(s => decodeURIComponent(s));
    } else {
      const normalized = clean.replace(/\\/g, '/');
      fullSegs = normalized.split('/').filter(Boolean).map(s => {
        try { return decodeURIComponent(s); } catch { return s; }
      });
    }
    let common = 0;
    while (common < baseSegs.length && common < fullSegs.length && baseSegs[common] === fullSegs[common]) {
      common += 1;
    }
    const up = Array<string>(baseSegs.length - common).fill('..');
    const down = fullSegs.slice(common);
    return [...up, ...down].join('/');
  } catch {
    return clean;
  }
}

function sanitizeExportBaseName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\.(?:docx|epub|pdf|md|markdown)$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'book';
}

async function blobToBase64(blob: Blob | string): Promise<string> {
  if (typeof blob === 'string') return blob;
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to encode export blob'));
    reader.readAsDataURL(blob);
  });
}

function mapPhaseProgress(
  phase: BookExportPhase,
  done: number,
  total: number,
  format: 'docx' | 'epub' | 'pdf',
): { completed: number; total: number; label: string } {
  const ratio = total > 0 ? Math.max(0, Math.min(1, done / total)) : 0;
  let pct = 0;
  let label = `Exporting book (${format.toUpperCase()})…`;

  if (phase === 'fetch') {
    pct = Math.round(5 + ratio * 25);
    label = total > 0 ? `Reading chapters (${done}/${total})…` : 'Reading chapters…';
  } else if (phase === 'render') {
    pct = Math.round(25 + ratio * 55);
    label = total > 0 ? `Rendering chapters (${done}/${total})…` : 'Rendering chapters…';
  } else if (phase === 'convert') {
    pct = Math.round(30 + ratio * 58);
    label = `Building ${format.toUpperCase()}…`;
  } else {
    pct = Math.round(88 + ratio * 10);
    label = `Packaging ${format.toUpperCase()}…`;
  }

  return { completed: pct, total: 100, label };
}

class BookDocumentService extends BaseDocumentService {
  protected override _needsUriRewrite = false;

  constructor(
    private readonly summaryId: string,
    private readonly summaryDirUri: string,
    private readonly readBookFileFn: (summaryId: string, relPath: string, binary?: boolean) => Promise<string>,
  ) {
    super();
    this._baseUrl = ensureTrailingSlash(summaryDirUri);
  }

  override resolvePath(relativePath: string): string {
    return fileUrlToSummaryRelPath(relativePath, this.summaryDirUri);
  }

  override readFile(path: string, readOpts?: ReadFileOptions): Promise<string> {
    const rel = fileUrlToSummaryRelPath(path, this.summaryDirUri);
    return this.readBookFileFn(this.summaryId, rel, Boolean(readOpts?.binary));
  }

  override readRelativeFile(relativePath: string, readOpts?: ReadFileOptions): Promise<string> {
    const rel = fileUrlToSummaryRelPath(relativePath, this.summaryDirUri);
    return this.readBookFileFn(this.summaryId, rel, Boolean(readOpts?.binary));
  }
}

export function createAntigravityBookBridge(
  options: AntigravityBookBridgeOptions,
): AntigravityBookBridge {
  let disposed = false;
  let exportInFlight = false;
  let currentBook: DiscoveredBook | null = null;
  let currentEntries: ParsedSummaryEntry[] = [];
  let currentChapters: ParsedChapter[] = [];
  let currentBookTitle: string | null = null;

  const tSafe = (key: string, fallback: string, substitutions?: string | string[]): string => {
    try {
      const translated = options.translate(key, substitutions);
      if (translated && translated !== key) {
        if (!substitutions) return translated;
        const values = Array.isArray(substitutions) ? substitutions : [substitutions];
        return values.reduce((acc, value, idx) => acc.split(`{${idx}}`).join(value), translated);
      }
    } catch {
      // Fallback to default English label
    }
    if (!substitutions) return fallback;
    const values = Array.isArray(substitutions) ? substitutions : [substitutions];
    return values.reduce((acc, value, idx) => acc.split(`{${idx}}`).join(value), fallback);
  };

  const findActiveChapterIndex = (): number => {
    if (!currentBook || currentChapters.length === 0) return -1;
    const normalizedActive = normalizeRelPath(currentBook.activeRelPath || '');
    if (!normalizedActive) return -1;
    const exact = currentChapters.findIndex(ch => ch.relPath === normalizedActive);
    if (exact >= 0) return exact;
    const lower = normalizedActive.toLowerCase();
    return currentChapters.findIndex(ch => ch.relPath.toLowerCase() === lower);
  };

  const setExportButtonsDisabled = (disabled: boolean): void => {
    options.panelContainer.querySelectorAll<HTMLButtonElement>('.book-export-btn').forEach(btn => {
      btn.disabled = disabled;
    });
  };

  const renderPanel = (): void => {
    const { panelContainer, navFooterContainer } = options;

    if (!currentBook || currentChapters.length === 0) {
      panelContainer.replaceChildren();
      navFooterContainer.hidden = true;
      navFooterContainer.replaceChildren();
      return;
    }

    ensureBookStyles();
    const book = currentBook;
    const activeIdx = findActiveChapterIndex();
    const activeRel = activeIdx >= 0 ? currentChapters[activeIdx].relPath : '';

    const root = document.createElement('div');
    root.className = 'book-panel-root';

    const header = document.createElement('div');
    header.className = 'book-panel-header';

    const titleEl = document.createElement('span');
    titleEl.className = 'book-panel-title';
    titleEl.textContent = currentBookTitle || getSummaryDirectoryName(book.summaryDirUri) || 'Book';
    titleEl.title = titleEl.textContent;

    const countEl = document.createElement('span');
    countEl.className = 'book-panel-count';
    countEl.textContent = `${currentChapters.length}`;

    header.append(titleEl, countEl);
    root.appendChild(header);

    const exportBar = document.createElement('div');
    exportBar.className = 'book-export-bar';

    const exportLabel = document.createElement('span');
    exportLabel.className = 'book-export-label';
    exportLabel.textContent = tSafe('book_export_title', 'Export book');
    exportBar.appendChild(exportLabel);

    const exportSpecs: Array<{ format: 'docx' | 'epub' | 'pdf'; text: string; tooltip: string }> = [
      { format: 'docx', text: 'DOCX', tooltip: tSafe('book_export_docx', 'Export book to DOCX') },
      { format: 'epub', text: 'EPUB', tooltip: tSafe('book_export_epub', 'Export book to EPUB') },
      { format: 'pdf', text: 'PDF', tooltip: tSafe('book_export_pdf', 'Export book to PDF') },
    ];

    for (const spec of exportSpecs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'book-export-btn';
      btn.dataset.bookExport = spec.format;
      btn.textContent = spec.text;
      btn.title = spec.tooltip;
      btn.setAttribute('aria-label', spec.tooltip);
      btn.disabled = exportInFlight;
      btn.addEventListener('click', () => {
        void exportBook(spec.format).catch(() => {
          // Status already reported via onStatus
        });
      });
      exportBar.appendChild(btn);
    }
    root.appendChild(exportBar);

    const list = document.createElement('ul');
    list.className = 'book-chapter-list';
    list.setAttribute('role', 'list');

    for (const entry of currentEntries) {
      const li = document.createElement('li');
      if (entry.type === 'heading') {
        li.className = 'book-chapter-heading';
        li.style.paddingLeft = `${6 + entry.depth * 12}px`;
        li.textContent = entry.title;
        li.title = entry.title;
      } else {
        li.className = 'book-chapter-item';
        const btn = document.createElement('button');
        btn.type = 'button';
        const isActive = activeRel !== '' && entry.relPath === activeRel;
        btn.className = isActive ? 'book-chapter-btn is-active' : 'book-chapter-btn';
        btn.dataset.chapterRel = entry.relPath;
        btn.style.paddingLeft = `${8 + entry.depth * 14}px`;
        btn.textContent = entry.title;
        btn.title = entry.title;
        if (isActive) btn.setAttribute('aria-current', 'page');
        btn.addEventListener('click', () => {
          void options.onNavigateChapter(book.summaryId, entry.relPath);
        });
        li.appendChild(btn);
      }
      list.appendChild(li);
    }

    root.appendChild(list);
    panelContainer.replaceChildren(root);

    // Render Prev / Next chapter navigation footer
    const prevChapter = activeIdx > 0 ? currentChapters[activeIdx - 1] : null;
    const nextChapter = activeIdx >= 0 && activeIdx < currentChapters.length - 1
      ? currentChapters[activeIdx + 1]
      : null;

    if (!prevChapter && !nextChapter) {
      navFooterContainer.hidden = true;
      navFooterContainer.replaceChildren();
      return;
    }

    const nav = document.createElement('nav');
    nav.className = 'book-nav-bar';
    nav.setAttribute('aria-label', 'Chapter Navigation');

    if (prevChapter) {
      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.className = 'book-nav-btn book-nav-prev';
      prevBtn.dataset.bookNav = 'prev';
      prevBtn.dataset.chapterRel = prevChapter.relPath;
      prevBtn.textContent = `← Previous: ${prevChapter.title}`;
      prevBtn.title = `Previous: ${prevChapter.title}`;
      prevBtn.addEventListener('click', () => {
        void options.onNavigateChapter(book.summaryId, prevChapter.relPath);
      });
      nav.appendChild(prevBtn);
    } else {
      const spacer = document.createElement('span');
      spacer.className = 'book-nav-spacer';
      nav.appendChild(spacer);
    }

    if (nextChapter) {
      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.className = 'book-nav-btn book-nav-next';
      nextBtn.dataset.bookNav = 'next';
      nextBtn.dataset.chapterRel = nextChapter.relPath;
      nextBtn.textContent = `Next: ${nextChapter.title} →`;
      nextBtn.title = `Next: ${nextChapter.title}`;
      nextBtn.addEventListener('click', () => {
        void options.onNavigateChapter(book.summaryId, nextChapter.relPath);
      });
      nav.appendChild(nextBtn);
    }

    navFooterContainer.replaceChildren(nav);
    navFooterContainer.hidden = false;
  };

  const setBook = (book: DiscoveredBook | null): void => {
    if (disposed) return;

    if (!book || !book.summaryContent) {
      currentBook = null;
      currentEntries = [];
      currentChapters = [];
      currentBookTitle = null;
      renderPanel();
      options.onBookStateChange?.({ hasBook: false, title: null, chapterCount: 0 });
      return;
    }

    const entries = parseSummaryEntries(book.summaryContent, book.summaryDirUri);
    const chapters = entries.filter((e): e is { type: 'page' } & ParsedChapter => e.type === 'page');

    if (chapters.length === 0) {
      currentBook = null;
      currentEntries = [];
      currentChapters = [];
      currentBookTitle = null;
      renderPanel();
      options.onBookStateChange?.({ hasBook: false, title: null, chapterCount: 0 });
      return;
    }

    currentBook = book;
    currentEntries = entries;
    currentChapters = chapters;
    currentBookTitle = extractSummaryBookTitle(book.summaryContent);

    renderPanel();
    options.onBookStateChange?.({
      hasBook: true,
      title: currentBookTitle,
      chapterCount: chapters.length,
    });
  };

  const loadBookChunk = async (): Promise<BookChunkModule> => {
    const loader = (globalThis as DocuChunkGlobals).__DOCU_LOAD_CHUNK__;
    if (typeof loader !== 'function') {
      throw new Error('Lazy chunk loader is unavailable');
    }
    const mod = await loader('chunk-book.js', 'book');
    if (!mod || typeof mod !== 'object') {
      throw new Error('Failed to load book export module');
    }
    return mod as BookChunkModule;
  };

  const buildPluginRenderer = (): PluginRenderer => ({
    render: async (type: string, content: string | object) => {
      const result = await options.platform.renderer.render(type, content);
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
  });

  const exportBook = async (format: 'docx' | 'epub' | 'pdf'): Promise<void> => {
    if (disposed || exportInFlight || !currentBook || currentChapters.length === 0) return;

    exportInFlight = true;
    setExportButtonsDisabled(true);

    const book = currentBook;
    const bookTitle = currentBookTitle;
    const pages: BookPage[] = currentChapters.map(({ title, href, depth }) => ({ title, href, depth }));
    const navEntries: BookTocEntry[] = currentEntries.map(entry => (
      entry.type === 'heading'
        ? { type: 'heading', title: entry.title, depth: entry.depth }
        : { type: 'page', title: entry.title, href: entry.href, depth: entry.depth }
    ));

    const exportBaseName = sanitizeExportBaseName(
      bookTitle || getSummaryDirectoryName(book.summaryDirUri) || 'book',
    );
    const outFilename = `${exportBaseName}.${format}`;
    const displayTitle = bookTitle || exportBaseName;

    const bookDocumentService = new BookDocumentService(
      book.summaryId,
      book.summaryDirUri,
      options.readBookFile,
    );
    const fetchPage = async (href: string): Promise<string> => {
      const rel = fileUrlToSummaryRelPath(href, book.summaryDirUri);
      return options.readBookFile(book.summaryId, rel, false);
    };
    const pluginRenderer = buildPluginRenderer();

    const handlePhaseProgress = (phase: BookExportPhase, done: number, total: number): void => {
      const mapped = mapPhaseProgress(phase, done, total, format);
      options.onProgress?.(mapped.completed, mapped.total, mapped.label);
    };

    const g = globalThis as DocuChunkGlobals;
    const targetPlatform = g.platform ?? options.platform;
    const prevGlobalPlatform = g.platform;
    const prevDocument = targetPlatform.document;
    const prevDownload = targetPlatform.file?.download;
    let savedViaInterceptor = false;

    try {
      options.onProgress?.(2, 100, `Loading book exporter (${format.toUpperCase()})…`);
      const bookMod = await loadBookChunk();

      g.platform = targetPlatform;
      targetPlatform.document = bookDocumentService;

      if (format === 'pdf') {
        if (typeof bookMod.renderBookForPrint !== 'function') {
          throw new Error('renderBookForPrint is unavailable in chunk-book');
        }
        const rendered = await bookMod.renderBookForPrint({
          pages,
          fetchPage,
          renderer: pluginRenderer,
          translate: options.translate,
          onProgress: handlePhaseProgress,
        });

        try {
          if (rendered.failedChapters.length) {
            throw new Error(`Could not render chapters: ${rendered.failedChapters.join(', ')}`);
          }
          options.onProgress?.(82, 100, 'Preparing offline PDF HTML…');
          const cleanContainer = rendered.container.cloneNode(true) as HTMLElement;
          cleanContainer.removeAttribute('style');
          cleanContainer.classList.add('book-print-document');
          cleanContainer.querySelectorAll('[data-docu-ui="heading-anchor"], .docu-heading-anchor').forEach(el => el.remove());

          if (bookTitle) {
            const titlePage = document.createElement('div');
            titlePage.className = 'book-title-page';
            titlePage.innerHTML = `<h1>${escapeHtml(bookTitle)}</h1>`;
            cleanContainer.prepend(titlePage);
          }

          const htmlExporter = typeof bookMod.exportToHtml === 'function' ? bookMod.exportToHtml : exportToHtml;
          const htmlResult = await htmlExporter({
            container: cleanContainer,
            filename: `${exportBaseName}.html`,
            title: displayTitle,
            documentService: bookDocumentService,
            includeKatexCdn: false,
            onProgress: (done, total) => {
              const ratio = total > 0 ? done / total : 1;
              options.onProgress?.(Math.round(82 + ratio * 12), 100, 'Embedding book resources…');
            },
          });

          if (!htmlResult.success || !htmlResult.html) {
            throw new Error(htmlResult.error || 'Failed to build standalone book HTML');
          }

          const printStyleTag = `<style>${BOOK_PDF_PRINT_CSS}</style>`;
          const standaloneHtml = htmlResult.html.includes('</head>')
            ? htmlResult.html.replace('</head>', `${printStyleTag}\n</head>`)
            : `${printStyleTag}\n${htmlResult.html}`;

          options.onProgress?.(96, 100, 'Generating PDF…');
          await options.onExportBookPdf(standaloneHtml, outFilename, displayTitle, book.summaryId);
          options.onProgress?.(100, 100, `Exported ${outFilename}`);
        } finally {
          rendered.cleanup();
        }
        return;
      }

      // DOCX / EPUB path: intercept platform.file.download so DocxExporter / exportToEpub
      // deliver the output beside SUMMARY.md via options.onSaveExport.
      if (targetPlatform.file) {
        targetPlatform.file.download = async (blob: Blob | string, _suggestedFilename: string) => {
          const base64 = await blobToBase64(blob);
          options.onProgress?.(96, 100, `Saving ${outFilename}…`);
          await options.onSaveExport(format, outFilename, base64, book.summaryId);
          savedViaInterceptor = true;
        };
      }

      if (format === 'docx') {
        if (typeof bookMod.exportBookToDocx !== 'function') {
          throw new Error('exportBookToDocx is unavailable in chunk-book');
        }
        const result = await bookMod.exportBookToDocx({
          pages,
          navEntries,
          bookTitle,
          filename: outFilename,
          fetchPage,
          renderer: pluginRenderer,
          onProgress: handlePhaseProgress,
        });
        if (!result.success) {
          throw new Error(result.error || 'Book DOCX export failed');
        }
        if (!savedViaInterceptor) {
          throw new Error('Book DOCX export did not emit output file');
        }
        if (result.skippedCount && result.skippedCount > 0) {
          options.onStatus?.(
            tSafe('book_export_skipped_pages', '{0} chapter(s) could not be read and were skipped.', String(result.skippedCount)),
          );
        }
      } else {
        if (typeof bookMod.exportBookToEpub !== 'function') {
          throw new Error('exportBookToEpub is unavailable in chunk-book');
        }
        const result = await bookMod.exportBookToEpub({
          pages,
          navEntries,
          bookTitle,
          filename: outFilename,
          fetchPage,
          renderer: pluginRenderer,
          documentService: bookDocumentService,
          translate: options.translate,
          onProgress: handlePhaseProgress,
        });
        if (!result.success) {
          throw new Error(result.error || 'Book EPUB export failed');
        }
        if (!savedViaInterceptor) {
          throw new Error('Book EPUB export did not emit output file');
        }
        if (result.skippedCount && result.skippedCount > 0) {
          options.onStatus?.(
            tSafe('book_export_skipped_pages', '{0} chapter(s) could not be read and were skipped.', String(result.skippedCount)),
          );
        }
      }
      options.onProgress?.(100, 100, `Exported ${outFilename}`);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      options.onStatus?.(tSafe('book_export_failed', 'Book export failed: {0}', msg));
      throw error;
    } finally {
      targetPlatform.document = prevDocument;
      if (targetPlatform.file && prevDownload) {
        targetPlatform.file.download = prevDownload;
      }
      g.platform = prevGlobalPlatform;
      exportInFlight = false;
      setExportButtonsDisabled(false);
    }
  };

  const applyLocale = (): void => {
    if (disposed || !currentBook || currentChapters.length === 0) return;
    renderPanel();
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    currentBook = null;
    currentEntries = [];
    currentChapters = [];
    currentBookTitle = null;
    options.panelContainer.replaceChildren();
    options.navFooterContainer.hidden = true;
    options.navFooterContainer.replaceChildren();
  };

  return {
    setBook,
    hasBook: () => Boolean(currentBook && currentChapters.length > 0),
    getBookTitle: () => currentBookTitle,
    exportBook,
    applyLocale,
    dispose,
  };
}
