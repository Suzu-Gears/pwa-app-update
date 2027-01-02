// 実際のブラウザで更新の流れを確かめる。
// パッケージをビルド → テスト用アプリを設定ごとに 5 つの版でビルド → テスト用サーバーで配信を切り替えながら、
// Chrome と WebKit (Playwright) × 設定 (all / split) × サーバー (pages / plain) の組み合わせを並べて流す。
//
// 使い方: npm run test:e2e
//   E2E_BROWSERS=chromium で片方だけ。E2E_CONCURRENCY で並べる数 (既定 8)。WebKit は PLAYWRIGHT_BROWSERS_PATH (既定 /Volumes/Dev/.cache/ms-playwright) から読む。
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

const failures = [];
let passed = 0;

async function scenario(server, browserName, name, mode) {
  const label = `scenario ${browserName}/${name}/${mode}`;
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 条件が成り立つまで待つ */
const until = async (test, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await test()) return true;
  return false;
};

/**
 * 配信の切り替わりの途中 (入口の HTML は前の版、ほかは新しい版) に先読みしても、オフラインで起動できるか。
 * 入口だけが保存され、それが読み込むファイルが無い状態になると、オフラインでは真っ白になる。
 */
async function deployRace(server, browserName, name, mode) {
  const label = `deployRace ${browserName}/${name}/${mode}`;
  const { base, config } = configs[name];
  const dir = (v) => resolve(outRoot, name, v);
  const url = `${server.origin}${base}?pwa`;
  const settled = { dir: dir('v1'), base, mode, swSuffix: '', manifestDir: '', entryDir: '', entryHits: Infinity, extraDir: '', missingHits: 0, missingMatch: '', slowMatch: '', hangOnce: '' };
  const browser =
    browserName === 'chromium' ? await chromium.launch({ channel: 'chrome', headless: true }) : await webkit.launch({ executablePath: webkitExecutable(), headless: true });

  const run = async (what, body) => {
    const check = (ok, detail) => {
      if (ok) passed++;
      else failures.push(`${label}: ${what}${detail === undefined ? '' : ` (${JSON.stringify(detail)})`}`);
    };
    const context = await browser.newContext();
    const page = await context.newPage();
    const stampIs = (v) =>
      page.waitForFunction((s) => window.fixture?.stamp === s, stamps[name][v], { timeout: 5000 }).then(
        () => true,
        () => false,
      );
    /** 保存した入口の HTML が読み込むファイルのうち、キャッシュに無いもの。入口が無ければ null */
    const missing = () =>
      page.evaluate(
        async ([cacheName, scope]) => {
          const cache = await caches.open(cacheName);
          const entry = await cache.match(scope);
          if (!entry) return null;
          const html = await entry.text();
          const paths = [...html.matchAll(/(?:src|href)="([^"]*assets\/[^"]+)"/g)].map((m) => m[1]);
          const found = await Promise.all(paths.map((p) => cache.match(new URL(p, location.href).href, { ignoreVary: true })));
          return paths.filter((_, i) => !found[i]);
        },
        [config.cacheName, `${server.origin}${base}`],
      );
    /** 名前にハッシュの無いアプリシェルが、どの版のものか */
    const plainFileVersion = () =>
      page.evaluate(
        async ([cacheName, url]) => (await (await caches.open(cacheName)).match(url))?.text(),
        [config.cacheName, `${server.origin}${base}icons/build.txt`],
      );
    const offlineBoots = async (v) => {
      await context.setOffline(true);
      await page.reload().catch(() => {});
      const ok = await stampIs(v);
      await context.setOffline(false);
      return ok;
    };
    const install = async () => {
      await page.goto(url);
      await page.evaluate(() => navigator.serviceWorker.ready);
      await page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 15000 });
    };
    /** 恒久キャッシュの assets/ は、サーバーから消えてもブラウザの HTTP キャッシュから取り戻せる。それも無い状態にする */
    const forgetHttpCache = async () => {
      if (browserName !== 'chromium') return;
      const cdp = await context.newCDPSession(page);
      await cdp.send('Network.clearBrowserCache');
      await cdp.detach();
    };
    const reinstallSw = async (suffix) => {
      server.set({ swSuffix: suffix });
      await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        const changed = new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
        await reg.update();
        await changed;
      });
    };
    const clear = () => page.evaluate(() => window.fixture.updater.clearCaches());
    /** キャッシュが空の状態から先読みさせる */
    const refill = async (suffix) => {
      await page.evaluate((n) => caches.delete(n), config.cacheName);
      await reinstallSw(suffix);
    };
    /** refill と同じ。終わるのは待たない */
    const startRefill = async (suffix) => {
      server.set({ swSuffix: suffix });
      await page.evaluate(async (n) => {
        await caches.delete(n);
        void (await navigator.serviceWorker.ready).update();
      }, config.cacheName);
    };
    try {
      server.set(settled);
      await body({ page, check, stampIs, missing, offlineBoots, install, reinstallSw, clear, refill, startRefill, forgetHttpCache, plainFileVersion });
    } catch (error) {
      failures.push(`${label}: ${what}: 例外 ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
    } finally {
      server.set(settled);
      await context.close();
    }
  };

  // ページの表示と、SW の 1 回目の先読みだけが前の版の HTML を受け取る
  const midway = { dir: dir('v2'), entryDir: dir('v1'), entryHits: Infinity, extraDir: dir('v1') };
  try {
    await run('10. 初回の先読み中に切り替わりが済めば、新しい版で揃う', async ({ check, missing, offlineBoots, install }) => {
      server.set({ ...midway, entryHits: 2 });
      await install();
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    await run('11. 切り替わりが済まなくても、受け取った入口のファイルを揃える', async ({ check, missing, offlineBoots, install }) => {
      server.set(midway);
      await install();
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v1'), 'オフラインで v1');
    });
    await run('12. 「キャッシュを削除」が切り替わりと重なったら何も消さず、済んでから押せば入れ替わる', async ({ check, offlineBoots, install, clear }) => {
      await install();
      server.set({ ...midway, entryHits: 1 });
      check((await clear()) === false, '偽を返す');
      check(await offlineBoots('v1'), 'オフラインで v1');
      check((await clear()) === true, '真を返す');
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    await run('13. 入口のファイルがもう取れないなら、入口を保存しない', async ({ page, check, stampIs, missing, offlineBoots, install, refill, forgetHttpCache }) => {
      await install();
      await forgetHttpCache();
      server.set({ ...midway, extraDir: '' });
      await refill('refill-13');
      check((await missing()) === null, await missing());
      server.set({ entryDir: '' });
      await page.reload();
      check(await stampIs('v2'), '切り替わりが済めば v2 で起動');
      check(await offlineBoots('v2'), 'そのあとオフラインでも v2');
    });
    const breakCache = (page) =>
      page.evaluate(async (cacheName) => {
        const cache = await caches.open(cacheName);
        for (const r of await cache.keys()) if (r.url.includes('/assets/')) await cache.delete(r);
      }, config.cacheName);
    await run('14. すでに壊れたキャッシュは、SW の入れ直しで足りないファイルを補う', async ({ page, check, missing, offlineBoots, install, reinstallSw, plainFileVersion }) => {
      await install();
      await breakCache(page);
      server.set({ dir: dir('v2'), extraDir: dir('v1') });
      await reinstallSw('heal-1');
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v1'), '版は勝手に変えず、オフラインで v1');
      check((await plainFileVersion()) === 'v1', 'ハッシュの無いファイルも v1 のまま');
    });
    await run('15. 補えないほど古ければ、新しい版で保存し直す', async ({ page, check, missing, offlineBoots, install, reinstallSw, forgetHttpCache, plainFileVersion }) => {
      await install();
      await forgetHttpCache();
      await breakCache(page);
      server.set({ dir: dir('v2') });
      await reinstallSw('heal-2');
      check((await plainFileVersion()) === 'v2', 'ハッシュの無いファイルも v2');
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    await run('16. JS の代わりに index.html が返ってきても、あとで取り直す', async ({ check, missing, offlineBoots, install, refill }) => {
      await install();
      server.set({ dir: dir('v2'), missingHits: 2 });
      await refill('refill-16');
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    const hasLazy = (page) => page.evaluate(async (n) => (await (await caches.open(n)).keys()).some((r) => r.url.includes('/lazy-')), config.cacheName);
    await run('17. CSS だけ取れないなら入口を保存しない', async ({ check, missing, install, refill, forgetHttpCache }) => {
      await install();
      await forgetHttpCache();
      server.set({ missingHits: Infinity, missingMatch: '.css' });
      await refill('refill-17');
      check((await missing()) === null, await missing());
    });
    await run('18. 後読みのファイルが欠けたら取り直す', async ({ page, check, install, refill, forgetHttpCache }) => {
      await install();
      await forgetHttpCache();
      server.set({ missingHits: 2, missingMatch: 'lazy-' });
      await refill('refill-18');
      check(await hasLazy(page), '後読みのファイルがある');
    });
    await run('19. 入口が動くときも、欠けた後読みのファイルを補う', async ({ page, check, install, reinstallSw }) => {
      await install();
      await page.evaluate(async (n) => {
        const c = await caches.open(n);
        for (const r of await c.keys()) if (r.url.includes('/lazy-')) await c.delete(r);
      }, config.cacheName);
      check(!(await hasLazy(page)), '前提: 消えている');
      await reinstallSw('lazy-1');
      check(await hasLazy(page), '補われている');
    });
    // 先読みを諦めたあとの画面遷移で、ファイルの揃わない入口を保存すると、切り替わりが済んでも真っ白のまま戻れない
    const recovers = async ({ page, check, stampIs, missing, offlineBoots }) => {
      server.set({ dir: dir('v2'), entryDir: '', extraDir: '' });
      await page.reload();
      check(await stampIs('v2'), '切り替わりが済めば v2 で起動');
      check(await until(async () => (await missing())?.length === 0), 'v2 の入口を保存し直す');
      check(await until(() => hasLazy(page)), '後読みのファイルも揃う');
      check(await offlineBoots('v2'), 'そのあとオフラインでも v2');
    };
    await run('20. 先読みを諦めたまま、切り替わりの途中で開き直しても、済めば戻る', async (t) => {
      await t.install();
      await t.forgetHttpCache();
      server.set({ ...midway, extraDir: '' });
      await t.refill('refill-20');
      await t.page.reload();
      t.check(((await t.missing()) ?? []).length === 0, '揃わない入口を保存しない');
      await recovers(t);
    });
    await run('21. 入口だけが先に新しくなった場合も、済めば戻る', async (t) => {
      await t.install();
      await t.forgetHttpCache();
      server.set({ entryDir: dir('v2') });
      await t.refill('refill-21');
      await t.page.reload();
      t.check(((await t.missing()) ?? []).length === 0, '揃わない入口を保存しない');
      await recovers(t);
    });
    await run('22. SW の入れ直しで補えなかった壊れたキャッシュも、次に開いたときに直る', async (t) => {
      await t.install();
      await t.forgetHttpCache();
      await breakCache(t.page);
      server.set({ ...midway, extraDir: '' });
      await t.reinstallSw('heal-3');
      await recovers(t);
    });
    await run('23. 壊れたキャッシュは、前の版のファイルが取れる間は、開くだけで補う', async ({ page, check, stampIs, missing, offlineBoots, install }) => {
      await install();
      await breakCache(page);
      server.set({ dir: dir('v2'), extraDir: dir('v1') });
      await page.reload();
      check(await stampIs('v1'), '版は勝手に変えない');
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v1'), 'オフラインで v1');
    });
    await run('24. 起動に要らないファイルが遅くても、入口は先に保存する', async ({ check, missing, offlineBoots, install, startRefill }) => {
      await install();
      server.set({ dir: dir('v2'), slowMatch: 'build.txt' });
      await startRefill('refill-24');
      await sleep(2500);
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    await run('25. オフラインの「キャッシュを削除」は、待たずに失敗を返す', async ({ page, check, install, clear }) => {
      await install();
      await page.context().setOffline(true);
      const from = Date.now();
      check((await clear()) === false, '偽を返す');
      check(Date.now() - from < 900, Date.now() - from);
    });
    await run('26. 先読みの途中でもう一度「キャッシュを削除」しても、保存し直す', async ({ check, missing, offlineBoots, install, clear }) => {
      await install();
      server.set({ dir: dir('v2'), slowMatch: 'build.txt' });
      const first = clear().catch(() => {});
      await sleep(1500);
      server.set({ slowMatch: '' });
      await clear();
      check((await missing())?.length === 0, await missing());
      check(await offlineBoots('v2'), 'オフラインで v2');
      await first;
    });
    await run('27. 先読みの通信が 1 本返ってこなくても、開き直すうちに保存し直す', async ({ page, check, missing, offlineBoots, install }) => {
      await install();
      server.set({ hangOnce: 'cache-manifest.json' });
      await page.evaluate((n) => caches.delete(n), config.cacheName);
      await sleep(500);
      check(
        await until(async () => {
          await page.reload();
          await sleep(1500);
          return (await missing())?.length === 0;
        }, 22000),
        '入口を保存し直す',
      );
      check(await offlineBoots('v1'), 'オフラインで v1');
    });
    await run('28. 直す途中でハッシュの無いファイルが取れなくても、前の版のものを残さない', async ({ page, check, stampIs, install, forgetHttpCache }) => {
      await install();
      await forgetHttpCache();
      await breakCache(page);
      server.set({ dir: dir('v2'), missingHits: Infinity, missingMatch: 'build.txt' });
      await page.reload();
      check(await stampIs('v2'), 'v2 で起動');
      await sleep(6000);
      server.set({ missingHits: 0 });
      const text = await page.evaluate(async (u) => (await fetch(u)).text(), `${server.origin}${base}icons/build.txt`);
      check(text === 'v2', text);
    });
    await run('29. 取り直しを待つ間にページがキャッシュを消しても、保存し直す', async ({ page, check, missing, offlineBoots, install, startRefill }) => {
      await install();
      server.set({ ...midway, entryHits: 2 });
      await startRefill('refill-29');
      await sleep(500);
      await page.evaluate((n) => caches.delete(n), config.cacheName);
      check(await until(async () => (await missing())?.length === 0), '入口を保存し直す');
      check(await offlineBoots('v2'), 'オフラインで v2');
    });
    for (const controlled of [true, false]) {
      await run(`30. 途中で取れなくなったら、「キャッシュを削除」は何も消さず失敗を返す (SW の制御: ${controlled})`, async ({ page, check, offlineBoots, install, clear, forgetHttpCache }) => {
        await install();
        await forgetHttpCache();
        if (!controlled) await page.evaluate(() => Object.defineProperty(navigator.serviceWorker, 'controller', { value: null }));
        const keys = () => page.evaluate(async (n) => (await (await caches.open(n)).keys()).map((r) => r.url).sort().join(), config.cacheName);
        const before = await keys();
        server.set({ dir: dir('v2'), missingHits: Infinity, missingMatch: 'lazy-' });
        check((await clear()) === false, '偽を返す');
        check((await keys()) === before, '何も変わっていない');
        check(await offlineBoots('v1'), 'オフラインで v1');
        if (!controlled) await page.evaluate(() => Object.defineProperty(navigator.serviceWorker, 'controller', { value: null }));
        server.set({ missingHits: 0 });
        check((await clear()) === true, '取れるようになれば真を返す');
        check(await offlineBoots('v2'), 'オフラインで v2');
      });
    }
  } finally {
    await browser.close();
  }
}

// 組み合わせごとに配信サーバーとブラウザを分け、並べて流す
const jobs = [];
for (const browserName of (process.env.E2E_BROWSERS ?? 'chromium,webkit').split(',')) {
  for (const name of Object.keys(configs)) {
    for (const mode of ['pages', 'plain']) {
      for (const flow of [scenario, deployRace]) jobs.push({ flow, browserName, name, mode });
    }
  }
}
const worker = async () => {
  for (let job = jobs.shift(); job; job = jobs.shift()) {
    const { flow, browserName, name, mode } = job;
    const label = `${browserName}/${name}/${mode}`;
    const server = await startServer();
    await flow(server, browserName, name, mode);
    await server.close();
    console.log(`${failures.some((f) => f.startsWith(`${flow.name} ${label}:`)) ? 'FAIL' : 'ok  '} ${flow.name} ${label}`);
  }
};
await Promise.all(Array.from({ length: Number(process.env.E2E_CONCURRENCY ?? 8) }, worker));

console.log(`\n${passed} 件成功、${failures.length} 件失敗`);
for (const f of failures) console.log(`  - ${f}`);
process.exit(failures.length ? 1 : 0);
