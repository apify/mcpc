/**
 * Unit tests for opening the browser, with a launcher of our own on PATH.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { tryOpenBrowser } from '../../../src/lib/browser.js';

describe.skipIf(process.platform === 'win32')('tryOpenBrowser', () => {
  const originalPath = process.env.PATH;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcpc-browser-'));
    process.env.PATH = `${dir}:${originalPath}`;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  const open = (script: string): Promise<boolean> => {
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    return tryOpenBrowser(new URL('https://a.example/'));
  };

  it('tells whether the launcher succeeded', async () => {
    expect(await open('exit 0')).toBe(true);
    expect(await open('exit 3')).toBe(false);
  });

  it('is false without a launcher', async () => {
    process.env.PATH = dir;
    expect(await tryOpenBrowser(new URL('https://a.example/'))).toBe(false);
  });

  it('does not wait for a launcher that stays until the browser is closed', async () => {
    const start = Date.now();
    expect(await open('exec sleep 5')).toBe(true);
    expect(Date.now() - start).toBeLessThan(4000);
  });
});
