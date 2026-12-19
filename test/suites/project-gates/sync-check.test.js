import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
});
