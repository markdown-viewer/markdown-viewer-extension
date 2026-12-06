import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

export interface AssetChunkResponse {
  data: string;
  encoding: 'gzip' | 'identity';
  offset: number;
  nextOffset: number;
  totalBytes: number;
  done: boolean;
}

export interface DocuBootstrapHandlers {
  onHostContextChanged?: NonNullable<App['onhostcontextchanged']>;
  onToolInput?: NonNullable<App['ontoolinput']>;
  onToolResult?: NonNullable<App['ontoolresult']>;
  onToolCancelled?: NonNullable<App['ontoolcancelled']>;
}

export type RpcLane = 'foreground' | 'watch';

export interface DocuBootstrapBridge {
  app: App;
  applyDocumentTheme: typeof applyDocumentTheme;
  applyHostStyleVariables: typeof applyHostStyleVariables;
  callServerTool: (
    params: Parameters<App['callServerTool']>[0],
    opts?: Parameters<App['callServerTool']>[1],
    lane?: RpcLane,
  ) => ReturnType<App['callServerTool']>;
  fetchAsset: (
    assetPath: string,
    rpcChunk: (payload: Record<string, unknown>) => Promise<AssetChunkResponse>,
  ) => Promise<string>;
  attachHandlers: (handlers: DocuBootstrapHandlers) => void;
}

declare global {
  interface Window {
    __DOCU_BOOTSTRAP__?: DocuBootstrapBridge;
  }
}

const CHUNK_BYTES = 360 * 1024;
const CAN_GUNZIP = typeof DecompressionStream !== 'undefined';
const MODE: 'aux_pane' | 'file' = document.body.dataset.mode === 'file' ? 'file' : 'aux_pane';

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function gunzipText(bytes: Uint8Array): Promise<string> {
  const stream = new Response(bytes as BodyInit).body!.pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function fetchAsset(
  assetPath: string,
  rpcChunk: (payload: Record<string, unknown>) => Promise<AssetChunkResponse>,
): Promise<string> {
  const first = await rpcChunk({ path: assetPath, offset: 0, maxBytes: CHUNK_BYTES, gzip: CAN_GUNZIP });
  const parts: Uint8Array[] = [decodeBase64Bytes(first.data)];
  if (!first.done && first.totalBytes > first.nextOffset) {
    const offsets: number[] = [];
    for (let off = first.nextOffset; off < first.totalBytes; off += CHUNK_BYTES) offsets.push(off);
    const rest = await Promise.all(
      offsets.map(offset =>
        rpcChunk({ path: assetPath, offset, maxBytes: CHUNK_BYTES, gzip: first.encoding === 'gzip' }),
      ),
    );
    for (const chunk of rest) parts.push(decodeBase64Bytes(chunk.data));
  }
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const combined = new Uint8Array(total);
  let cursor = 0;
  for (const part of parts) {
    combined.set(part, cursor);
    cursor += part.byteLength;
  }
  if (first.encoding === 'gzip') return gunzipText(combined);
  return new TextDecoder('utf-8').decode(combined);
}

function showBootstrapStatus(text: string, allowRetry = false) {
  const el = document.getElementById('status');
  if (!el) return;
  const span = document.createElement('span');
  span.textContent = text;
  if (!allowRetry) {
    el.replaceChildren(span);
    return;
  }
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = 'Retry';
  retry.onclick = () => { void boot().catch(handleBootError); };
  el.replaceChildren(span, retry);
}

function handleBootError(error: unknown) {
  showBootstrapStatus(error instanceof Error ? error.message : String(error), true);
}

function applyContextBasic(ctx: McpUiHostContext | undefined) {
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

const app = new App({ name: `docu-md-${MODE}`, version: '1.0.0' }, {}, { autoResize: true });

// Antigravity hosts enforce at most 4 simultaneous tools/call requests per view.
// Reserve at most 1 slot for background WAIT_FOR_CHANGE long-poll ('watch') so
// foreground actions always have 3 guaranteed slots (and can use the 4th when idle).
const MAX_TOTAL_CONCURRENT_RPCS = 4;
const MAX_WATCH_CONCURRENT_RPCS = 1;
let activeTotalRpcs = 0;
let activeWatchRpcs = 0;
const foregroundRpcQueue: Array<() => void> = [];
const watchRpcQueue: Array<() => void> = [];

function drainRpcQueues() {
  while (activeTotalRpcs < MAX_TOTAL_CONCURRENT_RPCS) {
    const canRunWatch = activeWatchRpcs < MAX_WATCH_CONCURRENT_RPCS && watchRpcQueue.length > 0;
    const foregroundCap = canRunWatch
      ? (MAX_TOTAL_CONCURRENT_RPCS - MAX_WATCH_CONCURRENT_RPCS)
      : MAX_TOTAL_CONCURRENT_RPCS;
    if (foregroundRpcQueue.length > 0 && (activeTotalRpcs - activeWatchRpcs) < foregroundCap) {
      const next = foregroundRpcQueue.shift()!;
      activeTotalRpcs++;
      next();
    } else if (canRunWatch) {
      const next = watchRpcQueue.shift()!;
      activeTotalRpcs++;
      activeWatchRpcs++;
      next();
    } else if (foregroundRpcQueue.length > 0) {
      const next = foregroundRpcQueue.shift()!;
      activeTotalRpcs++;
      next();
    } else {
      break;
    }
  }
}

async function callServerTool(
  params: Parameters<App['callServerTool']>[0],
  opts?: Parameters<App['callServerTool']>[1],
  lane: RpcLane = 'foreground',
): ReturnType<App['callServerTool']> {
  await new Promise<void>(resolve => {
    if (lane === 'watch') watchRpcQueue.push(resolve);
    else foregroundRpcQueue.push(resolve);
    drainRpcQueues();
  });
  try {
    return await app.callServerTool(params, opts);
  } finally {
    activeTotalRpcs--;
    if (lane === 'watch') activeWatchRpcs--;
    drainRpcQueues();
  }
}

let liveHandlers: DocuBootstrapHandlers | null = null;
const pendingHostContexts: McpUiHostContext[] = [];
const pendingToolInputs: Parameters<NonNullable<App['ontoolinput']>>[0][] = [];
const pendingToolResults: Parameters<NonNullable<App['ontoolresult']>>[0][] = [];
const pendingToolCancelled: Parameters<NonNullable<App['ontoolcancelled']>>[0][] = [];

const bridge: DocuBootstrapBridge = {
  app,
  applyDocumentTheme,
  applyHostStyleVariables,
  callServerTool,
  fetchAsset,
  attachHandlers(handlers) {
    liveHandlers = handlers;
    for (const ctx of pendingHostContexts.splice(0)) handlers.onHostContextChanged?.(ctx);
    for (const input of pendingToolInputs.splice(0)) handlers.onToolInput?.(input);
    for (const result of pendingToolResults.splice(0)) handlers.onToolResult?.(result);
    for (const cancelled of pendingToolCancelled.splice(0)) handlers.onToolCancelled?.(cancelled);
  },
};

// Register handlers BEFORE app.connect() so zero host notifications are lost while viewer.js loads.
app.onhostcontextchanged = ctx => {
  if (liveHandlers?.onHostContextChanged) liveHandlers.onHostContextChanged(ctx);
  else {
    applyContextBasic(ctx);
    pendingHostContexts.push(ctx);
  }
};
app.ontoolinput = params => {
  if (liveHandlers?.onToolInput) liveHandlers.onToolInput(params);
  else pendingToolInputs.push(params);
};
app.ontoolresult = result => {
  if (liveHandlers?.onToolResult) liveHandlers.onToolResult(result);
  else pendingToolResults.push(result);
};
app.ontoolcancelled = params => {
  if (liveHandlers?.onToolCancelled) liveHandlers.onToolCancelled(params);
  else pendingToolCancelled.push(params);
};

let connected = false;

async function boot() {
  if (!connected) {
    await app.connect();
    connected = true;
  }
  applyContextBasic(app.getHostContext());
  showBootstrapStatus('Loading docu.md…');

  const rpcChunk = async (payload: Record<string, unknown>): Promise<AssetChunkResponse> => {
    const res = await callServerTool(
      { name: 'docu_app_rpc', arguments: { type: 'READ_ASSET_CHUNK', docId: '', payload, contextId: '' } },
      { timeout: 120_000 },
      'foreground',
    );
    if (res.isError) {
      const first = res.content?.[0];
      const text = first && 'text' in first && typeof first.text === 'string' ? first.text : 'Failed to load asset';
      throw new Error(text);
    }
    const sc = res.structuredContent as { data?: AssetChunkResponse } | undefined;
    if (!sc?.data) throw new Error('Empty asset chunk response');
    return sc.data;
  };

  const [css, js] = await Promise.all([
    fetchAsset('viewer.css', rpcChunk),
    fetchAsset('viewer.js', rpcChunk),
  ]);

  const nonce = (document.querySelector('script[nonce]') as HTMLScriptElement | null)?.nonce || '';
  const style = document.createElement('style');
  style.id = 'docu-viewer-styles';
  if (nonce) style.nonce = nonce;
  style.textContent = css;
  const firstStyle = document.head.querySelector('style');
  if (firstStyle) document.head.insertBefore(style, firstStyle);
  else document.head.appendChild(style);

  window.__DOCU_BOOTSTRAP__ = bridge;

  const script = document.createElement('script');
  if (nonce) script.nonce = nonce;
  script.textContent = js;
  document.body.appendChild(script);
}

void boot().catch(handleBootError);
