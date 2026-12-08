// dist/ を作る。ページ側と Vite プラグインは tsc (型定義つき)、SW の部品は esbuild で 1 つのスクリプトにまとめる。
// 各アプリは GitHub のタグから読み込み、インストール時にビルドしないので、dist/ はコミットする。
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { build } from 'esbuild';

rmSync('dist', { recursive: true, force: true });
execFileSync('npx', ['tsc', '-p', 'tsconfig.json'], { stdio: 'inherit' });
execFileSync('npx', ['tsc', '-p', 'tsconfig.sw.json'], { stdio: 'inherit' });
await build({
  entryPoints: ['src/sw-runtime.ts'],
  outfile: 'dist/sw-runtime.js',
  bundle: true,
  format: 'iife',
  target: 'es2020',
  legalComments: 'none',
});
