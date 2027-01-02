/** 更新まわりの画面の文言。全アプリで同じものを使う */
export declare const messages: {
    readonly sectionTitle: "アプリの更新";
    readonly currentVersion: "現在のバージョン";
    readonly latestVersion: "最新のバージョン";
    readonly checkButton: "更新を確認";
    readonly applyButton: "更新を適用";
    readonly clearCacheButton: "キャッシュを削除";
    /** 歯車などに付けるバッジの読み上げ用 */
    readonly badgeLabel: "新しいバージョンがあります";
    readonly checking: "更新を確認しています…";
    readonly available: "新しいバージョンがあります。";
    readonly upToDate: "最新の状態です。";
    readonly checkFailed: "確認できませんでした。通信環境を確認してください。";
    readonly applying: "更新を適用しています…";
    readonly applyFailed: "更新を取得できませんでした。通信環境を確認して、もう一度お試しください。";
    readonly applyStuck: "更新を反映できませんでした。「キャッシュを削除」を試してください。";
    readonly clearingCache: "キャッシュを削除しています…";
    readonly cacheCleared: "キャッシュを削除しました。";
    readonly cacheClearFailed: "通信できないため削除できません。";
    /** 「最新のバージョン」欄: 確認中 / 取得できなかった */
    readonly latestChecking: "確認しています…";
    readonly latestUnknown: "確認できませんでした";
};
export type Messages = typeof messages;
