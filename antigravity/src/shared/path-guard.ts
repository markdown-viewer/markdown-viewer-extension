import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { copyFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_SUPPORTED_EXTENSIONS } from '../../../src/types/formats';
import { isWithinRoot, hasHiddenPathSegment, isAllowedAssetFile } from '../../../src/utils/local-asset-path';

export class InputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function supported(name: string) {
  return ALL_SUPPORTED_EXTENSIONS.some(ext => name.toLowerCase().endsWith(ext));
}

const OPENAPI_YAML_HEADER_RE = /^(?:['"]?openapi['"]?[ \t]*:[ \t]*['"]?3\.\d+(?:\.\d+)*['"]?|['"]?swagger['"]?[ \t]*:[ \t]*['"]?2\.0['"]?)[ \t]*(?:#[^\n]*)?\r?$/m;

export function isYamlPath(name: string): boolean {
  return /\.ya?ml$/i.test(name);
}

export function isJsonPath(name: string): boolean {
  return /\.json$/i.test(name);
}

export function isOpenApiTreeCandidate(name: string): boolean {
  return /\.(?:ya?ml|openapi\.json)$/i.test(name);
}

function findJsonStringEnd(text: string, startQuoteIdx: number): number {
  let escape = false;
  for (let i = startQuoteIdx + 1; i < text.length; i++) {
    const ch = text[i];
    if (escape) {
      escape = false;
    } else if (ch === '\\') {
      escape = true;
    } else if (ch === '"') {
      return i;
    }
  }
  return -1;
}

export function hasOpenApiYamlHeader(raw: string): boolean {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return OPENAPI_YAML_HEADER_RE.test(text);
}

export function hasOpenApiJsonHeader(raw: string): boolean {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let i = 0;
  const len = text.length;
  while (i < len && /\s/.test(text[i])) i++;
  if (i >= len || text[i] !== '{') return false;
  let depth = 0;
  let inString = false;
  let escape = false;
  let expectKeyAtDepth1 = true;
  while (i < len) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth++;
      if (depth === 1 && ch === '{') expectKeyAtDepth1 = true;
      i++;
      continue;
    }
    if (ch === '}' || ch === ']') {
      depth--;
      if (depth <= 0) return false;
      i++;
      continue;
    }
    if (depth === 1) {
      if (ch === ',') {
        expectKeyAtDepth1 = true;
        i++;
        continue;
      }
      if (expectKeyAtDepth1 && ch === '"') {
        const keyEnd = findJsonStringEnd(text, i);
        if (keyEnd < 0) return false;
        const key = text.slice(i + 1, keyEnd);
        i = keyEnd + 1;
        while (i < len && /\s/.test(text[i])) i++;
        if (i < len && text[i] === ':') {
          i++;
          expectKeyAtDepth1 = false;
          while (i < len && /\s/.test(text[i])) i++;
          if ((key === 'openapi' || key === 'swagger') && i < len && text[i] === '"') {
            const valEnd = findJsonStringEnd(text, i);
            if (valEnd < 0) return false;
            const val = text.slice(i + 1, valEnd);
            if (key === 'openapi' && /^3\.\d+(?:\.\d+)*$/.test(val)) return true;
            if (key === 'swagger' && val === '2.0') return true;
            i = valEnd + 1;
          }
        }
        continue;
      }
    }
    if (ch === '"') {
      inString = true;
    }
    i++;
  }
  return false;
}

export function isOpenApiDocument(file: string, maxBytes = 4096): boolean {
  const yaml = isYamlPath(file);
  const json = !yaml && isJsonPath(file);
  if (!yaml && !json) return false;
  let fd: number | undefined;
  try {
    fd = openSync(file, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytesRead = readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return false;
    const head = buf.subarray(0, bytesRead).toString('utf8');
    return yaml ? hasOpenApiYamlHeader(head) : hasOpenApiJsonHeader(head);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

export function expandHome(input: string) {
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) return path.join(homedir(), input.slice(2));
  return input;
}

export function absolute(input: string) {
  const trimmed = input.trim();
  const value = trimmed.startsWith('file:') ? fileURLToPath(trimmed) : expandHome(trimmed);
  if (!path.isAbsolute(value)) throw new InputError('An absolute local path is required');
  return realpathSync(value);
}

export function documentPath(input: string) {
  const file = absolute(input);
  if (!statSync(file).isFile()) throw new InputError('Unsupported document');
  accessSync(file, constants.R_OK);
  if (!supported(file) && !isOpenApiDocument(file, 4096)) throw new InputError('Unsupported document');
  return file;
}

export function findGitRoot(startDir: string): string | null {
  try {
    let dir = realpathSync(startDir);
    for (let i = 0; i < 20; i++) {
      if (existsSync(path.join(dir, '.git'))) return dir;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch { /* ignore */ }
  return null;
}

export function resolveBoundaryRoot(sourceDir: string, boundaryRoots: string[] = []): string {
  const realSourceDir = realpathSync(sourceDir);
  const candidates: string[] = [];
  for (const raw of boundaryRoots) {
    try {
      const realRoot = realpathSync(raw);
      if (realRoot === realSourceDir || isWithinRoot(realRoot, realSourceDir)) {
        candidates.push(realRoot);
      }
    } catch { /* ignore */ }
  }
  const gitRoot = findGitRoot(realSourceDir);
  if (gitRoot && (gitRoot === realSourceDir || isWithinRoot(gitRoot, realSourceDir))) {
    candidates.push(gitRoot);
  }
  if (!candidates.length) return realSourceDir;
  // Choose the most specific enclosing boundary root (longest path) so confinement stays tight.
  candidates.sort((a, b) => b.length - a.length);
  return candidates[0];
}

export function confined(root: string, relative: string, boundaryRoots: string[] = []) {
  if (!relative || path.isAbsolute(relative)) throw new InputError('Invalid relative path', 403);
  const boundary = resolveBoundaryRoot(root, boundaryRoots);
  const target = realpathSync(path.resolve(root, relative));
  if (!isWithinRoot(boundary, target)) throw new InputError('Outside allowed document boundary', 403);
  const relFromBoundary = path.relative(boundary, target);
  if (hasHiddenPathSegment(relFromBoundary)) throw new InputError('Hidden files are not accessible', 403);
  if (!statSync(target).isFile()) throw new InputError('Expected a regular file');
  return target;
}

export function confinedAsset(root: string, relative: string, boundaryRoots: string[] = []) {
  const target = confined(root, relative, boundaryRoots);
  if (!isAllowedAssetFile(target)) {
    throw new InputError('Unsupported asset file type', 403);
  }
  return target;
}

export const exportFormats = ['docx', 'epub', 'html', 'pdf'] as const;
export type ExportFormat = typeof exportFormats[number];

export const assetExtensions = {
  'image/png': 'png', 'image/svg+xml': 'svg', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/avif': 'avif', 'application/xml': 'drawio',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
} as const;
export type OutputExtension = ExportFormat | typeof assetExtensions[keyof typeof assetExtensions];

export function checkFormat(value: unknown): ExportFormat {
  if (!exportFormats.includes(value as ExportFormat)) throw new InputError('Unsupported export format');
  return value as ExportFormat;
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

export function safeFilename(input: unknown, fallback: string) {
  if (typeof input !== 'string' || !input.trim()) return fallback;
  const cleaned = path.basename(input.replace(/\\/g, '/'))
    .replace(/[<>:"|?*\x00-\x1f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_NAME.test(cleaned)) {
    return fallback;
  }
  return cleaned;
}

// Publish only completed exports. When overwrite is true, replace atomically via a temp sibling.
export async function publish(temp: string, source: string, dir: string, format: OutputExtension, overwrite = false) {
  const stem = path.parse(source).name;
  if (overwrite) {
    const target = path.join(dir, stem + '.' + format);
    const staging = path.join(dir, `.${stem}.${randomUUID()}.tmp`);
    try {
      await copyFile(temp, staging);
      await rename(staging, target);
      return target;
    } catch (error) {
      await rm(staging, { force: true }).catch(() => {});
      throw error;
    }
  }
  for (let index = 0; ; index++) {
    const name = index ? stem + ' (' + index + ')' : stem;
    const target = path.join(dir, name + '.' + format);
    try {
      await copyFile(temp, target, constants.COPYFILE_EXCL);
      return target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
}
