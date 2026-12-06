import { looksLikePath, type SwitcherGroup } from './doc-switcher';

export interface TreeRootDescriptor {
  id: string;
  kind: SwitcherGroup;
  label: string;
  path?: string;
}

export interface TreeFileItem {
  id: string;
  name: string;
  uri: string;
  rel: string;
  mtime: number;
  detail?: string;
}

export interface TreeRootPage {
  root: string;
  kind: SwitcherGroup;
  label: string;
  files: TreeFileItem[];
  truncated: boolean;
  cursor?: string;
  total: number;
}

export interface BreadcrumbSegment {
  label: string;
  rootId: string;
  folderKey: string;
}

export interface DocumentBreadcrumb {
  rootId: string;
  rootLabel: string;
  segments: BreadcrumbSegment[];
  fileName: string;
  uri: string;
}

export type DrawerSearchMode = 'files' | 'content';

export interface ContentSearchMatch {
  id: string;
  name: string;
  uri: string;
  root: string;
  rel: string;
  line: number;
  snippet: string;
}

export interface ContentSearchResult {
  query: string;
  matches: ContentSearchMatch[];
  truncated: boolean;
}

export interface FileTreeOptions {
  container: HTMLElement;
  filterInput: HTMLInputElement;
  modeButtons?: {
    files: HTMLButtonElement;
    content: HTMLButtonElement;
  };
  translate: (key: string) => string;
  canConverse: boolean;
  initialExpanded?: Record<string, string[]>;
  onSelect: (file: TreeFileItem) => void;
  onSelectContentMatch?: (match: ContentSearchMatch) => void;
  onSearchContent?: (query: string) => Promise<ContentSearchResult>;
  onOpenDirectPath?: (path: string) => void;
  onAddFolder: () => void;
  onRefreshRoot: (rootId: string) => void;
  onRemoveRoot: (rootId: string, kind: SwitcherGroup) => void;
  onLoadMore: (rootId: string, cursor: string) => void;
  onExpandedChange: (expanded: Record<string, string[]>) => void;
  onCopyPath: (file: TreeFileItem) => void;
  onOpenSource?: (file: TreeFileItem) => void;
  onSendToAgent?: (file: TreeFileItem) => void;
  onExportFile?: (file: TreeFileItem, format: 'docx' | 'pdf' | 'html' | 'epub') => void;
}

interface FolderNode {
  name: string;
  fullPath: string;
  children: Map<string, FolderNode>;
  files: TreeFileItem[];
}

interface CompactFolder {
  label: string;
  key: string;
  allPaths: string[];
  subfolders: CompactFolder[];
  files: TreeFileItem[];
}

interface VisibleRow {
  rowKey: string;
  kind: 'root' | 'folder' | 'file' | 'more' | 'direct' | 'content-match';
  rootId: string;
  folderKey?: string;
  parentRowKey?: string;
  file?: TreeFileItem;
  contentMatch?: ContentSearchMatch;
  expanded?: boolean;
  el: HTMLElement;
}

const ROOT_EXPAND_KEY = '__root__';
const SMALL_ROOT_AUTO_EXPAND_LIMIT = 25;

function fuzzySubsequenceScore(query: string, target: string): number {
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (target[ti] === query[qi]) {
      qi++;
      consecutive++;
      const boundary = ti === 0 || '/\\-_. '.includes(target[ti - 1]);
      score += 10 + consecutive * 4 + (boundary ? 8 : 0);
    } else {
      consecutive = 0;
    }
  }
  return qi === query.length ? score : -1;
}

export function scoreFileMatch(query: string, file: TreeFileItem): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const name = file.name.toLowerCase();
  const rel = `${file.rel} ${file.detail || ''}`.toLowerCase();
  // Tier 3: filename prefix match
  if (name.startsWith(q)) return 3000 - name.length;
  // Tier 2: filename substring match
  const nameIdx = name.indexOf(q);
  if (nameIdx >= 0) return 2000 - nameIdx * 2 - name.length;
  // Tier 1: relative path substring match
  const relIdx = rel.indexOf(q);
  if (relIdx >= 0) return 1000 - relIdx;
  // Tier 0: fuzzy subsequence match on filename first, then full path
  const nameFuzzy = fuzzySubsequenceScore(q, name);
  if (nameFuzzy >= 0) return 500 + nameFuzzy;
  const relFuzzy = fuzzySubsequenceScore(q, rel);
  if (relFuzzy >= 0) return 100 + relFuzzy;
  return -1;
}

function buildFolderTrie(files: TreeFileItem[]): FolderNode {
  const root: FolderNode = { name: '', fullPath: '', children: new Map(), files: [] };
  for (const file of files) {
    const parts = file.rel.replace(/\\/g, '/').split('/').filter(Boolean);
    if (parts.length <= 1) {
      root.files.push(file);
      continue;
    }
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = cur.children.get(seg);
      if (!next) {
        const fullPath = cur.fullPath ? `${cur.fullPath}/${seg}` : seg;
        next = { name: seg, fullPath, children: new Map(), files: [] };
        cur.children.set(seg, next);
      }
      cur = next;
    }
    cur.files.push(file);
  }
  return root;
}

function compactTrieNode(node: FolderNode): CompactFolder {
  const names = [node.name];
  const allPaths = [node.fullPath];
  let cur = node;
  while (cur.files.length === 0 && cur.children.size === 1) {
    const only = cur.children.values().next().value!;
    names.push(only.name);
    allPaths.push(only.fullPath);
    cur = only;
  }
  const subfolders = [...cur.children.values()]
    .map(compactTrieNode)
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  const files = [...cur.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return {
    label: names.join('/'),
    key: cur.fullPath,
    allPaths,
    subfolders,
    files,
  };
}

function buildCompactTree(files: TreeFileItem[]): { subfolders: CompactFolder[]; files: TreeFileItem[] } {
  const trie = buildFolderTrie(files);
  const subfolders = [...trie.children.values()]
    .map(compactTrieNode)
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: 'base' }));
  const rootFiles = [...trie.files].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { subfolders, files: rootFiles };
}

function collectAllFolderKeys(folders: CompactFolder[], out: string[] = []): string[] {
  for (const folder of folders) {
    out.push(folder.key);
    collectAllFolderKeys(folder.subfolders, out);
  }
  return out;
}

export class FileTree {
  private roots: TreeRootDescriptor[] = [];
  private pages = new Map<string, TreeRootPage>();
  private expanded = new Map<string, Set<string>>();
  private initializedRoots = new Set<string>();
  private activeUri = '';
  private activeId = '';
  private focusedRowKey = '';
  private visibleRows: VisibleRow[] = [];
  private seenMtimes = new Map<string, number>();
  private modifiedUris = new Set<string>();
  private expandPersistTimer: number | null = null;
  private contextMenuEl: HTMLElement | null = null;
  private searchMode: DrawerSearchMode = 'files';
  private contentSearchTimer: number | null = null;
  private contentSearchSeq = 0;
  private contentSearchLoading = false;
  private contentSearchError = '';
  private contentSearchQuery = '';
  private contentSearchResult: ContentSearchResult | null = null;

  constructor(private readonly opts: FileTreeOptions) {
    if (opts.initialExpanded) {
      for (const [rootId, keys] of Object.entries(opts.initialExpanded)) {
        if (Array.isArray(keys)) {
          this.expanded.set(rootId, new Set(keys.map(String)));
          this.initializedRoots.add(rootId);
        }
      }
    }

    if (opts.modeButtons) {
      opts.modeButtons.files.addEventListener('click', () => {
        this.setSearchMode('files');
        opts.filterInput.focus();
      });
      opts.modeButtons.content.addEventListener('click', () => {
        this.setSearchMode('content');
        opts.filterInput.focus();
      });
    }

    opts.filterInput.addEventListener('input', () => {
      this.focusedRowKey = '';
      if (this.searchMode === 'content') {
        this.scheduleContentSearch();
      } else {
        this.render();
      }
    });
    opts.filterInput.addEventListener('keydown', event => this.onFilterKeydown(event));

    opts.container.tabIndex = 0;
    opts.container.addEventListener('keydown', event => this.onTreeKeydown(event));

    // Global "/" focuses tree filter when not typing in another field.
    document.addEventListener('keydown', event => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
      if (opts.filterInput.offsetParent === null) return;
      event.preventDefault();
      opts.filterInput.focus();
      opts.filterInput.select();
    });

    document.addEventListener('click', () => this.closeContextMenu());
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') this.closeContextMenu();
    });
  }

  setRootsAndPages(roots: TreeRootDescriptor[], pagesByRoot: Record<string, TreeRootPage>) {
    this.roots = roots;
    const validIds = new Set(roots.map(r => r.id));
    for (const id of [...this.pages.keys()]) {
      if (!validIds.has(id)) this.pages.delete(id);
    }
    for (const root of roots) {
      const page = pagesByRoot[root.id];
      if (page) this.applyRootPageData(root, page, false);
    }
    this.render();
  }

  updateRootPage(page: TreeRootPage, append = false) {
    const existing = this.pages.get(page.root);
    const merged: TreeRootPage = append && existing
      ? {
          ...page,
          files: [...existing.files, ...page.files.filter(f => !existing.files.some(e => e.uri === f.uri))],
        }
      : page;
    const rootDesc = this.roots.find(r => r.id === page.root) || { id: page.root, kind: page.kind, label: page.label };
    this.applyRootPageData(rootDesc, merged, true);
    this.render();
  }

  private applyRootPageData(root: TreeRootDescriptor, page: TreeRootPage, detectModifications: boolean) {
    const prev = this.pages.get(root.id);
    if (detectModifications && prev) {
      for (const file of page.files) {
        const seen = this.seenMtimes.get(file.uri);
        if (seen !== undefined && file.mtime > seen + 1 && file.uri !== this.activeUri) {
          this.modifiedUris.add(file.uri);
        }
      }
    }
    this.pages.set(root.id, page);

    if (!this.initializedRoots.has(root.id)) {
      this.initializedRoots.add(root.id);
      const set = this.expanded.get(root.id) || new Set<string>();
      if (root.kind === 'artifact') {
        set.add(ROOT_EXPAND_KEY);
        const built = buildCompactTree(page.files);
        for (const k of collectAllFolderKeys(built.subfolders)) set.add(k);
      } else if (root.kind === 'recent') {
        const hasOtherRoots = this.roots.some(r => r.kind !== 'recent');
        if (!hasOtherRoots) set.add(ROOT_EXPAND_KEY);
      } else {
        set.add(ROOT_EXPAND_KEY);
        if (page.files.length <= SMALL_ROOT_AUTO_EXPAND_LIMIT) {
          const built = buildCompactTree(page.files);
          for (const k of collectAllFolderKeys(built.subfolders)) set.add(k);
        }
      }
      this.expanded.set(root.id, set);
    }
  }

  getAllFiles(): TreeFileItem[] {
    const seen = new Set<string>();
    const out: TreeFileItem[] = [];
    for (const root of this.roots) {
      const page = this.pages.get(root.id);
      if (!page) continue;
      for (const file of page.files) {
        if (seen.has(file.uri)) continue;
        seen.add(file.uri);
        out.push(file);
      }
    }
    return out;
  }

  findFile(idOrUri: string): TreeFileItem | undefined {
    for (const root of this.roots) {
      const page = this.pages.get(root.id);
      if (!page) continue;
      const hit = page.files.find(f => f.id === idOrUri || f.uri === idOrUri);
      if (hit) return hit;
    }
    return undefined;
  }

  markViewed(uri: string, mtime?: number) {
    if (!uri) return;
    this.modifiedUris.delete(uri);
    const file = this.findFile(uri);
    const ts = mtime ?? file?.mtime ?? Date.now();
    this.seenMtimes.set(uri, ts);
    this.syncModifiedDots();
  }

  markModifiedUris(uris: string[]) {
    let changed = false;
    for (const uri of uris) {
      if (!uri || uri === this.activeUri) continue;
      if (!this.modifiedUris.has(uri)) {
        this.modifiedUris.add(uri);
        changed = true;
      }
    }
    if (changed) this.syncModifiedDots();
  }

  private syncModifiedDots() {
    for (const row of this.visibleRows) {
      if (row.kind !== 'file' || !row.file) continue;
      const isMod = this.modifiedUris.has(row.file.uri);
      row.el.classList.toggle('is-modified', isMod);
      let dot = row.el.querySelector<HTMLElement>('.tree-mod-dot');
      if (isMod && !dot) {
        dot = document.createElement('span');
        dot.className = 'tree-mod-dot';
        dot.title = 'Modified since last viewed';
        dot.setAttribute('aria-label', 'Modified');
        row.el.appendChild(dot);
      } else if (!isMod && dot) {
        dot.remove();
      }
    }
  }

  setActive(uri: string, id = '', reveal = true): DocumentBreadcrumb | null {
    this.activeUri = uri;
    this.activeId = id;
    if (uri) this.markViewed(uri);
    const found = this.locateDocument(uri, id);
    if (found && reveal) {
      this.expandPath(found.root.id, found.ancestorKeys);
    } else {
      this.syncActiveHighlight();
    }
    if (reveal && uri) {
      const activeEl = this.opts.container.querySelector<HTMLElement>('.tree-file[aria-selected="true"]');
      activeEl?.scrollIntoView({ block: 'nearest' });
    }
    return found?.breadcrumb ?? null;
  }

  revealFolder(rootId: string, folderKey: string) {
    const set = this.expanded.get(rootId) || new Set<string>();
    set.add(ROOT_EXPAND_KEY);
    if (folderKey) {
      const parts = folderKey.split('/').filter(Boolean);
      let cur = '';
      for (const p of parts) {
        cur = cur ? `${cur}/${p}` : p;
        set.add(cur);
      }
    }
    this.expanded.set(rootId, set);
    this.schedulePersistExpanded();
    this.render();
    const targetKey = folderKey ? `folder:${rootId}:${folderKey}` : `root:${rootId}`;
    const row = this.visibleRows.find(r => r.rowKey === targetKey)
      || this.visibleRows.find(r => r.rootId === rootId && r.folderKey && r.folderKey.startsWith(folderKey));
    if (row) {
      this.focusedRowKey = row.rowKey;
      this.syncFocusClass();
      row.el.scrollIntoView({ block: 'nearest' });
    }
  }

  private locateDocument(uri: string, id = ''): {
    root: TreeRootDescriptor;
    file: TreeFileItem;
    ancestorKeys: string[];
    breadcrumb: DocumentBreadcrumb;
  } | null {
    if (!uri && !id) return null;
    // Prefer artifact / workspace / watched over recent for canonical path breadcrumbs.
    const ordered = [
      ...this.roots.filter(r => r.kind !== 'recent'),
      ...this.roots.filter(r => r.kind === 'recent'),
    ];
    for (const root of ordered) {
      const page = this.pages.get(root.id);
      if (!page) continue;
      const file = page.files.find(f => (uri && f.uri === uri) || (id && f.id === id));
      if (!file) continue;
      const parts = file.rel.replace(/\\/g, '/').split('/').filter(Boolean);
      const dirParts = root.kind === 'recent' ? [] : parts.slice(0, -1);
      const ancestorKeys: string[] = [];
      const segments: BreadcrumbSegment[] = [];
      let cur = '';
      for (const seg of dirParts) {
        cur = cur ? `${cur}/${seg}` : seg;
        ancestorKeys.push(cur);
        segments.push({ label: seg, rootId: root.id, folderKey: cur });
      }
      // Also match compacted folder keys containing any ancestor path.
      const built = buildCompactTree(page.files);
      const collectCompactMatches = (folders: CompactFolder[]) => {
        for (const f of folders) {
          if (f.allPaths.some(p => ancestorKeys.includes(p))) ancestorKeys.push(f.key);
          collectCompactMatches(f.subfolders);
        }
      };
      collectCompactMatches(built.subfolders);
      return {
        root,
        file,
        ancestorKeys,
        breadcrumb: {
          rootId: root.id,
          rootLabel: this.rootDisplayLabel(root),
          segments,
          fileName: file.name,
          uri: file.uri,
        },
      };
    }
    return null;
  }

  private expandPath(rootId: string, folderKeys: string[]) {
    const set = this.expanded.get(rootId) || new Set<string>();
    let changed = false;
    if (!set.has(ROOT_EXPAND_KEY)) {
      set.add(ROOT_EXPAND_KEY);
      changed = true;
    }
    for (const k of folderKeys) {
      if (k && !set.has(k)) {
        set.add(k);
        changed = true;
      }
    }
    this.expanded.set(rootId, set);
    if (changed) {
      this.schedulePersistExpanded();
      this.render();
    } else {
      this.syncActiveHighlight();
    }
  }

  private syncActiveHighlight() {
    for (const row of this.visibleRows) {
      if (row.kind !== 'file' || !row.file) continue;
      const isActive = (Boolean(this.activeUri) && row.file.uri === this.activeUri)
        || (Boolean(this.activeId) && row.file.id === this.activeId);
      row.el.setAttribute('aria-selected', isActive ? 'true' : 'false');
      row.el.classList.toggle('is-selected', isActive);
    }
  }

  private schedulePersistExpanded() {
    if (this.expandPersistTimer !== null) clearTimeout(this.expandPersistTimer);
    this.expandPersistTimer = window.setTimeout(() => {
      this.expandPersistTimer = null;
      const out: Record<string, string[]> = {};
      for (const [rootId, set] of this.expanded.entries()) {
        out[rootId] = [...set];
      }
      this.opts.onExpandedChange(out);
    }, 300);
  }

  private rootDisplayLabel(root: TreeRootDescriptor): string {
    if (root.kind === 'artifact') return 'Artifacts';
    if (root.kind === 'recent') return this.opts.translate('recent_files') || 'Recent';
    return root.label;
  }

  private toggleKey(rootId: string, key: string) {
    const set = this.expanded.get(rootId) || new Set<string>();
    if (set.has(key)) set.delete(key);
    else set.add(key);
    this.expanded.set(rootId, set);
    this.schedulePersistExpanded();
    this.render();
  }

  private setKeyExpanded(rootId: string, key: string, open: boolean) {
    const set = this.expanded.get(rootId) || new Set<string>();
    const has = set.has(key);
    if (has === open) return false;
    if (open) set.add(key);
    else set.delete(key);
    this.expanded.set(rootId, set);
    this.schedulePersistExpanded();
    this.render();
    return true;
  }

  private collapseRoot(rootId: string) {
    const set = new Set<string>([ROOT_EXPAND_KEY]);
    this.expanded.set(rootId, set);
    this.schedulePersistExpanded();
    this.render();
  }

  getSearchMode(): DrawerSearchMode {
    return this.searchMode;
  }

  setSearchMode(mode: DrawerSearchMode) {
    if (this.searchMode === mode) return;
    this.searchMode = mode;
    if (this.contentSearchTimer !== null) {
      clearTimeout(this.contentSearchTimer);
      this.contentSearchTimer = null;
    }
    this.focusedRowKey = '';
    if (this.opts.modeButtons) {
      const isFiles = mode === 'files';
      this.opts.modeButtons.files.classList.toggle('is-active', isFiles);
      this.opts.modeButtons.files.setAttribute('aria-selected', isFiles ? 'true' : 'false');
      this.opts.modeButtons.content.classList.toggle('is-active', !isFiles);
      this.opts.modeButtons.content.setAttribute('aria-selected', !isFiles ? 'true' : 'false');
    }
    this.opts.filterInput.placeholder = mode === 'content' ? 'Search in documents…' : 'Filter files… (/)';
    if (mode === 'content') {
      const query = this.opts.filterInput.value.trim();
      if (query) {
        void this.runContentSearch(query);
      } else {
        this.contentSearchLoading = false;
        this.contentSearchError = '';
        this.contentSearchQuery = '';
        this.contentSearchResult = null;
        this.render();
      }
    } else {
      this.render();
    }
  }

  private scheduleContentSearch() {
    if (this.contentSearchTimer !== null) {
      clearTimeout(this.contentSearchTimer);
      this.contentSearchTimer = null;
    }
    const query = this.opts.filterInput.value.trim();
    if (!query) {
      this.contentSearchSeq++;
      this.contentSearchLoading = false;
      this.contentSearchError = '';
      this.contentSearchQuery = '';
      this.contentSearchResult = null;
      this.render();
      return;
    }
    this.contentSearchLoading = true;
    this.contentSearchError = '';
    this.render();
    this.contentSearchTimer = window.setTimeout(() => {
      this.contentSearchTimer = null;
      void this.runContentSearch(query);
    }, 200);
  }

  private async runContentSearch(query: string) {
    if (!this.opts.onSearchContent) return;
    const seq = ++this.contentSearchSeq;
    this.contentSearchLoading = true;
    this.contentSearchError = '';
    this.contentSearchQuery = query;
    this.render();
    try {
      const result = await this.opts.onSearchContent(query);
      if (seq !== this.contentSearchSeq || this.searchMode !== 'content') return;
      this.contentSearchLoading = false;
      this.contentSearchResult = result;
      this.render();
    } catch (error) {
      if (seq !== this.contentSearchSeq || this.searchMode !== 'content') return;
      this.contentSearchLoading = false;
      this.contentSearchError = error instanceof Error ? error.message : String(error);
      this.contentSearchResult = null;
      this.render();
    }
  }

  render() {
    const query = this.opts.filterInput.value.trim();
    const fragment = document.createDocumentFragment();
    const rows: VisibleRow[] = [];

    if (this.searchMode === 'content') {
      this.renderContentSearch(query, fragment, rows);
      this.visibleRows = rows;
      this.opts.container.replaceChildren(fragment);
      if (rows.length > 0 && !rows.some(r => r.rowKey === this.focusedRowKey)) {
        this.focusedRowKey = rows[0].rowKey;
      }
      this.syncFocusClass();
      return;
    }

    if (query) {
      this.renderFiltered(query, fragment, rows);
    } else {
      this.renderHierarchy(fragment, rows);
    }

    if (query && looksLikePath(query) && this.opts.onOpenDirectPath) {
      const direct = document.createElement('button');
      direct.type = 'button';
      direct.id = 'drawer-open-direct';
      direct.className = 'doc-option doc-option-direct';
      direct.setAttribute('role', 'option');
      direct.textContent = `${this.opts.translate('open_file')}: ${query}`;
      direct.onclick = () => this.opts.onOpenDirectPath?.(query);
      rows.push({ rowKey: 'direct', kind: 'direct', rootId: '', el: direct });
      fragment.appendChild(direct);
    }

    if (rows.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tree-empty';
      const msg = document.createElement('div');
      msg.className = 'doc-empty';
      msg.textContent = this.opts.translate(query ? 'workspace_search_no_results' : 'no_file_opened');
      empty.appendChild(msg);
      if (!query) {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'tree-empty-cta';
        addBtn.textContent = `+ ${this.opts.translate('local_file_access_pick') || 'Add Folder'}`;
        addBtn.onclick = () => this.opts.onAddFolder();
        empty.appendChild(addBtn);
      }
      fragment.appendChild(empty);
    }

    this.visibleRows = rows;
    this.opts.container.replaceChildren(fragment);
    if (query && rows.length > 0 && !rows.some(r => r.rowKey === this.focusedRowKey)) {
      const firstFile = rows.find(r => r.kind === 'file') || rows[0];
      this.focusedRowKey = firstFile.rowKey;
    }
    this.syncFocusClass();
  }

  private appendHighlightedSnippet(target: HTMLElement, snippet: string, query: string) {
    if (!query) {
      target.textContent = snippet;
      return;
    }
    const lowerSnippet = snippet.toLowerCase();
    const lowerQuery = query.toLowerCase();
    let offset = 0;
    let idx = lowerSnippet.indexOf(lowerQuery, offset);
    if (idx < 0) {
      target.textContent = snippet;
      return;
    }
    while (idx >= 0) {
      if (idx > offset) {
        target.appendChild(document.createTextNode(snippet.slice(offset, idx)));
      }
      const mark = document.createElement('mark');
      mark.className = 'content-match-hl';
      mark.textContent = snippet.slice(idx, idx + query.length);
      target.appendChild(mark);
      offset = idx + query.length;
      idx = lowerSnippet.indexOf(lowerQuery, offset);
    }
    if (offset < snippet.length) {
      target.appendChild(document.createTextNode(snippet.slice(offset)));
    }
  }

  private renderContentSearch(query: string, fragment: DocumentFragment, rows: VisibleRow[]) {
    if (!query) {
      const empty = document.createElement('div');
      empty.className = 'doc-empty';
      empty.textContent = 'Type to search across document text…';
      fragment.appendChild(empty);
      return;
    }
    if (this.contentSearchLoading) {
      const loading = document.createElement('div');
      loading.className = 'doc-empty';
      loading.textContent = 'Searching…';
      fragment.appendChild(loading);
      return;
    }
    if (this.contentSearchError) {
      const err = document.createElement('div');
      err.className = 'doc-empty';
      err.textContent = this.contentSearchError;
      fragment.appendChild(err);
      return;
    }
    const result = this.contentSearchResult;
    if (!result || result.matches.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'doc-empty';
      empty.textContent = this.opts.translate('workspace_search_no_results') || 'No matches found';
      fragment.appendChild(empty);
      return;
    }

    const grouped = new Map<string, ContentSearchMatch[]>();
    for (const match of result.matches) {
      const list = grouped.get(match.uri) || [];
      list.push(match);
      grouped.set(match.uri, list);
    }

    const activeQuery = this.contentSearchQuery || query;
    for (const [uri, matches] of grouped.entries()) {
      const first = matches[0];
      const header = document.createElement('div');
      header.className = 'content-group-header';
      header.title = first.rel || first.name;

      const nameSpan = document.createElement('span');
      nameSpan.className = 'content-group-name';
      nameSpan.textContent = first.name;

      const relDir = first.rel.includes('/') ? first.rel.slice(0, first.rel.lastIndexOf('/')) : '';
      if (relDir) {
        const pathSpan = document.createElement('span');
        pathSpan.className = 'content-group-path';
        pathSpan.textContent = relDir;
        header.append(nameSpan, pathSpan);
      } else {
        header.append(nameSpan);
      }

      const countSpan = document.createElement('span');
      countSpan.className = 'tree-count';
      countSpan.textContent = String(matches.length);
      header.appendChild(countSpan);
      fragment.appendChild(header);

      for (let i = 0; i < matches.length; i++) {
        const match = matches[i];
        const rowKey = `content:${uri}:${match.line}:${i}`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'doc-option content-match-row';
        btn.setAttribute('role', 'option');
        btn.dataset.docId = match.id;
        btn.dataset.docName = match.name;
        btn.dataset.docUri = match.uri;
        btn.dataset.line = String(match.line);
        btn.title = `${match.rel || match.name}:${match.line}`;

        const lineBadge = document.createElement('span');
        lineBadge.className = 'content-match-line';
        lineBadge.textContent = `L${match.line}`;

        const snippetEl = document.createElement('span');
        snippetEl.className = 'content-match-snippet';
        this.appendHighlightedSnippet(snippetEl, match.snippet, activeQuery);

        btn.append(lineBadge, snippetEl);
        btn.onclick = () => {
          this.focusedRowKey = rowKey;
          this.syncFocusClass();
          this.opts.onSelectContentMatch?.(match);
        };

        rows.push({
          rowKey,
          kind: 'content-match',
          rootId: match.root,
          contentMatch: match,
          el: btn,
        });
        fragment.appendChild(btn);
      }
    }

    if (result.truncated) {
      const note = document.createElement('div');
      note.className = 'content-truncated-note';
      note.textContent = `Showing first ${result.matches.length} matches…`;
      fragment.appendChild(note);
    }
  }

  private renderFiltered(query: string, fragment: DocumentFragment, rows: VisibleRow[]) {
    for (const root of this.roots) {
      const page = this.pages.get(root.id);
      if (!page || page.files.length === 0) continue;
      const scored = page.files
        .map(file => ({ file, score: scoreFileMatch(query, file) }))
        .filter(item => item.score >= 0)
        .sort((a, b) => b.score - a.score || a.file.rel.localeCompare(b.file.rel));
      if (scored.length === 0) continue;

      const rootRowKey = `root:${root.id}`;
      const header = this.createRootElement(root, page, true, scored.length);
      rows.push({ rowKey: rootRowKey, kind: 'root', rootId: root.id, expanded: true, el: header });
      fragment.appendChild(header);

      for (const { file } of scored) {
        const fileRow = this.createFileElement(root, file, 1, true);
        rows.push({
          rowKey: `file:${root.id}:${file.uri}`,
          kind: 'file',
          rootId: root.id,
          parentRowKey: rootRowKey,
          file,
          el: fileRow,
        });
        fragment.appendChild(fileRow);
      }
    }
  }

  private renderHierarchy(fragment: DocumentFragment, rows: VisibleRow[]) {
    for (const root of this.roots) {
      const page = this.pages.get(root.id);
      if (!page) continue;
      // Hide empty virtual roots (e.g. Recent when 0 files) unless it's a physical workspace/watched root.
      if (page.files.length === 0 && (root.kind === 'recent' || root.kind === 'artifact')) continue;

      const expSet = this.expanded.get(root.id) || new Set<string>();
      const rootOpen = expSet.has(ROOT_EXPAND_KEY);
      const rootRowKey = `root:${root.id}`;
      const header = this.createRootElement(root, page, rootOpen, page.total);
      rows.push({ rowKey: rootRowKey, kind: 'root', rootId: root.id, expanded: rootOpen, el: header });
      fragment.appendChild(header);

      if (!rootOpen) continue;

      if (root.kind === 'recent' || root.kind === 'artifact') {
        for (const file of page.files) {
          const el = this.createFileElement(root, file, 1, root.kind === 'recent');
          rows.push({
            rowKey: `file:${root.id}:${file.uri}`,
            kind: 'file',
            rootId: root.id,
            parentRowKey: rootRowKey,
            file,
            el,
          });
          fragment.appendChild(el);
        }
      } else {
        const built = buildCompactTree(page.files);
        const appendFolder = (folder: CompactFolder, depth: number, parentKey: string) => {
          const isOpen = expSet.has(folder.key);
          const rowKey = `folder:${root.id}:${folder.key}`;
          const el = this.createFolderElement(root.id, folder, depth, isOpen);
          rows.push({
            rowKey,
            kind: 'folder',
            rootId: root.id,
            folderKey: folder.key,
            parentRowKey: parentKey,
            expanded: isOpen,
            el,
          });
          fragment.appendChild(el);
          if (!isOpen) return;
          for (const sub of folder.subfolders) appendFolder(sub, depth + 1, rowKey);
          for (const file of folder.files) {
            const fileEl = this.createFileElement(root, file, depth + 1, false);
            rows.push({
              rowKey: `file:${root.id}:${file.uri}`,
              kind: 'file',
              rootId: root.id,
              parentRowKey: rowKey,
              file,
              el: fileEl,
            });
            fragment.appendChild(fileEl);
          }
        };
        for (const folder of built.subfolders) appendFolder(folder, 1, rootRowKey);
        for (const file of built.files) {
          const fileEl = this.createFileElement(root, file, 1, false);
          rows.push({
            rowKey: `file:${root.id}:${file.uri}`,
            kind: 'file',
            rootId: root.id,
            parentRowKey: rootRowKey,
            file,
            el: fileEl,
          });
          fragment.appendChild(fileEl);
        }
      }

      if (page.truncated && page.cursor) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'tree-more';
        more.textContent = `Load more (${page.files.length} / ${page.total})…`;
        more.onclick = () => this.opts.onLoadMore(root.id, page.cursor!);
        rows.push({ rowKey: `more:${root.id}`, kind: 'more', rootId: root.id, parentRowKey: rootRowKey, el: more });
        fragment.appendChild(more);
      }
    }
  }

  private createRootElement(root: TreeRootDescriptor, page: TreeRootPage, open: boolean, count: number): HTMLElement {
    const row = document.createElement('div');
    row.className = `tree-root tree-root-${root.kind}`;
    row.dataset.rootId = root.id;
    row.title = root.path || this.rootDisplayLabel(root);

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'tree-root-btn';
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    toggle.onclick = () => {
      this.focusedRowKey = `root:${root.id}`;
      this.toggleKey(root.id, ROOT_EXPAND_KEY);
    };

    const caret = document.createElement('span');
    caret.className = 'tree-caret';
    caret.textContent = open ? '▾' : '▸';
    caret.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'tree-root-label';
    label.textContent = this.rootDisplayLabel(root);

    const badge = document.createElement('span');
    badge.className = 'tree-count';
    badge.textContent = String(count);

    toggle.append(caret, label, badge);
    row.appendChild(toggle);

    if (root.kind === 'workspace' || root.kind === 'watched') {
      const actions = document.createElement('span');
      actions.className = 'tree-root-actions';
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'tree-root-action';
      refreshBtn.textContent = '↻';
      refreshBtn.title = 'Refresh';
      refreshBtn.ariaLabel = 'Refresh';
      refreshBtn.onclick = event => {
        event.stopPropagation();
        this.opts.onRefreshRoot(root.id);
      };
      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'tree-root-action';
      removeBtn.textContent = '×';
      removeBtn.title = this.opts.translate('remove_from_list') || 'Remove';
      removeBtn.ariaLabel = this.opts.translate('remove_from_list') || 'Remove';
      removeBtn.onclick = event => {
        event.stopPropagation();
        this.opts.onRemoveRoot(root.id, root.kind);
      };
      actions.append(refreshBtn, removeBtn);
      row.appendChild(actions);

      row.addEventListener('contextmenu', event => {
        event.preventDefault();
        this.showContextMenu(event.clientX, event.clientY, [
          { label: 'Refresh', onClick: () => this.opts.onRefreshRoot(root.id) },
          { label: 'Collapse Folders', onClick: () => this.collapseRoot(root.id) },
          { label: this.opts.translate('remove_from_list') || 'Remove Folder', onClick: () => this.opts.onRemoveRoot(root.id, root.kind) },
        ]);
      });
    }
    void page;
    return row;
  }

  private createFolderElement(rootId: string, folder: CompactFolder, depth: number, open: boolean): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tree-folder';
    btn.style.paddingLeft = `${depth * 12 + 6}px`;
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.dataset.rootId = rootId;
    btn.dataset.folderKey = folder.key;
    btn.title = folder.key;

    const caret = document.createElement('span');
    caret.className = 'tree-caret';
    caret.textContent = open ? '▾' : '▸';
    caret.setAttribute('aria-hidden', 'true');

    const name = document.createElement('span');
    name.className = 'tree-folder-name';
    name.textContent = folder.label;

    btn.append(caret, name);
    btn.onclick = () => {
      this.focusedRowKey = `folder:${rootId}:${folder.key}`;
      this.toggleKey(rootId, folder.key);
    };
    return btn;
  }

  private createFileElement(root: TreeRootDescriptor, file: TreeFileItem, depth: number, showPathDetail: boolean): HTMLElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'doc-option tree-file';
    btn.style.paddingLeft = `${depth * 12 + 12}px`;
    btn.setAttribute('role', 'option');
    btn.dataset.docId = file.id;
    btn.dataset.docName = file.name;
    btn.dataset.docUri = file.uri;
    btn.dataset.rootId = root.id;
    const isActive = (Boolean(this.activeUri) && file.uri === this.activeUri)
      || (Boolean(this.activeId) && file.id === this.activeId);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    btn.classList.toggle('is-selected', isActive);
    btn.title = file.rel;

    const name = document.createElement('span');
    name.className = 'doc-opt-name';
    name.textContent = file.name;
    btn.appendChild(name);

    const detailText = showPathDetail
      ? (file.detail || (file.rel.includes('/') ? file.rel.slice(0, file.rel.lastIndexOf('/')) : ''))
      : '';
    if (detailText) {
      const detail = document.createElement('span');
      detail.className = 'doc-opt-detail';
      detail.textContent = detailText;
      btn.appendChild(detail);
    }

    if (this.modifiedUris.has(file.uri)) {
      btn.classList.add('is-modified');
      const dot = document.createElement('span');
      dot.className = 'tree-mod-dot';
      dot.title = 'Modified since last viewed';
      dot.setAttribute('aria-label', 'Modified');
      btn.appendChild(dot);
    }

    btn.onclick = () => {
      this.focusedRowKey = `file:${root.id}:${file.uri}`;
      this.syncFocusClass();
      this.opts.onSelect(file);
    };

    btn.addEventListener('contextmenu', event => {
      event.preventDefault();
      const items: Array<{ label: string; onClick: () => void }> = [];
      if (this.opts.onExportFile) {
        items.push({ label: 'Export DOCX', onClick: () => this.opts.onExportFile!(file, 'docx') });
        items.push({ label: 'Export PDF', onClick: () => this.opts.onExportFile!(file, 'pdf') });
        items.push({ label: 'Export HTML', onClick: () => this.opts.onExportFile!(file, 'html') });
      }
      items.push({ label: 'Copy Path', onClick: () => this.opts.onCopyPath(file) });
      if (this.opts.canConverse && this.opts.onOpenSource) {
        items.push({ label: this.opts.translate('contextMenu_viewAsRaw') || 'Open Source', onClick: () => this.opts.onOpenSource!(file) });
      }
      if (this.opts.canConverse && this.opts.onSendToAgent) {
        items.push({ label: 'Attach to Agent Context', onClick: () => this.opts.onSendToAgent!(file) });
      }
      this.showContextMenu(event.clientX, event.clientY, items);
    });

    return btn;
  }

  private showContextMenu(x: number, y: number, items: Array<{ label: string; onClick: () => void }>) {
    this.closeContextMenu();
    if (!items.length) return;
    const menu = document.createElement('div');
    menu.className = 'tree-context-menu';
    menu.setAttribute('role', 'menu');
    for (const item of items) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tree-context-item';
      btn.setAttribute('role', 'menuitem');
      btn.textContent = item.label;
      btn.onclick = event => {
        event.stopPropagation();
        this.closeContextMenu();
        item.onClick();
      };
      menu.appendChild(btn);
    }
    menu.style.left = `${Math.min(x, Math.max(8, window.innerWidth - 190))}px`;
    menu.style.top = `${Math.min(y, Math.max(8, window.innerHeight - items.length * 32 - 12))}px`;
    document.body.appendChild(menu);
    this.contextMenuEl = menu;
  }

  private closeContextMenu() {
    if (this.contextMenuEl) {
      this.contextMenuEl.remove();
      this.contextMenuEl = null;
    }
  }

  private syncFocusClass() {
    for (const row of this.visibleRows) {
      const focused = row.rowKey === this.focusedRowKey;
      row.el.classList.toggle('is-active', focused);
    }
  }

  private moveFocus(delta: number) {
    if (!this.visibleRows.length) return;
    let idx = this.visibleRows.findIndex(r => r.rowKey === this.focusedRowKey);
    if (idx < 0) idx = delta > 0 ? 0 : this.visibleRows.length - 1;
    else idx = (idx + delta + this.visibleRows.length) % this.visibleRows.length;
    const row = this.visibleRows[idx];
    this.focusedRowKey = row.rowKey;
    this.syncFocusClass();
    row.el.scrollIntoView({ block: 'nearest' });
  }

  private activateFocused() {
    const row = this.visibleRows.find(r => r.rowKey === this.focusedRowKey)
      || this.visibleRows.find(r => r.kind === 'content-match' || r.kind === 'file');
    if (!row) return;
    if (row.kind === 'content-match' && row.contentMatch) {
      this.opts.onSelectContentMatch?.(row.contentMatch);
    } else if (row.kind === 'file' && row.file) {
      this.opts.onSelect(row.file);
    } else if (row.kind === 'folder' && row.folderKey) {
      this.toggleKey(row.rootId, row.folderKey);
    } else if (row.kind === 'root') {
      this.toggleKey(row.rootId, ROOT_EXPAND_KEY);
    } else {
      row.el.click();
    }
  }

  private clearFilterInput() {
    if (this.contentSearchTimer !== null) {
      clearTimeout(this.contentSearchTimer);
      this.contentSearchTimer = null;
    }
    this.contentSearchSeq++;
    this.contentSearchLoading = false;
    this.contentSearchError = '';
    this.contentSearchQuery = '';
    this.contentSearchResult = null;
    this.opts.filterInput.value = '';
    this.focusedRowKey = '';
    this.render();
  }

  private onFilterKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveFocus(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.activateFocused();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (this.opts.filterInput.value) {
        this.clearFilterInput();
      } else {
        this.opts.filterInput.blur();
      }
    }
  }

  private onTreeKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      this.moveFocus(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      this.moveFocus(-1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      const row = this.visibleRows.find(r => r.rowKey === this.focusedRowKey);
      if (!row) return;
      if (row.kind === 'root') {
        if (!this.setKeyExpanded(row.rootId, ROOT_EXPAND_KEY, true)) this.moveFocus(1);
      } else if (row.kind === 'folder' && row.folderKey) {
        if (!this.setKeyExpanded(row.rootId, row.folderKey, true)) this.moveFocus(1);
      }
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      const row = this.visibleRows.find(r => r.rowKey === this.focusedRowKey);
      if (!row) return;
      if (row.kind === 'root' && row.expanded) {
        this.setKeyExpanded(row.rootId, ROOT_EXPAND_KEY, false);
      } else if (row.kind === 'folder' && row.folderKey && row.expanded) {
        this.setKeyExpanded(row.rootId, row.folderKey, false);
      } else if (row.parentRowKey) {
        const parent = this.visibleRows.find(r => r.rowKey === row.parentRowKey);
        if (parent) {
          this.focusedRowKey = parent.rowKey;
          this.syncFocusClass();
          parent.el.scrollIntoView({ block: 'nearest' });
        }
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.activateFocused();
    } else if (event.key === 'Escape') {
      if (this.opts.filterInput.value) {
        event.preventDefault();
        this.clearFilterInput();
      }
    }
  }
}
