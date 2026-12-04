import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';

export async function reveal(file: string) {
  const run = promisify(execFile);
  if (process.platform === 'darwin') {
    await run('open', ['-R', file]);
  } else if (process.platform === 'win32') {
    // explorer.exe frequently exits with code 1 even when /select succeeds.
    await run('explorer.exe', ['/select,', file]).catch((error: { code?: unknown }) => {
      if (error?.code !== 1) throw error;
    });
  } else {
    await run('xdg-open', [dirname(file)]);
  }
}
