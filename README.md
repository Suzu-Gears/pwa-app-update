# pwa-app-update

PWA のアプリシェルを、決まった手順で最新ビルドへ切り替える仕組みです。Vite プラグイン、Service Worker の部品、ページ側の更新処理の 3 つでできています。
タイトルコールクイズ・ブルアカ イベント周回ソルバー・tsuzuki・MediaKeyLogger で共通に使います。

## しくみ

- ビルドごとに、ビルド識別子 (ビルド時刻のミリ秒) を JS (`__BUILD_STAMP__`) と `version.json` の両方に入れます。いま動いているビルドとサーバー上のビルドを直接比べるので、キャッシュが割れないまま「最新」と判定することがありません。
- Service Worker は、入口 (`index.html`) とアプリシェルをキャッシュ優先で配信します。オンラインで起動しても手元の版のまま動きます。`sw.js` が変わってインストールし直されても、入口は上書きしません。
- 更新は次の段で進めます。どの段まで試したかは `<appId>.app-update-attempt.v1` に 10 分のあいだ記録し、無限リロードを防ぎます。
  1. **swap**: SW に制御されたページで、新しいアプリシェルをネットワークから揃えて Cache Storage に入れ、最後に入口を差し替えてリロードします。SW は解除しません。
  2. **reload**: SW に制御されていないページは、ただリロードします。
  3. **reset**: それでも古いままなら、SW を解除し (設定による) アプリシェルを消してリロードします。これは最終手段です。
- 通常のタブでは、起動時に黙って適用します。PWA では確認だけしてバッジを出し、「更新を適用」で適用します (`pwaPolicy: 'auto'` で黙って適用することもできます)。
- オフラインや取得の失敗のときは何も変えません。

SW を通常の更新で解除しない理由は 3 つあります。Chrome ではタブと PWA が SW を共有しています。Safari 以外の WebKit は、SW の登録が無くなると Cache Storage を丸ごと消します。Web Push を受けるアプリでは、解除すると購読が消えます。

## 使い方

### 1. インストール

```json
"dependencies": {
  "pwa-app-update": "github:Suzu-Gears/pwa-app-update#v0.1.0"
}
```

`dist/` はコミットしてあるので、インストール時にビルドは走りません。

### 2. 設定 (`pwa-app-update.config.ts`)

Vite プラグインとページ側の両方が、この設定を読みます。

```ts
import type { AppUpdateConfig } from 'pwa-app-update';

export const appUpdateConfig: AppUpdateConfig = {
  appId: 'bluaka-solver', // 保存キーの接頭辞
  cacheName: 'bluaka-solver-v1', // 一度決めたら変えない
  passthrough: { prefixes: ['api/'] },
};
```

| 項目 | 内容 | 既定 |
|---|---|---|
| `appId` | 保存キーの接頭辞 | 必須 |
| `cacheName` | アプリシェルの Cache Storage の名前 | 必須 |
| `shell` | アプリシェル (先読みし、更新で入れ替える)。`{ prefixes, paths }` | すべてのファイル |
| `keepAssets` | キャッシュ優先で配信し、更新では消さないファイル。`rangeRequests: true` で `<audio>` の Range 要求に全体を 200 で応える | なし |
| `passthrough` | SW を通さないパス (API など) | なし (`version.json`・`cache-manifest.json`・`sw.js` は常に素通し) |
| `deleteCaches` | SW の有効化のときに消す、ほかのキャッシュの名前の接頭辞 | なし |
| `spaFallback` | 入口以外のパスへの画面遷移も入口で受ける | `true` |
| `assetsDir` | Vite の `build.assetsDir` | `'assets'` |

パスは配信の起点からの相対パスで書き、先頭に `/` を付けません。

### 3. Vite プラグイン

```ts
import { pwaAppUpdate } from 'pwa-app-update/vite';
import { appUpdateConfig } from './pwa-app-update.config';

export default defineConfig({
  plugins: [pwaAppUpdate({ config: appUpdateConfig })],
});
```

- `__BUILD_STAMP__` と `__APP_VERSION__` (`package.json` の `version`) を define で埋め込みます。型は `tsconfig` の `types` に `"pwa-app-update/globals"` を足すと付きます。
- ビルドの出力先に `version.json`・`cache-manifest.json`・`sw.js` を書き出します。`public/sw.js` は置かないでください (ビルドが止まります)。
- 開発サーバーでは `version.json` を `"dev"` として返します。ページ側は開発中は更新しません。
- Web Push などアプリ固有の SW の処理があるときは、`public/` の外のファイルに書き、`serviceWorkerSource` で指定します。生成される `sw.js` の部品のあとに続きます。部品が応答した要求は後ろの `fetch` リスナーに渡りません。`self.pwaAppUpdate.handles(request)` で判定もできます。

### 4. ページ側

```ts
import { createAppUpdater } from 'pwa-app-update';
import { appUpdateConfig } from '../pwa-app-update.config';

export const appUpdater = createAppUpdater({
  ...appUpdateConfig,
  buildStamp: __BUILD_STAMP__,
  appVersion: __APP_VERSION__,
  base: import.meta.env.BASE_URL,
  dev: import.meta.env.DEV,
});

appUpdater.start(); // 起動時に 1 回
```

| 操作 | 内容 |
|---|---|
| `check({ showResult })` | 更新があるかを調べる (適用はしない) |
| `apply()` | 「更新を適用」。`'reloading' \| 'failed' \| 'skipped'` を返す |
| `clearCaches()` | 「キャッシュを削除」。消せたら `true` を返す。通信できないときは何も消さずに `false` を返す。SW を登録する場面では、SW は解除せず、入口とアプリシェルを先に取り直してから入れ替える (オフラインで起動できるように)。SW を登録しない場面 (通常のタブ) では、残っている SW を解除する |
| `hasServiceWorkerOrCaches()` | 通常のタブで「キャッシュを削除」を出すかを決める |
| `getState()` / `subscribe()` | 状態 (`latest`・`available`・`note` など) |
| `runningVersionLabel` | 「1.0.0 (2026/09/26 18:02 ビルド)」 |
| `messages` | 画面の文言 (全アプリ共通) |

React と Preact では、`useSyncExternalStore(appUpdater.subscribe, appUpdater.getState)` で状態を読めます。

ページ側の追加の設定は次のとおりです。

| 項目 | 内容 | 既定 |
|---|---|---|
| `registerServiceWorker` | SW を登録する場面。`'pwa'` / `'always'` / `'never'` | `'pwa'` |
| `pwaPolicy` | PWA での更新。`'prompt'` (確認してバッジ) / `'auto'` | `'prompt'` |
| `canApplyNow` | 黙って適用してよい場面か (入力中は見送る、など) | なし |
| `recheckOnVisibleAfterMs` | 裏からこの時間以上たって戻ったら確認し直す | なし |
| `resetUnregisters` | 最終手段で SW を解除するか。Web Push を受けるアプリは `false` | `true` |

## サーバーの設定

Cloudflare Pages でも、自前のサーバーでも動きます。配信側で揃えるのは次の 2 点です。

- `index.html`・`version.json`・`cache-manifest.json`・`sw.js` は毎回再検証させます (`Cache-Control: no-cache` か `max-age=0, must-revalidate`)。
- ハッシュ付きの `assets/` は恒久キャッシュにしてかまいません (`public, max-age=31536000, immutable`)。

Cloudflare Pages では `public/_headers` に書きます。

```
/assets/*
  Cache-Control: public, max-age=31536000, immutable
```

存在しないファイルに `index.html` を 200 で返すサーバー (Pages の SPA 扱い、Hono の `serveStatic` のフォールバックなど) でも、取り違えた HTML は保存しません。`/index.html` から `/` への転送も扱えます。

配信が切り替わる途中は、前の版の `index.html` と新しい版のファイルが混ざって届くことがあります。入口の `index.html` は、それが読み込む `assets/` のファイルが揃ったときだけ保存します。版が食い違っていたら、1 秒後と、さらに 3 秒後に取り直します。それでも揃わなければ、次に開いたときに先読みし直します。

## 開発

```bash
npm ci
npm run build      # dist/ を作る (コミットする)
npm test           # 単体テスト
npm run test:e2e   # 実際のブラウザでの確認 (Chrome と Playwright の WebKit)
```

`test:e2e` は、テスト用のアプリを 5 つの版でビルドします。それを Pages 風と Hono 風のサーバーで配信し、次の流れを確かめます。

1. 初回のインストールと先読み
2. SW が入れ替わっても版が変わらないこと
3. 入れ替えで新しい版になること
4. 通常のタブでも、共有している SW を解除しないこと
5. オフラインで起動できること
6. 最終手段 (reset) に落ちること
7. 取得に失敗したら今の版のままになること
8. 「キャッシュを削除」のあと、アプリを閉じてもオフラインで起動できること
9. 配信の切り替わりの途中に先読みしても、オフラインで起動できること
10. 「キャッシュを削除」の途中でファイルが取れなくなったら、何も消さないこと

WebKit は `PLAYWRIGHT_BROWSERS_PATH` (既定 `/Volumes/Dev/.cache/ms-playwright`) から読みます。

### リリース

`npm run build` で `dist/` を作り直してコミットし、`vX.Y.Z` のタグを付けます。各アプリはタグを指定して読み込みます。

### 各アプリの版をまとめて上げる

タグを push したあと、5 つのアプリの番号を 1 つのコマンドで上げます。対象は `scripts/rollout/apps.mjs` にあり、どれもこのリポジトリの隣に置いてある前提です。

```bash
npm run rollout -- v0.1.3          # 準備: 確かめて、手元にコミットを作る (配信はされない)
npm run rollout -- v0.1.3 --push   # 準備できたコミットを push する
```

- 準備では、アプリごとに GitHub の最新の作業ブランチを一時フォルダに取り出し、`package.json` と `package-lock.json` の 4 行だけを書き換えます。`npm ci` とアプリのテスト・ビルドが通ったら、ブランチ `rollout/pwa-app-update-<タグ>` にコミットを置きます。アプリの普段のフォルダには触りません。
- 失敗したアプリはコミットせず (前回の準備があれば、それも消します)、出力の置き場所を一覧に出します。ほかのアプリはそのまま進みます。
- push は、準備のあとに作業ブランチが進んでいたら止まります。もう一度準備してください。
- `--only tsuzuki,MediaKeyLogger` で対象を絞れます。
- 本番ブランチへの反映と、tsuzuki の再起動は含みません。
