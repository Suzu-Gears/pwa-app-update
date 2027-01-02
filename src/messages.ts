/** 更新まわりの画面の文言。全アプリで同じものを使う */
export const messages = {
  sectionTitle: 'アプリの更新',
  currentVersion: '現在のバージョン',
  latestVersion: '最新のバージョン',
  checkButton: '更新を確認',
  applyButton: '更新を適用',
  clearCacheButton: 'キャッシュを削除',
  /** 歯車などに付けるバッジの読み上げ用 */
  badgeLabel: '新しいバージョンがあります',

  checking: '更新を確認しています…',
  available: '新しいバージョンがあります。',
  upToDate: '最新の状態です。',
  checkFailed: '確認できませんでした。通信環境を確認してください。',
  applying: '更新を適用しています…',
  applyFailed: '更新を取得できませんでした。通信環境を確認して、もう一度お試しください。',
  applyStuck: '更新を反映できませんでした。「キャッシュを削除」を試してください。',
  clearingCache: 'キャッシュを削除しています…',
  cacheCleared: 'キャッシュを削除しました。',
  cacheClearFailed: '通信できないため削除できません。',

  /** 「最新のバージョン」欄: 確認中 / 取得できなかった */
  latestChecking: '確認しています…',
  latestUnknown: '確認できませんでした',
} as const;

export type Messages = typeof messages;
