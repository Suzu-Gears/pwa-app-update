// テストする設定。all はソルバー・MediaKeyLogger と同じく全ファイルをアプリシェルにする。
// split はクイズと同じくアプリシェルと残すファイル (media/) を分け、配信の起点を /sub/ にする。
export const configs = {
  all: {
    base: '/',
    config: { appId: 'fixture-all', cacheName: 'fixture-all-v1', passthrough: { prefixes: ['api/'] }, deleteCaches: ['legacy-'] },
  },
  split: {
    base: '/sub/',
    config: {
      appId: 'fixture-split',
      cacheName: 'fixture-split-v1',
      shell: { prefixes: ['assets/', 'icons/'] },
      keepAssets: { prefixes: ['media/'], rangeRequests: true },
      passthrough: { prefixes: ['api/'] },
    },
  },
};
