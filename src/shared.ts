/**
 * ページ側 (client.ts)・Service Worker の部品 (sw-runtime.ts)・Vite プラグイン (vite.ts) が
 * 共有する設定と判定。パスはすべて配信の起点 (base / SW のスコープ) からの相対パスで、
 * 先頭の "/" を付けない ("assets/index-abc.js"、入口は "")。
 */

/** パスの規則。prefixes は先頭一致 ("" はすべてに一致)、paths は完全一致 */
export interface PathRule {
  prefixes?: string[];
  paths?: string[];
}

/** アプリごとの設定。pwa-app-update.config.ts に 1 回だけ書き、Vite プラグインとページ側の両方へ渡す */
export interface AppUpdateConfig {
  /** 保存キーの接頭辞。試行記録は `${appId}.app-update-attempt.v1` になる */
  appId: string;
  /** アプリシェルを入れる Cache Storage の名前。一度決めたら変えない (変えると端末のキャッシュを失う) */
  cacheName: string;
  /**
   * アプリシェル: SW のインストール時に先読みし、更新で入れ替えるファイル。
   * 既定はマニフェストに載っているすべてのファイル。入口 (index.html) は常に含まれる。
   */
  shell?: PathRule;
  /**
   * キャッシュ優先で配信し、更新では消さないファイル (一括ダウンロードした音声・画像など)。
   * 先読みはしない。rangeRequests を真にすると、<audio> の Range 要求にも全体を取って 200 で応える。
   */
  keepAssets?: PathRule & { rangeRequests?: boolean };
  /** SW を通さず常にネットワークへ流すパス (API など)。version.json などは指定しなくても素通しする */
  passthrough?: PathRule;
  /** SW の有効化のときに消す、ほかのキャッシュの名前の接頭辞 (旧 Workbox の "workbox-" など)。cacheName は消さない */
  deleteCaches?: string[];
  /** 入口以外のパスへの画面遷移も入口で受けるか (SPA)。既定は真 */
  spaFallback?: boolean;
  /** Vite の build.assetsDir。ハッシュ付きのファイルが置かれる場所。既定は "assets" */
  assetsDir?: string;
}

/** 更新処理がネットワークから取り直すときに付けるクエリ。SW はこれを素通しする */
export const UPDATE_QUERY_PARAM = 'app-update';

/**
 * 「キャッシュを削除」を SW に頼むメッセージ。SW はすぐ { type: 'accepted' } を返し、
 * 入口とアプリシェルを取り直してキャッシュを入れ替えたら { type: 'done', ok: true }、取れなければ何も消さず ok: false を返す
 */
export const CLEAR_CACHES_MESSAGE = 'pwa-app-update:clear-caches';

/** 更新判定に使うので、キャッシュもマニフェストへの掲載もしないファイル */
export const BUILD_INFO_FILES = ['version.json', 'cache-manifest.json', 'sw.js'];

/** 同じバージョンへの更新を再び検知したら「反映失敗」とみなす時間 */
export const ATTEMPT_TTL_MS = 10 * 60 * 1000;

export const attemptKey = (appId: string): string => `${appId}.app-update-attempt.v1`;

export const matchesRule = (path: string, rule: PathRule | undefined): boolean =>
  !!rule &&
  ((rule.paths?.includes(path) ?? false) || (rule.prefixes?.some((prefix) => path.startsWith(prefix)) ?? false));

/** 入口 (スコープ直下・index.html) か */
export const isEntryPath = (path: string): boolean => path === '' || path === 'index.html';

export const isPassthroughPath = (path: string, config: AppUpdateConfig): boolean =>
  BUILD_INFO_FILES.includes(path) || matchesRule(path, config.passthrough);

/** アプリシェルに当たるか (入口は別扱いなので含めない) */
export const isShellPath = (path: string, config: AppUpdateConfig): boolean =>
  !isEntryPath(path) &&
  !isPassthroughPath(path, config) &&
  matchesRule(path, config.shell ?? { prefixes: [''] });

export const isKeepAssetPath = (path: string, config: AppUpdateConfig): boolean =>
  !isPassthroughPath(path, config) && !isShellPath(path, config) && matchesRule(path, config.keepAssets);

/** ハッシュ付きのファイル (同じ名前なら中身も同じとみなせる) か */
export const isHashedPath = (path: string, config: AppUpdateConfig): boolean =>
  path.startsWith(`${config.assetsDir ?? 'assets'}/`);

// --- マニフェスト -------------------------------------------------------------

export interface CacheManifestFile {
  path: string;
  size: number;
}

export interface CacheManifest {
  version: string;
  totalSize: number;
  files: CacheManifestFile[];
}

/** cache-manifest.json を読む。旧形式 (files が文字列の配列) も受ける */
export function normalizeCacheManifest(raw: unknown): CacheManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as { version?: unknown; files?: unknown };
  if (source.version === undefined || !Array.isArray(source.files)) return null;
  const files: CacheManifestFile[] = [];
  for (const value of source.files) {
    if (typeof value === 'string' && value) {
      files.push({ path: value, size: 0 });
    } else if (value && typeof value === 'object') {
      const { path, size } = value as { path?: unknown; size?: unknown };
      const n = Number(size);
      if (typeof path === 'string' && path) files.push({ path, size: Number.isFinite(n) && n > 0 ? n : 0 });
    }
  }
  return {
    version: String(source.version),
    totalSize: files.reduce((sum, f) => sum + f.size, 0),
    files,
  };
}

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

// --- 更新の段階 ---------------------------------------------------------------

/**
 * 同じバージョンへの更新を何段目まで試したか。リロードしても古いままの環境で
 * 無限リロードにならないよう、段を進めて最後は諦める。
 * - swap: アプリシェルの入れ替え (SW に制御されたページ)
 * - reload: ただのリロード (SW に制御されていないページ。ネットワークから読み直す)
 * - reset: SW 解除 (設定による) + アプリシェル削除 (最終手段)
 */
export type UpdateStage = 'swap' | 'reload' | 'reset';

/** 試行記録 (localStorage の値) から、同じバージョンへ直近に試した段を読む。stage の無い旧形式は reset 済みとみなす */
export function parseRecentAttempt(raw: string | null, version: string, now: number): UpdateStage | null {
  if (!raw) return null;
  try {
    const attempt = JSON.parse(raw) as { version?: unknown; at?: unknown; stage?: unknown };
    if (String(attempt.version) !== version || typeof attempt.at !== 'number' || now - attempt.at >= ATTEMPT_TTL_MS) {
      return null;
    }
    return attempt.stage === 'swap' || attempt.stage === 'reload' ? attempt.stage : 'reset';
  } catch {
    return null;
  }
}

/** 次に試す段。null はもう試せる手段が無い */
export function nextStage(previous: UpdateStage | null, controlled: boolean): UpdateStage | null {
  if (previous === 'reset') return null;
  if (previous !== null) return 'reset';
  return controlled ? 'swap' : 'reload';
}

// --- 版の表示 -----------------------------------------------------------------

/** ビルド識別子 (Date.now() の文字列) を「2026/09/26 18:02」の形にする。数値でなければ null */
export function formatBuildStamp(stamp: string): string | null {
  const ms = Number(stamp);
  if (!/^\d+$/.test(stamp) || !Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, '0');
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 「1.0.0 (2026/09/26 18:02 ビルド)」 */
export function formatVersionLabel(appVersion: string | null, buildStamp: string): string {
  const builtAt = formatBuildStamp(buildStamp);
  const version = appVersion || '不明';
  return builtAt ? `${version} (${builtAt} ビルド)` : version;
}
