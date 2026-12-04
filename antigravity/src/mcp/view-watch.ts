import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { documentRevision, lookup } from '../shared/doc-registry';

const views = new Map<string, ViewWatch>();

interface ObservedEntry {
  watcher: FSWatcher;
  matches: Array<(name: string, event: string) => boolean>;
  roots: Set<string>;
}

// A token belongs to one listing/workbench view. Replacing a listing wakes any
// waiting request. Disconnected and hidden views release their subscriptions.
export class ViewWatch {
  readonly id = randomUUID();
  private changes = new AbortController();
  private readonly directories = new Map<string, ObservedEntry>();
  private readonly changedRoots = new Set<string>();
  private readonly modifiedUris = new Set<string>();
  private expiry?: NodeJS.Timeout;
  private unavailable = false;

  constructor() {
    views.set(this.id, this);
    this.touch();
  }

  static get(id: unknown) { return typeof id === 'string' ? views.get(id) : undefined; }

  private touch() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.close(), 30_000);
    this.expiry.unref();
  }

  close() {
    clearTimeout(this.expiry);
    this.changes.abort();
    for (const { watcher } of this.directories.values()) watcher.close();
    this.directories.clear();
    this.changedRoots.clear();
    this.modifiedUris.clear();
    views.delete(this.id);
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
      entry.roots.delete(rootId);
      if (entry.roots.size === 0) {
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
      existing.matches.push(changed);
      existing.roots.add(rootId);
      return;
    }
    const matches = [changed];
    const roots = new Set([rootId]);
    try {
      const watcher = watch(dir, { persistent: false, recursive }, (event, name) => {
        const strName = typeof name === 'string' ? name : '';
        if (!strName) {
          if (event === 'rename') this.markChanged(roots);
          return;
        }
        if (matches.some(match => match(strName, event))) {
          this.markChanged(roots);
          return;
        }
        if (onModified) {
          const modifiedAbs = onModified(strName);
          if (modifiedAbs) this.recordModified(modifiedAbs);
        }
      });
      watcher.on('error', () => { this.unavailable = true; });
      this.directories.set(key, { watcher, matches, roots });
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

  async wait(id: string, previous: unknown) {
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
      if (!signal.aborted && revision() === previous) {
        timer = setTimeout(wake, 2000);
        await change;
      }
      const roots = [...this.changedRoots];
      const modified = [...this.modifiedUris];
      const listChanged = (roots.length > 0) || (signal.aborted && modified.length === 0) || this.unavailable;
      if (signal.aborted) {
        this.changedRoots.clear();
        this.modifiedUris.clear();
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

export function resolveWatchedFile(dir: string, relName: string) {
  return join(dir, relName);
}
