import { randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { InputError } from '../shared/path-guard';
import { stateDir } from '../shared/state-store';

const sessions = new Map<string, ContextSession>();

// Each visible pane owns its directory subscriptions. A disconnected SDK
// client may never send pagehide, so idle sessions have a finite lifetime.
export class ContextSession {
  readonly id = randomUUID();
  private directories = new Map<string, FSWatcher>();
  private idle?: NodeJS.Timeout;
  private changes = new AbortController();
  private pending?: AbortController;
  private lastWatch = 0;
  private needsRescan = false;

  constructor() {
    sessions.set(this.id, this);
    this.touch();
  }

  static get(id: unknown) {
    const session = sessions.get(String(id));
    session?.touch();
    return session;
  }

  private touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), 60000);
    this.idle.unref();
  }

  private reset() {
    this.cancel();
    this.changes.abort();
    for (const watcher of this.directories.values()) watcher.close();
    this.directories.clear();
    this.changes = new AbortController();
    this.needsRescan = false;
  }

  close() {
    this.reset();
    clearTimeout(this.idle);
    sessions.delete(this.id);
  }

  beginListing() {
    this.reset();
    this.observe(stateDir, 'watchDirs.json');
    const generation = this.changes;
    return (path: string) => {
      if (generation === this.changes && !generation.signal.aborted) this.observe(path);
    };
  }

  private observe(path: string, filename?: string) {
    const key = filename ? join(path, filename) : path;
    if (this.directories.has(key)) return;
    try {
      const signal = this.changes;
      const watcher = watch(path, (event, name) => {
        if (filename ? !name || name === filename : event === 'rename' && !name?.startsWith('.')) signal.abort();
      });
      this.directories.set(key, watcher);
      watcher.on('error', () => { this.needsRescan = true; signal.abort(); });
    } catch (error) {
      // Watch the nearest existing ancestor until the artifact directory exists.
      const parent = dirname(path);
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && parent !== path) this.observe(parent, basename(path));
      else this.needsRescan = true;
    }
  }

  async wait<T>(id: number, signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new InputError('Invalid watch ID');
    // SDK requests can arrive out of order, including a cancel before its GET.
    if (id <= this.lastWatch) return { ...await run(AbortSignal.abort()), contextChanged: this.changes.signal.aborted };
    this.cancel();
    this.lastWatch = id;
    const controller = new AbortController();
    this.pending = controller;
    try {
      const signals = [controller.signal, this.changes.signal];
      if (signal) signals.push(signal);
      const result = await run(AbortSignal.any(signals));
      return { ...result, contextChanged: this.changes.signal.aborted || this.needsRescan };
    } finally {
      if (this.pending === controller) this.pending = undefined;
    }
  }

  cancel(id?: number) {
    if (id !== undefined) {
      if (!Number.isSafeInteger(id) || id <= 0 || id < this.lastWatch) return;
      this.lastWatch = id;
    }
    this.pending?.abort();
  }
}
