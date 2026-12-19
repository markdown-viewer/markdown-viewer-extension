import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * True when the module was started as the process entry point.
 * Compares real paths so symlinked invocations (npm link, /tmp, pnpm stores)
 * are detected too.
 */
export function isDirectExecution(moduleUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(moduleUrl));
  }
}
