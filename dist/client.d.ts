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
import { type Messages } from './messages.js';
import { type AppUpdateConfig } from './shared.js';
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
'reloading'
/** 取得に失敗した。何も変えていないので、後で試し直せる */
 | 'failed'
/** すでに最新、または試せる手段を使い切った */
 | 'skipped';
export interface AppUpdater {
    /** 起動時に 1 回呼ぶ。SW の登録と、更新の確認 (PWA) または黙った適用 (通常のタブ) をする */
    start(): void;
    /** 更新があるかを調べる (適用はしない)。showResult のときだけ「最新の状態です」なども出す */
    check(options?: {
        showResult?: boolean;
    }): Promise<void>;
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
export declare const isPwaMode: () => boolean;
/** index.html が読み込む assetsDir 以下のファイルを、マニフェストのパス形式で返す */
export declare function listReferencedAssetPaths(html: string, base: string, assetsDir?: string): string[];
export declare function createAppUpdater(options: AppUpdaterOptions): AppUpdater;
