import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCacheManifest, composeServiceWorker } from '../src/vite.js';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('buildCacheManifest', () => {
  it('更新判定用のファイルと _headers などを除き、パス順に並べる', () => {
    dir = mkdtempSync(join(tmpdir(), 'pwa-app-update-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'index.html'), '12345');
    writeFileSync(join(dir, 'assets', 'b.js'), '123');
    writeFileSync(join(dir, 'assets', 'a.css'), '1');
    for (const name of ['version.json', 'cache-manifest.json', 'sw.js', '_headers', '.DS_Store']) {
      writeFileSync(join(dir, name), 'x');
    }
    expect(buildCacheManifest(dir, '123')).toEqual({
      version: '123',
      totalSize: 9,
      files: [
        { path: 'assets/a.css', size: 1 },
        { path: 'assets/b.js', size: 3 },
        { path: 'index.html', size: 5 },
      ],
    });
  });
});

describe('composeServiceWorker', () => {
  it('設定 → 部品 → アプリ固有の処理の順に並べ、ビルド時刻を含めない', () => {
    const sw = composeServiceWorker({ appId: 'a', cacheName: 'a-v1' }, '(() => { RUNTIME })();\n', "self.addEventListener('push', f);");
    const config = sw.indexOf('self.__PWA_APP_UPDATE_CONFIG__ = {"appId":"a","cacheName":"a-v1"};');
    const runtime = sw.indexOf('RUNTIME');
    const app = sw.indexOf("addEventListener('push'");
    expect(config).toBeGreaterThan(-1);
    expect(runtime).toBeGreaterThan(config);
    expect(app).toBeGreaterThan(runtime);
    expect(composeServiceWorker({ appId: 'a', cacheName: 'a-v1' }, 'R')).toBe(
      composeServiceWorker({ appId: 'a', cacheName: 'a-v1' }, 'R'),
    );
  });
});
