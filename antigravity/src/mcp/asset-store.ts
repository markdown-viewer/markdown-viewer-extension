import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isWithinRoot } from '../../../src/utils/local-asset-path';
import { InputError } from '../shared/path-guard';

const ALLOWED_ASSET_EXTENSIONS = new Set(['.json', '.html', '.svg', '.xml', '.css', '.txt', '.js']);
const MIN_CHUNK_BYTES = 16 * 1024;
const DEFAULT_CHUNK_BYTES = 360 * 1024;
const MAX_CHUNK_BYTES = 360 * 1024;

let cachedAssetRoot: string | null = null;
const gzipCache = new Map<string, Buffer>();

export function getAssetRoot(): string {
  if (cachedAssetRoot) return cachedAssetRoot;
  const entry = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(entry, 'webview'),
    resolve(entry, '../../dist/antigravity/mcp/webview'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) {
      cachedAssetRoot = realpathSync(dir);
      return cachedAssetRoot;
    }
  }
  throw new Error(`docu.md assets directory not found (searched: ${candidates.join(', ')})`);
}

export function readAppHtml(mode: 'aux_pane' | 'file'): string {
  const root = getAssetRoot();
  const template = readFileSync(join(root, 'app.html'), 'utf8');
  return template.replace('__DOCU_APP_MODE__', mode);
}

function resolveStaticAsset(requestedPath: string): string {
  const root = getAssetRoot();
  const cleaned = requestedPath
    .split(/[?#]/, 1)[0]
    .replace(/^\/?(?:webview\/)?/, '')
    .replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0')) throw new InputError('Invalid asset path', 400);
  const full = resolve(root, cleaned);
  if (!isWithinRoot(root, full)) throw new InputError('Invalid asset path', 403);
  let real: string;
  try {
    real = realpathSync(full);
  } catch {
    throw new InputError(`Asset not found: ${cleaned}`, 404);
  }
  if (!isWithinRoot(root, real)) {
    throw new InputError('Invalid asset path', 403);
  }
  if (!ALLOWED_ASSET_EXTENSIONS.has(extname(real).toLowerCase())) {
    throw new InputError('Unsupported asset type', 403);
  }
  if (!statSync(real).isFile()) throw new InputError('Asset is not a file', 404);
  return real;
}

export function readStaticAsset(requestedPath: string): string {
  return readFileSync(resolveStaticAsset(requestedPath), 'utf8');
}

export interface StaticAssetChunk {
  data: string;
  encoding: 'gzip' | 'identity';
  offset: number;
  nextOffset: number;
  totalBytes: number;
  done: boolean;
}

export function readStaticAssetChunk(
  requestedPath: string,
  offsetInput: unknown = 0,
  maxBytesInput: unknown = DEFAULT_CHUNK_BYTES,
  gzipInput: unknown = true,
): StaticAssetChunk {
  const real = resolveStaticAsset(requestedPath);
  const offset = typeof offsetInput === 'number' && Number.isInteger(offsetInput) && offsetInput >= 0
    ? offsetInput
    : 0;
  const requestedMax = typeof maxBytesInput === 'number' && Number.isFinite(maxBytesInput)
    ? Math.floor(maxBytesInput)
    : DEFAULT_CHUNK_BYTES;
  const maxBytes = Math.min(MAX_CHUNK_BYTES, Math.max(MIN_CHUNK_BYTES, requestedMax));
  const useGzip = gzipInput !== false;

  let buf: Buffer;
  if (useGzip) {
    let cached = gzipCache.get(real);
    if (!cached) {
      const precompressed = `${real}.gz`;
      cached = existsSync(precompressed)
        ? readFileSync(precompressed)
        : gzipSync(readFileSync(real), { level: 6 });
      gzipCache.set(real, cached);
    }
    buf = cached;
  } else {
    buf = readFileSync(real);
  }

  const start = Math.min(offset, buf.length);
  const end = Math.min(buf.length, start + maxBytes);
  return {
    data: buf.subarray(start, end).toString('base64'),
    encoding: useGzip ? 'gzip' : 'identity',
    offset: start,
    nextOffset: end,
    totalBytes: buf.length,
    done: end >= buf.length,
  };
}
