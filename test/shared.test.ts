import { describe, expect, it } from 'vitest';
import { listReferencedAssetPaths } from '../src/client.js';
import {
  type AppUpdateConfig,
  formatBuildStamp,
  formatVersionLabel,
  isKeepAssetPath,
  isPassthroughPath,
  isShellPath,
  nextStage,
  normalizeCacheManifest,
  parseRecentAttempt,
} from '../src/shared.js';

const solver: AppUpdateConfig = { appId: 'bluaka-solver', cacheName: 'bluaka-solver-v1', passthrough: { prefixes: ['api/'] } };
const quiz: AppUpdateConfig = {
  appId: 'bluaka-title-call-quiz2',
  cacheName: 'bluaka-title-call-quiz-assets-v1',
  shell: { prefixes: ['assets/', 'fonts/'], paths: ['data/final.json'] },
  keepAssets: { prefixes: [''], rangeRequests: true },
};

describe('パスの規則', () => {
  it('shell を指定しなければ、入口と素通し以外はすべてアプリシェル', () => {
    expect(isShellPath('assets/index-abc.js', solver)).toBe(true);
    expect(isShellPath('icons/Icon-192.png', solver)).toBe(true);
    expect(isShellPath('', solver)).toBe(false);
    expect(isShellPath('index.html', solver)).toBe(false);
    expect(isShellPath('api/sync', solver)).toBe(false);
    expect(isShellPath('version.json', solver)).toBe(false);
    expect(isShellPath('sw.js', solver)).toBe(false);
  });

  it('version.json などは指定しなくても素通しする', () => {
    for (const path of ['version.json', 'cache-manifest.json', 'sw.js', 'api/x']) {
      expect(isPassthroughPath(path, solver)).toBe(true);
    }
    expect(isPassthroughPath('assets/a.js', solver)).toBe(false);
  });

  it('keepAssets はアプリシェルに当たらないものだけ', () => {
    expect(isShellPath('data/final.json', quiz)).toBe(true);
    expect(isKeepAssetPath('data/final.json', quiz)).toBe(false);
    expect(isKeepAssetPath('audio/a.mp3', quiz)).toBe(true);
    expect(isKeepAssetPath('assets/a.js', quiz)).toBe(false);
    expect(isKeepAssetPath('version.json', quiz)).toBe(false);
    expect(isKeepAssetPath('audio/a.mp3', solver)).toBe(false);
  });
});

describe('normalizeCacheManifest', () => {
  it('パスとサイズの形を読む', () => {
    expect(
      normalizeCacheManifest({ version: '2', files: [{ path: 'a.js', size: 10 }, { path: 'b.css', size: 'x' }, { size: 1 }] }),
    ).toEqual({ version: '2', totalSize: 10, files: [{ path: 'a.js', size: 10 }, { path: 'b.css', size: 0 }] });
  });

  it('旧形式 (文字列の配列) も読む', () => {
    expect(normalizeCacheManifest({ version: 1, files: ['a.js'] })).toEqual({
      version: '1',
      totalSize: 0,
      files: [{ path: 'a.js', size: 0 }],
    });
  });

  it('形が違えば null', () => {
    expect(normalizeCacheManifest(null)).toBeNull();
    expect(normalizeCacheManifest({ files: [] })).toBeNull();
    expect(normalizeCacheManifest({ version: '1' })).toBeNull();
  });
});

describe('更新の段階', () => {
  const now = 1_800_000_000_000;
  const raw = (v: object) => JSON.stringify(v);

  it('記録が無い・壊れている・別のバージョン・10 分を過ぎたものは null', () => {
    expect(parseRecentAttempt(null, '2', now)).toBeNull();
    expect(parseRecentAttempt('{', '2', now)).toBeNull();
    expect(parseRecentAttempt(raw({ version: '1', stage: 'swap', at: now }), '2', now)).toBeNull();
    expect(parseRecentAttempt(raw({ version: '2', stage: 'swap', at: now - 10 * 60 * 1000 }), '2', now)).toBeNull();
    expect(parseRecentAttempt(raw({ version: '2', stage: 'swap', at: now - 60 * 1000 }), '2', now)).toBe('swap');
  });

  it('stage の無い旧形式の記録は reset 済みとみなす', () => {
    expect(parseRecentAttempt(raw({ version: '2', at: now }), '2', now)).toBe('reset');
    expect(parseRecentAttempt(raw({ version: '2', stage: 'reload', at: now }), '2', now)).toBe('reload');
  });

  it('swap / reload → reset → 諦める', () => {
    expect(nextStage(null, true)).toBe('swap');
    expect(nextStage(null, false)).toBe('reload');
    expect(nextStage('swap', true)).toBe('reset');
    expect(nextStage('reload', false)).toBe('reset');
    expect(nextStage('reset', true)).toBeNull();
  });
});

describe('版の表示', () => {
  it('「1.0.0 (2026/09/26 18:02 ビルド)」の形', () => {
    const stamp = String(new Date(2026, 8, 26, 18, 2).getTime());
    expect(formatBuildStamp(stamp)).toBe('2026/09/26 18:02');
    expect(formatVersionLabel('1.0.0', stamp)).toBe('1.0.0 (2026/09/26 18:02 ビルド)');
  });

  it('版が無ければ「不明」、識別子が数値でなければ版だけ', () => {
    expect(formatVersionLabel(null, 'dev')).toBe('不明');
    expect(formatVersionLabel('1.0.0', 'dev')).toBe('1.0.0');
  });
});

describe('listReferencedAssetPaths', () => {
  const html = `<link rel="icon" href="/quiz/favicon.svg">
    <script type="module" crossorigin src="/quiz/assets/index-C25RffVo.js"></script>
    <link rel="stylesheet" href="./assets/index-CBlCoIYh.css">
    <link rel="preconnect" href="https://example.com/assets/x.js">`;

  it('配信の起点の assets/ 以下だけを返す (相対パス・サブパスにも対応)', () => {
    expect(listReferencedAssetPaths(html, '/quiz/')).toEqual(['assets/index-C25RffVo.js', 'assets/index-CBlCoIYh.css']);
  });

  it('起点が "/" なら /quiz/assets は対象外 (相対パスの ./assets は /assets を指す)', () => {
    expect(listReferencedAssetPaths('<script src="/assets/a.js"></script>', '/')).toEqual(['assets/a.js']);
    expect(listReferencedAssetPaths(html, '/')).toEqual(['assets/index-CBlCoIYh.css']);
  });
});
