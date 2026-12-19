import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

describe('sync scripts --check mode', () => {
  it('exits 0 when generated format and settings files are up to date', () => {
    const formatsOut = execFileSync(process.execPath, [path.resolve('scripts/sync-formats.js'), '--check'], {
      encoding: 'utf8',
    });
    assert.match(formatsOut, /up to date/);

    const settingsOut = execFileSync(process.execPath, [path.resolve('scripts/sync-settings.js'), '--check'], {
      encoding: 'utf8',
    });
    assert.match(settingsOut, /up to date/);
  });

  it('supports direct execution through a symlink', () => {
    if (process.platform === 'win32') return;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-check-'));
    try {
      for (const scriptName of ['sync-formats.js', 'sync-settings.js']) {
        const linkPath = path.join(tempDir, scriptName);
        fs.symlinkSync(path.resolve('scripts', scriptName), linkPath);
        const out = execFileSync(process.execPath, [linkPath, '--check'], { encoding: 'utf8' });
        assert.match(out, /up to date/, `${scriptName} via symlink must still run`);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
