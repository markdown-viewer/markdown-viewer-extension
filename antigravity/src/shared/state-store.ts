import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';

function stateDirectory() {
  const env = process.env;
  const base = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Application Support')
    : process.platform === 'win32' ? env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : env.XDG_STATE_HOME || path.join(homedir(), '.local', 'state');
  const dir = env.DOCU_MD_STATE_DIR || path.join(base, 'docu-md-antigravity');
  if (!path.isAbsolute(dir)) throw new Error('State directory must be absolute');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) throw new Error('State directory must be a directory');
  if (process.platform !== 'win32' && (stat.mode & 0o777) !== 0o700) {
    if (env.DOCU_MD_STATE_DIR) throw new Error('DOCU_MD_STATE_DIR requires a private directory (0700)');
    chmodSync(dir, 0o700);
  }
  return dir;
}

export const stateDir = stateDirectory();
type StateName = 'settings' | 'watchDirs' | 'workspaces' | 'contexts' | 'lastActiveDoc';
export function readState<T>(name: StateName, fallback: T): T {
  try { return JSON.parse(readFileSync(path.join(stateDir, name + '.json'), 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    if (error instanceof SyntaxError) {
      console.warn(`Ignoring invalid JSON in ${name}.json`);
      return fallback;
    }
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
export function readOrCreateSecret(name: string): Buffer {
  const secretPath = path.join(stateDir, name);
  try {
    writeFileSync(secretPath, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  try {
    const raw = readFileSync(secretPath, 'utf8').trim();
    if (/^[a-f0-9]{64}$/i.test(raw)) return Buffer.from(raw, 'hex');
  } catch { /* fall through to recreate */ }
  const fresh = randomBytes(32);
  const temp = path.join(stateDir, randomUUID() + '.tmp');
  try {
    writeFileSync(temp, fresh.toString('hex'), { mode: 0o600, flag: 'wx' });
    renameSync(temp, secretPath);
  } finally { rmSync(temp, { force: true }); }
  return fresh;
}
