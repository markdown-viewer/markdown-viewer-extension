import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { absolute, assetExtensions, checkFormat, confinedAsset, InputError } from './path-guard';
import { boundaryRoots } from './context-discovery';
import { readState, stateDir, writeState } from './state-store';
import { exportHeadless, saveExport, themeFor } from './cli-runner';
import { reveal } from './reveal-file';
import { DEFAULT_SETTINGS, normalizeSetting, type SettingKey } from '../../../src/config/settings.generated';

const exportsById = new Map<string, string>();
type Params = Record<string, unknown>;

function readSettingsState() {
  return readState<Record<string, unknown>>('settings', {});
}

export function saveViewerSetting(keyInput: unknown, value: unknown) {
  const key = String(keyInput) as SettingKey;
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) throw new InputError('Unknown setting');
  const data = readSettingsState();
  const current = data.markdownViewerSettings as Record<string, unknown> | undefined;
  writeState('settings', { ...data, markdownViewerSettings: { ...current, [key]: normalizeSetting(key, value) } });
}

export function storageGet(keysInput: unknown) {
  const data = readSettingsState();
  const keys = Array.isArray(keysInput) ? keysInput : [keysInput];
  return Object.fromEntries(keys.filter(k => Object.prototype.hasOwnProperty.call(data, k)).map(k => [k, data[k]]));
}

export function storageSet(items: unknown) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new InputError('Invalid storage items');
  if ('markdownViewerSettings' in items) throw new InputError('Use SAVE_SETTING to change viewer settings');
  writeState('settings', { ...readSettingsState(), ...(items as Params) });
}

export function storageRemove(keysInput: unknown) {
  const keys = (Array.isArray(keysInput) ? keysInput : [keysInput]).map(String);
  if (keys.includes('markdownViewerSettings')) throw new InputError('Use SAVE_SETTING to change viewer settings');
  const data = readSettingsState();
  for (const key of keys) delete data[key];
  writeState('settings', data);
}

export function cacheOperation(p: Params) {
  const dir = join(stateDir, 'cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(String(p.key)).digest('hex');
  const file = join(dir, key);
  const entries = () => readdirSync(dir).filter(n => /^[a-f0-9]{64}$/.test(n)).flatMap(name => {
    try { const s = statSync(join(dir, name)); return [{ key: name, size: s.size, accessTime: s.mtimeMs }]; }
    catch { return []; }
  }).sort((a, b) => b.accessTime - a.accessTime);
  switch (p.operation) {
    case 'get':
      try {
        const value = JSON.parse(readFileSync(file, 'utf8'));
        utimesSync(file, new Date(), new Date());
        return value;
      } catch { return null; }
    case 'set': {
      const temp = join(dir, randomUUID());
      try {
        writeFileSync(temp, JSON.stringify(p.value), { mode: 0o600 });
        renameSync(temp, file);
      } finally { rmSync(temp, { force: true }); }
      for (const item of entries().slice(500)) rmSync(join(dir, item.key), { force: true });
      return { success: true };
    }
    case 'delete': rmSync(file, { force: true }); return { success: true };
    case 'clear':
      for (const item of entries()) rmSync(join(dir, item.key), { force: true });
      return { success: true };
    case 'getStats': {
      const items = entries();
      const totalSize = items.reduce((sum, item) => sum + item.size, 0);
      return { itemCount: items.length, maxItems: 500, totalSize, totalSizeMB: (totalSize / 1048576).toFixed(2), items };
    }
    default: throw new InputError('Unknown cache operation');
  }
}

function listWatchDirs() {
  return readState<string[]>('watchDirs', []);
}

export function addWatchDir(pathInput: unknown) {
  const dir = absolute(String(pathInput));
  if (!statSync(dir).isDirectory()) throw new InputError('Expected a directory');
  const next = [...new Set([...listWatchDirs(), dir])];
  writeState('watchDirs', next);
  return next;
}

export function removeWatchDir(pathInput: unknown) {
  const raw = String(pathInput);
  let resolved = raw;
  try { resolved = absolute(raw); } catch {}
  const next = listWatchDirs().filter(dir => dir !== raw && dir !== resolved);
  writeState('watchDirs', next);
  return next;
}

export function readConfinedLocalFile(sourceFile: string, relPath: unknown, binary?: unknown) {
  const file = confinedAsset(dirname(sourceFile), String(relPath), boundaryRoots());
  return readFileSync(file, binary ? 'base64' : 'utf8');
}

// All non-final pieces contain complete Base64 triples and can be joined directly.
const IMAGE_CHUNK_BYTES = 360 * 1024;

export async function readLocalImageChunk(source: string, p: Params) {
  const offset = p.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new InputError('Invalid image offset');
  }
  const file = await open(confinedAsset(dirname(source), String(p.path), boundaryRoots()), 'r');
  try {
    const stat = await file.stat({ bigint: true });
    const revision = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    if (offset > stat.size || (offset && p.revision !== revision)) throw new InputError('Image changed while loading');
    const size = Number(stat.size);
    const buffer = Buffer.allocUnsafe(Math.min(IMAGE_CHUNK_BYTES, size - offset));
    let received = 0;
    while (received < buffer.length) {
      const { bytesRead } = await file.read(buffer, received, buffer.length - received, offset + received);
      if (!bytesRead) throw new InputError('Image changed while loading');
      received += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (stat.ctimeNs !== after.ctimeNs || stat.size !== after.size) throw new InputError('Image changed while loading');
    return { data: buffer.toString('base64'), nextOffset: offset + received, size, revision };
  } finally { await file.close(); }
}

function recordExport(target: string) {
  const exportId = randomUUID();
  exportsById.set(exportId, target);
  if (exportsById.size > 100) exportsById.delete(exportsById.keys().next().value!);
  return { path: target, exportId };
}

function safeFilename(input: unknown, fallback: string) {
  if (typeof input !== 'string' || !input.trim()) return fallback;
  return basename(input.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_') || fallback;
}

function fallbackExportDir() {
  const downloads = join(homedir(), 'Downloads');
  if (existsSync(downloads)) {
    try { if (statSync(downloads).isDirectory()) return downloads; } catch {}
  }
  return tmpdir();
}

export async function exportFromSource(
  type: 'DOWNLOAD_FILE' | 'SAVE_EXPORT' | 'EXPORT_PDF',
  source: string,
  p: Params,
) {
  const mime = String(p.mimeType);
  if (type === 'DOWNLOAD_FILE' && !Object.prototype.hasOwnProperty.call(assetExtensions, mime)) {
    throw new InputError('Unsupported download type');
  }
  const format = type === 'DOWNLOAD_FILE'
    ? assetExtensions[mime as keyof typeof assetExtensions]
    : checkFormat(type === 'EXPORT_PDF' ? 'pdf' : p.format);
  // The document selects the destination directory. A suggested name can
  // only supply a basename; the MIME allowlist above selects the extension.
  const filename = type === 'DOWNLOAD_FILE' ? safeFilename(p.filename, '') : '';
  const target = type === 'EXPORT_PDF'
    ? await exportHeadless(source, dirname(source), 'pdf', themeFor(p.theme))
    : await saveExport(
      source,
      dirname(source),
      format,
      temp => writeFile(temp, Buffer.from(String(p.data), 'base64')),
      filename || source,
    );
  return recordExport(target);
}

export async function exportFromContent(
  type: 'DOWNLOAD_FILE' | 'SAVE_EXPORT' | 'EXPORT_PDF',
  p: Params,
) {
  const outDir = fallbackExportDir();
  const baseName = safeFilename(p.filename, 'document.md');
  if (type === 'EXPORT_PDF') {
    const content = typeof p.content === 'string' ? p.content : '';
    const tempDir = await mkdtemp(join(stateDir, 'content-pdf-'));
    try {
      const tempSource = join(tempDir, baseName);
      await writeFile(tempSource, content, 'utf8');
      const target = await exportHeadless(tempSource, outDir, 'pdf', themeFor(p.theme), tempDir);
      return recordExport(target);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  }
  const mime = String(p.mimeType);
  if (type === 'DOWNLOAD_FILE' && !Object.prototype.hasOwnProperty.call(assetExtensions, mime)) {
    throw new InputError('Unsupported download type');
  }
  const format = type === 'DOWNLOAD_FILE'
    ? assetExtensions[mime as keyof typeof assetExtensions]
    : checkFormat(p.format);
  const target = await saveExport(
    baseName,
    outDir,
    format,
    temp => writeFile(temp, Buffer.from(String(p.data), 'base64')),
    baseName,
  );
  return recordExport(target);
}

export async function revealExport(exportId: unknown) {
  const file = exportsById.get(String(exportId));
  if (!file) throw new InputError('Unknown export', 404);
  await reveal(file);
}
