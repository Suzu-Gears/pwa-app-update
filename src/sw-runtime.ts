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
  isKeepAssetPath,
  isPassthroughPath,
  isShellPath,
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

/** アプリの起動に必要なファイルを先読みする。入口が保存されていれば真 */
const precacheAppShell = async (): Promise<boolean> => {
  const cache = await caches.open(CACHE_NAME);
  try {
    // すでに入口があるなら上書きしない。sw.js 自体が更新されてインストールし直されたときに、
    // ページ側の更新処理を通さず新しいバージョンへ切り替わってしまうのを防ぐ
    if (!(await cache.match(scope()))) {
      const response = await fetch(scopeUrl('index.html'), { cache: 'no-store' });
      if (response.status === 200 && isHtmlResponse(response)) {
        const shell = await stripRedirect(response);
        // PWA の起動は index.html ではなくスコープへのナビゲーションになる。同じ内容を両方のキーで保存する
        await cache.put(scopeUrl('index.html'), shell.clone());
        await cache.put(scope(), shell);
      }
    }
  } catch {
    // 取れなくても登録自体は続ける (ランタイムキャッシュで補う)
  }
  const precacheShell = async () => {
    const res = await fetch(scopeUrl(`cache-manifest.json?t=${Date.now()}`), { cache: 'no-store' });
    if (!res.ok) return;
    const manifest = normalizeCacheManifest(await res.json());
    if (!manifest) return;
    await Promise.all(
      manifest.files
        .map((f) => f.path)
        .filter((path) => isShellPath(path, config))
        .map(async (path) => {
          const url = scopeUrl(path);
          if (await cache.match(url, { ignoreVary: true })) return;
          try {
            const response = await fetch(url);
            // 読み込み中にデプロイが入れ替わると、消えたファイルの代わりに index.html が返る
            if (response.status === 200 && !isHtmlResponse(response)) await cache.put(url, await stripRedirect(response));
          } catch {
            // 個別の失敗は無視する
          }
        }),
    );
  };
  try {
    await precacheShell();
  } catch {
    // マニフェストが無い環境でも登録自体は続ける
  }
  return (await cache.match(scope())) !== undefined;
};

const putInCache = async (cache: Cache, key: Request | string, response: Response) => {
  try {
    await cache.put(key, await stripRedirect(response));
  } catch {
    // 保存に失敗しても配信は続ける
  }
};

const respond = async (request: Request, kind: Kind): Promise<Response> => {
  const cache = await caches.open(CACHE_NAME);
  const key: Request | string = kind === 'entry' ? scope() : request;
  // 先読みの fetch とページからの読み込み (module script は Origin 付き) でリクエストヘッダーが
  // 違うので、Vary: Origin を返すサーバーでも一致させる
  const cached = await cache.match(key, { ignoreVary: true });
  if (cached) return kind === 'entry' ? stripRedirect(cached) : cached;
  try {
    // <audio> は Range 付きで要求し、サーバーは 206 (部分応答) を返す。206 は Cache Storage に
    // 保存できないので、Range を外して全体を取り、200 として保存・応答する
    const isRange = kind === 'keep' && config.keepAssets?.rangeRequests === true && request.headers.has('range');
    const response = isRange ? await fetch(request.url, { credentials: 'same-origin' }) : await fetch(request);
    // 存在しないファイルにも index.html を 200 で返すサーバーがあるので、入口以外で HTML が返ったら保存しない。
    // サーバー停止中の 502 なども保存しない
    const storable = response.status === 200 && (kind === 'entry') === isHtmlResponse(response);
    if (storable) {
      const saving = putInCache(cache, isRange ? request.url : key, response.clone());
      // ページの fetch() (「すべてダウンロード」など) は、受け取ってすぐキャッシュを数え直すことがある。
      // 保存を終えてから応答し、直後に 1 件足りなく見えないようにする。
      // <img> や <audio>、スクリプトなどの読み込み (destination が空でない) は待たせない
      if (request.destination === '') await saving;
    }
    return response;
  } catch (error) {
    // オフラインでの画面遷移 (起動・リロード) は入口のキャッシュで受ける
    if (kind === 'entry') {
      const fallback = await cache.match(scope());
      if (fallback) return stripRedirect(fallback);
    }
    throw error;
  }
};

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      await precacheAppShell();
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
// SW 自身が消して先読みし直し、終わったら返事をする
self.addEventListener('message', (event) => {
  const data = event.data as { type?: unknown } | null;
  if (data?.type !== CLEAR_CACHES_MESSAGE) return;
  const port = event.ports[0];
  port?.postMessage({ type: 'accepted' });
  event.waitUntil(
    (async () => {
      let ok = false;
      try {
        // 中身を 1 件ずつ消すと、WebKit ではそのあと同じ URL を保存しても見えないことがあるので、まるごと消して作り直す
        await caches.delete(CACHE_NAME);
        ok = await precacheAppShell();
      } catch {
        // 失敗はページへ返す
      }
      port?.postMessage({ type: 'done', ok });
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const kind = classify(event.request);
  if (!kind) return;
  event.respondWith(respond(event.request, kind));
  // 後ろに書かれたアプリ固有の fetch リスナーには渡さない
  event.stopImmediatePropagation();
});

self.pwaAppUpdate = {
  config,
  handles: (request) => classify(request) !== null,
};
