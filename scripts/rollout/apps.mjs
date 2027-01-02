// 一括更新の対象。dir はこのリポジトリの隣のフォルダ名。
//   branch  番号を上げて push するブランチ (本番ブランチへの反映は、各アプリでいつもどおり行う)
//   checks  npm ci のあとに順に動かす確認。1 つでも失敗したら、そのアプリはコミットしない
//   subject コミットの件名
export const apps = [
  {
    name: 'タイトルコールクイズ',
    dir: 'bluaka-title-call-quiz',
    branch: 'develop',
    // npm run build は音声の取得 (R2 のアクセスキーが要る) も含むので、画面のビルドだけにする
    checks: ['npm run typecheck', 'npm test', 'npx --no-install vite build'],
    subject: (tag) => `fix: pwa-app-update を ${tag} に上げる`,
  },
  {
    name: 'イベント周回ソルバー',
    dir: 'bluaka_event_solver',
    branch: 'develop',
    checks: ['npm test', 'npm run build'],
    subject: (tag) => `pwa-app-update を ${tag} に上げる`,
  },
  {
    name: '神名文字カウンター',
    dir: 'bluaka-shinmei',
    branch: 'develop',
    checks: ['npm test', 'npm run build'],
    subject: (tag) => `pwa-app-update を ${tag} に上げる`,
  },
  {
    name: 'MediaKeyLogger',
    dir: 'MediaKeyLogger',
    branch: 'main',
    checks: ['npm run check'],
    subject: (tag) => `pwa-app-update を ${tag} に上げる`,
  },
  {
    name: 'tsuzuki',
    dir: 'tsuzuki',
    branch: 'master',
    checks: ['npm run typecheck', 'npm test', 'npm run build'],
    subject: (tag) => `pwa-app-update ${tag}`,
    afterPush: '動いている tsuzuki は、~/services/tsuzuki を更新して再起動するまで変わりません',
  },
];
