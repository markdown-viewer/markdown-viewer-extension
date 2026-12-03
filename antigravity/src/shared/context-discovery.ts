import { basename, dirname, join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { documentPath, supported } from './path-guard';
import { stateDir, readState } from './state-store';

interface Pin { file: string; conversation?: string; theme?: string; at: number }
const history = join(stateDir, 'mru');
function recent() {
  mkdirSync(history, { recursive: true, mode: 0o700 });
  return readdirSync(history).filter(name => /^[a-f0-9]{64}$/.test(name)).flatMap(name => {
    const file = join(history, name);
    try { return [{ file, at: statSync(file).mtimeMs, value: readFileSync(file, 'utf8') }]; }
    catch { return []; }
  }).sort((a,b) => b.at - a.at);
}

export function remember(file: string) {
  mkdirSync(history, { recursive: true, mode: 0o700 });
  const temp = join(history, randomUUID());
  try {
    writeFileSync(temp, file, { mode: 0o600 });
    renameSync(temp, join(history, createHash('sha256').update(file).digest('hex')));
  } finally { rmSync(temp, { force: true }); }
  for (const old of recent().slice(20)) rmSync(old.file, { force: true });
}

type Observe = (directory: string) => void;
type Candidate = { file: string; at: number };

async function scan(dir: string, depth: number, observe: Observe): Promise<Candidate[]> {
  const files: Candidate[] = [];
  try {
    // Subscribe before listing so creations during discovery are delivered.
    observe(dir);
    if (!(await lstat(dir)).isDirectory()) return files;
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const file = join(dir, entry.name);
      if (entry.isDirectory() && depth > 1) files.push(...await scan(file, depth - 1, observe));
      if (entry.isFile() && supported(entry.name)) {
        try { files.push({ file: await realpath(file), at: (await stat(file)).mtimeMs }); } catch {}
      }
    }
  } catch { /* A directory can disappear while the listing is in progress. */ }
  return files;
}

function appDirs() {
  const dir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (dir) {
    for (let d = dir; d !== dirname(d); d = dirname(d)) if (basename(d) === 'sidecar_data') return [dirname(d)];
    return [];
  }
  const root = join(homedir(), '.gemini');
  try { return readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(root, d.name)); }
  catch { return []; }
}

export async function discover(conversation: string, observe: Observe) {
  const pin = readState<Pin | null>('pinned-target', null);
  const active = pin && Date.now() - pin.at < 600000 && (!pin.conversation || pin.conversation === conversation) ? pin : null;
  const dirs = /^[\da-f-]{8,}$/i.test(conversation) ? appDirs().map(dir => join(dir, 'brain', conversation)) : [];
  const folders = readState<string[]>('watchDirs', []);
  const artifacts = (await Promise.all(dirs.map(dir => scan(dir, 1, observe)))).flat();
  const watched = (await Promise.all(folders.map(dir => scan(dir, 2, observe)))).flat();
  mkdirSync(history, { recursive: true, mode: 0o700 });
  observe(history);
  // Only the pin and bounded MRU come from persisted, potentially stale paths.
  const validated = (file: string) => {
    try { return [documentPath(file)]; } catch { return []; }
  };
  const recentFiles = recent().flatMap(x => validated(x.value).map(file => ({ file, at: x.at })));
  const files = [...(active ? validated(active.file) : []), ...artifacts.sort((a,b) => b.at-a.at).map(x => x.file),
    ...[...watched, ...recentFiles].sort((a,b) => b.at-a.at).map(x => x.file)];
  return { pin: active, files: [...new Set(files)] };
}
