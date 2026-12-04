import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { documentRevision, lookup } from '../shared/doc-registry';

const views = new Map<string, ViewWatch>();

// A token belongs to one listing. Replacing a listing also wakes any request
// waiting on it. Disconnected and hidden views release their subscriptions.
export class ViewWatch {
  readonly id = randomUUID();
  private readonly changes = new AbortController();
  private readonly directories = new Map<string, { watcher: FSWatcher; matches: Array<(name: string) => boolean> }>();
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
    views.delete(this.id);
  }

  observe = (dir: string, changed: (name: string) => boolean) => {
    const existing = this.directories.get(dir);
    if (existing) {
      existing.matches.push(changed);
      return;
    }
    const matches = [changed];
    try {
      const watcher = watch(dir, { persistent: false }, (event, name) => {
        if (event === 'rename' && (!name || matches.some(match => match(name)))) this.changes.abort();
      });
      watcher.on('error', () => { this.unavailable = true; });
      this.directories.set(dir, { watcher, matches });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && dirname(dir) !== dir) {
        this.observe(dirname(dir), name => name === basename(dir));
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
      return { rev: revision(), listChanged: signal.aborted || this.unavailable };
    } finally {
      signal.removeEventListener('abort', wake);
      clearTimeout(timer);
      fileWatcher?.close();
    }
  }
}
