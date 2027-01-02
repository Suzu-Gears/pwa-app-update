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
    keepAssets?: PathRule & {
        rangeRequests?: boolean;
    };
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
export declare const UPDATE_QUERY_PARAM = "app-update";
/**
 * 「キャッシュを削除」を SW に頼むメッセージ。SW はすぐ { type: 'accepted' } を返し、
 * 入口とアプリシェルを取り直してキャッシュを入れ替えたら { type: 'done', ok: true }、取れなければ何も消さず ok: false を返す
 */
export declare const CLEAR_CACHES_MESSAGE = "pwa-app-update:clear-caches";
/** 更新判定に使うので、キャッシュもマニフェストへの掲載もしないファイル */
export declare const BUILD_INFO_FILES: string[];
/** 同じバージョンへの更新を再び検知したら「反映失敗」とみなす時間 */
export declare const ATTEMPT_TTL_MS: number;
export declare const attemptKey: (appId: string) => string;
export declare const matchesRule: (path: string, rule: PathRule | undefined) => boolean;
/** 入口 (スコープ直下・index.html) か */
export declare const isEntryPath: (path: string) => boolean;
export declare const isPassthroughPath: (path: string, config: AppUpdateConfig) => boolean;
/** アプリシェルに当たるか (入口は別扱いなので含めない) */
export declare const isShellPath: (path: string, config: AppUpdateConfig) => boolean;
export declare const isKeepAssetPath: (path: string, config: AppUpdateConfig) => boolean;
/** ハッシュ付きのファイル (同じ名前なら中身も同じとみなせる) か */
export declare const isHashedPath: (path: string, config: AppUpdateConfig) => boolean;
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
export declare function normalizeCacheManifest(raw: unknown): CacheManifest | null;
/** index.html が読み込む assetsDir 以下のファイルを、マニフェストのパス形式で返す */
export declare function listReferencedAssetPaths(html: string, base: string, assetsDir?: string): string[];
/**
 * 同じバージョンへの更新を何段目まで試したか。リロードしても古いままの環境で
 * 無限リロードにならないよう、段を進めて最後は諦める。
 * - swap: アプリシェルの入れ替え (SW に制御されたページ)
 * - reload: ただのリロード (SW に制御されていないページ。ネットワークから読み直す)
 * - reset: SW 解除 (設定による) + アプリシェル削除 (最終手段)
 */
export type UpdateStage = 'swap' | 'reload' | 'reset';
/** 試行記録 (localStorage の値) から、同じバージョンへ直近に試した段を読む。stage の無い旧形式は reset 済みとみなす */
export declare function parseRecentAttempt(raw: string | null, version: string, now: number): UpdateStage | null;
/** 次に試す段。null はもう試せる手段が無い */
export declare function nextStage(previous: UpdateStage | null, controlled: boolean): UpdateStage | null;
/** ビルド識別子 (Date.now() の文字列) を「2026/09/26 18:02」の形にする。数値でなければ null */
export declare function formatBuildStamp(stamp: string): string | null;
/** 「1.0.0 (2026/09/26 18:02 ビルド)」 */
export declare function formatVersionLabel(appVersion: string | null, buildStamp: string): string;
