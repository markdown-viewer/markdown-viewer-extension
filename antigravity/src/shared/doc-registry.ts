import { createHmac, randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { documentPath, InputError } from './path-guard';

const secret = randomBytes(32);
const documents = new Map<string, string>();

export function register(file: string) {
  const id = createHmac('sha256', secret).update(file).digest('hex');
  documents.set(id, file);
  return { id, name: basename(file), uri: pathToFileURL(file).href };
}

export function lookup(id: string) {
  const file = documents.get(id);
  if (!file || documentPath(file) !== file) throw new InputError('Unknown document', 404);
  return file;
}

function revision(file: string) {
  try {
    const s = statSync(file);
    return [s.mtimeMs, s.size, s.ino].join(':');
  } catch { return ''; }
}

export function documentRevision(id: string): string | null {
  if (!documents.has(id)) return null;
  try {
    return revision(lookup(id)) || null;
  } catch (error) {
    if (error instanceof InputError || ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) return null;
    throw error;
  }
}

export function snapshot(id: string) {
  const file = lookup(id);
  const rev = revision(file);
  return { rev, content: readFileSync(file, 'utf8') };
}
