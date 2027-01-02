// テストする設定。all はソルバー・MediaKeyLogger と同じく全ファイルをアプリシェルにする。
// split はクイズと同じくアプリシェルと残すファイル (media/) を分け、配信の起点を /sub/ にする。
// mode は配信サーバーの種類 (server.mjs)。all は tsuzuki、split はクイズの配信先に合わせる。
export const configs = {
  all: {
    base: '/',
    mode: 'plain',
    config: { appId: 'fixture-all', cacheName: 'fixture-all-v1', passthrough: { prefixes: ['api/'] }, deleteCaches: ['legacy-'] },
  },
  split: {
    base: '/sub/',
    mode: 'pages',
    config: {
      appId: 'fixture-split',
      cacheName: 'fixture-split-v1',
      shell: { prefixes: ['assets/', 'icons/'] },
      keepAssets: { prefixes: ['media/'], rangeRequests: true },
      passthrough: { prefixes: ['api/'] },
    },
  },
};
