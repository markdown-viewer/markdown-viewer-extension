import { createHmac } from 'node:crypto';
import { createInterface } from 'node:readline';
import { dirname } from 'node:path';
import { statSync } from 'node:fs';
import { ALL_SUPPORTED_EXTENSIONS } from '../../../src/types/formats';
import { absolute, confined, documentPath, exportFormats, checkFormat, InputError } from '../shared/path-guard';
import {
  boundaryRoots, discover, indexRootTree, isArtifactPath, isVisibleDocument, listTreeRoots, matchOpaqueFileInRoots,
  type RootTreeIndex,
  recordArtifactDirectory, remember, rememberWorkspaceForFile, removeWorkspace,
} from '../shared/context-discovery';
import { readOrCreateSecret, readState, writeState } from '../shared/state-store';
import { reveal } from '../shared/reveal-file';
import { exportHeadlessBatch, themeFor } from '../shared/cli-runner';
import {
  addWatchDir, cacheOperation, exportFromContent, exportFromSource,
  readConfinedLocalFile, readLocalImageChunk, removeWatchDir, revealExport, saveViewerSetting,
  storageGet, storageRemove, storageSet,
} from '../shared/viewer-ops';
import { documentRevision, lookup, register, snapshot } from '../shared/doc-registry';
import { readAppHtml, readStaticAsset, readStaticAssetChunk } from './asset-store';
import { closeDiagramWorker, renderDiagramOnServer } from './diagram-worker';
import { ViewWatch } from './view-watch';
import pkg from '../../../package.json';

const AUX_URI = 'ui://docu-md/aux.html';
const FILE_URI = 'ui://docu-md/file.html';

// Single-dot extensions supported by Antigravity custom file viewers (.md covers .slides.md).
const FILE_VIEWER_EXTENSIONS = [...new Set(
  ALL_SUPPORTED_EXTENSIONS.filter(ext => ext.indexOf('.', 1) === -1),
)].sort();

const file_path = { type: 'string', description: 'Absolute local path, ~/ path, or file URI of the source document.' };
const export_file_path = {
  type: 'string',
  description: 'Absolute local path, ~/ path, or file URI of the source document. Optional: omit to export the document currently open in docu.md.',
};
const workspace_root = { type: 'string', description: 'Optional workspace root directory to index alongside the document.' };
const theme = {
  type: 'string',
  description: 'Optional theme ID. Popular presets: default, academic, business, technical, minimal, midnight (all 34 built-in theme IDs are accepted).',
};

const tools = [
  {
    name: 'docu_preview',
    description: 'Open or update a Markdown or diagram document in the interactive docu.md auxiliary pane (auto-opens side pane). Works on both desktop and mobile remote.',
    inputSchema: {
      type: 'object',
      properties: { file_path, theme, workspace_root },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: AUX_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'docu.md' },
          { type: 'global', title: 'docu.md' },
        ],
      },
    },
  },
  {
    name: 'docu_file_viewer',
    description: 'Custom file viewer for Markdown and diagram files.',
    inputSchema: {
      type: 'object',
      properties: {
        file: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            resourceUri: { type: 'string' },
          },
        },
      },
      additionalProperties: true,
    },
    _meta: {
      ui: { resourceUri: FILE_URI, visibility: ['app'] },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'file', title: 'docu.md', extensions: FILE_VIEWER_EXTENSIONS },
        ],
      },
    },
  },
  {
    name: 'docu_app_rpc',
    description: 'Internal app-only RPC bridge for the docu.md MCP App UI.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string' },
        docId: { type: 'string' },
        contextId: { type: 'string' },
        payload: { type: 'object' },
      },
      required: ['type'],
      additionalProperties: false,
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'docu_export',
    description: 'Export a local Markdown or diagram document (or the document currently open in docu.md if file_path is omitted) to DOCX (default), PDF, EPUB, or HTML. Saves beside the source file unless output_dir is given. Overwrites existing exports with the same name by default.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: export_file_path,
        theme,
        formats: { type: 'array', minItems: 1, uniqueItems: true, items: { enum: exportFormats } },
        output_dir: { type: 'string', description: 'Optional existing directory for exported files (defaults to source directory).' },
        overwrite: { type: 'boolean', description: 'Overwrite existing exported files with the same name (defaults to true; set false to create numbered copies).' },
        reveal: { type: 'boolean', description: 'Reveal the exported file in the host file manager (only enable when requested).' },
      },
      additionalProperties: false,
    },
  },
];

type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: unknown; _meta?: Record<string, unknown> };
type RequestMeta = Record<string, unknown> | undefined;

type SessionContext = { contextId: string; conversation: string; artifactDirs: string[] };
type PersistedContext = SessionContext & { updatedAt: number };
const MAX_PERSISTED_CONTEXTS = 64;
const contexts = new Map<string, SessionContext>();
const activeDocByContext = new Map<string, string>();
let lastActiveDocPath: string | null = null;
const contextSecret = readOrCreateSecret('context-secret');
const emptyContext: SessionContext = { contextId: '', conversation: '', artifactDirs: [] };

function recordActiveDoc(ctx: SessionContext, file: string) {
  const key = ctx.contextId || '__default__';
  activeDocByContext.set(key, file);
  if (!isArtifactPath(file, ctx)) {
    lastActiveDocPath = file;
    try { writeState('lastActiveDoc', file); } catch { /* ignore */ }
  }
}

function visibleDocument(candidate: string | undefined | null, ctx: SessionContext) {
  if (!candidate) return null;
  try {
    const file = documentPath(candidate);
    return isVisibleDocument(file, ctx) ? file : null;
  } catch { return null; }
}

function activeDocument(ctx: SessionContext) {
  return visibleDocument(activeDocByContext.get(ctx.contextId || '__default__'), ctx);
}

function resumeDocument(ctx: SessionContext) {
  if (ctx.contextId) return activeDocument(ctx);
  return visibleDocument(lastActiveDocPath || readState<string>('lastActiveDoc', ''), ctx);
}

// Later pages share the listing's snapshot until the root refreshes or its watch expires.
const treeIndexes = new WeakMap<ViewWatch, Map<string, RootTreeIndex>>();
const TREE_PAGE_BYTES = 768 * 1024;
async function listRootTreeRpc(
  rootId: string,
  ctx: SessionContext,
  opts: { cursor?: string; limit?: number; watch?: ViewWatch } = {},
) {
  const offset = Number(opts.cursor ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new InputError('Invalid tree cursor');
  const limit = Math.max(1, Math.min(5000, opts.limit ?? 1000));
  const key = JSON.stringify([ctx.contextId, rootId]);
  const snapshots = opts.watch && (treeIndexes.get(opts.watch) ?? new Map<string, RootTreeIndex>());
  if (opts.watch && snapshots) treeIndexes.set(opts.watch, snapshots);
  if (!offset) {
    opts.watch?.clearRoot(rootId);
    snapshots?.delete(key);
  }
  const index = snapshots?.get(key) ?? await indexRootTree(rootId, ctx, offset ? undefined : opts.watch?.observe);
  const files = [];
  let bytes = 0;
  for (const entry of index.files.slice(offset, offset + limit)) {
    const file = { ...register(entry.file), rel: entry.rel, mtime: entry.mtime, ...(entry.detail ? { detail: entry.detail } : {}) };
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes + size > TREE_PAGE_BYTES && files.length) break;
    files.push(file);
    bytes += size;
  }
  const next = offset + files.length;
  const truncated = next < index.files.length;
  if (truncated) snapshots?.set(key, index);
  else snapshots?.delete(key);
  return {
    root: index.root, kind: index.kind, label: index.label, total: index.files.length,
    files, truncated, cursor: truncated ? String(next) : undefined,
  };
}

function hydrateContexts() {
  const stored = readState<PersistedContext[]>('contexts', []);
  if (!Array.isArray(stored)) return;
  for (const entry of stored) {
    if (
      entry
      && typeof entry.contextId === 'string'
      && typeof entry.conversation === 'string'
      && Array.isArray(entry.artifactDirs)
    ) {
      for (const dir of entry.artifactDirs) if (typeof dir === 'string') recordArtifactDirectory(dir);
      contexts.set(entry.contextId, {
        contextId: entry.contextId,
        conversation: entry.conversation,
        artifactDirs: entry.artifactDirs.filter((d): d is string => typeof d === 'string'),
      });
    }
  }
}

function persistContext(context: SessionContext) {
  const stored = readState<PersistedContext[]>('contexts', []);
  const list = Array.isArray(stored) ? stored.filter(item => item && item.contextId !== context.contextId) : [];
  list.unshift({ ...context, updatedAt: Date.now() });
  writeState('contexts', list.slice(0, MAX_PERSISTED_CONTEXTS));
}

hydrateContexts();

function sessionContext(meta: RequestMeta, viewContextId?: unknown): SessionContext {
  const id = meta?.['antigravity.google/conversation_id'];
  const dir = meta?.['antigravity.google/artifacts_dir'];
  const conversation = typeof id === 'string' ? id.trim() : '';
  const explicitDir = typeof dir === 'string' ? dir.trim() : '';
  if (!conversation && !explicitDir) {
    const lookupId = String(viewContextId ?? '');
    if (!lookupId) return emptyContext;
    const cached = contexts.get(lookupId);
    if (cached) return cached;
    hydrateContexts();
    return contexts.get(lookupId) ?? emptyContext;
  }
  // Only host metadata can create a binding. A view with no metadata can replay its own handle.
  const key = conversation ? 'conversation:' + conversation : 'directory:' + explicitDir;
  const contextId = createHmac('sha256', contextSecret).update(key).digest('hex');
  const previous = contexts.get(contextId);
  if (previous && (!explicitDir || previous.artifactDirs[0] === explicitDir)) return previous;
  const context = { contextId, conversation, artifactDirs: explicitDir ? [explicitDir] : [] };
  contexts.set(contextId, context);
  if (explicitDir) recordArtifactDirectory(explicitDir);
  persistContext(context);
  return context;
}

async function listAppDocs(ctx: SessionContext, watch?: ViewWatch) {
  const context = await discover(ctx, watch?.observe);
  const docs = context.items.map(item => ({
    ...register(item.file),
    detail: item.detail,
    group: item.group,
  }));
  return { docs, workspaces: context.workspaces, watchDirs: context.watchDirs };
}

async function handleAppRpc(args: Record<string, unknown>, ctx: SessionContext): Promise<ToolResult> {
  const type = String(args.type || '');
  const id = typeof args.docId === 'string' ? args.docId : '';
  const p = (args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
    ? args.payload
    : {}) as Record<string, unknown>;

  let data: unknown;
  switch (type) {
    case 'BOOT': {
      const mode = p.mode === 'file' ? 'file' : 'aux_pane';
      const storageData = storageGet([
        'markdownViewerSettings',
        'selectedTheme',
        'docu_viewer_zoom',
        'docu_drawer_open',
        'docu_drawer_open_global',
        'docu_drawer_open_side',
        'docu_tree_width',
        'docu_tree_expanded',
        'docu_scroll_positions',
      ]);
      const savedSettings = (storageData.markdownViewerSettings && typeof storageData.markdownViewerSettings === 'object'
        ? storageData.markdownViewerSettings
        : {}) as Record<string, unknown>;
      const preferredLocale = typeof savedSettings.preferredLocale === 'string' ? savedSettings.preferredLocale : 'auto';
      const requestedTheme = typeof p.theme === 'string' && p.theme ? p.theme : undefined;
      let effectiveTheme = 'default';
      try {
        effectiveTheme = themeFor(requestedTheme);
      } catch {
        effectiveTheme = themeFor();
      }

      const assets: Record<string, string> = {};
      const packAsset = (assetPath: string) => {
        try { assets[assetPath] = readStaticAsset(assetPath); } catch { /* optional */ }
      };
      packAsset('_locales/registry.json');
      packAsset('_locales/en/messages.json');
      const uiLang = typeof p.locale === 'string' ? p.locale : '';
      const targetLocale = preferredLocale && preferredLocale !== 'auto'
        ? preferredLocale
        : uiLang.replace(/-/g, '_');
      if (targetLocale && targetLocale !== 'en') {
        packAsset(`_locales/${targetLocale}/messages.json`);
        const baseLang = targetLocale.split('_')[0];
        if (baseLang && baseLang !== targetLocale && baseLang !== 'en') {
          packAsset(`_locales/${baseLang}/messages.json`);
        }
      }
      packAsset('themes/font-config.json');
      packAsset('themes/registry.json');
      packAsset(`themes/bundles/${effectiveTheme}.json`);

      let workbench;
      if (mode === 'aux_pane') {
        ViewWatch.get(p.watchId)?.close();
        const watch = p.watch === true ? new ViewWatch() : undefined;
        try {
          const preferred = typeof p.preferDocUri === 'string' ? visibleDocument(p.preferDocUri, ctx) : null;
          const target = preferred || resumeDocument(ctx);
          const { roots, workspaces, watchDirs } = await listTreeRoots(ctx, watch?.observe);
          workbench = { roots, workspaces, watchDirs, watchId: watch?.id, doc: target ? register(target) : null };
        } catch (error) {
          watch?.close();
          throw error;
        }
      }
      data = { storage: storageData, assets, effectiveTheme, workbench };
      break;
    }
    case 'LIST_ROOTS': {
      const watch = p.watch === true
        ? (ViewWatch.get(p.watchId) || new ViewWatch())
        : undefined;
      const rootInfo = await listTreeRoots(ctx, watch?.observe);
      data = { ...rootInfo, watchId: watch?.id };
      break;
    }
    case 'LIST_TREE': {
      const rootId = typeof p.root === 'string' ? p.root : '';
      if (!rootId) throw new InputError('Missing root parameter');
      const watch = p.watchId ? ViewWatch.get(p.watchId) : undefined;
      const cursor = typeof p.cursor === 'string' ? p.cursor : undefined;
      const limit = typeof p.limit === 'number' && Number.isFinite(p.limit) ? Math.floor(p.limit) : undefined;
      const page = await listRootTreeRpc(rootId, ctx, { cursor, limit, watch });
      data = { ...page, watchId: watch?.id };
      break;
    }
    case 'MATCH_OPAQUE_FILE': {
      const name = typeof p.name === 'string' ? p.name : '';
      const content = typeof p.content === 'string' ? p.content : '';
      const { matches, complete } = await matchOpaqueFileInRoots(name, content, ctx);
      data = {
        complete,
        matches: matches.map(m => ({ ...register(m.file), root: m.root, detail: m.detail })),
      };
      break;
    }
    case 'LIST_DOCS': {
      ViewWatch.get(p.watchId)?.close();
      const watch = p.watch === true ? new ViewWatch() : undefined;
      try {
        data = { ...await listAppDocs(ctx, watch), watchId: watch?.id };
      } catch (error) {
        watch?.close();
        throw error;
      }
      break;
    }
    case 'WAIT_FOR_CHANGE': {
      const watch = ViewWatch.get(p.watchId);
      data = watch
        ? await watch.wait(id, p.rev)
        : { rev: id ? documentRevision(id) : null, listChanged: true, expired: true };
      break;
    }
    case 'READ_DOC': {
      if (!id) throw new InputError('Missing document ID');
      const snap = snapshot(id);
      if (p.open) {
        const file = lookup(id);
        remember(file, ctx);
        recordActiveDoc(ctx, file);
      }
      data = { id, ...snap };
      break;
    }
    case 'CHECK_REV': {
      if (!id) throw new InputError('Missing document ID');
      data = { rev: documentRevision(id) };
      break;
    }
    case 'READ_ASSET': {
      data = readStaticAsset(String(p.path || ''));
      break;
    }
    case 'READ_ASSET_CHUNK': {
      data = readStaticAssetChunk(String(p.path || ''), p.offset, p.maxBytes, p.gzip);
      break;
    }
    case 'SET_THEME_CONFIG': {
      data = await renderDiagramOnServer('SET_THEME_CONFIG', p);
      break;
    }
    case 'RENDER_DIAGRAM': {
      data = await renderDiagramOnServer('RENDER_DIAGRAM', p, 60_000);
      break;
    }
    case 'OPEN_PATH': {
      const file = documentPath(String(p.path || ''));
      remember(file, ctx);
      recordActiveDoc(ctx, file);
      if (!isArtifactPath(file, ctx)) rememberWorkspaceForFile(file);
      data = register(file);
      break;
    }
    case 'OPEN_RELATIVE': {
      if (!id) throw new InputError('Missing document ID');
      const target = documentPath(confined(dirname(lookup(id)), String(p.path || ''), boundaryRoots()));
      remember(target, ctx);
      recordActiveDoc(ctx, target);
      data = register(target);
      break;
    }
    case 'ADD_WATCH_DIR':
      data = { watchDirs: addWatchDir(p.path) };
      break;
    case 'REMOVE_WATCH_DIR':
      data = { watchDirs: removeWatchDir(p.path) };
      break;
    case 'REMOVE_WORKSPACE':
      data = { workspaces: removeWorkspace(String(p.path || '')) };
      break;
    case 'SAVE_SETTING':
      saveViewerSetting(p.key, p.value);
      data = { ok: true };
      break;
    case 'STORAGE_GET':
      data = storageGet(p.keys);
      break;
    case 'STORAGE_SET':
      storageSet(p.items);
      data = { success: true };
      break;
    case 'STORAGE_REMOVE':
      storageRemove(p.keys);
      data = { success: true };
      break;
    case 'CACHE_OPERATION':
      data = cacheOperation(p);
      break;
    case 'READ_LOCAL_IMAGE_CHUNK':
      data = await readLocalImageChunk(lookup(id), p);
      break;
    case 'READ_LOCAL_FILE': {
      if (!id) throw new InputError('No backing file path for relative resource', 400);
      data = readConfinedLocalFile(lookup(id), p.path, p.binary);
      break;
    }
    case 'DOWNLOAD_FILE':
    case 'SAVE_EXPORT':
    case 'EXPORT_PDF':
      data = id
        ? await exportFromSource(type, lookup(id), p)
        : await exportFromContent(type, p);
      break;
    case 'REVEAL':
      await revealExport(p.exportId);
      data = { ok: true };
      break;
    default:
      throw new InputError(`Unknown app RPC type: ${type}`);
  }

  return {
    content: [{ type: 'text', text: 'ok' }],
    structuredContent: { data },
  };
}

async function callTool(name: string, raw: unknown, meta?: RequestMeta): Promise<ToolResult> {
  const tool = tools.find(item => item.name === name);
  if (!tool) throw new Error('Unknown tool');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid tool arguments');
  const args = raw as Record<string, unknown>;

  if (name === 'docu_app_rpc') {
    return handleAppRpc(args, sessionContext(meta, args.contextId));
  }

  const ctx = sessionContext(meta);
  if (name === 'docu_file_viewer') {
    const file = args.file && typeof args.file === 'object' ? args.file : null;
    const label = file && typeof (file as { name?: unknown }).name === 'string'
      ? (file as { name: string }).name
      : 'document';
    return {
      content: [{ type: 'text', text: `Opened ${label} in docu.md` }],
      structuredContent: { mode: 'file', file },
    };
  }

  if (Object.keys(args).some(key => !Object.prototype.hasOwnProperty.call(tool.inputSchema.properties, key))) {
    throw new Error('Invalid tool arguments');
  }
  if (args.theme !== undefined && typeof args.theme !== 'string') throw new Error('Invalid theme');

  if (name === 'docu_preview') {
    const effectiveTheme = themeFor(args.theme);
    if (args.workspace_root !== undefined && typeof args.workspace_root !== 'string') {
      throw new Error('Invalid workspace_root');
    }
    let doc: { id: string; name: string; uri: string } | null = null;
    let docCount: number | undefined;
    if (args.file_path !== undefined) {
      if (typeof args.file_path !== 'string') throw new Error('Invalid file path');
      const file = documentPath(args.file_path);
      remember(file, ctx);
      recordActiveDoc(ctx, file);
      if (args.workspace_root || !isArtifactPath(file, ctx)) {
        rememberWorkspaceForFile(file, args.workspace_root as string | undefined);
      }
      doc = register(file);
    } else {
      if (typeof args.workspace_root === 'string' && args.workspace_root.trim()) {
        rememberWorkspaceForFile(args.workspace_root, args.workspace_root);
      }
      const previous = args.workspace_root ? null : resumeDocument(ctx);
      if (previous) {
        doc = register(previous);
      } else {
        const listed = await listAppDocs(ctx);
        docCount = listed.docs.length;
        doc = listed.docs[0] || null;
      }
      if (doc) recordActiveDoc(ctx, lookup(doc.id));
    }
    const text = doc
      ? `Opened ${doc.name} in docu.md.`
      : 'Opened docu.md (no recent documents yet).';
    return {
      content: [{ type: 'text', text }],
      structuredContent: {
        mode: 'aux_pane',
        doc,
        theme: args.theme,
        effectiveTheme,
        ...(docCount !== undefined ? { docCount } : {}),
      },
      _meta: { 'docu-md/contextId': ctx.contextId },
    };
  }

  let file: string;
  if (args.file_path !== undefined) {
    if (typeof args.file_path !== 'string') throw new Error('Invalid tool arguments');
    file = documentPath(args.file_path);
  } else {
    const active = activeDocument(ctx);
    if (!active) throw new InputError('No document is currently open in docu.md; pass file_path explicitly.');
    file = active;
  }
  const selected = themeFor(args.theme);
  const formats = args.formats === undefined ? ['docx'] : args.formats;
  if (!Array.isArray(formats) || !formats.length || formats.length > 4) throw new Error('Expected one to four export formats');
  const requested = formats.map(checkFormat);
  if (new Set(requested).size !== requested.length) throw new Error('Duplicate export format');
  if (args.reveal !== undefined && typeof args.reveal !== 'boolean') throw new Error('Invalid reveal flag');
  if (args.overwrite !== undefined && typeof args.overwrite !== 'boolean') throw new Error('Invalid overwrite flag');
  if (args.output_dir !== undefined && typeof args.output_dir !== 'string') throw new Error('Invalid output directory');
  const overwrite = args.overwrite ?? true;
  const out = args.output_dir === undefined ? dirname(file) : absolute(args.output_dir);
  if (!statSync(out).isDirectory()) throw new Error('Output directory must exist');
  const startedAt = Date.now();
  let results: Array<{ format: string; path: string }> = [];
  let paths: string[] = [];
  try {
    results = await exportHeadlessBatch(file, out, requested, selected, undefined, overwrite);
    paths = results.map(r => r.path);
    remember(file, ctx);
    if (args.reveal && paths[0]) await reveal(paths[0]);
  } catch (error) { throw new Error([...paths, String(error)].join('\n')); }
  return {
    content: [{ type: 'text', text: paths.join('\n') }],
    structuredContent: {
      source: file,
      theme: selected,
      overwrite,
      totalMs: Date.now() - startedAt,
      results,
    },
  };
}

function resourceMeta() {
  return {
    ui: {
      prefersBorder: false,
    },
  };
}

function reply(message: unknown) { process.stdout.write(JSON.stringify(message) + '\n'); }

async function main() {
  const nonUiTools = tools.filter(tool => tool.name !== 'docu_app_rpc' && tool.name !== 'docu_file_viewer');
  let availableTools = nonUiTools;
  let exportsQueue = Promise.resolve();
  const inFlight = new Set<Promise<void>>();

  const track = (promise: Promise<void>) => {
    inFlight.add(promise);
    void promise.finally(() => inFlight.delete(promise));
  };

  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let msg;
    try { msg = JSON.parse(line); } catch {
      reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      reply({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid request' } });
      continue;
    }
    if (msg.id === undefined) continue;
    const base = { jsonrpc: '2.0', id: msg.id };
    switch (msg.method) {
      case 'initialize': {
        const ui = msg.params?.capabilities?.extensions?.['io.modelcontextprotocol/ui'];
        availableTools = ui && typeof ui === 'object' && !Array.isArray(ui) ? tools : nonUiTools;
        reply({
          ...base,
          result: {
            protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(msg.params?.protocolVersion)
              ? msg.params.protocolVersion
              : '2025-11-25',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'docu-md', version: pkg.version },
          },
        });
        break;
      }
      case 'ping':
        reply({ ...base, result: {} });
        break;
      case 'tools/list':
        reply({ ...base, result: { tools: availableTools } });
        break;
      case 'resources/list': {
        const meta = resourceMeta();
        reply({
          ...base,
          result: {
            resources: [
              { uri: AUX_URI, name: 'docu.md', mimeType: 'text/html;profile=mcp-app', _meta: meta },
              { uri: FILE_URI, name: 'docu.md File Viewer', mimeType: 'text/html;profile=mcp-app', _meta: meta },
            ],
          },
        });
        break;
      }
      case 'resources/read': {
        const uri = msg.params?.uri;
        if (uri !== AUX_URI && uri !== FILE_URI) {
          reply({ ...base, error: { code: -32602, message: 'Unknown resource URI' } });
          break;
        }
        try {
          const mode = uri === AUX_URI ? 'aux_pane' : 'file';
          reply({
            ...base,
            result: {
              contents: [
                {
                  uri,
                  mimeType: 'text/html;profile=mcp-app',
                  text: readAppHtml(mode),
                  _meta: resourceMeta(),
                },
              ],
            },
          });
        } catch (error) {
          reply({ ...base, error: { code: -32603, message: String(error) } });
        }
        break;
      }
      case 'tools/call': {
        if (!availableTools.some(tool => tool.name === msg.params?.name)) {
          reply({ ...base, error: { code: -32602, message: 'Unknown tool' } });
          break;
        }
        const toolName = msg.params.name;
        const toolArgs = msg.params.arguments ?? {};
        const toolMeta = msg.params._meta as RequestMeta;
        const invoke = async () => {
          try {
            const result = await callTool(toolName, toolArgs, toolMeta);
            reply({ ...base, result });
          } catch (error) {
            reply({ ...base, result: { isError: true, content: [{ type: 'text', text: String(error) }] } });
          }
        };
        const isHeavyExport = toolName === 'docu_export'
          || (toolName === 'docu_app_rpc' && toolArgs?.type === 'EXPORT_PDF');
        if (isHeavyExport) {
          const queued = exportsQueue.then(invoke, invoke);
          exportsQueue = queued;
          track(queued);
        } else {
          track(invoke());
        }
        break;
      }
      default:
        reply({ ...base, error: { code: -32601, message: 'Method not found' } });
    }
  }
  await Promise.allSettled([...inFlight, exportsQueue]);
  await closeDiagramWorker();
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
