// 共通で使うアプリの pwa-app-update を、まとめて同じ版に上げる。
//
//   npm run rollout -- v0.1.3                 準備: 各アプリで確かめて、手元にコミットを作る (配信はされない)
//   npm run rollout -- v0.1.3 --push          準備できたコミットを push する
//   npm run rollout -- v0.1.3 --only tsuzuki  アプリを絞る (フォルダ名。カンマ区切り)
//   npm run rollout -- v0.1.3 --trailer "..." コミットの末尾に付ける行 (何度でも)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { apps } from './rollout/apps.mjs';
import { mapLimit, prepare, push, readRelease } from './rollout/rollout.mjs';
import { abortOnSignals } from './rollout/run.mjs';

const packageDir = path.resolve(import.meta.dirname, '..');
const LABEL = { ready: '準備できた', pushed: 'push した', done: '済み', failed: '失敗' };

function fail(message) {
  console.error(message);
  process.exit(1);
}

let options;
try {
  options = parseArgs({
    allowPositionals: true,
    options: { push: { type: 'boolean' }, only: { type: 'string' }, trailer: { type: 'string', multiple: true } },
  });
} catch (error) {
  fail(error.message);
}
const { values, positionals } = options;
if (positionals.length !== 1) fail('使い方: npm run rollout -- v0.1.3 [--push] [--only <フォルダ名,…>]');

const only = values.only?.split(',').map((name) => name.trim());
const unknown = only?.filter((name) => !apps.some((app) => app.dir === name));
if (unknown?.length) fail(`知らないアプリです: ${unknown.join(', ')}\n選べるもの: ${apps.map((app) => app.dir).join(', ')}`);
const targets = apps
  .filter((app) => !only || only.includes(app.dir))
  .map((app) => ({ ...app, repo: path.resolve(packageDir, '..', app.dir) }));

abortOnSignals();

const release = await readRelease(packageDir, positionals[0]).catch((error) => fail(error.message));
const tmpRoot = existsSync('/Volumes/Dev/tmp') ? '/Volumes/Dev/tmp' : os.tmpdir();
const saveLog = (app, text) => {
  const dir = path.join(tmpRoot, 'pwa-rollout-logs');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${app.dir}-${release.tag}.log`);
  writeFileSync(file, text);
  return file;
};

console.log(`pwa-app-update ${release.tag} (${release.commit.slice(0, 7)}) ${values.push ? 'を push します' : 'に上げる準備をします'}\n`);
const results = await mapLimit(targets, 2, (app) =>
  values.push
    ? push(app, release)
    : prepare(app, release, { tmpRoot, saveLog, trailers: values.trailer, report: (step) => console.log(`  ${app.name}: ${step}`) }),
);

console.log('');
results.forEach((result, i) => {
  console.log(`${LABEL[result.status]}  ${targets[i].name} [${targets[i].branch}]  ${result.detail}`);
  if (result.log) console.log(`      記録: ${result.log}`);
  for (const note of result.notes ?? []) console.log(`      ${note}`);
});
if (results.some((result) => result.status === 'ready')) {
  console.log(`\nまだ何も配信していません。push するとき: npm run rollout -- ${release.tag} --push${values.only ? ` --only ${values.only}` : ''}`);
}
process.exitCode = results.some((result) => result.status === 'failed') ? 1 : 0;
