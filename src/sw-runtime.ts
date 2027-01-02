/**
 * Service Worker の部品。Vite プラグインがビルド時に、アプリの設定と一緒に dist/sw.js の先頭へ埋め込む。
 * アプリ固有の SW の処理 (Web Push・画像キャッシュなど) は、そのあとに続けて書かれる。
 *
 * 受け持つのは「入口へのナビゲーション」「アプリシェル」「残すファイル (keepAssets)」だけで、
 * どれもキャッシュ優先で配信する。オンラインで起動しても手元のバージョンのまま動き、
 * 更新はページ側 (client.ts) が新しいアプリシェルをこのキャッシュへ揃えてから入口を差し替えて行う。
 * それ以外の要求には触らないので、後ろに書かれたアプリ固有の fetch リスナーが受け取る。
 */

import {
  type AppUpdateConfig,
  CLEAR_CACHES_MESSAGE,
  isEntryPath,
  isHashedPath,
  isKeepAssetPath,
  isPassthroughPath,
  isShellPath,
  listReferencedAssetPaths,
  normalizeCacheManifest,
  UPDATE_QUERY_PARAM,
} from './shared.js';

declare const self: ServiceWorkerGlobalScope & {
  __PWA_APP_UPDATE_CONFIG__: AppUpdateConfig;
  pwaAppUpdate: PwaAppUpdateWorker;
};

export interface PwaAppUpdateWorker {
  config: AppUpdateConfig;
  /** この部品が応答する要求か。アプリ固有の fetch リスナーはこれが真の要求に触らない */
  handles(request: Request): boolean;
}

const config = self.__PWA_APP_UPDATE_CONFIG__;
const CACHE_NAME = config.cacheName;

const scope = () => self.registration.scope;
const scopeUrl = (path: string) => new URL(path, scope()).toString();

/** スコープからの相対パス。スコープの外なら null */
const toPath = (url: URL): string | null => {
  const scopePath = new URL(scope()).pathname;
  return url.pathname.startsWith(scopePath) ? url.pathname.slice(scopePath.length) : null;
};

const isHtmlResponse = (response: Response) => (response.headers.get('Content-Type') ?? '').includes('text/html');

/**
 * リダイレクトを経由したレスポンスはナビゲーションへそのまま返せない
 * (iOS Safari は "Response served by service worker has redirections" で起動を拒否する)。
 * Cloudflare Pages は /index.html を / へ転送するので必ず通る。ボディを包み直してリダイレクト情報を落とす。
 */
const stripRedirect = async (response: Response): Promise<Response> => {
  if (!response.redirected) return response;
  const body = await response.blob();
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

type Kind = 'entry' | 'shell' | 'keep';

/** 要求をどう扱うか。null なら触らない */
const classify = (request: Request): Kind | null => {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (url.searchParams.has(UPDATE_QUERY_PARAM)) return null;
  const path = toPath(url);
  if (path === null || isPassthroughPath(path, config)) return null;
  if (request.mode === 'navigate') {
    // 入口は 1 つのページなので、クエリ付き ("/?pwa" や共有リンク) で開いてもスコープのキーで扱う。
    // クエリごとに別キーで保存すると、更新で入口を差し替えても古い版が残り続けてしまう
    return isEntryPath(path) || config.spaFallback !== false ? 'entry' : null;
  }
  if (isShellPath(path, config)) return 'shell';
  if (isKeepAssetPath(path, config)) return 'keep';
  return null;
};

/** 先読みが揃わなかったとき (配信の切り替わりの途中など) に、待ってから取り直す間隔 */
const PRECACHE_RETRY_DELAYS_MS = [1000, 3000];

const fetchEntry = async (signal?: AbortSignal): Promise<Response | null> => {
  const response = await fetch(scopeUrl('index.html'), { cache: 'no-store', signal });
  return response.status === 200 && isHtmlResponse(response) ? stripRedirect(response) : null;
};

/** マニフェストに載っているアプリシェル。マニフェストが無い・読めないなら null */
const fetchShellPaths = async (signal?: AbortSignal): Promise<string[] | null> => {
  try {
    const res = await fetch(scopeUrl(`cache-manifest.json?t=${Date.now()}`), { cache: 'no-store', signal });
    const manifest = res.ok ? normalizeCacheManifest(await res.json()) : null;
    return manifest && manifest.files.map((f) => f.path).filter((path) => isShellPath(path, config));
  } catch {
    return null;
  }
};

/** キャッシュに無ければ取って保存する。保存されていれば真。refresh なら、HTTP キャッシュの古いものも使わない */
const ensureCached = async (cache: Cache, path: string, refresh = false): Promise<boolean> => {
  const url = scopeUrl(path);
  try {
    if (await cache.match(url, { ignoreVary: true })) return true;
    // 配信が切り替わる途中は、まだ無い・もう無いファイルの代わりに index.html が返る。assets/ の恒久キャッシュの
    // 指定が付いたまま HTTP キャッシュに残ることがあるので、2 回目は HTTP キャッシュを使わずに取り直す
    for (const mode of refresh ? (['no-cache', 'reload'] as const) : (['default', 'reload'] as const)) {
      const response = await fetch(url, { cache: mode });
      if (response.status === 200 && !isHtmlResponse(response)) {
        await cache.put(url, await stripRedirect(response));
        return true;
      }
    }
  } catch {
    // 個別の失敗は呼び出し元が判断する
  }
  return false;
};

const ensureAllCached = async (cache: Cache, paths: string[]): Promise<boolean> =>
  (await Promise.all(paths.map((path) => ensureCached(cache, path)))).every(Boolean);

/** 入口の HTML が読み込む assets/ のファイル */
const referencedBy = async (entry: Response): Promise<string[]> =>
  listReferencedAssetPaths(await entry.clone().text(), new URL(scope()).pathname, config.assetsDir);

/**
 * 1 回分の先読み。全部揃ったら真。入口は、それが読み込むファイルを保存し終えたときだけ保存する。
 * 入口だけが残ると、その版のファイルがサーバーから消えたあとは、オンラインでも真っ白のまま戻れなくなる
 */
const precacheOnce = async (cache: Cache, isLast: boolean): Promise<boolean> => {
  const shellPaths = await fetchShellPaths();
  const ensureShell = async (refresh: boolean) => {
    const results = await Promise.all(
      (shellPaths ?? []).map(async (path) => {
        const hashed = isHashedPath(path, config);
        return (await ensureCached(cache, path, refresh && !hashed)) || !hashed;
      }),
    );
    return shellPaths !== null && results.every(Boolean);
  };

  // すでに動く入口があるなら上書きしない。sw.js 自体が更新されてインストールし直されたときに、
  // ページ側の更新処理を通さず新しいバージョンへ切り替わってしまうのを防ぐ
  const saved = await cache.match(scope());
  if (saved && (await ensureAllCached(cache, await referencedBy(saved)))) return ensureShell(false);

  const entry = await fetchEntry();
  if (!entry) return false;
  const referenced = await referencedBy(entry);
  // 入口とマニフェストが別のデプロイのもの。少し待てば揃うことが多い。最後まで揃わなければ、受け取った入口の
  // 版で起動できるようにしておく (新しい版へは、次に開いたときのページ側の更新で移る)
  const sameDeploy = shellPaths !== null && referenced.every((path) => shellPaths.includes(path));
  if (!sameDeploy && !isLast) return false;
  if (!(await ensureAllCached(cache, referenced))) return false;
  // 名前にハッシュの無いファイルは、壊れた入口と一緒に残っていた前の版のものかもしれない。入口より先に消し、
  // このあとの取り直しが失敗・中断しても、次に要るときにネットワークから取るようにする
  const oldFiles = (await cache.keys()).filter((request) => {
    const path = toPath(new URL(request.url));
    return path !== null && isShellPath(path, config) && !isHashedPath(path, config);
  });
  await Promise.all(oldFiles.map((request) => cache.delete(request)));
  // PWA の起動は index.html ではなくスコープへのナビゲーションになる。同じ内容を両方のキーで保存する
  await cache.put(scopeUrl('index.html'), entry.clone());
  await cache.put(scope(), entry);
  // 残りは起動には要らないので、入口の保存を待たせない
  return (await ensureShell(true)) && sameDeploy;
};

/** アプリの起動に必要なファイルを先読みする */
const precacheAppShell = async (): Promise<void> => {
  for (let i = 0; i <= PRECACHE_RETRY_DELAYS_MS.length; i++) {
    if (i > 0) await new Promise((resolve) => setTimeout(resolve, PRECACHE_RETRY_DELAYS_MS[i - 1]));
    // 待っている間にページの更新処理 (reset) がキャッシュを消すことがある。消えたキャッシュに書き続けないよう、毎回開き直す
    const cache = await caches.open(CACHE_NAME);
    // 取れなくても登録自体は続ける (次に開いたときの respondEntry が先読みし直す)
    const complete = await precacheOnce(cache, i === PRECACHE_RETRY_DELAYS_MS.length).catch(() => false);
    if (complete || !navigator.onLine) break;
  }
};

/** 始まってからこれより長い先読みには相乗りしない (返ってこない通信が 1 本あると、いつまでも終わらない) */
const FILL_SHARE_LIMIT_MS = 15000;
let filling: Promise<void> | null = null;
let fillingSince = 0;

/** アプリシェルを先読みする。走っている先読みがあれば相乗りする */
const fillAppShell = (): Promise<void> => {
  if (filling && Date.now() - fillingSince < FILL_SHARE_LIMIT_MS) return filling;
  fillingSince = Date.now();
  const run = (filling = precacheAppShell().finally(() => {
    if (filling === run) filling = null;
  }));
  return run;
};

/** 「キャッシュを削除」の取り直しにかけてよい時間。ページが返事を待つ時間 (60 秒) より短くして、失敗と伝えたあとに消さないようにする */
const REDOWNLOAD_LIMIT_MS = 45000;

/**
 * アプリの起動に必要なファイルを、HTTP キャッシュも使わずに全部取り直す。Cache Storage には触らない。
 * 1 つでも取れないか、入口とマニフェストが別のデプロイのものなら例外にする
 */
const downloadAppShell = async (signal: AbortSignal): Promise<[path: string, response: Response][]> => {
  const [entry, shellPaths] = await Promise.all([fetchEntry(signal), fetchShellPaths(signal)]);
  if (!entry || !shellPaths) throw new Error('index.html か cache-manifest.json が取れない');
  if (!(await referencedBy(entry)).every((path) => shellPaths.includes(path))) throw new Error('配信の切り替わりの途中');
  const files = await Promise.all(
    shellPaths.map(async (path): Promise<[string, Response]> => {
      const response = await fetch(scopeUrl(path), { cache: 'reload', signal });
      if (response.status !== 200 || isHtmlResponse(response)) throw new Error(path);
      // 本文の途中で通信が切れることもあるので、最後まで受け取っておく
      const { status, statusText, headers } = response;
      return [path, new Response(await response.blob(), { status, statusText, headers })];
    }),
  );
  return [...files, ['index.html', entry.clone()], ['', entry]];
};

const putInCache = async (cache: Cache, key: Request | string, response: Response) => {
  try {
    await cache.put(key, await stripRedirect(response));
  } catch {
    // 保存に失敗しても配信は続ける
  }
};

/**
 * 入口への画面遷移。保存した入口は、それが読み込むファイルがある (補える) ときだけ使う。無ければネットワークの入口を返す。
 * 受け取った入口はここでは保存せず、ファイルが揃うことを確かめる先読みに任せる
 */
const respondEntry = async (event: FetchEvent): Promise<Response> => {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(scope(), { ignoreVary: true });
  if (cached && (await ensureAllCached(cache, await referencedBy(cached)))) return stripRedirect(cached);
  try {
    const response = await fetch(event.request);
    event.waitUntil(fillAppShell());
    return response;
  } catch (error) {
    // オフラインでは、あるもので応える
    if (cached) return stripRedirect(cached);
    throw error;
  }
};

const respond = async (request: Request, kind: Exclude<Kind, 'entry'>): Promise<Response> => {
  const cache = await caches.open(CACHE_NAME);
  // 先読みの fetch とページからの読み込み (module script は Origin 付き) でリクエストヘッダーが
  // 違うので、Vary: Origin を返すサーバーでも一致させる
  const cached = await cache.match(request, { ignoreVary: true });
  if (cached) return cached;
  // <audio> は Range 付きで要求し、サーバーは 206 (部分応答) を返す。206 は Cache Storage に
  // 保存できないので、Range を外して全体を取り、200 として保存・応答する
  const isRange = kind === 'keep' && config.keepAssets?.rangeRequests === true && request.headers.has('range');
  let response = isRange ? await fetch(request.url, { credentials: 'same-origin' }) : await fetch(request);
  // 配信が切り替わる途中に assets/ の代わりに返った index.html は、恒久キャッシュの指定が付いていることがある。
  // そのまま渡すと Chrome はそれを覚え、あとで本物が揃っても使い続けて起動しない。取り直し、だめなら無いものとして返す
  if (kind === 'shell' && isHashedPath(toPath(new URL(request.url)) ?? '', config) && isHtmlResponse(response)) {
    response = await fetch(request.url, { cache: 'reload', credentials: 'same-origin' });
    if (isHtmlResponse(response)) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  // 存在しないファイルにも index.html を 200 で返すサーバーがあるので、HTML が返ったら保存しない。
  // サーバー停止中の 502 なども保存しない
  const storable = response.status === 200 && !isHtmlResponse(response);
  if (storable) {
    const saving = putInCache(cache, isRange ? request.url : request, response.clone());
    // ページの fetch() (「すべてダウンロード」など) は、受け取ってすぐキャッシュを数え直すことがある。
    // 保存を終えてから応答し、直後に 1 件足りなく見えないようにする。
    // <img> や <audio>、スクリプトなどの読み込み (destination が空でない) は待たせない
    if (request.destination === '') await saving;
  }
  return response;
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      await fillAppShell();
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const prefixes = config.deleteCaches ?? [];
      if (prefixes.length > 0) {
        const names = await caches.keys();
        await Promise.all(
          names
            .filter((name) => name !== CACHE_NAME && prefixes.some((p) => name.startsWith(p)))
            .map((name) => caches.delete(name)),
        );
      }
      await self.clients.claim();
    })(),
  );
});

// 「キャッシュを削除」(ページの clearCaches())。ページ側で消すと、WebKit では動いている SW が
// 消す前の中身を見続ける (消したファイルを配信し続けて保存し直さない、作り直したキャッシュが見えない)。
// SW 自身が消して、終わったら返事をする。途中で通信が切れても開けなくならないよう、先に全部取り直し、
// 揃わなければ何も消さない
self.addEventListener('message', (event) => {
  const data = event.data as { type?: unknown } | null;
  if (data?.type !== CLEAR_CACHES_MESSAGE) return;
  const port = event.ports[0];
  port?.postMessage({ type: 'accepted' });
  event.waitUntil(
    (async () => {
      let ok = false;
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), REDOWNLOAD_LIMIT_MS);
      try {
        const files = await downloadAppShell(abort.signal);
        // 中身を 1 件ずつ消すと、WebKit ではそのあと同じ URL を保存しても見えないことがあるので、まるごと消して作り直す
        await caches.delete(CACHE_NAME);
        const cache = await caches.open(CACHE_NAME);
        for (const [path, response] of files) await cache.put(scopeUrl(path), response);
        ok = true;
      } catch {
        // 失敗はページへ返す
      }
      clearTimeout(timer);
      port?.postMessage({ type: 'done', ok });
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const kind = classify(event.request);
  if (!kind) return;
  event.respondWith(kind === 'entry' ? respondEntry(event) : respond(event.request, kind));
  // 後ろに書かれたアプリ固有の fetch リスナーには渡さない
  event.stopImmediatePropagation();
});

self.pwaAppUpdate = {
  config,
  handles: (request) => classify(request) !== null,
};
