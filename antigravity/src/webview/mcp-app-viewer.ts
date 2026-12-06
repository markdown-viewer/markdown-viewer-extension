import type {
  McpUiHostContext,
  StandardSchemaV1,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import type { AssetChunkResponse } from './mcp-app-bootstrap';
import { initializePanel, panelActions } from '../../../vscode/src/webview/main';
import Localization from '../../../src/utils/localization';
import themeManager from '../../../src/utils/theme-manager';
import { showActionMenu, type ActionMenuHandle, type ActionMenuItem } from '../../../src/ui/action-menu';
import { DEFAULT_SETTINGS, type SettingKey } from '../../../src/config/settings.generated';
import type { ViewerLayoutMode } from '../../../src/core/viewer/viewer-session-contract';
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
import { DocSwitcher, type SwitcherDocument, type SwitcherGroup } from './doc-switcher';
import {
  FileTree,
  type ContentSearchMatch,
  type ContentSearchResult,
  type DocumentBreadcrumb,
  type TreeFileItem,
  type TreeRootDescriptor,
  type TreeRootPage,
} from './file-tree';
import {
  createAntigravityRemarkBridge,
  type AntigravityRemarkBridge,
  type RemarkChange,
} from './remark-bridge';
import {
  createExportProgressRing,
  type ExportProgressController,
} from './export-progress';
import { applyHeadingAnchors } from './heading-anchors';
import {
  createAntigravityBookBridge,
  type AntigravityBookBridge,
  type DiscoveredBook,
} from './book-bridge';
import { renderRemarkDrafts, type RecoveredRemarkDraft } from './remark-drafts';
import type { RemarkAnnotation } from '../../../src/ui/remark-utils';

interface SavedExport { path: string; exportId: string }

interface NavHistoryEntry {
  id: string;
  uri: string;
  name: string;
  detail?: string;
  scrollLine: number;
}

interface AgentUpdatedDoc {
  id: string;
  name: string;
  uri: string;
  detail?: string;
  at: number;
  theme?: string;
  actionVerb?: 'updated' | 'opened';
}

interface OpaqueMatchCandidate {
  id: string;
  name: string;
  uri: string;
  root?: string;
  detail?: string;
}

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

const LAYOUT_ORDER: ViewerLayoutMode[] = ['normal', 'narrow', 'fullscreen'];
const LAYOUT_ICONS: Record<ViewerLayoutMode, string> = {
  normal: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="2"/><line x1="4" y1="9" x2="20" y2="9"/></svg>',
  narrow: '<svg viewBox="0 0 24 24"><rect x="7" y="4" width="10" height="16" rx="2"/><line x1="7" y1="9" x2="17" y2="9"/></svg>',
  fullscreen: '<svg viewBox="0 0 24 24"><rect x="2" y="4" width="20" height="16" rx="2"/><line x1="2" y1="9" x2="22" y2="9"/></svg>',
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
const { app, applyDocumentTheme, applyHostStyleVariables, callServerTool } = bootstrap;

let activeDoc: SwitcherDocument | null = null;
let viewContextId = '';
let activeDocContextId = '';
let activeFilename = '';
let activeOpaqueUri = '';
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
let exportProgress: ExportProgressController | null = null;
let exportMenuHandle: ActionMenuHandle | null = null;
let switcher: DocSwitcher | null = null;
let fileTree: FileTree | null = null;
let remarkBridge: AntigravityRemarkBridge | null = null;
let bookBridge: AntigravityBookBridge | null = null;
let bookDiscoverySeq = 0;
let drawerTabMode: 'files' | 'content' | 'book' = 'files';
let treeRoots: TreeRootDescriptor[] = [];
let treePages: Record<string, TreeRootPage> = {};
let monitorStarted = false;
let workbenchInitialized = false;
let canConverseGlobal = false;
let pathFormMode: 'file' | 'folder' = 'file';
let retryOpaqueMatchAfterFolder = false;
let fileRevision = 0;
let requestedOpaqueUri = '';
let opaqueAutoMatchInFlight = false;
let opaqueMatchSeq = 0;
let opaqueFallbackTimer: number | null = null;
let opaqueFallbackElapsed = false;
let tentativeOpaqueMatch: OpaqueMatchCandidate | null = null;
let scrollPersistTimer: number | null = null;
let treeWidthPersistTimer: number | null = null;
let lastAgentAt = Date.now();
let smartFollowEnabled = true;
let allowRemoteImages = false;
let remoteImageRenderSeq = 0;
let lastUserScrollAt = 0;
let suppressUserScrollDetectUntil = 0;
let currentLayoutMode: ViewerLayoutMode = 'normal';
let agentToastDoc: AgentUpdatedDoc | null = null;
let triggerSilentOpaqueMatchFn: ((name: string, resourceUri: string, content: string, seq?: number) => Promise<void>) | null = null;
let confirmOpaqueMatchFn: ((match: OpaqueMatchCandidate) => Promise<void>) | null = null;

const navHistory: NavHistoryEntry[] = [];
let navHistoryIndex = -1;
const MAX_NAV_HISTORY = 50;

const MAX_REMOTE_IMAGE_CACHE = 64;
const remoteImagesApprovedDocs = new Set<string>();
const remoteImagesDismissedDocs = new Set<string>();
const remoteImageDataCache = new Map<string, string>();
const remoteImageInFlight = new Map<string, Promise<string>>();
const remarkTargets = new Map<string, { contextId: string; docId: string }>();
let activeRemarkKey = '';
let activeOpaqueRemarkRevision = -1;
const ephemeralRemarks = new Map<string, RemarkAnnotation[]>();
const opaqueResultReady = new Set<string>();
const opaqueMatchDispatchedFor = new Set<string>();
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

async function appRpc<T = unknown>(type: string, payload: Record<string, unknown> = {}, overrideDocId?: string, contextId = viewContextId): Promise<T> {
  const docId = overrideDocId !== undefined ? overrideDocId : activeDoc?.id || '';
  const lane = type === 'WAIT_FOR_CHANGE' ? 'watch' : 'foreground';
  const res = await callServerTool(
    { name: 'docu_app_rpc', arguments: { type, docId, payload, contextId } },
    { timeout: 120_000 },
    lane,
  );
  if (res.isError) {
    const first = res.content?.[0];
    const text = first && 'text' in first && typeof first.text === 'string' ? first.text : 'App RPC failed';
    throw new Error(text);
  }
  const sc = res.structuredContent as { data?: T } | undefined;
  return (sc?.data as T);
}

async function saveRemarkChanges(docId: string, changes: RemarkChange[], recoverDrafts = false, contextId = viewContextId): Promise<void> {
  try {
    await appRpc('SAVE_REMARKS', { changes, recoverDrafts }, docId, contextId);
  } catch (error) {
    if (error instanceof Error && error.message.includes('Expected annotations array')) {
      throw new Error('Refresh the docu.md MCP server and retry saving your remarks in this view.');
    }
    throw error;
  }
}

interface LocalDiagramRenderer {
  render(input: unknown, themeConfig: RendererThemeConfig | null): Promise<unknown>;
}

type LocalChunkDiagramType = 'vega' | 'vega-lite' | 'dot' | 'echarts';

class McpRenderHost implements RenderHost {
  private latestThemeConfig: RendererThemeConfig | null = null;
  private serverThemeSynced = false;
  private mermaidLoader: Promise<void> | null = null;
  private mermaidRenderer: MermaidRenderer | null = null;
  private localMermaidDisabled = false;
  private localRenderers = new Map<LocalChunkDiagramType, LocalDiagramRenderer>();
  private localDisabledTypes = new Set<LocalChunkDiagramType>();

  async ensureReady(): Promise<void> {
    // Mermaid, Vega/Vega-Lite, Graphviz DOT, and ECharts render in-webview via lazy chunks;
    // any remaining diagram types (or CSP-blocked environments) fall back to the server worker lazily.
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

  private async getLocalChunkRenderer(renderType: LocalChunkDiagramType): Promise<LocalDiagramRenderer> {
    const existing = this.localRenderers.get(renderType);
    if (existing) return existing;
    const loadChunk = docuGlobals.__DOCU_LOAD_CHUNK__;
    if (!loadChunk) throw new Error('Chunk loader unavailable');

    let instance: LocalDiagramRenderer;
    if (renderType === 'vega' || renderType === 'vega-lite') {
      const mod = (await loadChunk('chunk-vega.js', 'vega')) as {
        VegaRenderer?: new (mode: 'vega' | 'vega-lite') => LocalDiagramRenderer;
      };
      if (typeof mod?.VegaRenderer !== 'function') {
        throw new Error('VegaRenderer unavailable after chunk load');
      }
      instance = new mod.VegaRenderer(renderType);
    } else if (renderType === 'dot') {
      const mod = (await loadChunk('chunk-dot.js', 'dot')) as {
        DotRenderer?: new () => LocalDiagramRenderer;
      };
      if (typeof mod?.DotRenderer !== 'function') {
        throw new Error('DotRenderer unavailable after chunk load');
      }
      instance = new mod.DotRenderer();
    } else {
      const mod = (await loadChunk('chunk-echarts.js', 'echarts')) as {
        EChartsRenderer?: new () => LocalDiagramRenderer;
        EchartsRenderer?: new () => LocalDiagramRenderer;
      };
      const Ctor = mod?.EChartsRenderer || mod?.EchartsRenderer;
      if (typeof Ctor !== 'function') {
        throw new Error('EChartsRenderer unavailable after chunk load');
      }
      instance = new Ctor();
    }

    this.localRenderers.set(renderType, instance);
    return instance;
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
        if (!this.mermaidRenderer) this.mermaidRenderer = new MermaidRenderer('strict');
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

    if (
      (renderType === 'vega' || renderType === 'vega-lite' || renderType === 'dot' || renderType === 'echarts')
      && !this.localDisabledTypes.has(renderType)
      && (renderType === 'dot' ? typeof p.input === 'string' : p.input !== undefined && p.input !== null)
    ) {
      let renderer: LocalDiagramRenderer | null = null;
      try {
        renderer = await this.getLocalChunkRenderer(renderType);
        const theme = (p.themeConfig as RendererThemeConfig | null | undefined) ?? this.latestThemeConfig;
        return (await renderer.render(p.input, theme)) as T;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const isEnvFailure = !renderer
          || /SecurityError|tainted|Content Security Policy|CSP|Wasm|WebAssembly|CompileError|LinkError|Failed to initialize feature chunk|unavailable after chunk load|Chunk loader unavailable|Canvas|getContext/i.test(msg);
        if (!isEnvFailure) throw error;
        this.localDisabledTypes.add(renderType);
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
  override resolvePath(relativePath: string): string {
    return relativePath;
  }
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

const translate = (key: string, subs?: string | string[]) => Localization.translate(key, subs);

let statusTimer: number | null = null;
let statusWrittenByViewer = false;

function clearStatus() {
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  statusEl.replaceChildren();
}

function showStatusText(
  text: string,
  dismissible = true,
  autoDismissMs?: number,
  action?: { label: string; onClick: () => void },
) {
  statusWrittenByViewer = true;
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  const nodes: HTMLElement[] = [];
  const span = document.createElement('span');
  span.textContent = text;
  nodes.push(span);
  if (action) {
    const actBtn = document.createElement('button');
    actBtn.type = 'button';
    actBtn.className = 'status-action';
    actBtn.textContent = action.label;
    actBtn.onclick = () => {
      clearStatus();
      action.onClick();
    };
    nodes.push(actBtn);
  }
  if (dismissible) {
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'status-dismiss';
    dismiss.textContent = '×';
    dismiss.ariaLabel = translate('close');
    dismiss.onclick = clearStatus;
    nodes.push(dismiss);
  }
  statusEl.replaceChildren(...nodes);
  if (dismissible && autoDismissMs && autoDismissMs > 0) {
    statusTimer = window.setTimeout(() => {
      statusTimer = null;
      statusEl.replaceChildren();
    }, autoDismissMs);
  }
}

function showSaved(result: SavedExport) {
  statusWrittenByViewer = true;
  if (statusTimer !== null) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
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

function showUnresolvedOpaqueImagesWarning() {
  const container = document.getElementById('markdown-content');
  if (!container) return;
  const unresolved = Array.from(container.querySelectorAll<HTMLImageElement>('img')).filter(img =>
    isRelativeUrl((img.getAttribute('src') || '').trim()),
  );
  if (unresolved.length > 0) {
    showStatusText(
      `Relative images (${unresolved.length}) cannot be loaded in opaque file view. Ask the agent to run docu_preview for full local asset support.`,
      true,
    );
  }
}

function bindRemarkDocument(doc: SwitcherDocument) {
  activeRemarkKey = JSON.stringify([activeDocContextId, doc.uri]);
  remarkTargets.set(activeRemarkKey, { contextId: activeDocContextId, docId: doc.id });
}

async function bindOpaqueRemarks(scopedKey: string, revision: number) {
  if (activeDoc || revision !== fileRevision || activeRemarkKey === scopedKey || !remarkBridge) return;
  const pending = await remarkBridge.flushOpaqueDrafts();
  if (activeDoc || revision !== fileRevision || pending.key !== activeRemarkKey) return;
  if (pending.annotations.length) {
    const merged = new Map((ephemeralRemarks.get(scopedKey) ?? []).map(note => [note.id, note]));
    for (const note of pending.annotations) merged.set(note.id, note);
    ephemeralRemarks.set(scopedKey, [...merged.values()]);
    ephemeralRemarks.delete(pending.key);
  }
  activeRemarkKey = scopedKey;
  await remarkBridge.onDocumentChanged();
}

function hideOpaqueConfirmBar() {
  const bar = element('opaque-confirm-bar');
  bar.hidden = true;
  bar.classList.remove('is-emphasized');
  bar.replaceChildren();
}

function showOpaqueConfirmBar(
  match: OpaqueMatchCandidate,
  opts?: { message?: string; emphasized?: boolean },
) {
  const bar = element('opaque-confirm-bar');
  bar.classList.toggle('is-emphasized', Boolean(opts?.emphasized));

  const label = uriToDisplayPath(match.uri);
  const text = document.createElement('span');
  text.className = 'opaque-confirm-text';
  text.textContent = opts?.message || `Matched ${label}`;
  text.title = uriToDisplayPath(match.uri);

  const actions = document.createElement('span');
  actions.className = 'opaque-confirm-actions';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.id = 'opaque-confirm-btn';
  confirmBtn.className = 'opaque-confirm-primary';
  confirmBtn.textContent = 'Confirm & Link';
  const revision = fileRevision;
  confirmBtn.onclick = () => {
    confirmBtn.disabled = true;
    void enqueue(async () => {
      try {
        if (revision === fileRevision && tentativeOpaqueMatch === match) await confirmOpaqueMatchFn?.(match);
      } finally { confirmBtn.disabled = false; }
    });
  };

  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.id = 'opaque-reject-btn';
  rejectBtn.className = 'opaque-confirm-secondary';
  rejectBtn.textContent = 'Not this file';
  rejectBtn.onclick = () => {
    tentativeOpaqueMatch = null;
    hideOpaqueConfirmBar();
    element('upgrade-workbench').hidden = false;
  };

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.id = 'opaque-dismiss-btn';
  dismissBtn.className = 'agent-toast-dismiss';
  dismissBtn.textContent = '×';
  dismissBtn.ariaLabel = translate('close') || 'Close';
  dismissBtn.onclick = () => {
    hideOpaqueConfirmBar();
    element('upgrade-workbench').hidden = false;
  };

  actions.append(confirmBtn, rejectBtn, dismissBtn);
  bar.replaceChildren(text, actions);
  bar.hidden = false;
}

function clearOpaqueFallbackTimer() {
  if (opaqueFallbackTimer !== null) {
    clearTimeout(opaqueFallbackTimer);
    opaqueFallbackTimer = null;
  }
}

async function resolveRelativeImages(expectedDocId: string) {
  const container = document.getElementById('markdown-content');
  if (!container) return;
  if (!expectedDocId) {
    if (opaqueAutoMatchInFlight || (MODE === 'file' && !opaqueFallbackElapsed)) return;
    showUnresolvedOpaqueImagesWarning();
    return;
  }
  const allImgs = Array.from(container.querySelectorAll<HTMLImageElement>('img'));
  const targets: Array<{ img: HTMLImageElement; rel: string; hash: string }> = [];
  for (const img of allImgs) {
    const rawSrc = (img.getAttribute('src') || '').trim();
    const parsed = parseDocuRel(rawSrc);
    if (parsed) {
      targets.push({ img, rel: parsed.rel, hash: parsed.hash });
    } else if (isRelativeUrl(rawSrc)) {
      const hashIdx = rawSrc.indexOf('#');
      targets.push({
        img,
        rel: relativeFilePath(rawSrc),
        hash: hashIdx >= 0 ? rawSrc.slice(hashIdx) : '',
      });
    }
  }
  await Promise.all(targets.map(async ({ img, rel, hash }) => {
    try {
      const b64 = await readLocalImage(rel, expectedDocId);
      const currentBackingId = activeDoc?.id || tentativeOpaqueMatch?.id || '';
      if (currentBackingId !== expectedDocId) return;
      const ext = rel.split('.').pop()?.toLowerCase() || '';
      const mime = IMAGE_MIME[ext] || 'application/octet-stream';
      img.src = `data:${mime};base64,${b64}${hash}`;
    } catch {
      const currentBackingId = activeDoc?.id || tentativeOpaqueMatch?.id || '';
      if (currentBackingId !== expectedDocId) return;
      img.removeAttribute('src');
      img.dataset.docuBroken = 'true';
    }
  }));
}

function currentRemoteDocKey(): string {
  return activeDoc?.uri || activeOpaqueUri || activeFilename || '';
}

function hideRemoteImagesBar() {
  element('remote-images-bar').hidden = true;
}

function showRemoteImagesBar(count: number) {
  element('remote-images-text').textContent = `External images blocked (${count})`;
  element('remote-images-bar').hidden = false;
}

function syncRemoteImagesToggleUi() {
  const toggle = element<HTMLButtonElement>('remote-images-toggle');
  const label = element('remote-images-toggle-label');
  const pill = element('remote-images-state');
  const on = allowRemoteImages;
  toggle.setAttribute('aria-pressed', on ? 'true' : 'false');
  toggle.setAttribute('aria-checked', on ? 'true' : 'false');
  label.textContent = on ? 'Remote Images: On' : 'Remote Images: Off';
  pill.textContent = on ? 'ON' : 'OFF';
}

function removeRemotePlaceholderPill(img: HTMLImageElement) {
  const next = img.nextElementSibling;
  if (next?.matches('.docu-remote-img-pill[data-docu-remote-pill="true"]')) {
    next.remove();
  }
}

function ensureRemotePlaceholderPill(img: HTMLImageElement, url: string) {
  const next = img.nextElementSibling;
  if (next?.matches('.docu-remote-img-pill[data-docu-remote-pill="true"]')) return;
  const pill = document.createElement('span');
  pill.className = 'docu-remote-img-pill';
  pill.dataset.docuRemotePill = 'true';
  const alt = (img.getAttribute('alt') || '').trim();
  let hostLabel = 'External image';
  try { hostLabel = new URL(url).hostname || hostLabel; } catch { /* fallback */ }
  pill.textContent = alt || hostLabel;
  pill.title = `External image blocked: ${url}`;
  img.insertAdjacentElement('afterend', pill);
}

function fetchRemoteImage(url: string): Promise<string> {
  const cached = remoteImageDataCache.get(url);
  if (cached) {
    remoteImageDataCache.delete(url);
    remoteImageDataCache.set(url, cached);
    return Promise.resolve(cached);
  }
  const existing = remoteImageInFlight.get(url);
  if (existing) return existing;

  const task = (async () => {
    const parts: string[] = [];
    let offset = 0;
    let revision: string | undefined;
    let mime = 'application/octet-stream';
    for (;;) {
      const chunk = await appRpc<{
        data: string;
        mime: string;
        nextOffset: number;
        size: number;
        revision: string;
      }>('FETCH_REMOTE_IMAGE_CHUNK', { url, offset, revision, userApproved: true }, '');
      if (chunk.mime) mime = chunk.mime;
      parts.push(chunk.data);
      if (chunk.nextOffset === chunk.size) break;
      if (chunk.nextOffset <= offset) throw new Error('Invalid remote image chunk');
      offset = chunk.nextOffset;
      revision = chunk.revision;
    }
    const dataUrl = `data:${mime};base64,${parts.join('')}`;
    if (remoteImageDataCache.size >= MAX_REMOTE_IMAGE_CACHE) {
      const oldest = remoteImageDataCache.keys().next().value;
      if (oldest !== undefined) remoteImageDataCache.delete(oldest);
    }
    remoteImageDataCache.set(url, dataUrl);
    return dataUrl;
  })().finally(() => {
    remoteImageInFlight.delete(url);
  });

  remoteImageInFlight.set(url, task);
  return task;
}

function processRemoteImages(): void {
  const seq = ++remoteImageRenderSeq;
  const expectedDocKey = currentRemoteDocKey();
  const container = document.getElementById('markdown-content');
  if (!container) {
    hideRemoteImagesBar();
    return;
  }

  const remoteImgs: Array<{ img: HTMLImageElement; url: string }> = [];
  for (const img of Array.from(container.querySelectorAll<HTMLImageElement>('img'))) {
    const existingRemote = img.dataset.docuRemoteSrc || '';
    const rawSrc = (img.getAttribute('src') || '').trim();
    const url = existingRemote || (/^https?:\/\//i.test(rawSrc) ? rawSrc : '');
    if (!url) continue;
    if (!img.dataset.docuRemoteSrc) img.dataset.docuRemoteSrc = url;
    if (!img.dataset.docuRemoteBlocked && rawSrc.startsWith('data:') && rawSrc !== BLANK_IMG) continue;
    remoteImgs.push({ img, url });
  }

  if (remoteImgs.length === 0) {
    hideRemoteImagesBar();
    return;
  }

  const approved = allowRemoteImages || (Boolean(expectedDocKey) && remoteImagesApprovedDocs.has(expectedDocKey));
  if (!approved) {
    let blockedHttpsCount = 0;
    for (const { img, url } of remoteImgs) {
      img.setAttribute('src', BLANK_IMG);
      img.dataset.docuRemoteBlocked = 'true';
      ensureRemotePlaceholderPill(img, url);
      if (/^https:\/\//i.test(url)) blockedHttpsCount++;
    }
    if (blockedHttpsCount > 0 && (!expectedDocKey || !remoteImagesDismissedDocs.has(expectedDocKey))) {
      showRemoteImagesBar(blockedHttpsCount);
    } else {
      hideRemoteImagesBar();
    }
    return;
  }

  hideRemoteImagesBar();
  const httpsTargets: Array<{ img: HTMLImageElement; url: string }> = [];
  for (const item of remoteImgs) {
    if (/^https:\/\//i.test(item.url)) {
      // Keep strict CSP clean while fetching over MCP RPC.
      if (/^https?:\/\//i.test((item.img.getAttribute('src') || '').trim())) {
        item.img.setAttribute('src', BLANK_IMG);
        item.img.dataset.docuRemoteBlocked = 'true';
        ensureRemotePlaceholderPill(item.img, item.url);
      }
      httpsTargets.push(item);
    } else {
      item.img.setAttribute('src', BLANK_IMG);
      item.img.dataset.docuRemoteBlocked = 'true';
      ensureRemotePlaceholderPill(item.img, item.url);
    }
  }

  void Promise.all(httpsTargets.map(async ({ img, url }) => {
    try {
      const dataUrl = await fetchRemoteImage(url);
      if (seq !== remoteImageRenderSeq || currentRemoteDocKey() !== expectedDocKey || !img.isConnected) return;
      removeRemotePlaceholderPill(img);
      delete img.dataset.docuRemoteBlocked;
      delete img.dataset.docuBroken;
      img.src = dataUrl;
    } catch {
      if (seq !== remoteImageRenderSeq || currentRemoteDocKey() !== expectedDocKey || !img.isConnected) return;
      img.setAttribute('src', BLANK_IMG);
      img.dataset.docuBroken = 'true';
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

function layoutModeTitle(mode: ViewerLayoutMode): string {
  if (mode === 'narrow') return translate('toolbar_layout_title_narrow') || 'Narrow layout';
  if (mode === 'fullscreen') return translate('toolbar_layout_title_fullscreen') || 'Fullscreen layout';
  return translate('toolbar_layout_title_normal') || 'Normal layout';
}

function syncLayoutButtonUi(mode: ViewerLayoutMode) {
  currentLayoutMode = mode;
  const btn = element<HTMLButtonElement>('layout-mode');
  const title = layoutModeTitle(mode);
  btn.dataset.layoutMode = mode;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.innerHTML = LAYOUT_ICONS[mode];
  for (const preset of LAYOUT_ORDER) {
    const pill = element<HTMLButtonElement>(`layout-preset-${preset}`);
    if (pill) {
      const active = preset === mode;
      pill.classList.toggle('is-active', active);
      pill.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
  }
}

function syncSourceButtonUi(enabled: boolean) {
  const btn = element<HTMLButtonElement>('source');
  btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
  btn.classList.toggle('is-active-toggle', enabled);
  const title = enabled
    ? (translate('contextMenu_viewAsMarkdown') || 'View as Markdown')
    : (translate('contextMenu_viewAsRaw') || 'View as Raw');
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

function syncRemarkButtonUi(active: boolean) {
  const btn = element<HTMLButtonElement>('remark');
  btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  btn.classList.toggle('is-active-toggle', active);
  const title = active
    ? (translate('remark_exit_mode') || 'Exit Remark Mode')
    : (translate('remark_mode') || 'Remark Mode');
  btn.title = title;
  btn.setAttribute('aria-label', title);
}

function syncSmartFollowUi() {
  const toggle = element<HTMLButtonElement>('smart-follow-toggle');
  const pill = element('smart-follow-state');
  toggle.setAttribute('aria-checked', smartFollowEnabled ? 'true' : 'false');
  pill.textContent = smartFollowEnabled ? 'ON' : 'OFF';
}

function applyCurrentHeadingAnchors() {
  const container = panelActions.getContentContainer() || document.getElementById('markdown-content');
  if (!container || panelActions.isSourceMode()) return;
  applyHeadingAnchors({
    container,
    getCopyTarget: slug => (activeDoc ? `${activeDoc.uri}#${slug}` : `#${slug}`),
    copyText: copyTextToClipboard,
    onCopyError: report,
    onCopied: target => showStatusText(`Copied link: ${target}`, true, 2500),
    translate,
  });
}

async function withCleanExportDom<T>(fn: () => Promise<T>): Promise<T> {
  const container = panelActions.getContentContainer() || document.getElementById('markdown-content');
  container?.querySelectorAll('[data-docu-ui="heading-anchor"], .docu-heading-anchor').forEach(el => el.remove());
  try {
    return await fn();
  } finally {
    applyCurrentHeadingAnchors();
  }
}

function setDrawerTabMode(mode: 'files' | 'content' | 'book') {
  drawerTabMode = mode;
  const filesTab = element<HTMLButtonElement>('drawer-mode-files');
  const contentTab = element<HTMLButtonElement>('drawer-mode-content');
  const bookTab = element<HTMLButtonElement>('drawer-mode-book');
  const header = element('drawer-header');
  const list = element('drawer-list');
  const bookPanel = element('drawer-book');

  const isBook = mode === 'book';
  const isFiles = mode === 'files';
  const isContent = mode === 'content';

  filesTab.classList.toggle('is-active', isFiles);
  filesTab.setAttribute('aria-selected', isFiles ? 'true' : 'false');
  contentTab.classList.toggle('is-active', isContent);
  contentTab.setAttribute('aria-selected', isContent ? 'true' : 'false');
  bookTab.classList.toggle('is-active', isBook);
  bookTab.setAttribute('aria-selected', isBook ? 'true' : 'false');

  header.hidden = isBook;
  list.hidden = isBook;
  bookPanel.hidden = !isBook;
}

async function refreshBookContext(doc: SwitcherDocument | null): Promise<void> {
  const seq = ++bookDiscoverySeq;
  if (!doc) {
    bookBridge?.setBook(null);
    return;
  }
  const targetId = doc.id;
  const targetUri = doc.uri;
  try {
    const discovered = await appRpc<DiscoveredBook | null>('DISCOVER_BOOK', {}, targetId);
    if (seq !== bookDiscoverySeq) return;
    if (!activeDoc || (activeDoc.id !== targetId && activeDoc.uri !== targetUri)) return;
    bookBridge?.setBook(discovered ?? null);
  } catch {
    if (seq !== bookDiscoverySeq) return;
    if (!activeDoc || (activeDoc.id !== targetId && activeDoc.uri !== targetUri)) return;
    bookBridge?.setBook(null);
  }
}

async function runSingleDocExport(format: 'docx' | 'html' | 'epub'): Promise<void> {
  exportProgress?.begin(true);
  updateButtons();
  try {
    if (format === 'docx') {
      await panelActions.docx();
    } else if (format === 'html') {
      await withCleanExportDom(() => panelActions.html());
    } else {
      await withCleanExportDom(() => panelActions.epub());
    }
  } finally {
    exportProgress?.restore();
    updateButtons();
  }
}

let bookDrawerRingActive = false;

async function runBookExport(format: 'docx' | 'epub' | 'pdf'): Promise<void> {
  if (!bookBridge?.hasBook()) return;
  bookDrawerRingActive = false;
  if (!exportProgress?.isActive()) exportProgress?.begin(true);
  updateButtons();
  try {
    await bookBridge.exportBook(format);
  } finally {
    bookDrawerRingActive = false;
    exportProgress?.restore();
    updateButtons();
  }
}

function openExportMenu(anchor: HTMLElement) {
  exportMenuHandle?.hide();
  closeMorePopover();
  switcher?.close();
  const labelFor = (key: string, fallback: string) => {
    const val = translate(key);
    return val && val !== key ? val : fallback;
  };
  const items: ActionMenuItem[] = [
    {
      label: labelFor('export_menu_export_docx', 'Export to DOCX'),
      onSelect: () => { void enqueue(() => runSingleDocExport('docx')); },
    },
    {
      label: labelFor('export_menu_export_epub', 'Export to EPUB'),
      onSelect: () => { void enqueue(() => runSingleDocExport('epub')); },
    },
    {
      label: labelFor('export_menu_export_html', 'Export to HTML'),
      onSelect: () => { void enqueue(() => runSingleDocExport('html')); },
    },
    {
      label: labelFor('export_menu_print_pdf', 'Print to PDF'),
      onSelect: handlePdfExportAsync,
    },
  ];
  if (bookBridge?.hasBook()) {
    items.push(
      { label: '', separator: true },
      {
        label: labelFor('book_export_docx', 'Export book to DOCX'),
        onSelect: () => { void enqueue(() => runBookExport('docx')); },
      },
      {
        label: labelFor('book_export_epub', 'Export book to EPUB'),
        onSelect: () => { void enqueue(() => runBookExport('epub')); },
      },
      {
        label: labelFor('book_export_pdf', 'Export book to PDF'),
        onSelect: () => { void enqueue(() => runBookExport('pdf')); },
      },
    );
  }
  exportMenuHandle = showActionMenu({
    anchor,
    items,
  });
}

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
  syncLayoutButtonUi(currentLayoutMode);
  syncSourceButtonUi(panelActions.isSourceMode());
  syncRemarkButtonUi(Boolean(remarkBridge?.isActive()));
  switcher?.updateLabels();
  fileTree?.render();
  remarkBridge?.applyLocale();
  bookBridge?.applyLocale();
}

function enqueue(action: () => Promise<void>) {
  queue = queue.then(action).catch(report);
  return queue;
}

const remarkDraftSection = document.createElement('section');
remarkDraftSection.className = 'remark-recovered-drafts';
let renderedDraftScope = '';

function currentRemarkScope(): string {
  return activeDoc && viewContextId && viewContextId === activeDocContextId ? viewContextId + '/' + activeDoc.id : '';
}
function clearInactiveDrafts() {
  if (renderedDraftScope && renderedDraftScope !== currentRemarkScope()) {
    renderedDraftScope = '';
    remarkDraftSection.replaceChildren();
  }
}

function updateButtons() {
  clearInactiveDrafts();
  const hasDoc = Boolean(activeDoc || activeFilename);
  element<HTMLButtonElement>('export').disabled = !hasDoc || Boolean(exportProgress?.isActive());
  element<HTMLButtonElement>('source').disabled = !hasDoc;
  element<HTMLButtonElement>('remark').disabled = !hasDoc;
  element<HTMLButtonElement>('copy-path').disabled = !activeDoc;
  element<HTMLButtonElement>('host-source').disabled = !activeDoc;
  element<HTMLButtonElement>('cite').disabled = !hasDoc;
  element<HTMLButtonElement>('ask').disabled = !hasDoc;
  element<HTMLButtonElement>('more-cite').disabled = !hasDoc;
  element<HTMLButtonElement>('more-ask').disabled = !hasDoc;
  syncHistoryButtons();
}

function syncHistoryButtons() {
  element<HTMLButtonElement>('nav-back').disabled = navHistoryIndex <= 0;
  element<HTMLButtonElement>('nav-forward').disabled = navHistoryIndex < 0 || navHistoryIndex >= navHistory.length - 1;
}

function recordCurrentScrollInHistory() {
  if (navHistoryIndex < 0 || !activeDoc) return;
  const current = navHistory[navHistoryIndex];
  if (current && current.uri === activeDoc.uri) {
    current.scrollLine = panelActions.getScrollLine();
  }
}

function pushNavHistory(doc: SwitcherDocument) {
  recordCurrentScrollInHistory();
  if (navHistoryIndex >= 0 && navHistory[navHistoryIndex]?.uri === doc.uri) {
    navHistory[navHistoryIndex] = {
      ...navHistory[navHistoryIndex],
      id: doc.id,
      name: doc.name,
      detail: doc.detail,
    };
    syncHistoryButtons();
    return;
  }
  navHistory.splice(navHistoryIndex + 1);
  navHistory.push({
    id: doc.id,
    uri: doc.uri,
    name: doc.name,
    detail: doc.detail,
    scrollLine: 0,
  });
  if (navHistory.length > MAX_NAV_HISTORY) {
    navHistory.shift();
  }
  navHistoryIndex = navHistory.length - 1;
  syncHistoryButtons();
}

async function navigateHistory(delta: -1 | 1) {
  const nextIndex = navHistoryIndex + delta;
  if (nextIndex < 0 || nextIndex >= navHistory.length) return;
  recordCurrentScrollInHistory();
  navHistoryIndex = nextIndex;
  syncHistoryButtons();
  const entry = navHistory[nextIndex];
  let resolved: SwitcherDocument | undefined =
    docs.find(d => d.uri === entry.uri || d.id === entry.id)
    || (() => {
      const hit = fileTree?.findFile(entry.uri) || fileTree?.findFile(entry.id);
      return hit ? { id: hit.id, name: hit.name, uri: hit.uri, detail: hit.detail } : undefined;
    })();
  if (!resolved) {
    try {
      resolved = await appRpc<SwitcherDocument>('OPEN_PATH', { path: entry.uri }, '');
    } catch {
      resolved = { id: entry.id, name: entry.name, uri: entry.uri, detail: entry.detail };
    }
  }
  await openAuxDoc(resolved, true, { scrollLine: entry.scrollLine, skipHistoryPush: true });
  clearStatus();
}

function hideAgentToast() {
  agentToastDoc = null;
  const toast = element('agent-toast');
  toast.hidden = true;
  toast.replaceChildren();
}

function showAgentToast(doc: AgentUpdatedDoc) {
  agentToastDoc = doc;
  const toast = element('agent-toast');
  const text = document.createElement('span');
  text.className = 'agent-toast-text';
  const verb = doc.actionVerb === 'opened' ? 'opened' : 'updated';
  text.textContent = `Agent ${verb} ${doc.name}`;
  text.title = doc.detail ? `${doc.name} — ${doc.detail}` : doc.name;

  const switchBtn = document.createElement('button');
  switchBtn.type = 'button';
  switchBtn.id = 'agent-toast-switch';
  switchBtn.className = 'agent-toast-action';
  switchBtn.textContent = 'Switch';
  switchBtn.onclick = () => {
    const target = agentToastDoc;
    hideAgentToast();
    if (!target) return;
    void enqueue(async () => {
      await openAgentDoc(target);
    });
  };

  const dismissBtn = document.createElement('button');
  dismissBtn.type = 'button';
  dismissBtn.id = 'agent-toast-dismiss';
  dismissBtn.className = 'agent-toast-dismiss';
  dismissBtn.textContent = '×';
  dismissBtn.ariaLabel = translate('close') || 'Close';
  dismissBtn.onclick = hideAgentToast;

  toast.replaceChildren(text, switchBtn, dismissBtn);
  toast.hidden = false;
}

function isUserBusyReading(): boolean {
  if (!activeDoc) return false;
  const recentlyScrolled = lastUserScrollAt > 0 && (Date.now() - lastUserScrollAt) < 5000;
  const wrapper = document.getElementById('markdown-wrapper');
  const scrolledDeep = Boolean((wrapper && wrapper.scrollTop > 120) || panelActions.getScrollLine() >= 15);
  const annotating = Boolean(remarkBridge?.isBusyAnnotating());
  const formOrSearchOpen = !element('path-form').hidden
    || !element('ask-form').hidden
    || panelActions.isSearchVisible();
  return recentlyScrolled || scrolledDeep || annotating || formOrSearchOpen;
}

async function openAgentDoc(target: AgentUpdatedDoc): Promise<SwitcherDocument> {
  if (target.theme && panelActions.getThemeId() !== target.theme) {
    await panelActions.theme(target.theme, false, false);
  }
  let doc: SwitcherDocument | undefined =
    docs.find(d => d.uri === target.uri || d.id === target.id)
    || (() => {
      const hit = fileTree?.findFile(target.uri) || fileTree?.findFile(target.id);
      return hit ? { id: hit.id, name: hit.name, uri: hit.uri, detail: hit.detail } : undefined;
    })();
  if (!doc) {
    doc = { id: target.id, name: target.name, uri: target.uri, detail: target.detail };
  }
  try {
    await openAuxDoc(doc, true);
  } catch {
    const reopened = await appRpc<SwitcherDocument>('OPEN_PATH', { path: target.uri }, '');
    await refreshAuxList(reopened.id, reopened.uri, target.theme);
    return reopened;
  }
  return doc;
}

function uriToDisplayPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  try {
    const u = new URL(uri);
    const decoded = decodeURIComponent(u.pathname);
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return uri;
  }
}

async function copyTextToClipboard(text: string): Promise<void> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
  } catch { /* fallback below */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try {
    if (!document.execCommand('copy')) throw new Error('Copy to clipboard failed.');
  } finally {
    ta.remove();
  }
}

function renderBreadcrumbs(crumb: DocumentBreadcrumb | null) {
  const locationEl = element('doc-location');
  const nav = element('breadcrumbs');
  if (!crumb || !activeDoc) {
    locationEl.classList.remove('has-crumbs');
    nav.replaceChildren();
    return;
  }
  const frag = document.createDocumentFragment();
  const appendSep = () => {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '/';
    sep.setAttribute('aria-hidden', 'true');
    frag.appendChild(sep);
  };
  const rootBtn = document.createElement('button');
  rootBtn.type = 'button';
  rootBtn.className = 'crumb-btn';
  rootBtn.textContent = crumb.rootLabel;
  rootBtn.title = crumb.rootLabel;
  rootBtn.onclick = () => {
    setWorkbenchDrawerOpen(true, false);
    if (drawerTabMode === 'book') setDrawerTabMode('files');
    fileTree?.revealFolder(crumb.rootId, '');
  };
  frag.appendChild(rootBtn);
  for (const seg of crumb.segments) {
    appendSep();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'crumb-btn';
    btn.textContent = seg.label;
    btn.title = seg.folderKey;
    btn.onclick = () => {
      setWorkbenchDrawerOpen(true, false);
      if (drawerTabMode === 'book') setDrawerTabMode('files');
      fileTree?.revealFolder(seg.rootId, seg.folderKey);
    };
    frag.appendChild(btn);
  }
  appendSep();
  const fileBtn = document.createElement('button');
  fileBtn.type = 'button';
  fileBtn.className = 'crumb-file-trigger';
  fileBtn.setAttribute('aria-haspopup', 'listbox');
  fileBtn.title = `${uriToDisplayPath(crumb.uri)} (⌘K / Ctrl+K)`;
  const fileName = document.createElement('span');
  fileName.className = 'crumb-file-name';
  fileName.textContent = crumb.fileName;
  const caret = document.createElement('span');
  caret.className = 'crumb-file-caret';
  caret.textContent = '▾';
  caret.setAttribute('aria-hidden', 'true');
  fileBtn.append(fileName, caret);
  fileBtn.onclick = event => {
    event.stopPropagation();
    closeMorePopover();
    switcher?.toggle();
  };
  frag.appendChild(fileBtn);
  nav.replaceChildren(frag);
  locationEl.classList.add('has-crumbs');
}

function closeMorePopover() {
  const popover = element('more-popover');
  const btn = element<HTMLButtonElement>('more-btn');
  if (!popover.hidden) {
    popover.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
  }
}

function setWorkbenchDrawerOpen(open: boolean, persist = true) {
  const drawer = element('doc-drawer');
  const resizer = element('drawer-resizer');
  const toggle = element<HTMLButtonElement>('drawer-toggle');
  drawer.hidden = !open;
  resizer.hidden = !open;
  toggle.setAttribute('aria-pressed', open ? 'true' : 'false');
  if (persist) {
    const key = canConverseGlobal ? 'docu_drawer_open_side' : 'docu_drawer_open_global';
    void platform.storage.set({ [key]: open }).catch(() => {});
  }
}

function persistScrollPositionsSoon() {
  if (scrollPersistTimer !== null) clearTimeout(scrollPersistTimer);
  scrollPersistTimer = window.setTimeout(() => {
    scrollPersistTimer = null;
    const entries = [...positions.entries()]
      .filter(([, v]) => typeof v.scrollLine === 'number' && v.scrollLine > 0)
      .slice(-100);
    const map = Object.fromEntries(entries.map(([k, v]) => [k, v.scrollLine!]));
    void platform.storage.set({ docu_scroll_positions: map }).catch(() => {});
  }, 300);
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
  requestedOpaqueUri = uri;
  ++opaqueMatchSeq;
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
    else enqueue(async () => {
      if (fileRevision === revision) await renderOpaqueFile(name, uri, content);
    });
  } catch (error) {
    if (fileRevision !== revision) return;
    report(error);
  }
}

function saveCurrentScrollPosition(persist = true) {
  if (!activeDoc) return;
  const line = panelActions.getScrollLine();
  if (line > 0) {
    positions.set(activeDoc.uri, { ...positions.get(activeDoc.uri), scrollLine: line });
    if (persist) persistScrollPositionsSoon();
  }
  recordCurrentScrollInHistory();
}

async function openAuxDoc(
  doc: SwitcherDocument,
  open: boolean,
  opts?: { forceRender?: boolean; scrollLine?: number; skipHistoryPush?: boolean; target1BasedLine?: number; rebindOpaque?: boolean },
) {
  if (open && activeDoc && activeDoc.uri !== doc.uri) {
    saveCurrentScrollPosition(true);
  }
  const docId = doc.id;
  const contextId = viewContextId;
  const skeleton = element('doc-loading-skeleton');
  let skeletonTimer: number | null = null;
  if (open) {
    skeletonTimer = window.setTimeout(() => { skeleton.hidden = false; }, 150);
  }
  let data: { id: string; rev: string; content: string };
  try {
    data = await appRpc<{ id: string; rev: string; content: string }>('READ_DOC', { open }, docId, contextId);
  } finally {
    if (skeletonTimer !== null) clearTimeout(skeletonTimer);
    skeleton.hidden = true;
  }
  if (contextId !== viewContextId) return;
  if (open && !opts?.skipHistoryPush) {
    pushNavHistory(doc);
  }
  activeDoc = doc;
  activeOpaqueUri = '';
  tentativeOpaqueMatch = null;
  hideOpaqueConfirmBar();
  activeDocContextId = contextId;
  bindRemarkDocument(doc);
  activeFilename = doc.name;
  activeContent = data.content;
  activeRev = data.rev;
  if (agentToastDoc && (agentToastDoc.uri === doc.uri || agentToastDoc.id === doc.id)) {
    hideAgentToast();
  }
  switcher?.setActive(docId);
  const crumb = fileTree?.setActive(doc.uri, docId, true) ?? null;
  renderBreadcrumbs(crumb);
  updateButtons();

  const resolvedScrollLine = opts?.target1BasedLine !== undefined
    ? Math.max(0, opts.target1BasedLine - 1)
    : opts?.scrollLine !== undefined
      ? opts.scrollLine
      : open
        ? positions.get(doc.uri)?.scrollLine
        : undefined;

  const args = {
    content: data.content,
    documentKey: doc.uri,
    filename: activeFilename,
    documentBaseUri: '.',
    ...(resolvedScrollLine !== undefined && resolvedScrollLine > 0 ? { scrollLine: resolvedScrollLine } : {}),
    ...(opts?.forceRender ? { forceRender: true } : {}),
  };
  suppressUserScrollDetectUntil = Date.now() + 350;
  if (open) {
    if (opts?.rebindOpaque) await panelActions.update(args);
    else await panelActions.open(args);
    if (resolvedScrollLine === 0 && !opts?.rebindOpaque) {
      const wrapper = document.getElementById('markdown-wrapper');
      if (wrapper) wrapper.scrollTop = 0;
    }
    if (opts?.target1BasedLine !== undefined) {
      panelActions.scrollToLine(opts.target1BasedLine);
    }
    void refreshBookContext(doc);
  } else {
    await panelActions.update(args);
    if (activeFilename.toLowerCase() === 'summary.md') {
      void refreshBookContext(doc);
    }
  }
}

function flattenTreeToDocs(roots: TreeRootDescriptor[], pages: Record<string, TreeRootPage>): SwitcherDocument[] {
  const seen = new Set<string>();
  const flat: SwitcherDocument[] = [];
  for (const r of roots) {
    const page = pages[r.id];
    if (!page) continue;
    for (const f of page.files) {
      if (seen.has(f.uri)) continue;
      seen.add(f.uri);
      const relDir = f.rel.includes('/') ? f.rel.slice(0, f.rel.lastIndexOf('/')) : '';
      const detail = page.kind === 'recent'
        ? (f.detail || '')
        : page.kind === 'artifact'
          ? relDir
          : (relDir ? `${page.label}/${relDir}` : page.label);
      flat.push({ id: f.id, name: f.name, uri: f.uri, detail, group: page.kind });
    }
  }
  return flat;
}

async function selectAuxDoc(id: string) {
  if (id === activeDoc?.id) return;
  const doc = docs.find(d => d.id === id)
    || (() => {
      const hit = fileTree?.findFile(id);
      return hit ? { id: hit.id, name: hit.name, uri: hit.uri, detail: hit.detail } : undefined;
    })();
  if (!doc) {
    await refreshAuxList(id);
    return;
  }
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

interface WorkbenchTreeResult {
  roots: TreeRootDescriptor[];
  pages: Record<string, TreeRootPage>;
  watchId?: string;
}

async function applyAuxListing(
  result: AuxListingResult,
  preferDocId?: string,
  preferDocUri?: string,
  themeId?: string,
  opts?: { checkActiveRev?: boolean; tree?: WorkbenchTreeResult },
) {
  if (opts?.tree) {
    treeRoots = opts.tree.roots;
    treePages = { ...opts.tree.pages };
    fileTree?.setRootsAndPages(treeRoots, treePages);
  }
  docs = result.docs;
  workspaces = result.workspaces;
  watchDirs = result.watchDirs;
  watchId = result.watchId;

  let target = (preferDocId ? docs.find(d => d.id === preferDocId) : undefined)
    || (preferDocUri ? docs.find(d => d.uri === preferDocUri) : undefined);

  // Cold-start / trajectory replay fallback: re-register the original document URI if its ephemeral ID rotated.
  if (!target && preferDocUri) {
    try {
      const reopened = await appRpc<SwitcherDocument>('OPEN_PATH', { path: preferDocUri }, '');
      const reloaded = await fetchWorkbenchState();
      treeRoots = reloaded.tree.roots;
      treePages = reloaded.tree.pages;
      fileTree?.setRootsAndPages(treeRoots, treePages);
      docs = reloaded.listing.docs;
      workspaces = reloaded.listing.workspaces;
      watchDirs = reloaded.listing.watchDirs;
      watchId = reloaded.listing.watchId;
      target = docs.find(d => d.id === reopened.id) || docs.find(d => d.uri === reopened.uri) || reopened;
    } catch {
      // File may have been moved or deleted since the historical conversation.
    }
  }

  target = target || await findActiveDocument() || docs[0];
  switcher?.setState(docs, target?.id || '', watchDirs, workspaces);
  if (target) {
    const isSameDoc = Boolean(activeDoc && activeDocContextId === viewContextId
      && (target.id === activeDoc.id || target.uri === activeDoc.uri));
    const themeChanged = Boolean(themeId && panelActions.getThemeId() !== themeId);
    if (!isSameDoc) {
      // Apply requested per-preview theme BEFORE opening so the document only renders once.
      if (themeChanged && themeId) await panelActions.theme(themeId, false, false);
      clearStatus();
      await openAuxDoc(target, true, { forceRender: Boolean(activeDoc && activeDocContextId !== viewContextId) });
    } else {
      // Same document (e.g., agent re-previewed after edit, or server restarted and rotated docId).
      // Update in place without clearing the DOM or resetting scroll position.
      activeDoc = target;
      bindRemarkDocument(target);
      switcher?.setActive(target.id);
      const crumb = fileTree?.setActive(target.uri, target.id, true) ?? null;
      renderBreadcrumbs(crumb);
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
    void refreshBookContext(null);
    renderBreadcrumbs(null);
    updateButtons();
    showStatusText(translate('no_file_opened'), false);
  }
}

interface WorkbenchRoots {
  roots: TreeRootDescriptor[];
  workspaces: string[];
  watchDirs: string[];
  watchId?: string;
  agentActivityAt?: number;
}

async function readRootPages(root: string, listingId: string) {
  // A membership refresh should retain the pages the user has already opened.
  const count = Math.max(500, treePages[root]?.files.length ?? 0);
  const request = (limit: number, cursor?: string) =>
    appRpc<TreeRootPage>('LIST_TREE', { root, limit, cursor, watchId: listingId }, '');
  let page = await request(Math.min(5000, count));
  const files = [...page.files];
  while (page.cursor && files.length < count) {
    page = await request(Math.min(5000, count - files.length), page.cursor);
    for (const file of page.files) files.push(file);
  }
  return { ...page, files };
}

async function findActiveDocument() {
  if (!activeDoc) return undefined;
  const current = activeDoc;
  const found = docs.find(d => d.id === current.id || d.uri === current.uri);
  if (found || activeDocContextId !== viewContextId || !Object.values(treePages).some(page => page.truncated)) return found;
  const { rev } = await appRpc<{ rev: string | null }>('CHECK_REV', {}, current.id);
  return rev ? current : undefined;
}

async function fetchWorkbenchState(initialRoots?: WorkbenchRoots): Promise<{ listing: AuxListingResult; tree: WorkbenchTreeResult }> {
  const rootRes = initialRoots ?? await appRpc<WorkbenchRoots>('LIST_ROOTS', { watch: true, watchId }, '');
  if (!watchId && typeof rootRes.agentActivityAt === 'number' && Number.isFinite(rootRes.agentActivityAt)) {
    lastAgentAt = Math.max(lastAgentAt, rootRes.agentActivityAt);
  }
  const nextWatchId = rootRes.watchId || watchId;
  const pagesList = await Promise.all(
    rootRes.roots.map(r => readRootPages(r.id, nextWatchId)),
  );
  const pages: Record<string, TreeRootPage> = {};
  for (const p of pagesList) pages[p.root] = p;
  const flatDocs = flattenTreeToDocs(rootRes.roots, pages);
  return {
    listing: { docs: flatDocs, workspaces: rootRes.workspaces, watchDirs: rootRes.watchDirs, watchId: nextWatchId },
    tree: { roots: rootRes.roots, pages, watchId: nextWatchId },
  };
}

async function refreshSingleRoots(rootIds: string[]) {
  const known = rootIds.filter(id => treeRoots.some(r => r.id === id));
  if (!known.length) {
    await refreshAuxList();
    return;
  }
  const updatedPages = await Promise.all(
    known.map(root => readRootPages(root, watchId)),
  );
  for (const page of updatedPages) {
    treePages[page.root] = page;
    fileTree?.updateRootPage(page, false);
  }
  docs = flattenTreeToDocs(treeRoots, treePages);
  const activeStillExists = await findActiveDocument();
  switcher?.setState(docs, activeStillExists?.id || docs[0]?.id || '', watchDirs, workspaces);

  if (activeDoc && !activeStillExists) {
    // Active file was deleted or renamed away: switch to next doc or clear empty view.
    const next = docs[0];
    if (next) {
      clearStatus();
      await openAuxDoc(next, true);
    } else {
      await panelActions.open({ filename: '', content: '' });
      activeDoc = null;
      activeFilename = '';
      activeContent = '';
      activeRev = '';
      void refreshBookContext(null);
      renderBreadcrumbs(null);
      updateButtons();
      showStatusText(translate('no_file_opened'), false);
    }
  } else if (!activeDoc && docs[0]) {
    clearStatus();
    await openAuxDoc(docs[0], true);
  } else if (activeStillExists) {
    activeDoc = activeStillExists;
    const crumb = fileTree?.setActive(activeStillExists.uri, activeStillExists.id, false) ?? null;
    renderBreadcrumbs(crumb);
  }
}

async function refreshAuxList(
  preferDocId?: string,
  preferDocUri?: string,
  themeId?: string,
  opts?: { checkActiveRev?: boolean },
) {
  const { listing, tree } = await fetchWorkbenchState();
  await applyAuxListing(listing, preferDocId, preferDocUri, themeId, { ...opts, tree });
}

async function refreshWorkbenchKeepingActiveDoc() {
  const { listing, tree } = await fetchWorkbenchState();
  treeRoots = tree.roots;
  treePages = { ...tree.pages };
  fileTree?.setRootsAndPages(treeRoots, treePages);
  docs = listing.docs;
  workspaces = listing.workspaces;
  watchDirs = listing.watchDirs;
  watchId = listing.watchId;
  const activeStill = await findActiveDocument();
  if (activeStill) {
    activeDoc = activeStill;
    bindRemarkDocument(activeStill);
    switcher?.setState(docs, activeStill.id, watchDirs, workspaces);
    const crumb = fileTree?.setActive(activeStill.uri, activeStill.id, false) ?? null;
    renderBreadcrumbs(crumb);
  } else {
    switcher?.setState(docs, activeDoc?.id || '', watchDirs, workspaces);
  }
}

async function renderOpaqueFile(name: string, resourceUri: string, content: string) {
  const matchSeq = ++opaqueMatchSeq;
  clearOpaqueFallbackTimer();
  opaqueFallbackElapsed = false;
  opaqueAutoMatchInFlight = false;
  tentativeOpaqueMatch = null;
  hideOpaqueConfirmBar();
  activeDoc = null;
  void refreshBookContext(null);
  activeOpaqueUri = resourceUri || '';
  const previousRemarkKey = activeRemarkKey;
  activeOpaqueRemarkRevision = fileRevision;
  const scopedKey = JSON.stringify(['opaque', viewContextId, resourceUri || name]);
  activeRemarkKey = opaqueResultReady.has(resourceUri)
    ? scopedKey
    : JSON.stringify(['pending-file', fileRevision]);
  activeFilename = name || 'document.md';
  activeContent = content;
  activeRev = '';
  element('file-title').textContent = activeFilename;
  element('file-title').title = activeFilename;
  if (!workbenchInitialized) {
    element('file-title').hidden = false;
    element('upgrade-workbench').hidden = true;
    element('upgrade-picker').hidden = true;
  }
  clearStatus();
  updateButtons();
  suppressUserScrollDetectUntil = Date.now() + 350;
  await panelActions.open({
    content, documentKey: resourceUri || activeFilename, filename: activeFilename,
    forceRender: previousRemarkKey !== activeRemarkKey,
  });

  // Wait for docu_file_viewer's authoritative onToolResult (carrying _meta['docu-md/contextId'])
  // before running MATCH_OPAQUE_FILE so conversation Artifacts are never missed or mis-bound!
  if (resourceUri && opaqueResultReady.has(resourceUri) && !opaqueMatchDispatchedFor.has(resourceUri)) {
    opaqueMatchDispatchedFor.add(resourceUri);
    if (triggerSilentOpaqueMatchFn) {
      void triggerSilentOpaqueMatchFn(activeFilename, activeOpaqueUri, activeContent, matchSeq);
    }
  } else if (!activeDoc) {
    opaqueFallbackTimer = window.setTimeout(() => {
      opaqueFallbackTimer = null;
      if (matchSeq !== opaqueMatchSeq || activeDoc !== null || tentativeOpaqueMatch !== null || opaqueAutoMatchInFlight) return;
      opaqueFallbackElapsed = true;
      element('upgrade-workbench').hidden = false;
      showUnresolvedOpaqueImagesWarning();
    }, 1200);
  }
}

function handlePdfExportAsync() {
  if (pdfInFlight) return;
  const targetDocId = activeDoc?.id || '';
  const targetFilename = activeFilename || 'document.md';
  const targetContent = activeContent;
  pdfInFlight = true;
  exportProgress?.begin(true);
  updateButtons();
  showStatusText(`${translate('export_menu_print_pdf')}…`, false);
  const payload = targetDocId ? {} : { filename: targetFilename, content: targetContent };
  void appRpc<SavedExport>('EXPORT_PDF', { ...payload, theme: panelActions.getThemeId() }, targetDocId)
    .then(showSaved)
    .catch(report)
    .finally(() => {
      pdfInFlight = false;
      exportProgress?.restore();
      updateButtons();
    });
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
  const moreResetBtn = element<HTMLButtonElement>('more-zoom-reset');
  const applyZoom = (next: number, persist = true) => {
    currentZoom = Math.min(180, Math.max(70, next));
    panelActions.zoom(currentZoom);
    const label = `${currentZoom}%`;
    resetBtn.textContent = label;
    moreResetBtn.textContent = label;
    if (persist) {
      void platform.storage.set({ docu_viewer_zoom: currentZoom }).catch(() => {});
    }
  };
  if (currentZoom !== 100) applyZoom(currentZoom, false);
  element('zoom-out').onclick = () => applyZoom(currentZoom - 10);
  element('zoom-in').onclick = () => applyZoom(currentZoom + 10);
  resetBtn.onclick = () => applyZoom(100);
  element('more-zoom-out').onclick = () => applyZoom(currentZoom - 10);
  element('more-zoom-in').onclick = () => applyZoom(currentZoom + 10);
  moreResetBtn.onclick = () => applyZoom(100);
}

// Attach live handlers to the bootstrap bridge and replay any buffered notifications.
bootstrap.attachHandlers({
  onHostContextChanged: ctx => applyHostContext(ctx),
  onToolInput: params => {
    const file = (params?.arguments as { file?: { name?: string; resourceUri?: string } } | undefined)?.file;
    if (MODE === 'file' && file?.resourceUri) {
      opaqueResultReady.delete(file.resourceUri);
      opaqueMatchDispatchedFor.delete(file.resourceUri);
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
      userRequested?: boolean;
    } | undefined;
    if (!sc) return;
    if (MODE === 'file' && sc.file?.resourceUri) {
      const uri = sc.file.resourceUri;
      const hadInput = inputsAwaitingResult.delete(uri);
      if (hadInput && uri !== requestedOpaqueUri) return;
      const contextId = result._meta?.['docu-md/contextId'];
      viewContextId = typeof contextId === 'string' ? contextId : '';
      clearOpaqueFallbackTimer();
      opaqueResultReady.add(uri);
      if (hadInput && !activeDoc && activeOpaqueUri === uri && activeOpaqueRemarkRevision === fileRevision) {
        // Keep edits made before the host supplied this file's conversation metadata.
        const scopedKey = JSON.stringify(['opaque', viewContextId, uri]);
        const revision = fileRevision;
        void enqueue(() => bindOpaqueRemarks(scopedKey, revision));
      }
      if (!hadInput) {
        void loadOpaqueFile(sc.file);
      } else if (
        initialized
        && !activeDoc
        && activeOpaqueUri === uri
        && activeFilename
        && !opaqueMatchDispatchedFor.has(uri)
        && triggerSilentOpaqueMatchFn
      ) {
        // Authoritative docu_file_viewer result (with contextId) arrived after initial onToolInput paint:
        // now run MATCH_OPAQUE_FILE once with the true session context!
        opaqueMatchDispatchedFor.add(uri);
        void triggerSilentOpaqueMatchFn(activeFilename, activeOpaqueUri, activeContent);
      }
      return;
    }
    if (MODE === 'aux_pane') {
      const contextId = result._meta?.['docu-md/contextId'];
      const nextContext = typeof contextId === 'string' ? contextId : '';
      const nextDocId = sc.doc?.id;
      const nextDocUri = sc.doc?.uri;
      const nextDocName = sc.doc?.name || (nextDocUri ? uriToDisplayPath(nextDocUri).split(/[\\/]/).pop() || 'document.md' : '');
      if (!initialized) {
        viewContextId = nextContext;
        pendingInitPayload = { mode: 'aux_pane', docId: nextDocId, docUri: nextDocUri, theme: sc.theme };
      } else {
        enqueue(async () => {
          if (viewContextId !== nextContext) {
            watchId = '';
            lastAgentAt = 0;
            navHistory.length = 0;
            navHistoryIndex = -1;
            syncHistoryButtons();
            hideAgentToast();
          }
          viewContextId = nextContext;
          clearInactiveDrafts();
          const isDifferentDoc = Boolean(
            activeDoc
            && nextDocUri
            && nextDocUri !== activeDoc.uri
            && nextDocId !== activeDoc.id,
          );
          if (isDifferentDoc && activeDocContextId === nextContext && !sc.userRequested
            && (!smartFollowEnabled || isUserBusyReading())) {
            // Respect reading/annotating lock on Agent docu_preview calls: refresh tree without yanking the user away.
            await refreshWorkbenchKeepingActiveDoc();
            showAgentToast({
              id: nextDocId || '',
              uri: nextDocUri!,
              name: nextDocName || 'document.md',
              at: Date.now(),
              theme: sc.theme,
              actionVerb: 'opened',
            });
            return;
          }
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
  canConverseGlobal = canConverse;

  // BOOT carries settings and root descriptors. File pages are fetched after the initial preview.
  const bootInitSnapshot = pendingInitPayload;
  let bootWorkbench: (WorkbenchRoots & { doc: SwitcherDocument | null }) | undefined;
  try {
    const bootRes = await appRpc<{
      storage?: Record<string, unknown>;
      assets?: Record<string, string>;
      effectiveTheme?: string;
      workbench?: typeof bootWorkbench;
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
    for (const k of [
      'markdownViewerSettings', 'selectedTheme', 'docu_viewer_zoom',
      'docu_drawer_open', 'docu_drawer_open_global', 'docu_drawer_open_side',
      'docu_tree_width', 'docu_tree_expanded', 'docu_scroll_positions',
      'docu_allow_remote_images',
    ]) {
      bootStorageKeys.add(k);
    }
    allowRemoteImages = bootStorage.docu_allow_remote_images === true;
    const savedScrolls = bootStorage.docu_scroll_positions;
    if (savedScrolls && typeof savedScrolls === 'object' && !Array.isArray(savedScrolls)) {
      for (const [uri, line] of Object.entries(savedScrolls as Record<string, unknown>)) {
        if (typeof line === 'number' && line > 0) positions.set(uri, { scrollLine: line });
      }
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
    bootWorkbench = bootRes.workbench;
    if (typeof bootWorkbench?.agentActivityAt === 'number' && Number.isFinite(bootWorkbench.agentActivityAt)) {
      lastAgentAt = bootWorkbench.agentActivityAt;
    }
  } catch {
    // Older server without BOOT support: fall back gracefully to individual RPCs.
  }

  // Fetch UI reading preferences not covered by BOOT storage keys.
  const uiPrefs = await platform.storage
    .get(['docu_layout_mode', 'docu_smart_follow', 'docu_toc_open'])
    .catch(() => ({} as Record<string, unknown>));
  const savedLayout = uiPrefs.docu_layout_mode;
  const initialLayoutMode: ViewerLayoutMode = savedLayout === 'narrow' || savedLayout === 'fullscreen'
    ? savedLayout
    : 'normal';
  smartFollowEnabled = uiPrefs.docu_smart_follow !== false;
  const savedTocOpen = uiPrefs.docu_toc_open === true;

  const settings = await platform.settings.getAll();
  window.VSCODE_CONFIG = { ...settings, locale: settings.preferredLocale };
  window.VSCODE_WEBVIEW_BASE_URI = '';
  window.VSCODE_NONCE = '';

  let persistTocOnChange = false;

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
      } else if (type === 'EXPORT_PROGRESS') {
        if (p.total && p.total > 0 && p.phase !== 'complete') {
          const completed = p.completed ?? 0;
          exportProgress?.update(completed, p.total);
          if (completed < p.total) {
            const fmt = (p.format || '').toUpperCase();
            showStatusText(`${fmt} ${completed}/${p.total}…`, false);
          }
        }
      } else if (type.endsWith('_RESULT')) {
        if (type === 'EXPORT_DOCX_RESULT' || type === 'EXPORT_HTML_RESULT' || type === 'EXPORT_EPUB_RESULT') {
          exportProgress?.restore();
          updateButtons();
        }
        if (!p.success) report(p.error);
      } else if (type === 'OPEN_RELATIVE_FILE') {
        if (activeDoc) {
          enqueue(async () => {
            const doc = await appRpc<SwitcherDocument>('OPEN_RELATIVE', { path: relativeFilePath(p.path) });
            await refreshAuxList(doc.id, doc.uri);
            if (p.fragment) panelActions.scrollToHeading(p.fragment);
          });
        } else if (tentativeOpaqueMatch) {
          showOpaqueConfirmBar(tentativeOpaqueMatch, {
            message: `Confirm & Link ${uriToDisplayPath(tentativeOpaqueMatch.uri)} to open relative links`,
            emphasized: true,
          });
          document.getElementById('opaque-confirm-btn')?.focus();
        }
      }
    },
  }, {
    init: () => platform.cache.init(),
    afterDocumentRender: async () => {
      await resolveRelativeImages(activeDoc?.id || '');
      processRemoteImages();
      await remarkBridge?.onDocumentChanged();
      applyCurrentHeadingAnchors();
    },
    onDownload: file => {
      void appRpc<SavedExport>('DOWNLOAD_FILE', file as unknown as Record<string, unknown>).then(showSaved).catch(report);
    },
    deferSettingsWarmup: true,
    initialThemeId: pendingInitPayload?.mode === 'aux_pane' ? pendingInitPayload.theme : undefined,
    tocContainer: element('toc-sidebar'),
    tocDockBreakpoint: 1080,
    onTocVisibilityChange: (visible, docked) => {
      const tocBtn = element<HTMLButtonElement>('toc');
      tocBtn.setAttribute('aria-pressed', visible ? 'true' : 'false');
      tocBtn.classList.toggle('is-active-toggle', visible);
      if (persistTocOnChange && docked) {
        void platform.storage.set({ docu_toc_open: visible }).catch(() => {});
      }
    },
    onSourceModeChange: enabled => {
      syncSourceButtonUi(enabled);
      if (enabled && remarkBridge?.isActive()) {
        remarkBridge.exit();
      }
      if (!enabled) {
        applyCurrentHeadingAnchors();
      }
    },
    onLayoutModeChange: mode => {
      syncLayoutButtonUi(mode);
    },
  });

  // Apply persisted layout preset and docked TOC preference.
  panelActions.setLayoutMode(initialLayoutMode);
  if (savedTocOpen && window.innerWidth >= 1080) {
    panelActions.setTocVisible(true);
  }
  persistTocOnChange = true;
  syncSmartFollowUi();
  syncRemoteImagesToggleUi();

  exportProgress = createExportProgressRing(element<HTMLButtonElement>('export'));

  // Initialize GitBook SUMMARY.md navigation & whole-book export bridge.
  bookBridge = createAntigravityBookBridge({
    panelContainer: element('drawer-book'),
    navFooterContainer: element('book-nav-footer'),
    platform,
    getThemeId: () => panelActions.getThemeId(),
    translate,
    readBookFile: (summaryId, relPath, binary) => {
      const clean = relativeFilePath(relPath);
      if (binary) return readLocalImage(clean, summaryId);
      return appRpc<string>('READ_LOCAL_FILE', { path: clean }, summaryId);
    },
    onNavigateChapter: async (summaryId, relPath) => {
      const hashIdx = relPath.indexOf('#');
      const fragment = hashIdx >= 0 ? relPath.slice(hashIdx + 1) : '';
      const cleanPath = relativeFilePath(relPath);
      if (window.innerWidth < 720) setWorkbenchDrawerOpen(false, false);
      await enqueue(async () => {
        const doc = await appRpc<SwitcherDocument>('OPEN_RELATIVE', { path: cleanPath }, summaryId);
        if (activeDoc && (activeDoc.id === doc.id || activeDoc.uri === doc.uri)) {
          if (fragment) panelActions.scrollToHeading(fragment);
          return;
        }
        await refreshAuxList(doc.id, doc.uri);
        if (fragment) panelActions.scrollToHeading(fragment);
      });
    },
    onSaveExport: async (format, filename, base64, summaryId) => {
      try {
        const saved = await appRpc<SavedExport>('SAVE_EXPORT', {
          format,
          filename,
          data: base64,
        }, summaryId);
        showSaved(saved);
      } finally {
        if (bookDrawerRingActive) {
          bookDrawerRingActive = false;
          exportProgress?.restore();
          updateButtons();
        }
      }
    },
    onExportBookPdf: async (html, filename, title, summaryId) => {
      try {
        const saved = await appRpc<SavedExport>('EXPORT_BOOK_PDF', {
          html,
          filename,
          title,
        }, summaryId);
        showSaved(saved);
      } finally {
        if (bookDrawerRingActive) {
          bookDrawerRingActive = false;
          exportProgress?.restore();
          updateButtons();
        }
      }
    },
    onProgress: (completed, total, label) => {
      if (total > 0 && completed >= total) {
        exportProgress?.update(completed, total);
        if (bookDrawerRingActive) {
          bookDrawerRingActive = false;
          exportProgress?.restore();
          updateButtons();
        }
        return;
      }
      if (!exportProgress?.isActive() && total > 0 && completed < total) {
        bookDrawerRingActive = true;
        exportProgress?.begin(true);
        updateButtons();
      }
      if (total > 0) {
        exportProgress?.update(completed, total);
      }
      if (label) {
        showStatusText(label, false);
      } else if (total > 0 && completed < total) {
        showStatusText(`${completed}/${total}…`, false);
      }
    },
    onStatus: message => {
      if (bookDrawerRingActive) {
        bookDrawerRingActive = false;
        exportProgress?.restore();
        updateButtons();
      }
      showStatusText(message, true, 5000);
    },
    onBookStateChange: ({ hasBook }) => {
      element<HTMLButtonElement>('drawer-mode-book').hidden = !hasBook;
      if (!hasBook && drawerTabMode === 'book') {
        setDrawerTabMode('files');
      }
    },
  });

  // Wire 3-tab drawer switching (Files / Content / Book) ahead of FileTree's own tab listeners
  // so #drawer-header is visible before FileTree focuses #drawer-filter.
  element('drawer-mode-files').addEventListener('click', () => setDrawerTabMode('files'));
  element('drawer-mode-content').addEventListener('click', () => setDrawerTabMode('content'));
  element('drawer-mode-book').addEventListener('click', () => setDrawerTabMode('book'));

  // Initialize Remark Mode bridge (closed-loop inline annotations -> Agent).
  remarkBridge = createAntigravityRemarkBridge({
    getContainer: () => panelActions.getContentContainer(),
    getRawMarkdown: () => panelActions.getRawContent() || activeContent,
    readConfirmedMarkdown: async () => {
      if (!activeDoc) throw new Error('No confirmed document');
      const snapshot = await appRpc<{ content: string }>('READ_DOC', { open: false }, activeDoc.id);
      return snapshot.content;
    },
    getDocumentUri: () => activeDoc?.uri || activeOpaqueUri || activeFilename,
    getDocumentName: () => activeFilename || activeDoc?.name || 'document.md',
    isConfirmedLocalDoc: () => Boolean(activeDoc),
    onRequestConfirmLocalDoc: () => {
      if (tentativeOpaqueMatch) {
        showOpaqueConfirmBar(tentativeOpaqueMatch, {
          message: `Confirm local file (${uriToDisplayPath(tentativeOpaqueMatch.uri)}) to send file:// anchors to Agent`,
          emphasized: true,
        });
        document.getElementById('opaque-confirm-btn')?.focus();
      }
    },
    sidebarSupplement: remarkDraftSection,
    getStorageKey: () => activeRemarkKey,
    remarksStore: {
      get: async (docKey: string) => {
        const target = remarkTargets.get(docKey);
        if (!target) {
          return (ephemeralRemarks.get(docKey) || []).map(a => ({ ...a }));
        }
        const { docId, contextId } = target;
        const scope = currentRemarkScope();
        const recoverDrafts = Boolean(scope && docId === activeDoc?.id && contextId === viewContextId);
        const res = await appRpc<{ annotations?: RemarkAnnotation[]; drafts?: RecoveredRemarkDraft[] }>(
          'GET_REMARKS', { recoverDrafts }, docId, contextId,
        );
        if (recoverDrafts && scope === currentRemarkScope()) {
          renderedDraftScope = scope;
          renderRemarkDrafts(remarkDraftSection, res.drafts ?? [], copyTextToClipboard, async key => {
            if (scope !== currentRemarkScope()) throw new Error('The active document changed.');
            await appRpc('SAVE_REMARKS', { discardDraft: key }, docId);
          }, report);
        }
        return Array.isArray(res?.annotations) ? res.annotations : [];
      },
      save: async (docKey, annotations, changes) => {
        const target = remarkTargets.get(docKey);
        if (!target) {
          if (annotations.length > 0) ephemeralRemarks.set(docKey, annotations.map(a => ({ ...a })));
          else ephemeralRemarks.delete(docKey);
          return;
        }
        await saveRemarkChanges(target.docId, changes, Boolean(target.contextId), target.contextId);
      },
    },
    storage: {
      get: keys => platform.storage.get(keys),
      set: items => platform.storage.set(items),
    },
    translate,
    canUpdateContext: Boolean(caps?.updateModelContext),
    canSendMessage: Boolean(caps?.message),
    onAttachContext: async text => {
      await app.updateModelContext({ content: [{ type: 'text', text }] });
    },
    onSendMessage: async text => {
      const res = await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
      if (res?.isError) throw new Error('The host declined the message.');
    },
    onModeChange: active => {
      syncRemarkButtonUi(active);
      if (active && panelActions.isSourceMode()) {
        panelActions.setSourceMode(false);
      }
      if (active && panelActions.isTocDocked() && window.innerWidth < 1440) {
        panelActions.setTocVisible(false);
      }
    },
    onCountChange: count => {
      const badge = element('remark-count-badge');
      badge.textContent = count > 0 ? String(count) : '';
      badge.hidden = count <= 0;
    },
    onStatus: (message, persist) => showStatusText(message, true, persist ? undefined : 5000),
  });

  // Persist scroll position incrementally and track manual user scroll for Smart Agent Follow lock.
  const scrollWrapper = document.getElementById('markdown-wrapper');
  scrollWrapper?.addEventListener('wheel', () => { lastUserScrollAt = Date.now(); }, { passive: true });
  scrollWrapper?.addEventListener('touchmove', () => { lastUserScrollAt = Date.now(); }, { passive: true });
  scrollWrapper?.addEventListener('scroll', () => {
    if (Date.now() >= suppressUserScrollDetectUntil) {
      lastUserScrollAt = Date.now();
    }
    if (activeDoc) saveCurrentScrollPosition(true);
  }, { passive: true });

  const form = element<HTMLFormElement>('path-form');
  const input = element<HTMLInputElement>('path');
  const openPathForm = (mode: 'file' | 'folder') => {
    closeMorePopover();
    pathFormMode = mode;
    form.hidden = false;
    const label = translate(mode === 'file' ? 'open_file' : 'local_file_access_pick');
    input.ariaLabel = label;
    input.placeholder = mode === 'file' ? '~/path/to/document.md' : '~/path/to/folder';
    element('submit-path').textContent = label;
    input.focus();
  };
  const closeForm = () => { form.hidden = true; input.value = ''; };
  element('cancel-path').onclick = closeForm;
  input.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeForm(); } });

  const openSourceForUri = (uri: string) => {
    void app.request(
      { method: 'com.google.antigravity/toggle-aux-pane', params: { tabType: 'fileView', uri } },
      passthroughToggleSchema,
    ).then(res => {
      if (res?.isError) showStatusText('Source file view is unavailable on this surface.', true);
    }).catch(() => {
      showStatusText('Source file view is unavailable on this host.', true);
    });
  };

  const setupWorkbenchShell = (opts: { openDrawerIfWide?: boolean; forceCollapsed?: boolean } = {}) => {
    if (workbenchInitialized) return;
    workbenchInitialized = true;
    const { openDrawerIfWide = true, forceCollapsed = false } = opts;

    element('file-title').hidden = true;
    element('upgrade-workbench').hidden = true;
    element('upgrade-picker').hidden = true;
    element('drawer-toggle').hidden = false;
    element('nav-history-group').hidden = false;
    element('doc-location').hidden = false;
    element('open').hidden = false;
    element('folder').hidden = false;
    element('host-source').hidden = !canConverse;
    element('copy-path').hidden = false;

    switcher = new DocSwitcher({
      trigger: element<HTMLButtonElement>('doc-switcher-btn'),
      popover: element('doc-popover'),
      filter: element<HTMLInputElement>('doc-filter'),
      list: element('doc-list'),
      getFocusTarget: () =>
        document.querySelector<HTMLElement>('#breadcrumbs .crumb-file-trigger')
        || element<HTMLButtonElement>('doc-switcher-btn'),
      translate,
      onOpen: () => {
        closeMorePopover();
        if (initialized) void enqueue(() => refreshAuxList());
      },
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

    const initialExpanded = (bootStorage?.docu_tree_expanded && typeof bootStorage.docu_tree_expanded === 'object'
      ? bootStorage.docu_tree_expanded as Record<string, string[]>
      : undefined);

    fileTree = new FileTree({
      container: element('drawer-list'),
      filterInput: element<HTMLInputElement>('drawer-filter'),
      modeButtons: {
        files: element<HTMLButtonElement>('drawer-mode-files'),
        content: element<HTMLButtonElement>('drawer-mode-content'),
      },
      translate,
      canConverse,
      initialExpanded,
      onSelect: (file: TreeFileItem) => {
        if (window.innerWidth < 720) setWorkbenchDrawerOpen(false, false);
        void enqueue(() => selectAuxDoc(file.id));
      },
      onSearchContent: query => appRpc<ContentSearchResult>('SEARCH_CONTENT', { query, limit: 100 }, ''),
      onSelectContentMatch: (match: ContentSearchMatch) => {
        if (window.innerWidth < 720) setWorkbenchDrawerOpen(false, false);
        void enqueue(async () => {
          if (activeDoc && (activeDoc.id === match.id || activeDoc.uri === match.uri)) {
            panelActions.scrollToLine(match.line);
            return;
          }
          const existing = docs.find(d => d.id === match.id || d.uri === match.uri);
          const target: SwitcherDocument = existing || {
            id: match.id,
            name: match.name,
            uri: match.uri,
            detail: match.rel,
          };
          await openAuxDoc(target, true, { target1BasedLine: match.line });
          clearStatus();
        });
      },
      onOpenDirectPath: path => enqueue(async () => {
        const doc = await appRpc<SwitcherDocument>('OPEN_PATH', { path }, '');
        await refreshAuxList(doc.id, doc.uri);
      }),
      onAddFolder: () => openPathForm('folder'),
      onRefreshRoot: rootId => enqueue(() => refreshSingleRoots([rootId])),
      onRemoveRoot: (rootId: string, kind: SwitcherGroup) => enqueue(async () => {
        if (kind === 'workspace') await appRpc('REMOVE_WORKSPACE', { path: rootId }, '');
        else await appRpc('REMOVE_WATCH_DIR', { path: rootId }, '');
        await refreshAuxList();
      }),
      onLoadMore: (rootId, cursor) => enqueue(async () => {
        const page = await appRpc<TreeRootPage>('LIST_TREE', { root: rootId, cursor, limit: 1000, watchId }, '');
        treePages[rootId] = {
          ...page,
          files: [...(treePages[rootId]?.files || []), ...page.files],
        };
        fileTree?.updateRootPage(page, true);
        docs = flattenTreeToDocs(treeRoots, treePages);
        switcher?.setState(docs, activeDoc?.id || '', watchDirs, workspaces);
      }),
      onExpandedChange: expanded => {
        void platform.storage.set({ docu_tree_expanded: expanded }).catch(() => {});
      },
      onCopyPath: file => {
        const display = uriToDisplayPath(file.uri);
        void copyTextToClipboard(display).then(() => {
          showStatusText(`Copied path: ${display}`, true, 3000);
        }).catch(report);
      },
      onOpenSource: canConverse ? (file => openSourceForUri(file.uri)) : undefined,
      onSendToAgent: caps?.updateModelContext ? (file => {
        const ref = file.uri;
        void app.updateModelContext({
          content: [{ type: 'text', text: `User referenced ${ref} in docu.md.` }],
        }).then(() => {
          showStatusText(`Attached to next message: ${file.name}`, true, 5000);
        }).catch(report);
      }) : undefined,
      onExportFile: (file, format) => enqueue(async () => {
        if (activeDoc?.id !== file.id) await selectAuxDoc(file.id);
        if (format === 'pdf') handlePdfExportAsync();
        else await runSingleDocExport(format);
      }),
    });

    // Restore saved tree width (clamped 180..480px) and wire drag resizer.
    const drawerEl = element('doc-drawer');
    const savedWidth = bootStorage?.docu_tree_width;
    if (typeof savedWidth === 'number' && Number.isFinite(savedWidth)) {
      drawerEl.style.width = `${Math.min(480, Math.max(180, Math.round(savedWidth)))}px`;
    }
    const resizer = element('drawer-resizer');
    resizer.addEventListener('pointerdown', startEvent => {
      if (window.innerWidth < 720) return;
      startEvent.preventDefault();
      resizer.classList.add('is-dragging');
      const startX = startEvent.clientX;
      const startWidth = drawerEl.getBoundingClientRect().width;
      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = Math.min(480, Math.max(180, Math.round(startWidth + (moveEvent.clientX - startX))));
        drawerEl.style.width = `${nextWidth}px`;
        if (treeWidthPersistTimer !== null) clearTimeout(treeWidthPersistTimer);
        treeWidthPersistTimer = window.setTimeout(() => {
          treeWidthPersistTimer = null;
          void platform.storage.set({ docu_tree_width: nextWidth }).catch(() => {});
        }, 300);
      };
      const onUp = () => {
        resizer.classList.remove('is-dragging');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });

    // Per-surface drawer open default: Global view open on >=720px; side pane open on >=960px, collapsed overlay on narrow.
    const surfaceKey = canConverse ? 'docu_drawer_open_side' : 'docu_drawer_open_global';
    const savedDrawer = bootStorage?.[surfaceKey] ?? bootStorage?.docu_drawer_open;
    const defaultOpen = openDrawerIfWide && (canConverse ? window.innerWidth >= 960 : window.innerWidth >= 720);
    const shouldOpenDrawer = forceCollapsed
      ? false
      : (typeof savedDrawer === 'boolean' ? savedDrawer : defaultOpen);
    setWorkbenchDrawerOpen(shouldOpenDrawer, false);

    element('drawer-toggle').onclick = () => {
      const nextOpen = drawerEl.hidden;
      setWorkbenchDrawerOpen(nextOpen, true);
    };

    element('nav-back').onclick = () => { void enqueue(() => navigateHistory(-1)); };
    element('nav-forward').onclick = () => { void enqueue(() => navigateHistory(1)); };
    element('open').onclick = () => openPathForm('file');
    element('folder').onclick = () => openPathForm('folder');
    element('drawer-add-folder').onclick = () => openPathForm('folder');
    element('host-source').onclick = () => {
      closeMorePopover();
      if (activeDoc) openSourceForUri(activeDoc.uri);
    };
    element('copy-path').onclick = () => {
      closeMorePopover();
      if (!activeDoc) return;
      const display = uriToDisplayPath(activeDoc.uri);
      void copyTextToClipboard(display).then(() => {
        showStatusText(`Copied path: ${display}`, true, 3000);
      }).catch(report);
    };

    if (!monitorStarted) {
      monitorStarted = true;
      async function monitor() {
        let delay = 0;
        const doc = activeDoc;
        const listing = watchId;
        const contextId = viewContextId;
        try {
          if (document.hidden || !listing) { delay = 100; return; }
          const change = await appRpc<{
            rev: string | null;
            listChanged: boolean;
            expired?: boolean;
            changedRoots?: string[];
            modifiedUris?: string[];
            agentUpdatedDoc?: AgentUpdatedDoc | null;
          }>(
            'WAIT_FOR_CHANGE',
            { rev: doc ? activeRev : null, watchId: listing, lastAgentAt },
            doc?.id || '',
          );
          if (document.hidden || contextId !== viewContextId) return;
          if (change.modifiedUris?.length) {
            fileTree?.markModifiedUris(change.modifiedUris);
          }
          const agentDoc = change.agentUpdatedDoc && change.agentUpdatedDoc.at > lastAgentAt
            ? change.agentUpdatedDoc
            : null;
          if (agentDoc) {
            lastAgentAt = agentDoc.at;
          }
          const sameState = listing === watchId && doc === activeDoc;
          const hasTreeOrRevChange = sameState && (change.listChanged || change.expired || (Boolean(doc) && change.rev !== activeRev));
          if (!hasTreeOrRevChange && !agentDoc) return;

          await enqueue(async () => {
            if (contextId !== viewContextId) return;
            if (hasTreeOrRevChange && listing === watchId && doc === activeDoc) {
              if (doc && change.rev === null) {
                // Either server restarted (docId rotated) or file was deleted: reconcile in place without reopening.
                await refreshAuxList(undefined, doc.uri, undefined, { checkActiveRev: true });
              } else {
                if (doc && change.rev !== activeRev) await openAuxDoc(doc, false);
                if (change.expired) {
                  await refreshAuxList();
                } else if (change.listChanged) {
                  const rootsChanged = change.changedRoots || [];
                  const isRootMetaChange = rootsChanged.length === 0
                    || rootsChanged.includes('__all__')
                    || rootsChanged.includes('__roots__');
                  if (isRootMetaChange) await refreshAuxList();
                  else await refreshSingleRoots(rootsChanged);
                }
              }
            }

            if (agentDoc) {
              const isDifferentDoc = !activeDoc || (agentDoc.uri !== activeDoc.uri && agentDoc.id !== activeDoc.id);
              if (isDifferentDoc) {
                if (smartFollowEnabled && !isUserBusyReading()) {
                  hideAgentToast();
                  const hadPrevious = Boolean(activeDoc);
                  const opened = await openAgentDoc(agentDoc);
                  showStatusText(
                    `Followed Agent → ${opened.name}`,
                    true,
                    8000,
                    hadPrevious ? { label: 'Back', onClick: () => { void enqueue(() => navigateHistory(-1)); } } : undefined,
                  );
                } else {
                  showAgentToast(agentDoc);
                }
              }
            }
          });
        } catch {
          delay = 500;
        } finally { setTimeout(monitor, delay); }
      }
      void monitor();
    }
  };

  const populateUpgradePicker = (
    complete: boolean,
    matches: Array<{ id: string; name: string; uri: string; root: string; detail: string }>,
  ) => {
    const picker = element('upgrade-picker');
    picker.replaceChildren();
    const heading = document.createElement('div');
    heading.className = 'doc-group-label';
    heading.textContent = complete
      ? 'Multiple files match. Choose the file to open.'
      : 'The search was incomplete. Choose a matching file or enter its path.';
    picker.appendChild(heading);
    for (const m of matches) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'doc-option';
      btn.dataset.matchUri = m.uri;
      btn.textContent = uriToDisplayPath(m.uri);
      const revision = fileRevision;
      btn.onclick = () => enqueue(async () => {
        if (revision === fileRevision && !activeDoc) await upgradeOpaqueToWorkbench(m, true);
      });
      picker.appendChild(btn);
    }
    if (!complete) {
      const open = document.createElement('button');
      open.type = 'button';
      open.textContent = translate('open_file');
      open.onclick = () => openPathForm('file');
      picker.appendChild(open);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'tree-more';
    cancel.textContent = translate('close') || 'Close';
    cancel.onclick = () => { picker.hidden = true; picker.replaceChildren(); };
    picker.appendChild(cancel);
    picker.hidden = false;
  };

  const upgradeOpaqueToWorkbench = async (
    match: OpaqueMatchCandidate,
    interactive: boolean,
  ) => {
    clearOpaqueFallbackTimer();
    const revision = fileRevision;
    const contextId = viewContextId;
    const prevOpaqueKey = activeOpaqueUri || activeFilename;
    const drafts = await remarkBridge?.flushOpaqueDrafts();
    if (revision !== fileRevision || contextId !== viewContextId) return;
    if (drafts?.annotations.length) {
      // An older server replaces the whole document when it receives an annotations array.
      const additions = drafts.annotations.map(after => ({ id: after.id, before: null, after }));
      await saveRemarkChanges(match.id, additions, false, contextId);
      if (revision !== fileRevision || contextId !== viewContextId) return;
    }
    await openAuxDoc(match, true, { scrollLine: panelActions.getScrollLine(), forceRender: true, rebindOpaque: true });
    if (drafts) ephemeralRemarks.delete(drafts.key);
    setupWorkbenchShell({
      openDrawerIfWide: interactive && window.innerWidth >= 720,
      forceCollapsed: !interactive,
    });
    if (prevOpaqueKey && remoteImagesApprovedDocs.has(prevOpaqueKey)) {
      remoteImagesApprovedDocs.add(match.uri);
    }
    clearStatus();
    await refreshAuxList(match.id, match.uri);
    if (interactive) {
      showStatusText(`Opened in Workbench: ${match.detail || match.name}`, true, 5000);
    }
  };
  confirmOpaqueMatchFn = match => upgradeOpaqueToWorkbench(match, false);

  const runSilentOpaqueAutoMatch = async (
    name: string,
    _resourceUri: string,
    content: string,
    seqOverride?: number,
  ) => {
    const matchSeq = seqOverride ?? ++opaqueMatchSeq;
    clearOpaqueFallbackTimer();
    opaqueAutoMatchInFlight = true;
    try {
      const res = await appRpc<{
        complete?: boolean;
        matches: Array<{ id: string; name: string; uri: string; root: string; detail: string }>;
      }>('MATCH_OPAQUE_FILE', { name, content }, '');
      if (matchSeq !== opaqueMatchSeq || activeDoc !== null || activeContent !== content) return;
      opaqueAutoMatchInFlight = false;
      if (res.complete && res.matches.length === 1) {
        // Two-tier trust model: zero-click read-only image enhancement + non-blocking confirmation bar;
        // do NOT promote to confirmed activeDoc or mutate server activeDocument(ctx) until user confirms!
        const match = res.matches[0];
        tentativeOpaqueMatch = match;
        clearStatus();
        await resolveRelativeImages(match.id);
        if (matchSeq !== opaqueMatchSeq || activeDoc !== null) return;
        showOpaqueConfirmBar(match);
        return;
      }
      opaqueFallbackElapsed = true;
      element('upgrade-workbench').hidden = false;
      if (res.matches.length > 1) {
        populateUpgradePicker(Boolean(res.complete), res.matches);
      }
      showUnresolvedOpaqueImagesWarning();
    } catch {
      if (matchSeq !== opaqueMatchSeq) return;
      opaqueAutoMatchInFlight = false;
      opaqueFallbackElapsed = true;
      element('upgrade-workbench').hidden = false;
      showUnresolvedOpaqueImagesWarning();
    }
  };
  triggerSilentOpaqueMatchFn = runSilentOpaqueAutoMatch;

  const runOpaqueMatch = async () => {
    if (activeOpaqueUri !== requestedOpaqueUri || !opaqueResultReady.has(activeOpaqueUri)) {
      showStatusText('Waiting for the host to identify the file session.', true);
      return;
    }
    const revision = fileRevision;
    const picker = element('upgrade-picker');
    picker.hidden = true;
    picker.replaceChildren();
    showStatusText('Matching file in indexed folders…', false);
    const res = await appRpc<{
      complete?: boolean;
      matches: Array<{ id: string; name: string; uri: string; root: string; detail: string }>;
    }>('MATCH_OPAQUE_FILE', { name: activeFilename, content: activeContent }, '');
    if (revision !== fileRevision || activeDoc) return;
    clearStatus();
    if (res.complete && res.matches.length === 1) {
      tentativeOpaqueMatch = res.matches[0];
      showOpaqueConfirmBar(tentativeOpaqueMatch);
      return;
    }
    if (!res.complete || res.matches.length > 1) {
      populateUpgradePicker(Boolean(res.complete), res.matches);
      return;
    }
    // 0 matches: prompt user to add containing folder and retry automatically.
    const span = document.createElement('span');
    span.textContent = `"${activeFilename}" was not found in indexed folders.`;
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.textContent = translate('local_file_access_pick') || 'Add Folder';
    addBtn.onclick = () => {
      retryOpaqueMatchAfterFolder = true;
      openPathForm('folder');
    };
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.className = 'status-dismiss';
    dismiss.textContent = '×';
    dismiss.onclick = clearStatus;
    statusEl.replaceChildren(span, addBtn, dismiss);
  };

  form.onsubmit = event => {
    event.preventDefault();
    const targetPath = input.value.trim();
    if (!targetPath) return;
    enqueue(async () => {
      if (pathFormMode === 'folder') {
        await appRpc('ADD_WATCH_DIR', { path: targetPath }, '');
        closeForm();
        if (retryOpaqueMatchAfterFolder && !workbenchInitialized) {
          retryOpaqueMatchAfterFolder = false;
          await runOpaqueMatch();
        } else {
          await refreshAuxList();
        }
      } else {
        const doc = await appRpc<SwitcherDocument>('OPEN_PATH', { path: targetPath }, '');
        closeForm();
        if (!workbenchInitialized) setupWorkbenchShell({ openDrawerIfWide: window.innerWidth >= 720 });
        await refreshAuxList(doc.id, doc.uri);
      }
    });
  };

  if (MODE === 'aux_pane') {
    setupWorkbenchShell({ openDrawerIfWide: true });
  } else {
    element('file-title').hidden = false;
    const upgradeBtn = element<HTMLButtonElement>('upgrade-workbench');
    upgradeBtn.onclick = () => enqueue(runOpaqueMatch);
  }

  // AI collaboration actions gated on hostCapabilities (hidden in global views).
  const triggerCite = () => {
    closeMorePopover();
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

  if (caps?.updateModelContext) {
    const citeBtn = element<HTMLButtonElement>('cite');
    const moreCiteBtn = element<HTMLButtonElement>('more-cite');
    citeBtn.hidden = false;
    moreCiteBtn.hidden = false;
    citeBtn.onclick = triggerCite;
    moreCiteBtn.onclick = triggerCite;
  }

  if (caps?.message) {
    const askBtn = element<HTMLButtonElement>('ask');
    const moreAskBtn = element<HTMLButtonElement>('more-ask');
    const askForm = element<HTMLFormElement>('ask-form');
    const askInput = element<HTMLInputElement>('ask-input');
    const submit = element<HTMLButtonElement>('ask-submit');
    let askExcerpt = '';
    askBtn.hidden = false;
    moreAskBtn.hidden = false;
    const closeAsk = () => { askForm.hidden = true; askInput.value = ''; askExcerpt = ''; };
    const openAsk = () => {
      closeMorePopover();
      askExcerpt = selectedDocumentExcerpt();
      askForm.hidden = false;
      askInput.placeholder = `Ask Agent about ${activeDocumentReference()}…`;
      askInput.focus();
    };
    askBtn.onclick = openAsk;
    moreAskBtn.onclick = openAsk;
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

  // Layout width controls (toolbar cycle + overflow explicit pills).
  const setAndPersistLayoutMode = (mode: ViewerLayoutMode) => {
    panelActions.setLayoutMode(mode);
    void platform.storage.set({ docu_layout_mode: mode }).catch(() => {});
  };
  element('layout-mode').onclick = () => {
    const idx = LAYOUT_ORDER.indexOf(panelActions.getLayoutMode());
    const next = LAYOUT_ORDER[(idx + 1) % LAYOUT_ORDER.length];
    setAndPersistLayoutMode(next);
  };
  for (const preset of LAYOUT_ORDER) {
    element(`layout-preset-${preset}`).onclick = () => {
      setAndPersistLayoutMode(preset);
      closeMorePopover();
    };
  }

  // Inline Rendered <-> Raw Source toggle (always available across all modes!).
  element('source').onclick = () => {
    panelActions.toggleSourceMode();
  };

  // Remark Mode toggle.
  element('remark').onclick = () => {
    if (panelActions.isSourceMode()) {
      panelActions.setSourceMode(false);
    }
    remarkBridge?.toggle();
  };

  // Smart Agent Follow toggle in More popover.
  element('smart-follow-toggle').onclick = () => {
    smartFollowEnabled = !smartFollowEnabled;
    syncSmartFollowUi();
    void platform.storage.set({ docu_smart_follow: smartFollowEnabled }).catch(() => {});
  };

  // Opt-in remote HTTPS images toggle + per-document banner actions.
  element('remote-images-toggle').onclick = () => {
    allowRemoteImages = !allowRemoteImages;
    syncRemoteImagesToggleUi();
    void platform.storage.set({ docu_allow_remote_images: allowRemoteImages }).catch(() => {});
    if (allowRemoteImages) {
      hideRemoteImagesBar();
      void processRemoteImages();
    }
  };
  element('remote-images-load-once').onclick = () => {
    const key = currentRemoteDocKey();
    if (key) {
      remoteImagesApprovedDocs.add(key);
      remoteImagesDismissedDocs.delete(key);
    }
    hideRemoteImagesBar();
    void processRemoteImages();
  };
  element('remote-images-always').onclick = () => {
    allowRemoteImages = true;
    syncRemoteImagesToggleUi();
    hideRemoteImagesBar();
    void platform.storage.set({ docu_allow_remote_images: true }).catch(() => {});
    void processRemoteImages();
  };
  element('remote-images-dismiss').onclick = () => {
    const key = currentRemoteDocKey();
    if (key) remoteImagesDismissedDocs.add(key);
    hideRemoteImagesBar();
  };

  // More (overflow) popover behavior.
  const moreBtn = element<HTMLButtonElement>('more-btn');
  const morePopover = element('more-popover');
  moreBtn.onclick = event => {
    event.stopPropagation();
    switcher?.close();
    const nextHidden = !morePopover.hidden;
    morePopover.hidden = nextHidden;
    moreBtn.setAttribute('aria-expanded', nextHidden ? 'false' : 'true');
  };
  morePopover.addEventListener('click', event => event.stopPropagation());
  document.addEventListener('click', () => closeMorePopover());
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !morePopover.hidden) {
      event.preventDefault();
      closeMorePopover();
      moreBtn.focus();
    }
  });

  // Global keyboard shortcuts: Cmd/Ctrl+K (DocSwitcher), Alt+Left / Alt+Right (Back / Forward).
  document.addEventListener('keydown', event => {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
      if (!switcher) return;
      event.preventDefault();
      event.stopPropagation();
      closeMorePopover();
      switcher.toggle();
      return;
    }
    if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
      if (event.key === 'ArrowLeft' && navHistoryIndex > 0) {
        event.preventDefault();
        void enqueue(() => navigateHistory(-1));
      } else if (event.key === 'ArrowRight' && navHistoryIndex < navHistory.length - 1) {
        event.preventDefault();
        void enqueue(() => navigateHistory(1));
      }
    }
  });
  window.addEventListener('mouseup', event => {
    if (event.button === 3 && navHistoryIndex > 0) {
      event.preventDefault();
      void enqueue(() => navigateHistory(-1));
    } else if (event.button === 4 && navHistoryIndex < navHistory.length - 1) {
      event.preventDefault();
      void enqueue(() => navigateHistory(1));
    }
  });

  setupZoomControls(typeof bootStorage?.docu_viewer_zoom === 'number' ? bootStorage.docu_viewer_zoom : undefined);
  element('toc').onclick = () => panelActions.toc();
  element('search').onclick = panelActions.search;
  element('settings').onclick = panelActions.settings;
  element('export').onclick = () => openExportMenu(element('export'));

  updateLabels();
  updateButtons();
  element('context').hidden = false;
  if (!statusWrittenByViewer) clearStatus();
  initialized = true;

  if (pendingInitPayload?.mode === 'file') {
    const p = pendingInitPayload;
    pendingInitPayload = null;
    enqueue(() => renderOpaqueFile(p.name, p.resourceUri, p.content));
  } else if (MODE === 'aux_pane') {
    const pending = pendingInitPayload;
    pendingInitPayload = null;
    enqueue(async () => {
      if (!bootWorkbench || pending !== bootInitSnapshot) {
        await refreshAuxList(pending?.docId, pending?.docUri, pending?.theme);
        return;
      }
      const first = bootWorkbench.doc;
      if (first) {
        if (pending?.theme && panelActions.getThemeId() !== pending.theme) {
          await panelActions.theme(pending.theme, false, false);
        }
        if (!statusWrittenByViewer) clearStatus();
        await openAuxDoc(first, true);
      }
      const { listing, tree } = await fetchWorkbenchState(bootWorkbench);
      if (first && !listing.docs.some(d => d.id === first.id)) listing.docs.push(first);
      await applyAuxListing(listing, undefined, undefined, pending?.theme, { tree });
    });
  }
}

void start().catch(report);
