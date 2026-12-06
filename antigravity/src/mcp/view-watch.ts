import { mkdirSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { documentRevision, lookup } from '../shared/doc-registry';

const views = new Map<string, ViewWatch>();
const DEFAULT_WAIT_MS = 2000;
const DEFAULT_UNAVAILABLE_REFRESH_MS = 30_000;

interface ObservedHandler {
  changed: (name: string, event: string) => boolean;
  onModified?: (relName: string) => string | null;
}

interface ObservedEntry {
  watcher: FSWatcher;
  handlers: Map<string, ObservedHandler>;
}

// A token belongs to one listing/workbench view. Replacing a listing wakes any
// waiting request. Disconnected and hidden views release their subscriptions.
export class ViewWatch {
  readonly id = randomUUID();
  private readonly contextId?: string;
  private changes = new AbortController();
  private readonly directories = new Map<string, ObservedEntry>();
  private readonly changedRoots = new Set<string>();
  private readonly modifiedUris = new Set<string>();
  private agentActivityChanged = false;
  private agentWatcher?: FSWatcher;
  private agentWatcherKey = '';
  private readonly waitMs: number;
  private readonly unavailableRefreshMs: number;
  private expiry?: NodeJS.Timeout;
  private unavailable = false;
  private unavailableNotifiedAt = 0;

  constructor(options: { contextId?: string; waitMs?: number; unavailableRefreshMs?: number } = {}) {
    this.contextId = options.contextId;
    this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
    this.unavailableRefreshMs = options.unavailableRefreshMs ?? DEFAULT_UNAVAILABLE_REFRESH_MS;
    views.set(this.id, this);
    this.touch();
  }

  static get(id: unknown, contextId: string) {
    const view = typeof id === 'string' ? views.get(id) : undefined;
    return view?.contextId === contextId ? view : undefined;
  }

  static hasForContext(contextId: string) {
    for (const view of views.values()) if (view.contextId === contextId) return true;
    return false;
  }

  private touch() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.close(), 30_000);
    this.expiry.unref();
  }

  close() {
    clearTimeout(this.expiry);
    this.agentActivityChanged = false;
    this.agentWatcher?.close();
    this.agentWatcher = undefined;
    this.agentWatcherKey = '';
    this.changes.abort();
    for (const { watcher } of this.directories.values()) watcher.close();
    this.directories.clear();
    this.changedRoots.clear();
    this.modifiedUris.clear();
    views.delete(this.id);
  }

  observeAgentActivity(dir: string, filename?: string) {
    const key = `${dir}\0${filename || '*'}`;
    if (this.agentWatcher && this.agentWatcherKey === key) return;
    this.agentWatcher?.close();
    this.agentWatcher = undefined;
    this.agentWatcherKey = '';
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const watcher = watch(dir, { persistent: false }, (_event, name) => {
        const strName = typeof name === 'string' ? name : '';
        if (!strName || (filename ? strName === filename : strName.endsWith('.json'))) {
          this.agentActivityChanged = true;
          this.changes.abort();
        }
      });
      watcher.on('error', () => { /* ignore */ });
      this.agentWatcher = watcher;
      this.agentWatcherKey = key;
    } catch { /* ignore */ }
  }

  private markChanged(roots?: Set<string>) {
    if (roots) {
      for (const r of roots) this.changedRoots.add(r);
    }
    this.changes.abort();
  }

  recordModified(filePath: string) {
    try {
      this.modifiedUris.add(pathToFileURL(filePath).href);
      this.changes.abort();
    } catch { /* ignore invalid path */ }
  }

  clearRoot(rootId: string) {
    this.changedRoots.delete(rootId);
    for (const [key, entry] of this.directories.entries()) {
      entry.handlers.delete(rootId);
      if (entry.handlers.size === 0) {
        entry.watcher.close();
        this.directories.delete(key);
      }
    }
  }

  observe = (
    dir: string,
    changed: (name: string, event: string) => boolean,
    rootId = '__all__',
    recursive = false,
    onModified?: (relName: string) => string | null,
  ) => {
    const key = recursive ? `rec:${dir}` : dir;
    const existing = this.directories.get(key);
    if (existing) {
      existing.handlers.set(rootId, { changed, onModified });
      return;
    }
    const handlers = new Map<string, ObservedHandler>([[rootId, { changed, onModified }]]);
    try {
      const watcher = watch(dir, { persistent: false, recursive }, (event, name) => {
        const strName = typeof name === 'string' ? name : '';
        if (!strName) {
          if (event === 'rename') this.markChanged(new Set(handlers.keys()));
          return;
        }
        const triggeredRoots = new Set<string>();
        for (const [id, handler] of handlers) {
          if (handler.changed(strName, event)) {
            triggeredRoots.add(id);
          } else if (handler.onModified) {
            const modifiedAbs = handler.onModified(strName);
            if (modifiedAbs) this.recordModified(modifiedAbs);
          }
        }
        if (triggeredRoots.size > 0) this.markChanged(triggeredRoots);
      });
      watcher.on('error', () => { this.unavailable = true; });
      this.directories.set(key, { watcher, handlers });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (recursive && code === 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM') {
        this.observe(dir, changed, rootId, false, onModified);
        return;
      }
      if (code === 'ENOENT' && dirname(dir) !== dir) {
        this.observe(dirname(dir), name => name === basename(dir), rootId, false);
      } else {
        this.unavailable = true;
      }
    }
  };

  async wait(id: string, previous: unknown, hasPendingUpdate?: () => boolean) {
    this.touch();
    const revision = () => id ? documentRevision(id) : null;
    const signal = this.changes.signal;
    let fileWatcher: FSWatcher | undefined;
    let timer: NodeJS.Timeout | undefined;
    let wake!: () => void;
    try {
      const change = new Promise<void>(resolve => { wake = resolve; });
      signal.addEventListener('abort', wake, { once: true });
      if (id && revision() === previous && previous) {
        try {
          const file = lookup(id);
          fileWatcher = watch(dirname(file), { persistent: false }, (_, name) => {
            if (!name || name === basename(file)) wake();
          });
          fileWatcher.on('error', wake);
        } catch { /* timeout below also checks the revision on unwatchable filesystems */ }
      }
      // Subscribe before comparing revisions so an atomic replacement cannot be missed.
      if (!signal.aborted && revision() === previous && !hasPendingUpdate?.()) {
        timer = setTimeout(wake, this.waitMs);
        await change;
      }
      const roots = [...this.changedRoots];
      const modified = [...this.modifiedUris];
      const agentChanged = this.agentActivityChanged;
      let unavailableRefresh = false;
      if (this.unavailable) {
        const now = Date.now();
        if (this.unavailableNotifiedAt === 0 || now - this.unavailableNotifiedAt >= this.unavailableRefreshMs) {
          this.unavailableNotifiedAt = now;
          unavailableRefresh = true;
        }
      }
      const listChanged = (roots.length > 0)
        || (signal.aborted && modified.length === 0 && !agentChanged)
        || unavailableRefresh;
      if (signal.aborted) {
        this.changedRoots.clear();
        this.modifiedUris.clear();
        this.agentActivityChanged = false;
        this.changes = new AbortController();
      }
      return { rev: revision(), listChanged, changedRoots: roots, modifiedUris: modified };
    } finally {
      signal.removeEventListener('abort', wake);
      clearTimeout(timer);
      fileWatcher?.close();
    }
  }
}
