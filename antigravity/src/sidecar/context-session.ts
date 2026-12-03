import { randomUUID } from 'node:crypto';
import { statSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { InputError } from '../shared/path-guard';
import { stateDir } from '../shared/state-store';

const sessions = new Map<string, ContextSession>();
const watchDirsFile = join(stateDir, 'watchDirs.json');
function watchDirsRevision() {
  try {
    const s = statSync(watchDirsFile);
    return [s.mtimeMs, s.size, s.ino].join(':');
  } catch { return ''; }
}

type WatchPredicate = (event: string, name: string | null) => boolean;

// Each visible pane owns its directory subscriptions. A disconnected SDK
// client may never send pagehide, so idle sessions have a finite lifetime.
export class ContextSession {
  readonly id = randomUUID();
  private directories = new Map<string, { watcher: FSWatcher; predicates: WatchPredicate[] }>();
  private idle?: NodeJS.Timeout;
  private changes = new AbortController();
  private pending?: AbortController;
  private lastWatch = 0;
  private needsRescan = false;
  private watchDirsRev = '';

  constructor() {
    sessions.set(this.id, this);
    this.touch();
  }

  static get(id: unknown) {
    const session = sessions.get(String(id));
    session?.touch();
    return session;
  }

  static notifyWatchDirsChanged() {
    const rev = watchDirsRevision();
    for (const session of sessions.values()) {
      if (rev !== session.watchDirsRev) session.changes.abort();
    }
  }

  private touch() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.close(), 60000);
    this.idle.unref();
  }

  private reset() {
    this.cancel();
    this.changes.abort();
    for (const { watcher } of this.directories.values()) watcher.close();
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
    const rev = watchDirsRevision();
    this.watchDirsRev = rev;
    // Ignore delayed watchDirs.json events that belong to the revision already listed.
    this.observe(stateDir, 'watchDirs.json', () => watchDirsRevision() !== rev);
    const generation = this.changes;
    return (path: string, match?: (name: string | null) => boolean) => {
      if (generation === this.changes && !generation.signal.aborted) this.observe(path, undefined, match);
    };
  }

  private observe(path: string, filename?: string, match?: (name: string | null) => boolean) {
    const key = filename ? join(path, filename) : path;
    const predicate: WatchPredicate = filename
      ? (_, name) => (!name || name === filename) && (!match || match(name))
      : (event, name) => event === 'rename' && (match ? match(name) : !name?.startsWith('.'));
    const existing = this.directories.get(key);
    if (existing) {
      existing.predicates.push(predicate);
      return;
    }
    try {
      const signal = this.changes;
      const predicates: WatchPredicate[] = [predicate];
      const watcher = watch(path, (event, name) => {
        if (predicates.some(fn => fn(event, name))) signal.abort();
      });
      this.directories.set(key, { watcher, predicates });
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
    if (watchDirsRevision() !== this.watchDirsRev) this.changes.abort();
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
      return { ...result, contextChanged: this.changes.signal.aborted || this.needsRescan || watchDirsRevision() !== this.watchDirsRev };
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
