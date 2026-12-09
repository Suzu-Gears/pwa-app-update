/**
 * ページ側の更新処理。iOS の PWA などが抱え込むキャッシュを、明示的な手順で最新ビルドへ切り替える。
 *
 * - ビルドごとに version.json のビルド識別子 (ビルド時刻) が変わる。同じ識別子が JS へ
 *   __BUILD_STAMP__ として焼き込まれているので、「いま実際に動いているビルド」と
 *   サーバー上のビルドを直接比べられる (localStorage に版を覚えておく方式は、キャッシュが
 *   割れないまま「最新」と判定してしまうので使わない)
 * - 差があれば、新しいアプリシェルを Cache Storage へ先に揃えてから入口の index.html を
 *   差し替え、リロードする。SW は解除しない (下記)
 * - SW に制御されていないページは、ただリロードすればネットワークから最新が届く
 * - それでも古いままなら、最終手段 (SW 解除 + アプリシェル削除) に一度だけ落とす
 * - オフライン・取得失敗時は何もしない (手元のキャッシュのまま動き続ける)
 *
 * 通常の更新で SW を解除しない理由:
 * - Chrome では SW の登録がオリジン単位で、PWA と通常のタブが同じ SW を共有する。
 *   タブの自動更新で解除すると、PWA は次の起動まで SW を失い、オフラインで起動できなくなる
 * - Safari 以外の WebKit は、最後の SW 登録が消えると Cache Storage を丸ごと消す
 * - SW で Web Push を受けるアプリは、解除すると購読が消える
 */

import { messages as defaultMessages, type Messages } from './messages.js';
import {
  type AppUpdateConfig,
  type UpdateStage,
  attemptKey,
  CLEAR_CACHES_MESSAGE,
  formatVersionLabel,
  isEntryPath,
  isHashedPath,
  isKeepAssetPath,
  isShellPath,
  nextStage,
  normalizeCacheManifest,
  parseRecentAttempt,
  type CacheManifest,
  UPDATE_QUERY_PARAM,
} from './shared.js';

const FETCH_TIMEOUT_MS = 5000;
/** 「キャッシュを削除」を SW が受け付けたと返すまでの待ち時間。返さない SW (古い版) ならページ側で消す */
const CLEAR_ACCEPT_TIMEOUT_MS = 2000;
/** SW が削除と先読みし直しを終えるまでの待ち時間 */
const CLEAR_DONE_TIMEOUT_MS = 60000;
/** アプリシェルの取り直しの同時実行数 */
const SHELL_FETCH_CONCURRENCY = 6;

export interface AppUpdaterOptions extends AppUpdateConfig {
  /** いま動いているビルドの識別子。__BUILD_STAMP__ を渡す */
  buildStamp: string;
  /** いま動いているビルドの package.json の版。__APP_VERSION__ を渡す */
  appVersion: string | null;
  /** 配信の起点。import.meta.env.BASE_URL を渡す。既定は "/" */
  base?: string;
  /** 開発サーバーか。import.meta.env.DEV を渡す。真なら更新も SW の登録もしない */
  dev?: boolean;
  /**
   * SW を登録する場面。既定は "pwa" (ホーム画面から開いたときだけ)。
   * Web Push など通常のタブでも SW が要るアプリは "always"
   */
  registerServiceWorker?: 'pwa' | 'always' | 'never';
  /**
   * PWA での更新のしかた。既定は "prompt" (確認してバッジを出し、apply() を呼ばれたときだけ適用)。
   * "auto" は通常のタブと同じく黙って適用する。通常のタブは常に "auto"
   */
  pwaPolicy?: 'prompt' | 'auto';
  /** 黙って適用してよい場面か (入力中は見送る、など)。偽なら次の機会に回す */
  canApplyNow?: () => boolean;
  /** 裏からこの時間以上たって戻ったときに確認し直す (ミリ秒)。null なら確認し直さない */
  recheckOnVisibleAfterMs?: number | null;
  /** 最終手段で SW を解除するか。既定は真。Web Push を受けるアプリは偽にする */
  resetUnregisters?: boolean;
  /** PWA として開いているかの判定を差し替える */
  isPwa?: () => boolean;
}

export interface ServerVersionInfo {
  /** ビルド識別子 (Date.now() の文字列) */
  version: string;
  /** package.json の版 */
  appVersion: string | null;
}

export interface UpdateState {
  /** サーバー上の最新ビルド。未確認・取得失敗なら null */
  latest: ServerVersionInfo | null;
  /** 一度でも確認を終えたか */
  checked: boolean;
  available: boolean;
  checking: boolean;
  applying: boolean;
  /** 確認・適用の結果メッセージ (messages の文言) */
  note: string;
}

export type ApplyUpdateResult =
  /** リロードを始めた (呼び出し元には基本的に戻らない) */
  | 'reloading'
  /** 取得に失敗した。何も変えていないので、後で試し直せる */
  | 'failed'
  /** すでに最新、または試せる手段を使い切った */
  | 'skipped';

export interface AppUpdater {
  /** 起動時に 1 回呼ぶ。SW の登録と、更新の確認 (PWA) または黙った適用 (通常のタブ) をする */
  start(): void;
  /** 更新があるかを調べる (適用はしない)。showResult のときだけ「最新の状態です」なども出す */
  check(options?: { showResult?: boolean }): Promise<void>;
  /** 最新ビルドへ切り替える (PWA の「更新を適用」) */
  apply(): Promise<ApplyUpdateResult>;
  /**
   * このアプリのキャッシュを消す (「キャッシュを削除」)。SW を使う場面では、SW は登録したまま、
   * 入口とアプリシェルをその場で保存し直す。SW を使わない場面では、残っている SW を解除する (設定による)
   */
  clearCaches(): Promise<void>;
  /** SW かこのアプリのキャッシュが残っているか (通常のタブで「キャッシュを削除」を出すか決める) */
  hasServiceWorkerOrCaches(): Promise<boolean>;
  getState(): UpdateState;
  /** 状態が変わったら呼ぶ。React / Preact では useSyncExternalStore(updater.subscribe, updater.getState) */
  subscribe(listener: () => void): () => void;
  /** PWA として開いているか */
  readonly isPwa: boolean;
  /** 「1.0.0 (2026/09/26 18:02 ビルド)」 */
  readonly runningVersionLabel: string;
  readonly messages: Messages;
}

/** ホーム画面から起動しているか。`?pwa` を付けると通常のタブでも PWA 扱いにできる (動作確認用) */
export const isPwaMode = (): boolean =>
  window.matchMedia('(display-mode: standalone)').matches ||
  (navigator as { standalone?: boolean }).standalone === true ||
  new URLSearchParams(window.location.search).has('pwa');

/** index.html が読み込む assetsDir 以下のファイルを、マニフェストのパス形式で返す */
export function listReferencedAssetPaths(html: string, base: string, assetsDir = 'assets'): string[] {
  const origin = 'https://app.invalid';
  const baseUrl = new URL(base, origin);
  const assetsPrefix = `${baseUrl.pathname}${assetsDir}/`;
  const paths: string[] = [];
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    try {
      const url = new URL(match[1], baseUrl);
      if (url.origin === origin && url.pathname.startsWith(assetsPrefix)) {
        paths.push(url.pathname.slice(baseUrl.pathname.length));
      }
    } catch {
      // URL として読めない属性は無視する
    }
  }
  return paths;
}

const normalizeBase = (base: string | undefined): string => {
  if (!base) return '/';
  const withLeading = base.startsWith('/') ? base : `/${base}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
};

export function createAppUpdater(options: AppUpdaterOptions): AppUpdater {
  const base = normalizeBase(options.base);
  const key = attemptKey(options.appId);
  const isPwa = (options.isPwa ?? isPwaMode)();
  const resetUnregisters = options.resetUnregisters ?? true;
  const registerMode = options.registerServiceWorker ?? 'pwa';
  const shouldRegister = registerMode === 'always' || (registerMode === 'pwa' && isPwa);
  const autoApply = !isPwa || options.pwaPolicy === 'auto';

  const toUrl = (path: string): string => new URL(`${base}${path}`, window.location.origin).toString();
  const toPath = (url: string): string | null => {
    const { pathname } = new URL(url);
    return pathname.startsWith(base) ? pathname.slice(base.length) : null;
  };

  // --- 状態 ---------------------------------------------------------------
  let state: UpdateState = {
    latest: null,
    checked: false,
    available: false,
    checking: false,
    applying: false,
    note: '',
  };
  const listeners = new Set<() => void>();
  const setState = (patch: Partial<UpdateState>) => {
    state = { ...state, ...patch };
    for (const l of listeners) l();
  };

  // --- 保存 ---------------------------------------------------------------
  const readAttempt = (version: string): UpdateStage | null => {
    try {
      return parseRecentAttempt(localStorage.getItem(key), version, Date.now());
    } catch {
      return null;
    }
  };
  const recordAttempt = (version: string, stage: UpdateStage) => {
    try {
      localStorage.setItem(key, JSON.stringify({ version, stage, at: Date.now() }));
    } catch {
      // 保存できなくても更新は続ける
    }
  };
  const clearAttempt = () => {
    try {
      localStorage.removeItem(key);
    } catch {
      // 消せなくても困らない
    }
  };

  // --- 取得 ---------------------------------------------------------------
  const fetchJson = async (path: string): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(`${toUrl(path)}?t=${Date.now()}`, { cache: 'no-store', signal: controller.signal });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  const fetchServerVersionInfo = async (): Promise<ServerVersionInfo | null> => {
    if (!navigator.onLine) return null;
    const data = (await fetchJson('version.json')) as { version?: unknown; appVersion?: unknown } | null;
    if (!data || typeof data !== 'object' || data.version === undefined) return null;
    return {
      version: String(data.version),
      appVersion: typeof data.appVersion === 'string' && data.appVersion ? data.appVersion : null,
    };
  };

  /** ネットワークから取り直す。SW のキャッシュを通さず、リダイレクト情報も落とす */
  const fetchFresh = async (path: string, version: string): Promise<Response> => {
    const url = new URL(toUrl(path));
    url.searchParams.set(UPDATE_QUERY_PARAM, version);
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${path}`);
    // 存在しないファイルにも index.html を 200 で返すサーバー (Pages の SPA 扱いなど) で、
    // 取り違えたものを保存しないよう、入口以外で HTML が返ってきたら失敗にする
    // (アプリシェルに入口以外の .html は置けない)
    const isHtml = (res.headers.get('Content-Type') ?? '').includes('text/html');
    if (isEntryPath(path) !== isHtml) throw new Error(`想定外の Content-Type: ${path}`);
    // リダイレクトを経由したレスポンスはナビゲーションに返せない (iOS が起動を拒否する) ので包み直す
    return new Response(await res.blob(), { status: res.status, statusText: res.statusText, headers: res.headers });
  };

  // --- SW とキャッシュ ----------------------------------------------------
  const registerSw = () => {
    if (options.dev || !('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register(toUrl('sw.js'), { updateViaCache: 'none' }).catch(() => {
      // 登録に失敗してもアプリ本体は普通に動く
    });
  };

  const unregisterSw = async () => {
    if (!('serviceWorker' in navigator)) return;
    try {
      const regs = await navigator.serviceWorker.getRegistrations();
      const scope = toUrl('');
      await Promise.all(regs.filter((r) => r.scope === scope).map((r) => r.unregister()));
    } catch {
      // 解除に失敗しても続ける
    }
  };

  const otherCacheNames = async (): Promise<string[]> => {
    const prefixes = options.deleteCaches ?? [];
    if (prefixes.length === 0) return [];
    return (await caches.keys()).filter((name) => name !== options.cacheName && prefixes.some((p) => name.startsWith(p)));
  };

  /** アプリシェル (入口を含む) を消す。残すファイル (keepAssets) は残す */
  const deleteShellEntries = async () => {
    if (!('caches' in window)) return;
    try {
      if (!options.keepAssets) {
        await caches.delete(options.cacheName);
        return;
      }
      const cache = await caches.open(options.cacheName);
      const requests = await cache.keys();
      await Promise.all(
        requests
          .filter((r) => {
            const path = toPath(r.url);
            return path === null || !isKeepAssetPath(path, options) || new URL(r.url).search !== '';
          })
          .map((r) => cache.delete(r)),
      );
    } catch {
      // 消せなくても続ける
    }
  };

  /**
   * 制御している SW に「キャッシュを削除」を頼む。SW が受け付けたら真 (消し終わる、または待ち切れるまで待つ)。
   * SW が無い・古い版で返事が無いなら偽 (何もしていない)
   */
  const clearViaWorker = (): Promise<boolean> => {
    const worker = 'serviceWorker' in navigator ? navigator.serviceWorker.controller : null;
    if (!worker) return Promise.resolve(false);
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      let accepted = false;
      let timer = setTimeout(() => finish(), CLEAR_ACCEPT_TIMEOUT_MS);
      const finish = () => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(accepted);
      };
      channel.port1.onmessage = (event: MessageEvent<{ type?: unknown }>) => {
        if (event.data?.type === 'accepted') {
          accepted = true;
          clearTimeout(timer);
          timer = setTimeout(() => finish(), CLEAR_DONE_TIMEOUT_MS);
        } else if (event.data?.type === 'done') {
          finish();
        }
      };
      try {
        worker.postMessage({ type: CLEAR_CACHES_MESSAGE }, [channel.port2]);
      } catch {
        finish();
      }
    });
  };

  const clearCaches = async () => {
    // SW を使う場面では登録を解除しない。解除してすぐ登録し直しても、Chrome は解除しかけの登録を
    // 戻すだけで何も変わらず、iOS の Safari は削除予定が取り消されないまま、アプリを閉じた時点で
    // 登録が消える (次のオフライン起動で開けない)。解除するのは、SW を使わない場面 (通常のタブ) で
    // 過去の PWA の残骸を掃除するときだけ
    if (!shouldRegister && resetUnregisters) await unregisterSw();
    if ('caches' in window) {
      try {
        await Promise.all((await otherCacheNames()).map((name) => caches.delete(name)));
      } catch {
        // 消せなくても続ける
      }
    }
    if (!shouldRegister || options.dev) {
      if ('caches' in window) await caches.delete(options.cacheName).catch(() => false);
      return;
    }
    // 登録がまだ無ければ (初回の起動直後など) 登録する
    registerSw();
    // このアプリのキャッシュは、制御している SW に消して入口とアプリシェルを先読みし直してもらう
    // (ページ側で消すと、WebKit では動いている SW から消したことが見えない)
    if (await clearViaWorker()) return;
    // SW に制御されていない・SW が古い版のときはページ側で消し、入口とアプリシェルを保存し直す
    // (消したままだと次のオフライン起動で入口が無く開けない。サーバー上の版で揃える)
    if ('caches' in window) {
      try {
        const cache = await caches.open(options.cacheName);
        await Promise.all((await cache.keys()).map((r) => cache.delete(r)));
      } catch {
        // 消せなくても続ける
      }
    }
    const info = await fetchServerVersionInfo();
    if (info) await swapAppShell(info.version);
  };

  const hasServiceWorkerOrCaches = async (): Promise<boolean> => {
    try {
      if ('serviceWorker' in navigator && (await navigator.serviceWorker.getRegistrations()).length > 0) return true;
      if (!('caches' in window)) return false;
      return (await caches.has(options.cacheName)) || (await otherCacheNames()).length > 0;
    } catch {
      return false;
    }
  };

  /**
   * SW を解除せずに、Cache Storage のアプリシェルを指定バージョンへ入れ替える。
   * 1. 新しいシェルをすべてネットワークから取る (キャッシュはまだ触らない)
   * 2. index.html が参照するファイルがマニフェストに載っていることを確かめる
   * 3. ファイル → index.html の順で保存する (起動の入口は最後)
   * 4. 新しいマニフェストに無い古いシェルと、クエリ付きのエントリを消す
   * 途中で失敗したら何も変えずに false を返す (古いバージョンのまま動き続ける)。
   */
  const swapAppShell = async (version: string): Promise<boolean> => {
    if (!('caches' in window)) return false;
    let cache: Cache | null = null;
    try {
      const manifest: CacheManifest | null = normalizeCacheManifest(await fetchJson('cache-manifest.json'));
      // デプロイの途中など、マニフェストが目当てのバージョンと違うなら見送る
      if (!manifest || manifest.version !== version) return false;
      cache = await caches.open(options.cacheName);
      const cachedPaths = new Set((await cache.keys()).map((r) => toPath(r.url)));
      const shellPaths = manifest.files.map((f) => f.path).filter((p) => isShellPath(p, options));
      const pathsToFetch = shellPaths.filter((p) => !isHashedPath(p, options) || !cachedPaths.has(p));

      const entry = await fetchFresh('', version);
      const shellSet = new Set(shellPaths);
      const referenced = listReferencedAssetPaths(await entry.clone().text(), base, options.assetsDir);
      // index.html とマニフェストが別のデプロイのもの
      if (referenced.some((p) => !shellSet.has(p))) return false;

      const fetched = new Map<string, Response>();
      const queue = [...pathsToFetch];
      const worker = async () => {
        for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
          fetched.set(path, await fetchFresh(path, version));
        }
      };
      await Promise.all(Array.from({ length: SHELL_FETCH_CONCURRENCY }, worker));

      for (const [path, response] of fetched) await cache.put(toUrl(path), response);
      // PWA の起動はスコープへのナビゲーションなので両方のキーで持つ
      await cache.put(toUrl('index.html'), entry.clone());
      await cache.put(toUrl(''), entry);

      const keep = new Set(['', 'index.html', ...shellPaths]);
      const requests = await cache.keys();
      await Promise.all(
        requests
          .filter((r) => {
            const path = toPath(r.url);
            if (path === null) return true;
            const { search, searchParams } = new URL(r.url);
            if (searchParams.has(UPDATE_QUERY_PARAM)) return true;
            if (isKeepAssetPath(path, options)) return false;
            // クエリ付きの入口 ("/?pwa" など。旧 SW が別キーで保存した) は古い版のまま残るので消す
            return !keep.has(path) || search !== '';
          })
          .map((r) => cache!.delete(r)),
      );
      return true;
    } catch {
      try {
        const c = cache ?? (await caches.open(options.cacheName));
        const requests = await c.keys();
        await Promise.all(
          requests.filter((r) => new URL(r.url).searchParams.has(UPDATE_QUERY_PARAM)).map((r) => c.delete(r)),
        );
      } catch {
        // 掃除できなくても次回の更新で消える
      }
      return false;
    }
  };

  const applyUpdateToVersion = async (version: string): Promise<ApplyUpdateResult> => {
    const controlled = 'serviceWorker' in navigator && navigator.serviceWorker.controller !== null;
    const stage = nextStage(readAttempt(version), controlled);
    if (stage === null) return 'skipped';
    if (stage === 'reset') {
      recordAttempt(version, 'reset');
      if (resetUnregisters) await unregisterSw();
      await deleteShellEntries();
    } else if (stage === 'swap') {
      if (!(await swapAppShell(version))) return 'failed';
      recordAttempt(version, 'swap');
    } else {
      // キャッシュから配信されていないので、読み直せば新しいものが届く
      recordAttempt(version, 'reload');
    }
    window.location.reload();
    return 'reloading';
  };

  // --- 公開する操作 -------------------------------------------------------
  const check = async ({ showResult = false }: { showResult?: boolean } = {}) => {
    if (state.checking) return;
    setState({ checking: true, note: showResult ? defaultMessages.checking : state.note });
    const info = await fetchServerVersionInfo();
    // 開発サーバーの version.json はプレースホルダーなので常に「最新」とする
    const available = info !== null && !options.dev && info.version !== options.buildStamp;
    // 入れ替えが反映されて最新で動いているなら、試行の記録はもう要らない
    if (info?.version === options.buildStamp) clearAttempt();
    let note = '';
    if (available) note = defaultMessages.available;
    else if (showResult) note = info ? defaultMessages.upToDate : defaultMessages.checkFailed;
    setState({ latest: info, checked: true, available, checking: false, note });
  };

  const apply = async (): Promise<ApplyUpdateResult> => {
    if (state.applying) return 'skipped';
    setState({ applying: true, note: defaultMessages.applying });
    const info = await fetchServerVersionInfo();
    let result: ApplyUpdateResult;
    if (!info) {
      result = 'failed';
    } else if (info.version === options.buildStamp) {
      clearAttempt();
      result = 'skipped';
    } else {
      result = await applyUpdateToVersion(info.version);
    }
    if (result === 'reloading') return result;
    const latest = info?.version === options.buildStamp;
    setState({
      applying: false,
      latest: info ?? state.latest,
      available: info ? !latest : state.available,
      note:
        result === 'failed' ? defaultMessages.applyFailed : latest ? defaultMessages.upToDate : defaultMessages.applyStuck,
    });
    return result;
  };

  /** 黙って適用する (通常のタブ、または pwaPolicy: "auto")。適用できないときは確認だけ */
  const applyPending = async () => {
    if (options.dev) return;
    const info = await fetchServerVersionInfo();
    if (!info) return;
    const available = info.version !== options.buildStamp;
    setState({ latest: info, checked: true, available, note: available ? defaultMessages.available : '' });
    if (!available) {
      clearAttempt();
      return;
    }
    if (options.canApplyNow && !options.canApplyNow()) return;
    await applyUpdateToVersion(info.version);
  };

  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    if (shouldRegister) registerSw();
    const run = () => (autoApply ? applyPending() : check());
    void run();
    const after = options.recheckOnVisibleAfterMs;
    if (after !== null && after !== undefined) {
      let hiddenAt = 0;
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') {
          hiddenAt = Date.now();
        } else if (hiddenAt && Date.now() - hiddenAt >= after) {
          hiddenAt = 0;
          void run();
        }
      });
    }
  };

  return {
    start,
    check,
    apply,
    clearCaches,
    hasServiceWorkerOrCaches,
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isPwa,
    runningVersionLabel: formatVersionLabel(options.appVersion, options.buildStamp),
    messages: defaultMessages,
  };
}
