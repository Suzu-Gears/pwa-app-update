// 実際のブラウザで更新の流れを確かめる。
// パッケージをビルド → テスト用アプリを設定ごとに 5 つの版でビルド → テスト用サーバーで配信を切り替えながら、
// Chrome と WebKit (Playwright) × 設定 (all / split) × サーバー (pages / plain) の組み合わせで流す。
//
// 使い方: npm run test:e2e
//   E2E_BROWSERS=chromium で片方だけ。WebKit は PLAYWRIGHT_BROWSERS_PATH (既定 /Volumes/Dev/.cache/ms-playwright) から読む。
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configs } from './fixture/configs.mjs';
import { startServer } from './server.mjs';

process.env.PLAYWRIGHT_BROWSERS_PATH ??= '/Volumes/Dev/.cache/ms-playwright';
const { chromium, webkit } = await import('playwright-core');

/** 手元にある Playwright の WebKit (tsuzuki の scripts/webkit.ts と同じ探し方。版が playwright-core と合わなくても使う) */
const webkitExecutable = () => {
  const dir = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const found = existsSync(dir) ? readdirSync(dir).filter((d) => d.startsWith('webkit-')).sort().pop() : undefined;
  return found ? join(dir, found, 'pw_run.sh') : undefined;
};
const { build } = await import('vite');

const root = fileURLToPath(new URL('..', import.meta.url));
const outRoot = resolve(root, 'e2e/.out');
const VERSIONS = ['v1', 'v2', 'v3', 'v4', 'v5'];

execFileSync('node', ['scripts/build.mjs'], { cwd: root, stdio: 'inherit' });

/** stamps[config][version] = ビルド識別子 */
const stamps = {};
const manifests = {};
for (const name of Object.keys(configs)) {
  stamps[name] = {};
  manifests[name] = {};
  for (const v of VERSIONS) {
    process.env.FIXTURE_CONFIG = name;
    const outDir = resolve(outRoot, name, v);
    await build({ configFile: resolve(root, 'e2e/fixture/vite.config.mjs'), build: { outDir, emptyOutDir: true } });
    stamps[name][v] = JSON.parse(readFileSync(resolve(outDir, 'version.json'), 'utf-8')).version;
    manifests[name][v] = JSON.parse(readFileSync(resolve(outDir, 'cache-manifest.json'), 'utf-8'));
  }
}

const server = await startServer();
const failures = [];
let passed = 0;

async function scenario(browserName, name, mode) {
  const label = `${browserName}/${name}/${mode}`;
  const check = (ok, what, detail) => {
    if (ok) passed++;
    else failures.push(`${label}: ${what}${detail === undefined ? '' : ` (${JSON.stringify(detail)})`}`);
  };
  const { base, config } = configs[name];
  const dir = (v) => resolve(outRoot, name, v);
  const url = (rest = '') => `${server.origin}${base}${rest}`;
  server.set({ dir: dir('v1'), base, mode, swSuffix: '', manifestDir: '' });

  const browser =
    browserName === 'chromium' ? await chromium.launch({ channel: 'chrome', headless: true }) : await webkit.launch({ executablePath: webkitExecutable(), headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();

  const waitStamp = (v, p = page) =>
    p.waitForFunction((s) => window.fixture?.stamp === s, stamps[name][v], { timeout: 15000 }).then(
      () => true,
      () => false,
    );
  const swInfo = (p = page) =>
    p.evaluate(async (cacheName) => {
      const regs = await navigator.serviceWorker.getRegistrations();
      const cache = await caches.open(cacheName);
      const keys = (await cache.keys()).map((r) => {
        const u = new URL(r.url);
        return u.pathname + u.search;
      });
      return { regs: regs.length, controlled: !!navigator.serviceWorker.controller, keys, cacheNames: await caches.keys() };
    }, config.cacheName);
  const waitSwSettled = (p = page) =>
    p.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      await reg.update().catch(() => {});
      const sw = reg.installing ?? reg.waiting;
      if (sw) {
        await new Promise((r) => {
          sw.addEventListener('statechange', () => {
            if (sw.state === 'activated' || sw.state === 'redundant') r();
          });
        });
      }
    });
  const shellAssets = (v) =>
    manifests[name][v].files.map((f) => f.path).filter((p) => p.startsWith('assets/')).map((p) => `${base}${p}`);

  try {
    // 1. 初回: SW が入り、入口とアプリシェルを先読みする
    await page.goto(url('?pwa'));
    await page.evaluate(() => navigator.serviceWorker.ready);
    if (name === 'all') await page.evaluate(() => caches.open('legacy-workbox-precache'));
    await page.reload();
    check(await waitStamp('v1'), '1. v1 で起動');
    let info = await swInfo();
    check(info.controlled, '1. SW に制御される', info);
    check(info.keys.includes(base) && !info.keys.some((k) => k.includes('?')), '1. 入口はスコープの 1 キーだけ', info.keys);
    check(shellAssets('v1').every((a) => info.keys.includes(a)), '1. v1 のアプリシェルを先読み', info.keys);
    if (config.keepAssets) {
      const r = await page.evaluate(async (u) => {
        const res = await fetch(u, { headers: { Range: 'bytes=0-99' } });
        return { status: res.status, length: (await res.arrayBuffer()).byteLength };
      }, url('media/clip.bin'));
      check(r.status === 200 && r.length === 50000, '1. Range 要求に全体を 200 で返す', r);
    }

    // 2. 新しい版を出し、sw.js も変わってインストールし直されても、勝手に切り替わらない
    server.set({ dir: dir('v2'), swSuffix: 'changed-1' });
    await waitSwSettled();
    await page.reload();
    check(await waitStamp('v1'), '2. SW が入れ替わっても v1 のまま');
    await page.waitForFunction(() => window.fixture.updater.getState().checked, null, { timeout: 15000 });
    const state = await page.evaluate(() => window.fixture.updater.getState());
    check(state.available && state.note === '新しいバージョンがあります。', '2. 更新ありと判定', state);
    info = await swInfo();
    if (name === 'all') check(!info.cacheNames.includes('legacy-workbox-precache'), '2. deleteCaches の古いキャッシュを消す', info.cacheNames);
    if (config.keepAssets) check(info.keys.includes(`${base}media/clip.bin`), '2. 残すファイルがキャッシュにある', info.keys);

    // 3. 「更新を適用」: SW を解除せずに入れ替えて v2 になる
    await page.evaluate(() => {
      void window.fixture.updater.apply();
    });
    check(await waitStamp('v2'), '3. 適用で v2 になる');
    info = await swInfo();
    check(info.regs === 1 && info.controlled, '3. SW は登録されたまま', info);
    check(!info.keys.some((k) => k.includes('?')), '3. クエリ付きのエントリが残らない', info.keys);
    check(!shellAssets('v1').some((a) => info.keys.includes(a) && !shellAssets('v2').includes(a)), '3. v1 だけのアプリシェルを消す', info.keys);
    check(shellAssets('v2').every((a) => info.keys.includes(a)), '3. v2 のアプリシェルが揃う', info.keys);
    if (config.keepAssets) check(info.keys.includes(`${base}media/clip.bin`), '3. 残すファイルは消さない', info.keys);

    // 4. 通常のタブ (SW を共有している) は黙って入れ替わり、SW を解除しない
    server.set({ dir: dir('v3') });
    const tab = await context.newPage();
    await tab.goto(url());
    check(await waitStamp('v3', tab), '4. 通常のタブで v3 に自動更新');
    info = await swInfo(tab);
    check(info.regs === 1 && info.controlled, '4. 共有している SW を解除しない', info);

    // 5. オフラインでも起動できる
    await context.setOffline(true);
    await tab.reload().catch(() => {});
    check(await waitStamp('v3', tab), '5. オフラインで v3 が起動');
    await context.setOffline(false);

    // 6. 入れ替えたのに古いまま (= 直前に swap を試した記録がある) なら、最終手段に落ちる
    server.set({ dir: dir('v4') });
    await tab.evaluate(
      ([key, version]) => localStorage.setItem(key, JSON.stringify({ version, stage: 'swap', at: Date.now() })),
      [`${config.appId}.app-update-attempt.v1`, stamps[name].v4],
    );
    await tab.reload();
    check(await waitStamp('v4', tab), '6. reset で v4 になる');
    info = await swInfo(tab);
    check(info.regs === 0, '6. reset で SW を解除する', info);
    if (config.keepAssets) check(info.keys.includes(`${base}media/clip.bin`), '6. reset でも残すファイルは消さない', info.keys);
    await tab.close();

    // 7. 取得に失敗したら (マニフェストが別の版) 何も変えずに今の版のまま
    await page.goto(url('?pwa'));
    await waitSwSettled();
    await page.reload();
    check(await waitStamp('v4'), '7. PWA で v4 に戻る');
    server.set({ dir: dir('v5'), manifestDir: dir('v4') });
    const result = await page.evaluate(() => window.fixture.updater.apply());
    check(result === 'failed', '7. マニフェストが合わなければ failed', result);
    await page.reload();
    check(await waitStamp('v4'), '7. 失敗したら v4 のまま');
    info = await swInfo();
    check(!info.keys.some((k) => k.includes('?')), '7. 失敗しても取り直しのエントリが残らない', info.keys);

    // 8. 「キャッシュを削除」の直後にオフラインで起動しても開ける (入口とアプリシェルをその場で保存し直す)
    server.set({ dir: dir('v4'), manifestDir: '' });
    const unregistered = await page.evaluate(async () => {
      let calls = 0;
      const original = ServiceWorkerRegistration.prototype.unregister;
      ServiceWorkerRegistration.prototype.unregister = function () {
        calls++;
        return original.call(this);
      };
      try {
        await window.fixture.updater.clearCaches();
      } finally {
        ServiceWorkerRegistration.prototype.unregister = original;
      }
      return calls;
    });
    // 解除してすぐ登録し直すと、iOS の Safari はアプリを閉じた時点で登録が消える
    check(unregistered === 0, '8. PWA の削除では SW の登録を解除しない', unregistered);
    info = await swInfo();
    check(info.regs === 1, '8. 削除後も SW が登録されている', info);
    check(info.keys.includes(base) && info.keys.includes(`${base}index.html`), '8. 削除後に入口を保存し直す', info.keys);
    check(shellAssets('v4').every((a) => info.keys.includes(a)), '8. 削除後にアプリシェルを保存し直す', info.keys);
    if (config.keepAssets) {
      // 「すべてダウンロード」と同じく SW 経由で取ったら、応答の時点で保存が終わっている
      const saved = await page.evaluate(
        async ([u, cacheName]) => {
          const res = await fetch(u);
          const cache = await caches.open(cacheName);
          return res.ok && (await cache.match(u)) !== undefined;
        },
        [url('media/clip.bin'), config.cacheName],
      );
      check(saved, '8. SW 経由で取ったファイルは応答の時点で保存済み', saved);
    }
    await context.setOffline(true);
    await page.reload().catch(() => {});
    check(await waitStamp('v4'), '8. 削除直後にオフラインで v4 が起動');
    await context.setOffline(false);

    // 9. 削除したあとアプリを閉じて (ページをすべて閉じて) 開き直しても、SW の登録が残っていてオフラインで開ける。
    // WebKit は、解除した直後に登録し直しても削除予定が取り消されず、ページがすべて閉じた時点で登録が消える
    await page.evaluate(() => window.fixture.updater.clearCaches());
    await page.close();
    await new Promise((r) => setTimeout(r, 1000));
    await context.setOffline(true);
    const reopened = await context.newPage();
    await reopened.goto(url('?pwa')).catch(() => {});
    check(await waitStamp('v4', reopened), '9. 削除して閉じたあと、オフラインで v4 が起動');
    await context.setOffline(false);
    if (!(await waitStamp('v4', reopened))) await reopened.goto(url('?pwa')).catch(() => {});
    info = await swInfo(reopened).catch((e) => ({ error: String(e) }));
    check(info.regs === 1 && info.controlled, '9. 開き直しても SW が登録されたまま', info);
  } catch (error) {
    failures.push(`${label}: 例外 ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
  } finally {
    server.set({ manifestDir: '', swSuffix: '' });
    await browser.close();
  }
}

const browsers = (process.env.E2E_BROWSERS ?? 'chromium,webkit').split(',');
for (const browserName of browsers) {
  for (const name of Object.keys(configs)) {
    for (const mode of ['pages', 'plain']) {
      const before = failures.length;
      await scenario(browserName, name, mode);
      console.log(`${failures.length === before ? 'ok  ' : 'FAIL'} ${browserName}/${name}/${mode}`);
    }
  }
}
await server.close();

console.log(`\n${passed} 件成功、${failures.length} 件失敗`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(failures.length ? 1 : 0);
