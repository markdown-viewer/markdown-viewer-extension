import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { absolute, assetExtensions, checkFormat, confined, documentPath, InputError } from '../shared/path-guard';
import { remember } from '../shared/context-discovery';
import { readState, stateDir, writeState } from '../shared/state-store';
import { exportHeadless, saveExport, themeFor } from '../shared/cli-runner';
import { reveal } from '../shared/reveal-file';
import { DEFAULT_SETTINGS, normalizeSetting, type SettingKey } from '../../../src/config/settings.generated';
import { ContextSession } from './context-session';
import { lookup, register } from './doc-registry';

const exportsById = new Map<string, string>();
const settings = () => readState<Record<string, unknown>>('settings', {});
type Params = Record<string, unknown>;

function cache(p: Params) {
  const dir = join(stateDir, 'cache');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = createHash('sha256').update(String(p.key)).digest('hex');
  const file = join(dir, key);
  const entries = () => readdirSync(dir).filter(n => /^[a-f0-9]{64}$/.test(n)).flatMap(name => {
    try { const s = statSync(join(dir, name)); return [{ key: name, size: s.size, accessTime: s.mtimeMs }]; }
    catch { return []; }
  }).sort((a,b) => b.accessTime - a.accessTime);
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

export async function rpc(type: string, id: string, p: Params) {
  switch (type) {
    case 'OPEN_RELATIVE':
    case 'OPEN_PATH': {
      const file = documentPath(type === 'OPEN_RELATIVE' ? confined(dirname(lookup(id)), String(p.path)) : String(p.path));
      remember(file);
      return register(file);
    }
    case 'ADD_WATCH_DIR': {
      const dir = absolute(String(p.path));
      if (!statSync(dir).isDirectory()) throw new InputError('Expected a directory');
      writeState('watchDirs', [...new Set([...readState<string[]>('watchDirs', []), dir])]);
      ContextSession.notifyWatchDirsChanged();
      return null;
    }
    case 'SAVE_SETTING': {
      const key = String(p.key) as SettingKey;
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key)) throw new InputError('Unknown setting');
      const data = settings();
      const current = data.markdownViewerSettings as Record<string, unknown> | undefined;
      writeState('settings', { ...data, markdownViewerSettings: { ...current, [key]: normalizeSetting(key, p.value) } });
      return null;
    }
    case 'STORAGE_GET': {
      const data = settings();
      const keys = Array.isArray(p.keys) ? p.keys : [p.keys];
      return Object.fromEntries(keys.filter(k => Object.prototype.hasOwnProperty.call(data, k)).map(k => [k, data[k]]));
    }
    case 'STORAGE_SET': {
      const items = p.items;
      if (!items || typeof items !== 'object' || Array.isArray(items)) throw new InputError('Invalid storage items');
      if ('markdownViewerSettings' in items) throw new InputError('Use SAVE_SETTING to change viewer settings');
      writeState('settings', { ...settings(), ...items as Params });
      return null;
    }
    case 'STORAGE_REMOVE': {
      const keys = (Array.isArray(p.keys) ? p.keys : [p.keys]).map(String);
      if (keys.includes('markdownViewerSettings')) throw new InputError('Use SAVE_SETTING to change viewer settings');
      const data = settings();
      for (const key of keys) delete data[key];
      writeState('settings', data);
      return null;
    }
    case 'CACHE_OPERATION': return cache(p);
    case 'READ_LOCAL_FILE': {
      const file = confined(dirname(lookup(id)), String(p.path));
      return readFileSync(file, p.binary ? 'base64' : 'utf8');
    }
    case 'DOWNLOAD_FILE':
    case 'SAVE_EXPORT':
    case 'EXPORT_PDF': {
      const source = lookup(id);
      const mime = String(p.mimeType);
      if (type === 'DOWNLOAD_FILE' && !Object.prototype.hasOwnProperty.call(assetExtensions, mime)) throw new InputError('Unsupported download type');
      const format = type === 'DOWNLOAD_FILE' ? assetExtensions[mime as keyof typeof assetExtensions]
        : checkFormat(type === 'EXPORT_PDF' ? 'pdf' : p.format);
      // The document selects the destination directory. A suggested name can
      // only supply a basename; the MIME allowlist above selects the extension.
      const filename = type === 'DOWNLOAD_FILE' && typeof p.filename === 'string'
        ? basename(p.filename.replace(/\\/g, '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_') : '';
      const target = type === 'EXPORT_PDF' ? await exportHeadless(source, dirname(source), 'pdf', themeFor(p.theme))
        : await saveExport(source, dirname(source), format, temp => writeFile(temp, Buffer.from(String(p.data), 'base64')), filename || source);
      const exportId = randomUUID();
      exportsById.set(exportId, target);
      if (exportsById.size > 100) exportsById.delete(exportsById.keys().next().value!);
      return { path: target, exportId };
    }
    case 'REVEAL': {
      const file = exportsById.get(String(p.exportId));
      if (!file) throw new InputError('Unknown export', 404);
      await reveal(file);
      return null;
    }
    default: throw new InputError('Unknown operation');
  }
}
