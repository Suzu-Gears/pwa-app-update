import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 型定義の無いスクリプト
import { bump, changedLockFields, compareTags, currentTag } from '../scripts/rollout/bump.mjs';
// @ts-expect-error 型定義の無いスクリプト
import { mapLimit, prepare, push, readRelease, rolloutBranch } from '../scripts/rollout/rollout.mjs';

const OLD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);

const packageJson = (tag: string) =>
  `{\n  "name": "app",\n  "dependencies": {\n    "pwa-app-update": "github:Suzu-Gears/pwa-app-update#${tag}",\n    "zod": "1.0.0"\n  }\n}\n`;
const packageLock = (tag: string, commit: string) =>
  `{\n  "packages": {\n    "": {\n      "dependencies": {\n        "pwa-app-update": "github:Suzu-Gears/pwa-app-update#${tag}",\n        "zod": "1.0.0"\n      }\n    },\n` +
  `    "node_modules/pwa-app-update": {\n      "version": "${tag.slice(1)}",\n      "resolved": "git+ssh://git@github.com/Suzu-Gears/pwa-app-update.git#${commit}",\n      "license": "MIT"\n    },\n` +
  `    "node_modules/zod": {\n      "version": "1.0.0"\n    }\n  }\n}\n`;
const crlf = (text: string) => text.replaceAll('\n', '\r\n');

describe('bump', () => {
  it('4 行だけを書き換え、改行コードはそのまま残す', () => {
    for (const eol of [(text: string) => text, crlf]) {
      expect(bump({ packageJson: eol(packageJson('v0.1.2')), packageLock: eol(packageLock('v0.1.2', OLD)) }, 'v0.1.3', NEW)).toEqual({
        packageJson: eol(packageJson('v0.1.3')),
        packageLock: eol(packageLock('v0.1.3', NEW)),
      });
    }
  });

  it('指定の形が違うときは止まる', () => {
    expect(() => currentTag('{}')).toThrow('1 つではありません');
    expect(() => bump({ packageJson: packageJson('v0.1.2'), packageLock: '{}' }, 'v0.1.3', NEW)).toThrow('package-lock.json');
  });

  it('版は数として比べる', () => {
    expect(compareTags('v0.1.10', 'v0.1.9')).toBeGreaterThan(0);
    expect(compareTags('v0.1.3', 'v0.1.3')).toBe(0);
  });

  it('package-lock.json に写される項目の変化だけを挙げる', () => {
    expect(changedLockFields({ version: '1', peerDependencies: { vite: '>=6' } }, { version: '2', peerDependencies: { vite: '>=7' } })).toEqual(['peerDependencies']);
    expect(changedLockFields({ version: '1' }, { version: '2', scripts: {} })).toEqual([]);
  });
});

describe('prepare と push', () => {
  let root = '';
  let packageDir = '';
  let tmpRoot = '';
  let app: Record<string, any>;
  let release: any;
  let logs: string[];

  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const commitAll = (repo: string, message: string) => {
    git(repo, 'add', '-A');
    git(repo, 'commit', '-q', '-m', message);
  };
  const createRepo = (name: string, branch: string) => {
    git(root, 'init', '-q', '--bare', '-b', branch, `${name}.git`);
    git(root, 'clone', '-q', `${name}.git`, name);
    const repo = join(root, name);
    git(repo, 'checkout', '-q', '-B', branch);
    git(repo, 'config', 'user.name', 't');
    git(repo, 'config', 'user.email', 't@example.com');
    return repo;
  };
  const releaseVersion = (version: string, message: string, extra = {}) => {
    writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ version, ...extra }));
    commitAll(packageDir, message);
    git(packageDir, 'tag', '-a', `v${version}`, '-m', version);
    git(packageDir, 'push', '-q', 'origin', 'main', `v${version}`);
  };
  /** 別の人が origin を進めたことにする。 */
  const advanceOrigin = () => {
    const other = join(root, 'other');
    git(root, 'clone', '-q', '-b', 'develop', 'app.git', 'other');
    writeFileSync(join(other, 'new.txt'), 'x');
    commitAll(other, 'other');
    git(other, 'push', '-q', 'origin', 'develop');
  };
  const install = (version: string) =>
    `mkdir -p node_modules/pwa-app-update && echo '{"version":"${version}"}' > node_modules/pwa-app-update/package.json`;
  const runPrepare = () =>
    prepare(app, release, { tmpRoot, trailers: ['X-Test: 1'], saveLog: (_: unknown, text: string) => (logs.push(text), 'log') });
  const originHead = () => git(join(root, 'app.git'), 'rev-parse', 'develop');
  const branchHead = () => git(app.repo, 'rev-parse', rolloutBranch('v0.1.3'));

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'pwa-rollout-test-')));
    tmpRoot = join(root, 'tmp');
    mkdirSync(tmpRoot);
    logs = [];
    packageDir = createRepo('package', 'main');
    releaseVersion('0.1.2', 'fix: 前の修正');
    releaseVersion('0.1.3', 'fix: 今回の修正');
    release = await readRelease(packageDir, 'v0.1.3');

    const repo = createRepo('app', 'develop');
    writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
    writeFileSync(join(repo, 'package.json'), crlf(packageJson('v0.1.2')));
    writeFileSync(join(repo, 'package-lock.json'), crlf(packageLock('v0.1.2', OLD)));
    writeFileSync(join(repo, 'built.txt'), 'old');
    commitAll(repo, 'init');
    git(repo, 'push', '-q', 'origin', 'develop');
    app = { name: 'アプリ', dir: 'app', repo, branch: 'develop', install: install('0.1.3'), checks: ['true'], subject: (tag: string) => `${tag} に上げる` };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('準備では手元にコミットを作るだけで、普段のフォルダにも origin にも触らない', async () => {
    writeFileSync(join(app.repo, 'package.json'), '作業中');
    const before = originHead();
    app.checks = ['echo changed > built.txt']; // ビルドが追跡中のファイルを変えても、コミットには入れない
    expect(await runPrepare()).toMatchObject({ status: 'ready' });

    expect(originHead()).toBe(before);
    expect(readFileSync(join(app.repo, 'package.json'), 'utf8')).toBe('作業中');
    expect(git(app.repo, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('develop');
    expect(git(app.repo, 'diff', '--name-only', before, branchHead())).toBe('package-lock.json\npackage.json');
    expect(git(app.repo, 'diff', '--shortstat', before, branchHead())).toContain('4 insertions(+), 4 deletions(-)');
    expect(git(app.repo, 'log', '-1', '--format=%B', branchHead())).toBe('v0.1.3 に上げる\n\n- fix: 今回の修正\n\nX-Test: 1');
    expect(git(app.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it('push で作業ブランチだけが進み、準備用のブランチは消える。もう一度動かしても何もしない', async () => {
    await runPrepare();
    const commit = branchHead();
    expect(await push(app, release)).toMatchObject({ status: 'pushed' });
    expect(originHead()).toBe(commit);
    expect(git(app.repo, 'branch', '--list', 'rollout/*')).toBe('');
    expect(await push(app, release)).toMatchObject({ status: 'done' });
    expect(await runPrepare()).toMatchObject({ status: 'done' });
  });

  it('確認に失敗したら、コミットせずに出力を残して片付ける', async () => {
    app.checks = ['echo こわれた >&2; exit 3', 'touch ../ran'];
    expect(await runPrepare()).toMatchObject({ status: 'failed', log: 'log' });
    expect(logs[0]).toContain('こわれた');
    expect(git(app.repo, 'branch', '--list', 'rollout/*')).toBe('');
    expect(git(app.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(tmpRoot)).toEqual([]);
    expect(await push(app, release)).toMatchObject({ status: 'failed', detail: expect.stringContaining('準備ができていません') });
  });

  it('違う版がインストールされたら止まる', async () => {
    app.install = install('0.1.2');
    expect(await runPrepare()).toMatchObject({ status: 'failed', detail: expect.stringContaining('0.1.2') });
  });

  it('準備のあとに origin が進んだら push せず、準備し直せば push できる', async () => {
    await runPrepare();
    advanceOrigin();
    const before = originHead();
    expect(await push(app, release)).toMatchObject({ status: 'failed', detail: expect.stringContaining('もう一度準備') });
    expect(originHead()).toBe(before);
    expect(await runPrepare()).toMatchObject({ status: 'ready' });
    expect(await push(app, release)).toMatchObject({ status: 'pushed' });
  });

  it('番号のほかの変更が入ったブランチは push も上書きもしない', async () => {
    await runPrepare();
    git(app.repo, 'checkout', '-q', rolloutBranch('v0.1.3'));
    writeFileSync(join(app.repo, 'extra.txt'), 'x');
    commitAll(app.repo, 'extra');
    git(app.repo, 'checkout', '-q', 'develop');
    const [before, kept] = [originHead(), branchHead()];
    expect(await push(app, release)).toMatchObject({ status: 'failed' });
    expect(await runPrepare()).toMatchObject({ status: 'failed' });
    expect(originHead()).toBe(before);
    expect(branchHead()).toBe(kept);
  });

  it('準備し直して失敗したら、前回の準備は push されない', async () => {
    await runPrepare();
    const before = originHead();
    app.checks = ['exit 1'];
    expect(await runPrepare()).toMatchObject({ status: 'failed' });
    expect(await push(app, release)).toMatchObject({ status: 'failed', detail: expect.stringContaining('準備ができていません') });
    expect(originHead()).toBe(before);
  });

  it('別の経路で同じ版に上がっていたら、残った準備を消して済みにする', async () => {
    const raise = () => {
      const other = join(root, 'other');
      git(root, 'clone', '-q', '-b', 'develop', 'app.git', 'other');
      writeFileSync(join(other, 'package.json'), crlf(packageJson('v0.1.3')));
      writeFileSync(join(other, 'package-lock.json'), crlf(packageLock('v0.1.3', release.commit)));
      commitAll(other, 'by hand');
      git(other, 'push', '-q', 'origin', 'develop');
    };
    await runPrepare();
    raise();
    const kept = branchHead();
    expect(await push(app, release)).toMatchObject({ status: 'done' });
    expect(git(app.repo, 'branch', '--list', 'rollout/*')).toBe('');
    git(app.repo, 'branch', rolloutBranch('v0.1.3'), kept);
    expect(await runPrepare()).toMatchObject({ status: 'done' });
    expect(git(app.repo, 'branch', '--list', 'rollout/*')).toBe('');
  });

  it('準備用のブランチを開いたままでも、push できたら push したと伝える', async () => {
    app.afterPush = '再起動が要ります';
    await runPrepare();
    git(app.repo, 'checkout', '-q', rolloutBranch('v0.1.3'));
    expect(await push(app, release)).toMatchObject({ status: 'pushed', notes: ['再起動が要ります', expect.stringContaining('使用中')] });
    expect(originHead()).toBe(branchHead());
  });

  it('失敗の記録に、出力を届いた順で 1 回だけ書く', async () => {
    app.checks = ['echo OUT1; sleep 0.1; echo ERR1 >&2; sleep 0.1; echo OUT2; exit 1'];
    await runPrepare();
    // コマンドそのものを書いた行を除く
    expect(logs[0].split('\n').filter((line) => /^(OUT|ERR)\d$/.test(line))).toEqual(['OUT1', 'ERR1', 'OUT2']);
  });

  it.each(['SIGHUP', 'SIGINT', 'SIGTERM'] as const)('%s で中断しても、子プロセスを止めて片付ける', async (signal) => {
    const started = join(root, 'started');
    app.checks = [`echo $$ > ${started}; sleep 30`];
    const scripts = join(import.meta.dirname, '../scripts/rollout');
    writeFileSync(
      join(root, 'driver.mjs'),
      `import { prepare } from ${JSON.stringify(join(scripts, 'rollout.mjs'))};
       import { abortOnSignals } from ${JSON.stringify(join(scripts, 'run.mjs'))};
       abortOnSignals();
       const app = { ...${JSON.stringify(app)}, subject: () => 'x' };
       console.log(JSON.stringify(await prepare(app, ${JSON.stringify(release)}, { tmpRoot: ${JSON.stringify(tmpRoot)} })));`,
    );
    const child = spawn(process.execPath, [join(root, 'driver.mjs')], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    const closed = new Promise((resolve) => child.on('close', resolve));
    await expect.poll(() => existsSync(started) && readFileSync(started, 'utf8').trim(), { timeout: 10_000 }).toBeTruthy();
    child.kill(signal);
    await closed;
    expect(JSON.parse(output)).toMatchObject({ status: 'failed', detail: expect.stringContaining('中断') });
    expect(() => process.kill(Number(readFileSync(started, 'utf8')), 0)).toThrow();
    expect(git(app.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(readdirSync(tmpRoot)).toEqual([]);
  });

  it('依存の書き方が変わった版は、4 行の書き換えでは上げない', async () => {
    releaseVersion('0.1.4', 'feat: 変更', { peerDependencies: { vite: '>=9' } });
    release = await readRelease(packageDir, 'v0.1.4');
    expect(await runPrepare()).toMatchObject({ status: 'failed', detail: expect.stringContaining('peerDependencies') });
  });

  it('push していないタグと、付け替えたタグでは進まない', async () => {
    git(packageDir, 'tag', '-a', 'v0.1.9', '-m', 'local');
    await expect(readRelease(packageDir, 'v0.1.9')).rejects.toThrow('GitHub から取れません');
    git(packageDir, 'tag', '-f', '-a', 'v0.1.3', '-m', 'moved', 'v0.1.2^{}');
    await expect(readRelease(packageDir, 'v0.1.3')).rejects.toThrow();
    await expect(readRelease(packageDir, '0.1.3')).rejects.toThrow('v0.1.3 の形');
  });
});

describe('mapLimit', () => {
  it('同時に動かす数を守り、元の順番で返す', async () => {
    let active = 0;
    let most = 0;
    const result = await mapLimit([30, 10, 20], 2, async (ms: number) => {
      most = Math.max(most, ++active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active--;
      return ms;
    });
    expect(result).toEqual([30, 10, 20]);
    expect(most).toBe(2);
  });
});
