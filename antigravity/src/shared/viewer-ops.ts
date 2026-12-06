import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { lock } from 'proper-lockfile';
import { ALL_SUPPORTED_EXTENSIONS } from '../../../src/types/formats';
import { hasHiddenPathSegment, isWithinRoot } from '../../../src/utils/local-asset-path';
import {
  absolute, assetExtensions, checkFormat, confinedAsset, InputError,
  isOpenApiDocument, isOpenApiTreeCandidate, resolveBoundaryRoot, safeFilename, supported,
} from './path-guard';
import {
  boundaryRoots, indexRootTree, isArtifactPath, isVisibleDocument, listTreeRoots,
  VIRTUAL_ARTIFACTS_ROOT, VIRTUAL_RECENT_ROOT,
  type DiscoverOptions, type TreeRootDescriptor,
} from './context-discovery';
import { register } from './doc-registry';
import { readState, stateDir, writeState } from './state-store';
import { exportBookPdf, exportHeadless, saveExport, themeFor } from './cli-runner';
import { reveal } from './reveal-file';
import { DEFAULT_SETTINGS, normalizeSetting, type SettingKey } from '../../../src/config/settings.generated';

const exportsById = new Map<string, string>();
const LEGACY_REMARKS_KEY = 'docu_remarks_v1';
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
  return Object.fromEntries(keys.filter(k => typeof k === 'string' && k !== LEGACY_REMARKS_KEY
    && Object.prototype.hasOwnProperty.call(data, k)).map(k => [k, data[k]]));
}

export function storageSet(items: unknown) {
  if (!items || typeof items !== 'object' || Array.isArray(items)) throw new InputError('Invalid storage items');
  if ('markdownViewerSettings' in items) throw new InputError('Use SAVE_SETTING to change viewer settings');
  if (LEGACY_REMARKS_KEY in items) throw new InputError('Use document-scoped remarks storage');
  writeState('settings', { ...readSettingsState(), ...(items as Params) });
}

export function storageRemove(keysInput: unknown) {
  const keys = (Array.isArray(keysInput) ? keysInput : [keysInput]).map(String);
  if (keys.includes('markdownViewerSettings')) throw new InputError('Use SAVE_SETTING to change viewer settings');
  if (keys.includes(LEGACY_REMARKS_KEY)) throw new InputError('Use document-scoped remarks storage');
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

function visibleAsset(source: string, relPath: unknown, ctx: DiscoverOptions): string {
  const roots = [...boundaryRoots(), ...(ctx.artifactDirs ?? [])];
  const file = confinedAsset(dirname(source), String(relPath), roots);
  if (!isVisibleDocument(file, ctx)) throw new InputError('Resource is not accessible in this session', 403);
  return file;
}

export function readConfinedLocalFile(sourceFile: string, relPath: unknown, ctx: DiscoverOptions, binary?: unknown) {
  const file = visibleAsset(sourceFile, relPath, ctx);
  return readFileSync(file, binary ? 'base64' : 'utf8');
}

// All non-final pieces contain complete Base64 triples and can be joined directly.
const IMAGE_CHUNK_BYTES = 360 * 1024;

export async function readLocalImageChunk(source: string, p: Params, ctx: DiscoverOptions) {
  const offset = p.offset ?? 0;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new InputError('Invalid image offset');
  }
  const file = await open(visibleAsset(source, p.path, ctx), 'r');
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

function fallbackExportDir() {
  const downloads = join(homedir(), 'Downloads');
  if (existsSync(downloads)) {
    try { if (statSync(downloads).isDirectory()) return downloads; } catch {}
  }
  return tmpdir();
}

function shouldOverwriteExport(type: 'DOWNLOAD_FILE' | 'SAVE_EXPORT' | 'EXPORT_PDF', p: Params): boolean {
  if (type === 'DOWNLOAD_FILE') return p.overwrite === true;
  if (typeof p.overwrite === 'boolean') return p.overwrite;
  const data = readSettingsState();
  if (data.exportOverwrite === false) return false;
  const viewerSettings = data.markdownViewerSettings as Record<string, unknown> | undefined;
  if (viewerSettings?.exportOverwrite === false) return false;
  return true;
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
  const overwrite = shouldOverwriteExport(type, p);
  // The document selects the destination directory. A suggested name can
  // only supply a basename; the MIME/format allowlist above selects the extension.
  const filename = type !== 'EXPORT_PDF' ? safeFilename(p.filename, '') : '';
  const target = type === 'EXPORT_PDF'
    ? await exportHeadless(source, dirname(source), 'pdf', themeFor(p.theme), undefined, overwrite)
    : await saveExport(
      source,
      dirname(source),
      format,
      temp => writeFile(temp, Buffer.from(String(p.data), 'base64')),
      filename || source,
      overwrite,
    );
  return recordExport(target);
}

export interface DiscoveredBook {
  summaryId: string;
  summaryUri: string;
  summaryDirUri: string;
  summaryContent: string;
  activeRelPath: string;
}

export function discoverBookForSource(source: string, ctx: DiscoverOptions): DiscoveredBook | null {
  let dir: string;
  let boundary: string;
  try {
    dir = realpathSync(dirname(source));
    const boundaries = [...boundaryRoots(), ...(ctx.artifactDirs ?? [])];
    boundary = resolveBoundaryRoot(dir, boundaries);
  } catch {
    return null;
  }

  for (let depth = 0; depth < 32; depth++) {
    if (dir !== boundary && !isWithinRoot(boundary, dir)) break;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      const exact = entries.find(e => e.name === 'SUMMARY.md');
      const ci = exact ?? entries.find(e => e.name.toLowerCase() === 'summary.md');
      if (ci) {
        const candidate = realpathSync(join(dir, ci.name));
        const withinBoundary = candidate === boundary || isWithinRoot(boundary, candidate);
        const relFromBoundary = relative(boundary, candidate);
        if (
          withinBoundary
          && !hasHiddenPathSegment(relFromBoundary)
          && statSync(candidate).isFile()
          && isVisibleDocument(candidate, ctx)
        ) {
          const reg = register(candidate);
          const summaryDir = dirname(candidate);
          const summaryDirUri = pathToFileURL(summaryDir).href.replace(/\/?$/, '/');
          const activeRelPath = toPosix(relative(summaryDir, source));
          const summaryContent = readFileSync(candidate, 'utf8');
          return {
            summaryId: reg.id,
            summaryUri: reg.uri,
            summaryDirUri,
            summaryContent,
            activeRelPath,
          };
        }
      }
    } catch { /* ignore unreadable dir */ }
    if (dir === boundary) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export async function exportBookPdfFromSummary(summaryFile: string, p: Params) {
  const html = typeof p.html === 'string' ? p.html : '';
  const overwrite = shouldOverwriteExport('EXPORT_PDF', p);
  const rawName = safeFilename(p.filename || p.title, 'book.pdf');
  const pdfFilename = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
  const target = await exportBookPdf(summaryFile, dirname(summaryFile), html, pdfFilename, overwrite);
  return recordExport(target);
}

export async function exportFromContent(
  type: 'DOWNLOAD_FILE' | 'SAVE_EXPORT' | 'EXPORT_PDF',
  p: Params,
) {
  const outDir = fallbackExportDir();
  const baseName = safeFilename(p.filename, 'document.md');
  // Opaque file views save into Downloads; never overwrite existing Downloads files unless explicitly requested.
  const overwrite = p.overwrite === true;
  if (type === 'EXPORT_PDF') {
    const content = typeof p.content === 'string' ? p.content : '';
    const tempDir = await mkdtemp(join(stateDir, 'content-pdf-'));
    try {
      const tempSource = join(tempDir, baseName);
      await writeFile(tempSource, content, 'utf8');
      const target = await exportHeadless(tempSource, outDir, 'pdf', themeFor(p.theme), tempDir, overwrite);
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
    overwrite,
  );
  return recordExport(target);
}

export async function revealExport(exportId: unknown) {
  const file = exportsById.get(String(exportId));
  if (!file) throw new InputError('Unknown export', 404);
  await reveal(file);
}

const MAX_REMARKS_PER_DOC = 5000;
const HEX_SHA256_RE = /^[a-f0-9]{64}$/i;

export interface RemarksContext extends DiscoverOptions {
  contextId: string;
}

function remarksFilePath(file: string, ctx: RemarksContext): string {
  const fileHash = createHash('sha256').update(file).digest('hex');
  const base = join(stateDir, 'remarks');
  if (isArtifactPath(file, ctx)) {
    if (!ctx.contextId || !HEX_SHA256_RE.test(ctx.contextId)) {
      throw new InputError('Artifact remarks require a bound session context', 403);
    }
    return join(base, `ctx-${ctx.contextId}`, `${fileHash}.json`);
  }
  return join(base, `doc-${fileHash}.json`);
}

export function getDocumentRemarks(file: string, ctx: RemarksContext): { annotations: unknown[] } {
  const target = remarksFilePath(file, ctx);
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8')) as unknown;
    if (Array.isArray(raw)) return { annotations: raw };
    if (raw && typeof raw === 'object' && Array.isArray((raw as { annotations?: unknown }).annotations)) {
      return { annotations: (raw as { annotations: unknown[] }).annotations };
    }
    return { annotations: [] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const legacy = readSettingsState()[LEGACY_REMARKS_KEY] as Params | undefined;
      const byUri = (legacy?.byUri ?? legacy) as Params | undefined;
      const saved = byUri?.[`rmk:${pathToFileURL(file).href}`];
      return { annotations: Array.isArray(saved) ? saved : [] };
    }
    throw error;
  }
}

interface RemarkDraft {
  key: string;
  annotationId: string;
  selectedText: string;
  note: string;
}

function remarkDraftsPath(file: string, ctx: RemarksContext): string | undefined {
  if (!HEX_SHA256_RE.test(ctx.contextId)) return undefined;
  const fileHash = createHash('sha256').update(file).digest('hex');
  return join(stateDir, 'remark-drafts', ctx.contextId, fileHash + '.json');
}

function readRemarkDrafts(target: string): RemarkDraft[] {
  try { return JSON.parse(readFileSync(target, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export function getRemarkDrafts(file: string, ctx: RemarksContext): RemarkDraft[] {
  const target = remarkDraftsPath(file, ctx);
  return target ? readRemarkDrafts(target) : [];
}

function writeRemarkFile(target: string, records: unknown[]): void {
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, JSON.stringify(records), { mode: 0o600, flag: 'wx' });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}

// Called under the document lock. Retried conflicts keep one copy of each distinct draft.
function retainRemarkDrafts(target: string, changes: unknown[]): boolean {
  const stored = readRemarkDrafts(target);
  const drafts = new Map(stored.map(draft => [draft.key, draft]));
  let hasDraft = false;
  for (const change of changes) {
    const after = (change as { after?: { id: string; selectedText: string; note: string } } | null)?.after;
    if (typeof after?.id !== 'string' || !after.id || typeof after.selectedText !== 'string' || typeof after.note !== 'string' || !after.note.trim()) continue;
    const { id: annotationId, selectedText, note } = after;
    const key = createHash('sha256').update(JSON.stringify([annotationId, selectedText, note])).digest('hex');
    drafts.set(key, { key, annotationId, selectedText, note });
    hasDraft = true;
  }
  if (drafts.size > MAX_REMARKS_PER_DOC) throw new InputError('Too many recovered drafts in this conversation');
  if (drafts.size !== stored.length) writeRemarkFile(target, [...drafts.values()]);
  return hasDraft;
}

function remarkId(note: unknown): string {
  const id = (note as { id?: unknown } | null)?.id;
  if (typeof id !== 'string' || !id.length) throw new InputError('Missing annotation ID');
  return id;
}

function mergeDocumentRemarks(stored: unknown[], payload: Params): unknown[] {
  const byId = new Map(stored.map(note => [remarkId(note), note]));
  const conflict = (id: string) => new InputError(`Remark conflict: another view changed "${id}".`, 409);
  if (payload.changes !== undefined) {
    const changes = payload.changes;
    if (!Array.isArray(changes) || changes.length > MAX_REMARKS_PER_DOC * 2) throw new InputError('Invalid remark changes');
    const seen = new Set<string>();
    for (const change of changes) {
      const id = remarkId(change);
      const { before, after } = change;
      if (seen.has(id) || (before === null && after === null)
        || (before !== null && remarkId(before) !== id) || (after !== null && remarkId(after) !== id)) {
        throw new InputError('Invalid remark change');
      }
      seen.add(id);
      const current = byId.get(id) ?? null;
      if (isDeepStrictEqual(current, after)) continue; // Retry after a lost acknowledgement.
      if (!isDeepStrictEqual(current, before)) throw conflict(id);
      if (after === null) byId.delete(id);
      else byId.set(id, after);
    }
  } else {
    // Earlier clients have no preconditions. Accept additions and identical retries;
    // a missing ID in such a snapshot is not sufficient evidence of a deletion.
    const notes = payload.annotations;
    if (!Array.isArray(notes) || notes.length > MAX_REMARKS_PER_DOC) throw new InputError('Invalid annotations');
    const append = payload.append === true;
    if (!notes.length && stored.length && !append) throw new InputError('Reload docu.md before deleting remarks.', 409);
    for (const note of notes) {
      const id = remarkId(note);
      if (!byId.has(id)) byId.set(id, note);
      else if (!append && !isDeepStrictEqual(byId.get(id), note)) throw conflict(id);
    }
  }
  if (byId.size > MAX_REMARKS_PER_DOC) throw new InputError('Too many annotations');
  return [...byId.values()];
}

export async function saveDocumentRemarks(file: string, ctx: RemarksContext, payload: Params) {
  const target = remarksFilePath(file, ctx);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Separate host processes can share this state directory. Serialize the
  // comparison and rename together, including first write / legacy migration.
  const release = await lock(target, {
    realpath: false, retries: { retries: 30, minTimeout: 20, maxTimeout: 500, randomize: true },
  });
  try {
    const draftFile = remarkDraftsPath(file, ctx);
    if (payload.discardDraft !== undefined) {
      if (!draftFile || typeof payload.discardDraft !== 'string' || !HEX_SHA256_RE.test(payload.discardDraft)) {
        throw new InputError('Invalid draft');
      }
      const stored = readRemarkDrafts(draftFile);
      const remaining = stored.filter(draft => draft.key !== payload.discardDraft);
      if (remaining.length !== stored.length) {
        if (remaining.length) writeRemarkFile(draftFile, remaining);
        else rmSync(draftFile, { force: true });
      }
      return { ok: true };
    }
    const stored = getDocumentRemarks(file, ctx).annotations;
    let annotations: unknown[];
    try {
      annotations = mergeDocumentRemarks(stored, payload);
    } catch (error) {
      if (error instanceof InputError && error.status === 409 && draftFile && payload.recoverDrafts === true
        && Array.isArray(payload.changes) && retainRemarkDrafts(draftFile, payload.changes)) {
        throw new InputError(error.message + ' Draft retained for this conversation.', 409);
      }
      throw error;
    }
    if (!isDeepStrictEqual(stored, annotations)) {
      writeRemarkFile(target, annotations);
    }
    return { ok: true, count: annotations.length };
  } finally { await release(); }
}

export interface ContentSearchMatch {
  id: string;
  name: string;
  uri: string;
  root: string;
  rel: string;
  line: number;
  snippet: string;
}

export interface ContentSearchResult {
  query: string;
  matches: ContentSearchMatch[];
  truncated: boolean;
}

const DEFAULT_SEARCH_LIMIT = 100;
const MAX_SEARCH_LIMIT = 500;
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_JS_SEARCH_FILES = 1000;
const SEARCH_SNIPPET_LENGTH = 140;
const GIT_GREP_TIMEOUT_MS = 10_000;
const JS_SEARCH_BUDGET_MS = 5_000;

const GIT_GREP_PATHSPECS = [
  ...new Set([
    ...ALL_SUPPORTED_EXTENSIONS.map(ext => `:(icase)*${ext}`),
    ':(icase)*.yaml',
    ':(icase)*.yml',
    ':(icase)*.openapi.json',
  ]),
];

function buildSnippet(lineText: string, queryLower: string, maxLen = SEARCH_SNIPPET_LENGTH): string {
  const cleaned = lineText.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  const idx = cleaned.toLowerCase().indexOf(queryLower);
  if (idx < 0 || idx + queryLower.length <= maxLen - 1) {
    return cleaned.slice(0, maxLen - 1).trimEnd() + '…';
  }
  const half = Math.floor((maxLen - queryLower.length) / 2);
  let start = Math.max(0, idx - Math.max(20, half));
  let end = Math.min(cleaned.length, start + maxLen - 2);
  if (end === cleaned.length) {
    start = Math.max(0, end - (maxLen - 1));
  }
  const prefix = start > 0 ? '…' : '';
  const suffix = end < cleaned.length ? '…' : '';
  return prefix + cleaned.slice(start, end).trim() + suffix;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

async function searchGitRoot(
  root: TreeRootDescriptor,
  query: string,
  queryLower: string,
  ctx: DiscoverOptions,
  limit: number,
  matches: ContentSearchMatch[],
  seenKeys: Set<string>,
): Promise<{ ok: boolean; truncated: boolean }> {
  const rootDir = root.path;
  if (!rootDir || !existsSync(join(rootDir, '.git'))) return { ok: false, truncated: false };

  return new Promise(resolve => {
    const maxPerFile = limit + 1;
    const child = spawn(
      'git',
      [
        '-C', rootDir, 'grep', '-nI', '-i', '-F', '--untracked', '-z',
        `--max-count=${maxPerFile}`, '-e', query, '--', ...GIT_GREP_PATHSPECS,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );

    let buffer = '';
    let truncated = false;
    let stoppedEarly = false;
    let settled = false;
    const validFileCache = new Map<string, string | null>();
    const registeredCache = new Map<string, ReturnType<typeof register>>();

    const finish = (ok: boolean, isTruncated: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ok, truncated: isTruncated });
    };

    const timer = setTimeout(() => {
      stoppedEarly = true;
      truncated = true;
      child.kill();
    }, GIT_GREP_TIMEOUT_MS);
    timer.unref();

    const validateRel = (rawRel: string): string | null => {
      const cached = validFileCache.get(rawRel);
      if (cached !== undefined) return cached;
      const isDirect = supported(rawRel);
      if (!isDirect && !isOpenApiTreeCandidate(rawRel)) {
        validFileCache.set(rawRel, null);
        return null;
      }
      try {
        const real = realpathSync(join(rootDir, rawRel));
        if (!isWithinRoot(rootDir, real) || !isVisibleDocument(real, ctx)) {
          validFileCache.set(rawRel, null);
          return null;
        }
        if (!isDirect && !isOpenApiDocument(real, 1024)) {
          validFileCache.set(rawRel, null);
          return null;
        }
        validFileCache.set(rawRel, real);
        return real;
      } catch {
        validFileCache.set(rawRel, null);
        return null;
      }
    };

    const processLine = (record: string) => {
      if (!record || stoppedEarly) return;
      const firstNul = record.indexOf('\0');
      if (firstNul <= 0) return;
      const secondNul = record.indexOf('\0', firstNul + 1);
      if (secondNul <= firstNul + 1) return;
      const rawRel = record.slice(0, firstNul);
      const lineNum = Number(record.slice(firstNul + 1, secondNul));
      if (!Number.isSafeInteger(lineNum) || lineNum <= 0) return;
      const text = record.slice(secondNul + 1);
      const real = validateRel(rawRel);
      if (!real) return;
      const dedupeKey = `${real}\0${lineNum}`;
      if (seenKeys.has(dedupeKey)) return;
      if (matches.length >= limit) {
        truncated = true;
        stoppedEarly = true;
        child.kill();
        return;
      }
      seenKeys.add(dedupeKey);
      let doc = registeredCache.get(real);
      if (!doc) {
        doc = register(real);
        registeredCache.set(real, doc);
      }
      matches.push({
        id: doc.id,
        name: doc.name,
        uri: doc.uri,
        root: root.label,
        rel: toPosix(rawRel),
        line: lineNum,
        snippet: buildSnippet(text, queryLower),
      });
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stoppedEarly) return;
      buffer += chunk;
      let nl = buffer.indexOf('\n');
      while (nl >= 0 && !stoppedEarly) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        processLine(line);
        nl = buffer.indexOf('\n');
      }
    });

    child.once('error', () => finish(false, false));
    child.once('close', code => {
      if (buffer && !stoppedEarly) processLine(buffer);
      if (stoppedEarly) return finish(true, truncated);
      if (code === 0 || code === 1) return finish(true, truncated);
      return finish(false, false);
    });
  });
}

async function searchRootWithJs(
  root: TreeRootDescriptor,
  queryLower: string,
  ctx: DiscoverOptions,
  limit: number,
  matches: ContentSearchMatch[],
  seenKeys: Set<string>,
  deadline: number,
): Promise<boolean> {
  const index = await indexRootTree(root.id, ctx);
  let truncated = false;
  let scannedFiles = 0;

  for (const entry of index.files) {
    if (scannedFiles >= MAX_JS_SEARCH_FILES || Date.now() > deadline) {
      truncated = true;
      break;
    }
    if (!isVisibleDocument(entry.file, ctx)) continue;
    scannedFiles++;
    let content: string;
    try {
      const s = await stat(entry.file);
      if (!s.isFile() || s.size === 0 || s.size > MAX_SEARCH_FILE_BYTES) continue;
      content = await readFile(entry.file, 'utf8');
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;
    const lines = content.split(/\r?\n/);
    let doc: ReturnType<typeof register> | undefined;
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i];
      if (!text.toLowerCase().includes(queryLower)) continue;
      const lineNum = i + 1;
      const dedupeKey = `${entry.file}\0${lineNum}`;
      if (seenKeys.has(dedupeKey)) continue;
      if (matches.length >= limit) {
        return true;
      }
      seenKeys.add(dedupeKey);
      if (!doc) doc = register(entry.file);
      matches.push({
        id: doc.id,
        name: doc.name,
        uri: doc.uri,
        root: root.label,
        rel: entry.detail ? `${entry.detail}/${entry.rel}`.replace(/^\/+/, '') : entry.rel,
        line: lineNum,
        snippet: buildSnippet(text, queryLower),
      });
    }
  }
  return truncated;
}

export async function searchContent(
  ctx: DiscoverOptions,
  opts: { query?: unknown; root?: unknown; limit?: unknown } = {},
): Promise<ContentSearchResult> {
  const rawQuery = typeof opts.query === 'string' ? opts.query : '';
  const query = rawQuery.replace(/\r?\n/g, ' ').trim();
  if (!query) return { query: '', matches: [], truncated: false };

  const limit = typeof opts.limit === 'number' && Number.isFinite(opts.limit)
    ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(opts.limit)))
    : DEFAULT_SEARCH_LIMIT;

  const { roots } = await listTreeRoots(ctx);
  let targetRoots = roots;
  if (typeof opts.root === 'string' && opts.root.trim()) {
    const requested = opts.root.trim();
    let matched: TreeRootDescriptor | undefined;
    if (requested === VIRTUAL_ARTIFACTS_ROOT || requested === VIRTUAL_RECENT_ROOT) {
      matched = roots.find(r => r.id === requested);
    } else {
      const canonical = absolute(requested);
      matched = roots.find(r => r.id === canonical);
    }
    if (!matched) throw new InputError('Root directory is not registered', 403);
    targetRoots = [matched];
  }

  const queryLower = query.toLowerCase();
  const matches: ContentSearchMatch[] = [];
  const seenKeys = new Set<string>();
  const deadline = Date.now() + JS_SEARCH_BUDGET_MS;
  let truncated = false;

  for (const root of targetRoots) {
    if (matches.length >= limit && truncated) break;
    if (root.path && existsSync(join(root.path, '.git'))) {
      const gitResult = await searchGitRoot(root, query, queryLower, ctx, limit, matches, seenKeys);
      if (gitResult.ok) {
        if (gitResult.truncated) {
          truncated = true;
          break;
        }
        continue;
      }
    }
    const jsTruncated = await searchRootWithJs(root, queryLower, ctx, limit, matches, seenKeys, deadline);
    if (jsTruncated) {
      truncated = true;
      break;
    }
  }

  return { query, matches, truncated };
}
