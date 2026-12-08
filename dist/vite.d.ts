/**
 * Vite プラグイン。
 * - __BUILD_STAMP__ (ビルド時刻のミリ秒) と __APP_VERSION__ (package.json の版) を define で埋め込む
 * - ビルド後の出力先へ version.json・cache-manifest.json・sw.js を書き出す
 * - 開発サーバーでは version.json を "dev" として返す (ページ側は開発中は更新しない)
 */
import type { Plugin } from 'vite';
import { type AppUpdateConfig, type CacheManifest } from './shared.js';
export interface PwaAppUpdatePluginOptions {
    /** pwa-app-update.config.ts の設定。ページ側の createAppUpdater にも同じものを渡す */
    config: AppUpdateConfig;
    /** 表示用の版。既定は package.json の version */
    appVersion?: string;
    /**
     * アプリ固有の SW の処理を書いたファイル (Vite の root からの相対パス)。sw.js の部品のあとに続けて書き出す。
     * public/ に置くとそのまま配信されてしまうので、public/ の外に置く
     */
    serviceWorkerSource?: string;
}
/** 出力先のファイル一覧からマニフェストを作る。更新判定用のファイルと、配信されない _headers などは除く */
export declare function buildCacheManifest(outDir: string, version: string): CacheManifest;
/**
 * sw.js の中身を作る。設定 → 部品 → アプリ固有の処理の順。ビルド時刻を含めないので、
 * 設定・部品・アプリの処理が変わらない限り同じ内容になり、SW はインストールし直されない
 */
export declare function composeServiceWorker(config: AppUpdateConfig, runtime: string, appSource?: string): string;
export declare function pwaAppUpdate(options: PwaAppUpdatePluginOptions): Plugin;
export type { AppUpdateConfig } from './shared.js';
