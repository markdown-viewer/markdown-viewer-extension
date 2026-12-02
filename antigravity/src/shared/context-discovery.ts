import { basename, dirname, join } from 'node:path';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, rmSync, lstatSync, renameSync } from 'node:fs';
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
  writeFileSync(temp, file, { mode: 0o600 });
  renameSync(temp, join(history, createHash('sha256').update(file).digest('hex')));
  for (const old of recent().slice(20)) rmSync(old.file, { force: true });
}

function scan(dir: string, depth: number): {file: string; at: number}[] {
  try {
    if (!lstatSync(dir).isDirectory()) return [];
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      if (entry.name.startsWith('.')) return [];
      const file = join(dir, entry.name);
      if (entry.isDirectory() && depth > 1) return scan(file, depth - 1);
      if (entry.isFile() && supported(entry.name)) {
        try { return [{ file, at: statSync(file).mtimeMs }]; } catch {}
      }
      return [];
    });
  } catch { return []; }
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

export function discover(conversation: string) {
  const pin = readState<Pin | null>('pinned-target', null);
  const active = pin && Date.now() - pin.at < 600000 && (!pin.conversation || pin.conversation === conversation) ? pin : null;
  const artifacts = /^[\da-f-]{8,}$/i.test(conversation) ? appDirs().flatMap(dir => scan(join(dir, 'brain', conversation), 1)) : [];
  const folders = readState<string[]>('watchDirs', []);
  const watched = folders.flatMap(dir => scan(dir, 2));
  const files = [...(active ? [active.file] : []), ...artifacts.sort((a,b) => b.at-a.at).map(x => x.file),
    ...[...watched, ...recent().map(x => ({ file: x.value, at: x.at }))].sort((a,b) => b.at-a.at).map(x => x.file)];
  return { pin: active, files: [...new Set(files.flatMap(file => {
    try { return [documentPath(file)]; } catch { return []; }
  }))] };
}
