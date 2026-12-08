/**
 * Vite プラグイン。
 * - __BUILD_STAMP__ (ビルド時刻のミリ秒) と __APP_VERSION__ (package.json の版) を define で埋め込む
 * - ビルド後の出力先へ version.json・cache-manifest.json・sw.js を書き出す
 * - 開発サーバーでは version.json を "dev" として返す (ページ側は開発中は更新しない)
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { Plugin, ResolvedConfig } from 'vite';
import { type AppUpdateConfig, BUILD_INFO_FILES, type CacheManifest } from './shared.js';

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

const RUNTIME_URL = new URL('./sw-runtime.js', import.meta.url);

const findPackageJson = (start: string): string | null => {
  for (let dir = start; ; dir = dirname(dir)) {
    const path = join(dir, 'package.json');
    if (existsSync(path)) return path;
    if (dirname(dir) === dir) return null;
  }
};

const readPackageVersion = (root: string): string => {
  const path = findPackageJson(root);
  if (!path) return '';
  try {
    const pkg = JSON.parse(readFileSync(path, 'utf-8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
};

const listFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });

/** 出力先のファイル一覧からマニフェストを作る。更新判定用のファイルと、配信されない _headers などは除く */
export function buildCacheManifest(outDir: string, version: string): CacheManifest {
  const files = listFiles(outDir)
    .map((path) => ({ path: relative(outDir, path).split('\\').join('/'), size: statSync(path).size }))
    .filter(({ path }) => !BUILD_INFO_FILES.includes(path) && !path.startsWith('_') && !path.startsWith('.'))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { version, totalSize: files.reduce((sum, f) => sum + f.size, 0), files };
}

/**
 * sw.js の中身を作る。設定 → 部品 → アプリ固有の処理の順。ビルド時刻を含めないので、
 * 設定・部品・アプリの処理が変わらない限り同じ内容になり、SW はインストールし直されない
 */
export function composeServiceWorker(config: AppUpdateConfig, runtime: string, appSource?: string): string {
  return [
    '/* pwa-app-update が生成した Service Worker。編集しない */',
    `self.__PWA_APP_UPDATE_CONFIG__ = ${JSON.stringify(config)};`,
    runtime.trim(),
    ...(appSource ? ['/* --- アプリ固有の処理 --- */', appSource.trim()] : []),
    '',
  ].join('\n');
}

export function pwaAppUpdate(options: PwaAppUpdatePluginOptions): Plugin {
  const buildStamp = Date.now().toString();
  let appVersion = options.appVersion ?? '';
  let resolved: ResolvedConfig;

  return {
    name: 'pwa-app-update',

    config(userConfig) {
      if (!options.appVersion) appVersion = readPackageVersion(resolve(userConfig.root ?? process.cwd()));
      return {
        define: {
          __BUILD_STAMP__: JSON.stringify(buildStamp),
          __APP_VERSION__: JSON.stringify(appVersion),
        },
      };
    },

    configResolved(config) {
      resolved = config;
      if (config.command === 'build' && config.publicDir && existsSync(join(config.publicDir, 'sw.js'))) {
        throw new Error(
          'pwa-app-update: public/sw.js は使えません (sw.js はプラグインが生成します)。' +
            'アプリ固有の処理は public/ の外へ移し、serviceWorkerSource で指定してください。',
        );
      }
    },

    configureServer(server) {
      const path = `${server.config.base.replace(/\/?$/, '/')}version.json`;
      server.middlewares.use((req, res, next) => {
        if (req.url?.split('?')[0] !== path) return next();
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ version: 'dev', appVersion }));
      });
    },

    closeBundle() {
      if (!resolved || resolved.command !== 'build' || resolved.build.ssr) return;
      const outDir = resolve(resolved.root, resolved.build.outDir);
      // ビルドが途中で失敗すると出力先が無いまま呼ばれ、本来のエラーを覆い隠すので何もしない
      if (!existsSync(outDir)) return;
      writeFileSync(join(outDir, 'version.json'), JSON.stringify({ version: buildStamp, appVersion }));
      writeFileSync(join(outDir, 'cache-manifest.json'), JSON.stringify(buildCacheManifest(outDir, buildStamp)));
      const runtime = readFileSync(RUNTIME_URL, 'utf-8');
      const appSource = options.serviceWorkerSource
        ? readFileSync(resolve(resolved.root, options.serviceWorkerSource), 'utf-8')
        : undefined;
      writeFileSync(join(outDir, 'sw.js'), composeServiceWorker(options.config, runtime, appSource));
    },
  };
}

export type { AppUpdateConfig } from './shared.js';
