import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

function stateDirectory() {
  const env = process.env;
  const base = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  const dir = env.DOCU_MD_STATE_DIR || path.join(base, 'docu-md-antigravity');
  if (!path.isAbsolute(dir)) throw new Error('State directory must be absolute');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

export const stateDir = stateDirectory();
type StateName = 'settings' | 'watchDirs' | 'pinned-target';
export function readState<T>(name: StateName, fallback: T): T {
  try { return JSON.parse(readFileSync(path.join(stateDir, name + '.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}
export function writeState(name: StateName, value: unknown) {
  const temp = path.join(stateDir, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    renameSync(temp, path.join(stateDir, name + '.json'));
  } finally { rmSync(temp, { force: true }); }
}
