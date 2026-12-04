import type {
  McpUiHostContext,
  StandardSchemaV1,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { AssetChunkResponse } from './mcp-app-bootstrap';
import { initializePanel, panelActions } from '../../../vscode/src/webview/main';
import Localization from '../../../src/utils/localization';
import themeManager from '../../../src/utils/theme-manager';
import { createExportMenu } from '../../../src/ui/export-menu';
import { DEFAULT_SETTINGS, type SettingKey } from '../../../src/config/settings.generated';
import type { PlatformAPI, ReadFileOptions } from '../../../src/types/platform';
import type { SettingTypes } from '../../../src/types/settings';
import type { FileState } from '../../../src/types/core';
import type { MessageTransport } from '../../../src/messaging/transports/transport';
import type { RenderHost } from '../../../src/renderers/host/render-host';
import { MermaidRenderer } from '../../../src/renderers/mermaid-renderer';
import type { RendererThemeConfig } from '../../../src/types/index';
import { CacheService, RendererService, StorageService, SettingsService } from '../../../src/services';
import { BaseDocumentService } from '../../../src/services/document-service';
import { ServiceChannel } from '../../../src/messaging/channels/service-channel';
import { DocSwitcher, type SwitcherDocument } from './doc-switcher';

interface SavedExport { path: string; exportId: string }

function relativeFilePath(href: string) {
  const path = href.split(/[?#]/, 1)[0];
  try { return decodeURIComponent(path); } catch { return path; }
}

const MODE: 'aux_pane' | 'file' = document.body.dataset.mode === 'file' ? 'file' : 'aux_pane';
const BLANK_IMG = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const IMAGE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
};

const passthroughToggleSchema: StandardSchemaV1<unknown, { isError?: boolean }> = {
  '~standard': {
    version: 1,
    vendor: 'docu-md',
    validate: value => ({ value: (value && typeof value === 'object' ? value : {}) as { isError?: boolean } }),
  },
};

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusEl = element('status');

const bootstrap = window.__DOCU_BOOTSTRAP__;
if (!bootstrap) throw new Error('docu.md bootstrap context missing');
const { app, applyDocumentTheme, applyHostStyleVariables } = bootstrap;

let activeDoc: SwitcherDocument | null = null;
let viewContextId = '';
let activeFilename = '';
let activeContent = '';
let activeRev = '';
let watchId = '';
let docs: SwitcherDocument[] = [];
let workspaces: string[] = [];
let watchDirs: string[] = [];
let initialized = false;
let pendingInitPayload:
  | { mode: 'file'; name: string; resourceUri: string; content: string }
  | { mode: 'aux_pane'; docId?: string; docUri?: string; theme?: string }
  | null = null;
let queue: Promise<void> = Promise.resolve();
let pdfInFlight = false;
let switcher: DocSwitcher | null = null;
let pathFormMode: 'file' | 'folder' = 'file';
let fileRevision = 0;
const inputsAwaitingResult = new Set<string>();
const fileReads = new Map<string, Promise<string>>();
const assetCache = new Map<string, Promise<string>>();
const chunkLoads = new Map<string, Promise<unknown>>();
let bootStorage: Record<string, unknown> | null = null;
const bootStorageKeys = new Set<string>();

type DocuGlobals = typeof globalThis & {
  __DOCU_CHUNKS__?: Record<string, unknown>;
  __DOCU_LOAD_CHUNK__?: (filename: string, key: string) => Promise<unknown>;
  __DOCU_THEME_MANAGER__?: typeof themeManager;
  __DOCU_LOCALIZATION__?: typeof Localization;
};

const docuGlobals = globalThis as DocuGlobals;
docuGlobals.__DOCU_CHUNKS__ = docuGlobals.__DOCU_CHUNKS__ || {};
docuGlobals.__DOCU_THEME_MANAGER__ = themeManager;
docuGlobals.__DOCU_LOCALIZATION__ = Localization;
docuGlobals.__DOCU_LOAD_CHUNK__ = (filename: string, key: string): Promise<unknown> => {
  const existing = docuGlobals.__DOCU_CHUNKS__?.[key];
  if (existing) return Promise.resolve(existing);
  let pending = chunkLoads.get(key);
  if (!pending) {
    pending = resource.fetch(filename).then(js => {
      if (!docuGlobals.__DOCU_CHUNKS__?.[key]) {
        const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce || '';
        const script = document.createElement('script');
        if (nonce) script.nonce = nonce;
        script.textContent = js;
        document.body.appendChild(script);
      }
      const loaded = docuGlobals.__DOCU_CHUNKS__?.[key];
      if (!loaded) throw new Error(`Failed to initialize feature chunk: ${key}`);
      return loaded;
    }).catch(error => {
      chunkLoads.delete(key);
      throw error;
    });
    chunkLoads.set(key, pending);
  }
  return pending;
};

// Antigravity permits four simultaneous tools/call requests per view.
const waitingCalls: Array<() => void> = [];
let activeCalls = 0;

async function appRpc<T = unknown>(type: string, payload: Record<string, unknown> = {}, overrideDocId?: string): Promise<T> {
  const docId = overrideDocId !== undefined ? overrideDocId : activeDoc?.id || '';
  if (activeCalls === 4) {
    await new Promise<void>(resolve => waitingCalls.push(resolve));
  } else {
    activeCalls++;
  }
  try {
    const res = await app.callServerTool(
      { name: 'docu_app_rpc', arguments: { type, docId, payload, contextId: viewContextId } },
      { timeout: 120_000 },
    );
    if (res.isError) {
      const first = res.content?.[0];
      const text = first && 'text' in first && typeof first.text === 'string' ? first.text : 'App RPC failed';
      throw new Error(text);
    }
    const sc = res.structuredContent as { data?: T } | undefined;
    return (sc?.data as T);
  } finally {
    const next = waitingCalls.shift();
    if (next) next();
    else activeCalls--;
  }
}

class McpRenderHost implements RenderHost {
  private latestThemeConfig: RendererThemeConfig | null = null;
  private serverThemeSynced = false;
  private mermaidLoader: Promise<void> | null = null;
  private mermaidRenderer: MermaidRenderer | null = null;
  private localMermaidDisabled = false;

  async ensureReady(): Promise<void> {
    // Mermaid renders in-webview on demand; non-Mermaid diagrams boot the server worker lazily.
  }

  private loadMermaidLibrary(): Promise<void> {
    if ((window as unknown as { mermaid?: unknown }).mermaid) return Promise.resolve();
    if (!this.mermaidLoader) {
      this.mermaidLoader = resource.fetch('mermaid.min.js').then(js => {
        if ((window as unknown as { mermaid?: unknown }).mermaid) return;
        const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce || '';
        const script = document.createElement('script');
        if (nonce) script.nonce = nonce;
        script.textContent = js;
        document.body.appendChild(script);
        if (!(window as unknown as { mermaid?: unknown }).mermaid) {
          throw new Error('Mermaid global unavailable after script injection');
        }
      }).catch(error => {
        this.mermaidLoader = null;
        throw error;
      });
    }
    return this.mermaidLoader;
  }

  async send<T = unknown>(type: string, payload: unknown): Promise<T> {
    if (type !== 'SET_THEME_CONFIG' && type !== 'RENDER_DIAGRAM') {
      throw new Error(`Unsupported render request: ${type}`);
    }
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (type === 'SET_THEME_CONFIG') {
      this.latestThemeConfig = (p.config as RendererThemeConfig | undefined) ?? null;
      this.serverThemeSynced = false;
      return { ok: true } as T;
    }

    const renderType = String(p.renderType || '');
    if (renderType === 'mermaid' && !this.localMermaidDisabled && typeof p.input === 'string') {
      try {
        await this.loadMermaidLibrary();
        if (!this.mermaidRenderer) this.mermaidRenderer = new MermaidRenderer();
        const theme = (p.themeConfig as RendererThemeConfig | null | undefined) ?? this.latestThemeConfig;
        return (await this.mermaidRenderer.render(p.input, theme)) as T;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isEnvFailure = !(window as unknown as { mermaid?: unknown }).mermaid
          || /SecurityError|tainted|Content Security Policy|CSP|Mermaid global unavailable/i.test(msg);
        if (!isEnvFailure) throw error;
        this.localMermaidDisabled = true;
      }
    }

    if (!this.serverThemeSynced && this.latestThemeConfig) {
      await appRpc('SET_THEME_CONFIG', { config: this.latestThemeConfig }, '');
      this.serverThemeSynced = true;
    }
    return appRpc<T>(type, p, '');
  }
}

const transport: MessageTransport = {
  async send(raw) {
    const { id, type, payload } = raw as { id: string; type: string; payload: unknown };
    const p = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    try {
      if (type === 'STORAGE_GET' && bootStorage) {
        const keys = (Array.isArray(p.keys) ? p.keys : [p.keys]).map(String);
        if (keys.every(k => bootStorageKeys.has(k))) {
          const hit = Object.fromEntries(keys.filter(k => Object.prototype.hasOwnProperty.call(bootStorage, k)).map(k => [k, bootStorage![k]]));
          return { type: 'RESPONSE', requestId: id, ok: true, data: hit };
        }
      }
      const data = await appRpc(type, p);
      if (bootStorage) {
        if (type === 'STORAGE_SET' && p.items && typeof p.items === 'object' && !Array.isArray(p.items)) {
          for (const [k, v] of Object.entries(p.items as Record<string, unknown>)) {
            bootStorage[k] = v;
            bootStorageKeys.add(k);
          }
        } else if (type === 'STORAGE_REMOVE') {
          const keys = (Array.isArray(p.keys) ? p.keys : [p.keys]).map(String);
          for (const k of keys) {
            delete bootStorage[k];
            bootStorageKeys.add(k);
          }
        }
      }
      return { type: 'RESPONSE', requestId: id, ok: true, data };
    } catch (error) {
      return { type: 'RESPONSE', requestId: id, ok: false, error: { message: String(error) } };
    }
  },
  onMessage: () => () => {},
};

const channel = new ServiceChannel(transport, { source: 'antigravity-mcp' });
const storage = new StorageService(channel);
const cache = new CacheService(channel);

class McpSettings extends SettingsService {
  protected override async writeSetting<K extends SettingKey>(key: K, value: SettingTypes[K]) {
    await appRpc<void>('SAVE_SETTING', { key, value });
    if (bootStorage) {
      const current = (bootStorage.markdownViewerSettings && typeof bootStorage.markdownViewerSettings === 'object'
        ? bootStorage.markdownViewerSettings
        : {}) as Record<string, unknown>;
      bootStorage.markdownViewerSettings = { ...current, [key]: value };
    }
  }
}

const positions = new Map<string, FileState>();

const resource = {
  getURL: (assetPath: string) => assetPath.replace(/^\/?(?:webview\/)?/, ''),
  fetch(assetPath: string): Promise<string> {
    const key = resource.getURL(assetPath);
    const cached = assetCache.get(key);
    if (cached) return cached;
    const req = bootstrap.fetchAsset(
      key,
      payload => appRpc<AssetChunkResponse>('READ_ASSET_CHUNK', payload, ''),
    ).catch(error => {
      assetCache.delete(key);
      throw error;
    });
    assetCache.set(key, req);
    return req;
  },
};

function parseDocuRel(url: string): { rel: string; hash: string } | null {
  const marker = '#docu-rel=';
  const idx = url.indexOf(marker);
  if (idx < 0) return null;
  const raw = url.slice(idx + marker.length);
  const hashIdx = raw.indexOf('::hash::');
  const encodedRel = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const hash = hashIdx >= 0 ? decodeURIComponent(raw.slice(hashIdx + 8)) : '';
  try { return { rel: decodeURIComponent(encodedRel), hash }; }
  catch { return { rel: encodedRel, hash }; }
}

async function readLocalImage(path: string, docId: string) {
  const parts: string[] = [];
  let offset = 0;
  let revision: string | undefined;
  for (;;) {
    const chunk = await appRpc<{ data: string; nextOffset: number; size: number; revision: string }>(
      'READ_LOCAL_IMAGE_CHUNK', { path, offset, revision }, docId,
    );
    parts.push(chunk.data);
    if (chunk.nextOffset === chunk.size) return parts.join('');
    if (chunk.nextOffset <= offset) throw new Error('Invalid image chunk');
    offset = chunk.nextOffset;
    revision = chunk.revision;
  }
}

class McpDocumentService extends BaseDocumentService {
  protected override _needsUriRewrite = true;
  relativeResourceUrl(path: string) {
    if (!activeDoc) return path;
    const hashIdx = path.indexOf('#');
    const rel = relativeFilePath(path);
    const hash = hashIdx >= 0 ? `::hash::${encodeURIComponent(path.slice(hashIdx))}` : '';
    return `${BLANK_IMG}#docu-rel=${encodeURIComponent(rel)}${hash}`;
  }
  readRelativeFile(path: string, options?: ReadFileOptions) {
    return this.readFile(path, options);
  }
  readFile(path: string, options?: ReadFileOptions) {
    if (!activeDoc) return Promise.reject(new Error('No backing file path for relative resource'));
    const rel = parseDocuRel(path)?.rel ?? relativeFilePath(path);
    if (options?.binary) return readLocalImage(rel, activeDoc.id);
    return appRpc<string>('READ_LOCAL_FILE', { path: rel });
  }
}

const translate = (key: string) => Localization.translate(key);

let statusTimer: number | null = null;

function clearStatus() {
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  statusEl.replaceChildren();
}

function showStatusText(text: string, dismissible = true, autoDismissMs?: number) {
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  const span = document.createElement('span');
  span.textContent = text;
  if (!dismissible) {
    statusEl.replaceChildren(span);
    return;
  }
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'status-dismiss';
  dismiss.textContent = '×';
  dismiss.ariaLabel = translate('close');
  dismiss.onclick = clearStatus;
  statusEl.replaceChildren(span, dismiss);
  if (autoDismissMs && autoDismissMs > 0) {
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      statusEl.replaceChildren();
    }, autoDismissMs);
  }
}

function showSaved(result: SavedExport) {
  const link = document.createElement('button');
  link.type = 'button';
  link.textContent = result.path;
  link.onclick = () => { void appRpc('REVEAL', { exportId: result.exportId }).catch(report); };
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.className = 'status-dismiss';
  dismiss.textContent = '×';
  dismiss.ariaLabel = translate('close');
  dismiss.onclick = clearStatus;
  statusEl.replaceChildren(link, dismiss);
}

function report(error: unknown) {
  showStatusText(error instanceof Error ? error.message : String(error), true);
}

function applyHostContext(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
    const primaryText = ctx.styles.variables['--color-text-primary'];
    if (typeof primaryText === 'string') {
      document.documentElement.style.setProperty('--color-text-primary-host', primaryText);
    }
  }
}

function isRelativeUrl(src: string) {
  return Boolean(src) && !/^(?:https?:|data:|blob:|mailto:|#)/i.test(src);
}

async function resolveRelativeImages(expectedDocId: string) {
  const container = document.getElementById('markdown-content');
  if (!container) return;
  if (!expectedDocId) {
    const unresolved = Array.from(container.querySelectorAll<HTMLImageElement>('img')).filter(img =>
      isRelativeUrl((img.getAttribute('src') || '').trim()),
    );
    if (unresolved.length > 0) {
      showStatusText(
        `Relative images (${unresolved.length}) cannot be loaded in opaque file view. Ask the agent to run docu_preview for full local asset support.`,
        true,
      );
    }
    return;
  }
  const imgs = Array.from(container.querySelectorAll<HTMLImageElement>('img[src*="#docu-rel="]'));
  await Promise.all(imgs.map(async img => {
    const parsed = parseDocuRel(img.getAttribute('src') || '');
    if (!parsed) return;
    try {
      const b64 = await readLocalImage(parsed.rel, expectedDocId);
      if (activeDoc?.id !== expectedDocId) return;
      const ext = parsed.rel.split('.').pop()?.toLowerCase() || '';
      const mime = IMAGE_MIME[ext] || 'application/octet-stream';
      img.src = `data:${mime};base64,${b64}${parsed.hash}`;
    } catch (error) {
      if (activeDoc?.id !== expectedDocId) return;
      img.removeAttribute('src');
      report(error);
    }
  }));
}

const platform = {
  platform: 'antigravity' as const,
  storage,
  cache,
  resource,
  settings: new McpSettings({ storage }),
  document: new McpDocumentService(),
  renderer: new RendererService({
    cache,
    createHost: () => new McpRenderHost(),
  }),
  i18n: { getUILanguage: () => navigator.language, translate: () => '' },
  fileState: {
    async get(key: string) { return positions.get(key) || {}; },
    set(key: string, value: FileState) { positions.set(key, { ...positions.get(key), ...value }); },
    async clear(key: string) { positions.delete(key); },
  },
  file: {
    async download(blob: Blob | string, filename: string) {
      const data = typeof blob === 'string' ? blob : await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
      });
      showSaved(await appRpc<SavedExport>('SAVE_EXPORT', {
        format: filename.split('.').pop(),
        filename: activeFilename || filename,
        data,
      }));
    },
  },
  message: {
    async send(msg) { return appRpc(String(msg.type), (msg.payload || {}) as Record<string, unknown>); },
    addListener() {},
  },
} satisfies PlatformAPI;

function updateLabels() {
  for (const item of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    item.textContent = translate(item.dataset.i18n!);
  }
  for (const item of document.querySelectorAll<HTMLElement>('[data-i18n-attr]')) {
    for (const pair of (item.dataset.i18nAttr || '').split(',')) {
      const idx = pair.indexOf(':');
      if (idx > 0) item.setAttribute(pair.slice(0, idx).trim(), translate(pair.slice(idx + 1).trim()));
    }
  }
  switcher?.updateLabels();
}

function enqueue(action: () => Promise<void>) {
  queue = queue.then(action).catch(report);
  return queue;
}

function updateButtons() {
  const hasDoc = Boolean(activeDoc || activeFilename);
  element<HTMLButtonElement>('export').disabled = !hasDoc;
  element<HTMLButtonElement>('source').disabled = !activeDoc;
  element<HTMLButtonElement>('cite').disabled = !hasDoc;
  element<HTMLButtonElement>('ask').disabled = !hasDoc;
}

function decodeBase64Utf8(base64: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

async function loadOpaqueFile(file: { name?: string; resourceUri?: string }) {
  const uri = file?.resourceUri;
  if (!uri) return;
  const revision = ++fileRevision;
  let read = fileReads.get(uri);
  if (!read) {
    read = app.readServerResource({ uri }).then(res => {
      const item = res?.contents?.[0];
      if (!item) return '';
      if ('text' in item && typeof item.text === 'string') return item.text;
      if ('blob' in item && typeof item.blob === 'string') return decodeBase64Utf8(item.blob);
      return '';
    }).finally(() => fileReads.delete(uri));
    fileReads.set(uri, read);
  }
  try {
    const content = await read;
    if (fileRevision !== revision) return;
    const name = file.name || 'document.md';
    if (!initialized) pendingInitPayload = { mode: 'file', name, resourceUri: uri, content };
    else enqueue(() => renderOpaqueFile(name, uri, content));
  } catch (error) {
    if (fileRevision !== revision) return;
    report(error);
  }
}

function saveCurrentScrollPosition() {
  if (!activeDoc) return;
  const line = panelActions.getScrollLine();
  if (line > 0) {
    positions.set(activeDoc.uri, { ...positions.get(activeDoc.uri), scrollLine: line });
  }
}

async function openAuxDoc(doc: SwitcherDocument, open: boolean, opts?: { forceRender?: boolean }) {
  if (open && activeDoc && activeDoc.uri !== doc.uri) {
    saveCurrentScrollPosition();
  }
  const docId = doc.id;
  const data = await appRpc<{ id: string; rev: string; content: string }>('READ_DOC', { open }, docId);
  activeDoc = doc;
  activeFilename = doc.name;
  activeContent = data.content;
  activeRev = data.rev;
  switcher?.setActive(docId);
  updateButtons();
  const savedLine = open ? positions.get(doc.uri)?.scrollLine : undefined;
  const args = {
    content: data.content,
    documentKey: doc.uri,
    filename: activeFilename,
    documentBaseUri: '.',
    ...(savedLine && savedLine > 0 ? { scrollLine: savedLine } : {}),
    ...(opts?.forceRender ? { forceRender: true } : {}),
  };
  if (open) await panelActions.open(args);
  else await panelActions.update(args);
}

async function selectAuxDoc(id: string) {
  if (id === activeDoc?.id) return;
  const doc = docs.find(d => d.id === id);
  if (!doc) {
    await refreshAuxList(id);
    return;
  }
  showStatusText(`Loading ${doc.name}…`, false);
  try {
    await openAuxDoc(doc, true);
    clearStatus();
  } catch {
    await refreshAuxList(id);
  }
}

interface AuxListingResult {
  docs: SwitcherDocument[];
  workspaces: string[];
  watchDirs: string[];
  watchId: string;
}

async function applyAuxListing(
  result: AuxListingResult,
  preferDocId?: string,
  preferDocUri?: string,
  themeId?: string,
  opts?: { checkActiveRev?: boolean; allowReopenFallback?: boolean },
) {
  docs = result.docs;
  workspaces = result.workspaces;
  watchDirs = result.watchDirs;
  watchId = result.watchId;

  let target = (preferDocId ? docs.find(d => d.id === preferDocId) : undefined)
    || (preferDocUri ? docs.find(d => d.uri === preferDocUri) : undefined);

  // Cold-start / trajectory replay fallback: re-register the original document URI if its ephemeral ID rotated.
  if (!target && preferDocUri && opts?.allowReopenFallback !== false) {
    try {
      const reopened = await appRpc<SwitcherDocument>('OPEN_PATH', { path: preferDocUri }, '');
      const refreshed = await appRpc<AuxListingResult>('LIST_DOCS', { watch: true, watchId }, '');
      docs = refreshed.docs;
      workspaces = refreshed.workspaces;
      watchDirs = refreshed.watchDirs;
      watchId = refreshed.watchId;
      target = docs.find(d => d.id === reopened.id) || reopened;
    } catch {
      // File may have been moved or deleted since the historical conversation.
    }
  }

  target = target || docs.find(d => d.id === activeDoc?.id) || (activeDoc ? docs.find(d => d.uri === activeDoc?.uri) : undefined) || docs[0];
  switcher?.setState(docs, target?.id || '', watchDirs, workspaces);
  if (target) {
    const isSameDoc = Boolean(activeDoc && (target.id === activeDoc.id || target.uri === activeDoc.uri));
    const themeChanged = Boolean(themeId && panelActions.getThemeId() !== themeId);
    if (!isSameDoc) {
      // Apply requested per-preview theme BEFORE opening so the document only renders once.
      if (themeChanged && themeId) await panelActions.theme(themeId, false, false);
      clearStatus();
      await openAuxDoc(target, true);
    } else {
      // Same document (e.g., agent re-previewed after edit, or server restarted and rotated docId).
      // Update in place without clearing the DOM or resetting scroll position.
      activeDoc = target;
      switcher?.setActive(target.id);
      if (preferDocId || preferDocUri || opts?.checkActiveRev) {
        const data = await appRpc<{ id: string; rev: string; content: string }>('READ_DOC', { open: false }, target.id);
        activeFilename = target.name;
        activeRev = data.rev;
        updateButtons();
        if (themeChanged && themeId) {
          await panelActions.theme(themeId, false, false);
          activeContent = data.content;
          await panelActions.update({
            content: data.content,
            documentKey: target.uri,
            filename: activeFilename,
            documentBaseUri: '.',
            forceRender: true,
          });
        } else if (data.content !== activeContent) {
          activeContent = data.content;
          await panelActions.update({
            content: data.content,
            documentKey: target.uri,
            filename: activeFilename,
            documentBaseUri: '.',
          });
        }
      } else if (themeChanged && themeId) {
        await panelActions.theme(themeId, false, true);
      }
    }
  } else {
    if (activeDoc) await panelActions.open({ filename: '', content: '' });
    activeDoc = null;
    activeFilename = '';
    activeContent = '';
    activeRev = '';
    updateButtons();
    showStatusText(translate('no_file_opened'), false);
  }
}

async function refreshAuxList(
  preferDocId?: string,
  preferDocUri?: string,
  themeId?: string,
  opts?: { checkActiveRev?: boolean },
) {
  const result = await appRpc<AuxListingResult>('LIST_DOCS', { watch: true, watchId }, '');
  await applyAuxListing(result, preferDocId, preferDocUri, themeId, opts);
}

async function renderOpaqueFile(name: string, resourceUri: string, content: string) {
  activeDoc = null;
  activeFilename = name || 'document.md';
  activeContent = content;
  activeRev = '';
  element('file-title').textContent = activeFilename;
  element('file-title').title = activeFilename;
  clearStatus();
  updateButtons();
  await panelActions.open({ content, documentKey: resourceUri || activeFilename, filename: activeFilename });
}

function handlePdfExportAsync() {
  if (pdfInFlight) return;
  const targetDocId = activeDoc?.id || '';
  const targetFilename = activeFilename || 'document.md';
  const targetContent = activeContent;
  pdfInFlight = true;
  showStatusText(`${translate('export_menu_print_pdf')}…`, false);
  const payload = targetDocId ? {} : { filename: targetFilename, content: targetContent };
  void appRpc<SavedExport>('EXPORT_PDF', { ...payload, theme: panelActions.getThemeId() }, targetDocId)
    .then(showSaved)
    .catch(report)
    .finally(() => { pdfInFlight = false; });
}

function activeDocumentReference(): string {
  const doc = activeDoc;
  const heading = panelActions.getActiveHeading();
  const locationLabel = doc?.uri || activeFilename || 'current document';
  return heading?.text ? `${locationLabel} (§ ${heading.text})` : locationLabel;
}

function selectedDocumentExcerpt(): string {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return '';
  const container = document.getElementById('markdown-content');
  if (container && selection.anchorNode && !container.contains(selection.anchorNode)) return '';
  const text = selection.toString().trim();
  if (!text) return '';
  return text.length > 1000 ? `${text.slice(0, 1000)}…` : text;
}

function setupZoomControls(initialZoom?: number) {
  let currentZoom = typeof initialZoom === 'number' && Number.isFinite(initialZoom)
    ? Math.min(180, Math.max(70, Math.round(initialZoom)))
    : 100;
  const resetBtn = element<HTMLButtonElement>('zoom-reset');
  const applyZoom = (next: number, persist = true) => {
    currentZoom = Math.min(180, Math.max(70, next));
    panelActions.zoom(currentZoom);
    resetBtn.textContent = `${currentZoom}%`;
    if (persist) {
      void platform.storage.set({ docu_viewer_zoom: currentZoom }).catch(() => {});
    }
  };
  if (currentZoom !== 100) applyZoom(currentZoom, false);
  element('zoom-out').onclick = () => applyZoom(currentZoom - 10);
  element('zoom-in').onclick = () => applyZoom(currentZoom + 10);
  resetBtn.onclick = () => applyZoom(100);
}

// Attach live handlers to the bootstrap bridge and replay any buffered notifications.
bootstrap.attachHandlers({
  onHostContextChanged: ctx => applyHostContext(ctx),
  onToolInput: params => {
    const file = (params?.arguments as { file?: { name?: string; resourceUri?: string } } | undefined)?.file;
    if (MODE === 'file' && file?.resourceUri) {
      inputsAwaitingResult.add(file.resourceUri);
      void loadOpaqueFile(file);
    }
  },
  onToolResult: result => {
    const sc = result?.structuredContent as {
      mode?: string;
      doc?: { id: string; name: string; uri: string } | null;
      file?: { name?: string; resourceUri?: string } | null;
      theme?: string;
    } | undefined;
    if (!sc) return;
    if (MODE === 'file' && sc.file?.resourceUri) {
      if (!inputsAwaitingResult.delete(sc.file.resourceUri)) {
        void loadOpaqueFile(sc.file);
      }
      return;
    }
    if (MODE === 'aux_pane') {
      const contextId = result._meta?.['docu-md/contextId'];
      const nextContext = typeof contextId === 'string' ? contextId : '';
      const nextDocId = sc.doc?.id;
      const nextDocUri = sc.doc?.uri;
      if (!initialized) {
        viewContextId = nextContext;
        pendingInitPayload = { mode: 'aux_pane', docId: nextDocId, docUri: nextDocUri, theme: sc.theme };
      } else {
        enqueue(async () => {
          viewContextId = nextContext;
          await refreshAuxList(nextDocId, nextDocUri, sc.theme);
        });
      }
    }
  },
  onToolCancelled: params => {
    if (params?.reason) showStatusText(params.reason, true);
  },
});

async function start() {
  applyHostContext(app.getHostContext());
  const caps = app.getHostCapabilities();
  const canConverse = Boolean(caps?.message || caps?.updateModelContext);

  // Merge startup settings, locales, theme bundle, and initial document listing into one BOOT RPC.
  const bootInitSnapshot = pendingInitPayload;
  let bootListing: AuxListingResult | undefined;
  try {
    const bootRes = await appRpc<{
      storage?: Record<string, unknown>;
      assets?: Record<string, string>;
      effectiveTheme?: string;
      listing?: AuxListingResult;
    }>('BOOT', {
      mode: MODE,
      watch: MODE === 'aux_pane',
      locale: navigator.language,
      ...(bootInitSnapshot?.mode === 'aux_pane' ? {
        preferDocId: bootInitSnapshot.docId,
        preferDocUri: bootInitSnapshot.docUri,
        theme: bootInitSnapshot.theme,
      } : {}),
    }, '');
    bootStorage = { ...(bootRes.storage || {}) };
    for (const k of ['markdownViewerSettings', 'selectedTheme', 'docu_viewer_zoom', 'docu_drawer_open']) {
      bootStorageKeys.add(k);
    }
    if (bootRes.assets) {
      for (const [assetPath, text] of Object.entries(bootRes.assets)) {
        assetCache.set(resource.getURL(assetPath), Promise.resolve(text));
      }
      try {
        const fontConfig = bootRes.assets['themes/font-config.json']
          ? JSON.parse(bootRes.assets['themes/font-config.json'])
          : null;
        const registry = bootRes.assets['themes/registry.json']
          ? JSON.parse(bootRes.assets['themes/registry.json'])
          : null;
        if (fontConfig && registry) {
          window.VSCODE_THEME_BOOTSTRAP = { fontConfig, registry };
        }
      } catch { /* fallback to normal theme fetch */ }
    }
    bootListing = bootRes.listing;
  } catch {
    // Older server without BOOT support: fall back gracefully to individual RPCs.
  }

  const settings = await platform.settings.getAll();
  window.VSCODE_CONFIG = { ...settings, locale: settings.preferredLocale };
  window.VSCODE_WEBVIEW_BASE_URI = '';
  window.VSCODE_NONCE = '';

  await initializePanel(platform, {
    sendRequest: (type, payload) => appRpc(type, (payload || {}) as Record<string, unknown>),
    addListener: () => () => {},
    async postMessage(type, payload) {
      const p = payload as {
        key: SettingKey | 'locale';
        value: never;
        success: boolean;
        error: string;
        path: string;
        fragment?: string;
        completed?: number;
        total?: number;
        phase?: string;
        format?: string;
      };
      if (type === 'OPEN_URL') {
        const url = new URL((payload as { url: string }).url, 'https://docu.md');
        if (['http:', 'https:'].includes(url.protocol)) {
          if (caps?.openLinks) {
            void app.openLink({ url: url.href }).catch(report);
          } else {
            window.open(url.href, '_blank', 'noopener,noreferrer');
          }
        }
      } else if (type === 'SAVE_SETTING') {
        const key = p.key === 'locale' ? 'preferredLocale' : p.key;
        if (key in DEFAULT_SETTINGS) await platform.settings.set(key, p.value).then(updateLabels).catch(report);
      } else if (type === 'EXPORT_PROGRESS' && p.total && (p.completed ?? 0) < p.total && p.phase !== 'complete') {
        const fmt = (p.format || '').toUpperCase();
        showStatusText(`${fmt} ${p.completed ?? 0}/${p.total}…`, false);
      } else if (type.endsWith('_RESULT') && !p.success) {
        report(p.error);
      } else if (type === 'OPEN_RELATIVE_FILE' && activeDoc) {
        enqueue(async () => {
          const doc = await appRpc<SwitcherDocument>('OPEN_RELATIVE', { path: relativeFilePath(p.path) });
          await refreshAuxList(doc.id, doc.uri);
          if (p.fragment) document.getElementById(p.fragment)?.scrollIntoView();
        });
      }
    },
  }, {
    init: () => platform.cache.init(),
    afterDocumentRender: () => resolveRelativeImages(activeDoc?.id || ''),
    onDownload: file => {
      void appRpc<SavedExport>('DOWNLOAD_FILE', file as unknown as Record<string, unknown>).then(showSaved).catch(report);
    },
    deferSettingsWarmup: true,
    initialThemeId: pendingInitPayload?.mode === 'aux_pane' ? pendingInitPayload.theme : undefined,
  });

  if (MODE === 'aux_pane') {
    element('drawer-toggle').hidden = false;
    element('doc-switcher-btn').hidden = false;
    element('open').hidden = false;
    element('folder').hidden = false;
    // Global views have no side pane (and no conversation capabilities), so hide source toggle there.
    element('source').hidden = !canConverse;

    const form = element<HTMLFormElement>('path-form');
    const input = element<HTMLInputElement>('path');
    const openPathForm = (mode: 'file' | 'folder') => {
      pathFormMode = mode;
      form.hidden = false;
      const label = translate(mode === 'file' ? 'open_file' : 'local_file_access_pick');
      input.ariaLabel = label;
      input.placeholder = mode === 'file' ? '~/path/to/document.md' : '~/path/to/folder';
      element('submit-path').textContent = label;
      input.focus();
    };
    const closeForm = () => { form.hidden = true; input.value = ''; };

    switcher = new DocSwitcher({
      trigger: element<HTMLButtonElement>('doc-switcher-btn'),
      popover: element('doc-popover'),
      filter: element<HTMLInputElement>('doc-filter'),
      list: element('doc-list'),
      drawer: element('doc-drawer'),
      drawerFilter: element<HTMLInputElement>('drawer-filter'),
      drawerList: element('drawer-list'),
      drawerToggle: element<HTMLButtonElement>('drawer-toggle'),
      translate,
      onOpen: () => { if (initialized) void enqueue(() => refreshAuxList()); },
      onSelect: id => enqueue(() => selectAuxDoc(id)),
      onOpenDirectPath: path => enqueue(async () => {
        const doc = await appRpc<SwitcherDocument>('OPEN_PATH', { path }, '');
        await refreshAuxList(doc.id, doc.uri);
      }),
      onAddFolder: () => openPathForm('folder'),
      onRemoveWatchDir: dir => enqueue(async () => {
        await appRpc('REMOVE_WATCH_DIR', { path: dir }, '');
        await refreshAuxList();
      }),
      onRemoveWorkspace: dir => enqueue(async () => {
        await appRpc('REMOVE_WORKSPACE', { path: dir }, '');
        await refreshAuxList();
      }),
    });

    // Open side drawer automatically on wide desktop viewports unless user saved a preference.
    const savedDrawer = bootStorage?.docu_drawer_open;
    const shouldOpenDrawer = typeof savedDrawer === 'boolean' ? savedDrawer : window.innerWidth >= 960;
    if (shouldOpenDrawer) {
      switcher.setDrawerOpen(true);
    }
    element('drawer-toggle').addEventListener('click', () => {
      const open = element('drawer-toggle').getAttribute('aria-pressed') === 'true';
      void platform.storage.set({ docu_drawer_open: open }).catch(() => {});
    });

    element('open').onclick = () => openPathForm('file');
    element('folder').onclick = () => openPathForm('folder');
    element('drawer-add-folder').onclick = () => openPathForm('folder');
    element('cancel-path').onclick = closeForm;
    input.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeForm(); } });
    form.onsubmit = event => {
      event.preventDefault();
      const targetPath = input.value.trim();
      if (!targetPath) return;
      enqueue(async () => {
        if (pathFormMode === 'folder') {
          await appRpc('ADD_WATCH_DIR', { path: targetPath }, '');
          await refreshAuxList();
        } else {
          const doc = await appRpc<SwitcherDocument>('OPEN_PATH', { path: targetPath }, '');
          await refreshAuxList(doc.id, doc.uri);
        }
        closeForm();
      });
    };

    element('source').onclick = () => {
      const doc = activeDoc;
      if (!doc) return;
      void app.request(
        { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri: doc.uri } },
        passthroughToggleSchema,
      ).then(res => {
        if (res?.isError) showStatusText('Source file view is unavailable on this surface.', true);
      }).catch(() => {
        showStatusText('Source file view is unavailable on this host.', true);
      });
    };

    async function monitor() {
      let delay = 0;
      const doc = activeDoc;
      const listing = watchId;
      try {
        if (document.hidden || !listing) { delay = 100; return; }
        const change = await appRpc<{ rev: string | null; listChanged: boolean; expired?: boolean }>(
          'WAIT_FOR_CHANGE', { rev: doc ? activeRev : null, watchId: listing }, doc?.id || '',
        );
        if (listing !== watchId || doc !== activeDoc || document.hidden) return;
        if (!change.listChanged && !change.expired && (!doc || change.rev === activeRev)) return;
        await enqueue(async () => {
          if (listing !== watchId || doc !== activeDoc) return;
          if (doc && change.rev === null) {
            // Either server restarted (docId rotated) or file was deleted: reconcile in place without reopening.
            await refreshAuxList(undefined, doc.uri, undefined, { checkActiveRev: true });
          } else {
            if (doc && change.rev !== activeRev) await openAuxDoc(doc, false);
            if (change.listChanged || change.expired) await refreshAuxList();
          }
        });
      } catch {
        delay = 500;
      } finally { setTimeout(monitor, delay); }
    }
    void monitor();
  } else {
    element('file-title').hidden = false;
  }

  // AI collaboration actions gated on hostCapabilities (hidden in global views).
  if (caps?.updateModelContext) {
    const citeBtn = element<HTMLButtonElement>('cite');
    citeBtn.hidden = false;
    citeBtn.onclick = () => {
      const ref = activeDocumentReference();
      const excerpt = selectedDocumentExcerpt();
      const text = excerpt
        ? `User is reviewing ${ref} in docu.md.\n\nSelected excerpt:\n> ${excerpt.replace(/\n/g, '\n> ')}`
        : `User is reviewing ${ref} in docu.md.`;
      void app.updateModelContext({
        content: [{ type: 'text', text }],
      }).then(() => {
        showStatusText(`Attached to next message: ${ref}`, true, 5000);
      }).catch(report);
    };
  }

  if (caps?.message) {
    const askBtn = element<HTMLButtonElement>('ask');
    const askForm = element<HTMLFormElement>('ask-form');
    const askInput = element<HTMLInputElement>('ask-input');
    const submit = element<HTMLButtonElement>('ask-submit');
    let askExcerpt = '';
    askBtn.hidden = false;
    const closeAsk = () => { askForm.hidden = true; askInput.value = ''; askExcerpt = ''; };
    askBtn.onclick = () => {
      askExcerpt = selectedDocumentExcerpt();
      askForm.hidden = false;
      askInput.placeholder = `Ask Agent about ${activeDocumentReference()}…`;
      askInput.focus();
    };
    element('ask-cancel').onclick = closeAsk;
    askInput.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeAsk(); } });
    askForm.onsubmit = event => {
      event.preventDefault();
      const prompt = askInput.value.trim();
      if (!prompt || submit.disabled) return;
      const ref = activeDocumentReference();
      const excerptBlock = askExcerpt ? `\nSelected excerpt:\n> ${askExcerpt.replace(/\n/g, '\n> ')}\n` : '\n';
      submit.disabled = true;
      void app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: `[docu.md: ${ref}]${excerptBlock}${prompt}` }],
      }).then(result => {
        if (result.isError) throw new Error('The host declined the message.');
        if (askInput.value.trim() === prompt) closeAsk();
        showStatusText('Sent to Agent conversation.', true, 5000);
      }).catch(report).finally(() => { submit.disabled = false; });
    };
  }

  setupZoomControls(typeof bootStorage?.docu_viewer_zoom === 'number' ? bootStorage.docu_viewer_zoom : undefined);
  element('toc').onclick = () => panelActions.toc();
  element('search').onclick = panelActions.search;
  element('settings').onclick = panelActions.settings;
  const menu = createExportMenu({
    translate,
    onExportDocx: () => enqueue(panelActions.docx),
    onExportHtml: () => enqueue(panelActions.html),
    onExportEpub: () => enqueue(panelActions.epub),
    onPrint: handlePdfExportAsync,
  });
  element('export').onclick = () => menu.showAtAnchor(element('export'));

  updateLabels();
  updateButtons();
  element('context').hidden = false;
  initialized = true;

  if (pendingInitPayload?.mode === 'file') {
    const p = pendingInitPayload;
    pendingInitPayload = null;
    enqueue(() => renderOpaqueFile(p.name, p.resourceUri, p.content));
  } else if (pendingInitPayload?.mode === 'aux_pane') {
    const p = pendingInitPayload;
    pendingInitPayload = null;
    const canUseBootListing = Boolean(bootListing && p === bootInitSnapshot);
    enqueue(() => canUseBootListing
      ? applyAuxListing(bootListing!, p.docId, p.docUri, p.theme, { allowReopenFallback: false })
      : refreshAuxList(p.docId, p.docUri, p.theme));
  } else if (MODE === 'aux_pane') {
    enqueue(() => bootListing
      ? applyAuxListing(bootListing, undefined, undefined, undefined, { allowReopenFallback: false })
      : refreshAuxList());
  }
}

void start().catch(report);
