import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALL_SUPPORTED_EXTENSIONS } from '../../../src/types/formats';

export class InputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export function supported(name: string) {
  return ALL_SUPPORTED_EXTENSIONS.some(ext => name.toLowerCase().endsWith(ext));
}

export function absolute(input: string) {
  const value = input.startsWith('file:') ? fileURLToPath(input) : input;
  if (!path.isAbsolute(value)) throw new InputError('An absolute local path is required');
  return realpathSync(value);
}

export function documentPath(input: string) {
  const file = absolute(input);
  if (!supported(file) || !statSync(file).isFile()) throw new InputError('Unsupported document');
  accessSync(file, constants.R_OK);
  return file;
}

export function confined(root: string, relative: string) {
  if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).includes('..')) throw new InputError('Invalid relative path', 403);
  const target = realpathSync(path.resolve(root, relative));
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..' + path.sep) || rel === '..' || path.isAbsolute(rel)) throw new InputError('Outside document directory', 403);
  if (!statSync(target).isFile()) throw new InputError('Expected a regular file');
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

// Publish only completed exports and never replace an existing destination.
export async function publish(temp: string, source: string, dir: string, format: OutputExtension) {
  const stem = path.parse(source).name;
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
