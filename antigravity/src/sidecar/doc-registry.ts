import { createHmac, randomBytes } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { documentPath, InputError } from '../shared/path-guard';
import { stateDir } from '../shared/state-store';

const secret = randomBytes(32);
const documents = new Map<string, string>();
export function register(file: string) {
  const id = createHmac('sha256', secret).update(file).digest('hex');
  documents.set(id, file);
  return { id, name: basename(file), uri: pathToFileURL(file).href };
}
export function lookup(id: string) {
  const file = documents.get(id);
  if (!file || documentPath(file) !== file) throw new InputError('Unknown document', 404);
  return file;
}
function revision(file: string) {
  try {
    const s = statSync(file);
    return [s.mtimeMs, s.size, s.ino].join(':');
  } catch { return ''; }
}
const pinFile = join(stateDir, 'pinned-target.json');
export const pinRevision = () => revision(pinFile);

export function snapshot(id: string) {
  const file = lookup(id);
  const rev = revision(file);
  return { rev, content: readFileSync(file, 'utf8') };
}

export function waitForChange(id: string, rev: string, pin: string, waitMs: number, signal?: AbortSignal) {
  const file = id ? documents.get(id) : '';
  if (id && !file) throw new InputError('Unknown document', 404);
  const current = () => ({ rev: file ? revision(file) : '', pin: pinRevision() });
  if (signal?.aborted) return Promise.resolve(current());
  return new Promise<{ rev: string; pin: string }>((resolve, reject) => {
    const watchers: FSWatcher[] = [];
    let debounce: NodeJS.Timeout;
    const finish = () => { cleanup(); resolve(current()); };
    const timer = setTimeout(finish, Math.min(12000, Math.max(0, waitMs)));
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(debounce);
      watchers.forEach(w => w.close());
      signal?.removeEventListener('abort', finish);
    };
    function changed() {
      const next = current();
      if (next.rev !== rev || next.pin !== pin) finish();
    }
    try {
      for (const target of file ? [file, pinFile] : [pinFile]) {
        const watcher = watch(dirname(target), (_, name) => {
          if (name && name !== basename(target)) return;
          clearTimeout(debounce);
          debounce = setTimeout(changed, 60);
        });
        watchers.push(watcher);
        watcher.on('error', error => { cleanup(); reject(error); });
      }
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
      else changed();
    } catch (error) { cleanup(); reject(error); }
  });
}
