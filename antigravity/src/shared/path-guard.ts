import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, realpathSync, statSync } from 'node:fs';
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
  if (!supported(file) || !statSync(file).isFile()) throw new InputError('Unsupported document');
  accessSync(file, constants.R_OK);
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

// Publish only completed exports. When overwrite is true, replace atomically via a temp sibling.
export async function publish(temp: string, source: string, dir: string, format: OutputExtension, overwrite = false) {
  const stem = path.parse(source).name;
  if (overwrite) {
    const target = path.join(dir, stem + '.' + format);
    const staging = path.join(dir, `.${stem}.${randomUUID().slice(0, 8)}.tmp`);
    try {
      await copyFile(temp, staging);
      await rename(staging, target);
      return target;
    } catch {
      await rm(staging, { force: true }).catch(() => {});
      await copyFile(temp, target);
      return target;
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
